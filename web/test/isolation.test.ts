// Two users (rule 4): nothing one user fetched (results, files, caches, Rent Manager session) is ever served to the other.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type http from "node:http";
import type { ChildProcess } from "node:child_process";
import { startFake, startServer, signIn, callTool } from "./helpers.ts";
import { OAuthStore } from "../src/oauth.ts";
import { userDir } from "../src/app.ts";

const users = { alice: { pw: "Pw-A-1", id: 101 }, bob: { pw: "Pw-B-2", id: 202 } };
const tokens = new Map<string, keyof typeof users>();
const seen: { user?: string; path: string }[] = [];
let fake: http.Server, srv: { proc: ChildProcess; url: string; data: string }, at = { alice: "", bob: "" };

before(async () => {
  const f = await startFake((req, body, json) => {
    const p = req.url!.split("?")[0];
    if (p === "/Authentication/AuthorizeUser") {
      const b = JSON.parse(body) as { UserName: keyof typeof users; Password: string };
      if (users[b.UserName]?.pw !== b.Password) return json(401, {});
      const t = `tok-${b.UserName}-${Math.random().toString(36).slice(2)}`; tokens.set(t, b.UserName); return json(200, t);
    }
    const who = tokens.get(req.headers["x-rm12api-apitoken"] as string);
    seen.push({ user: who, path: p });
    if (!who) return json(401, {});
    if (p === "/Current/User") return json(200, { UserID: users[who].id });
    // each user sees only "their" rows; 120 rows so the answer is paged through a saved result
    if (p === "/Units") return json(200, Array.from({ length: 120 }, (_, i) => ({ UnitID: i + 1, Name: `${who}-unit-${i + 1}` })), { "x-total-results": "120" });
    return json(200, []);
  });
  fake = f.fake;
  // a shared RM_OUT / RM_MCP_LOG in the server's own environment must never reach the users' engine (it would merge their files)
  srv = await startServer(f.url, { RM_OUT: path.join(tmpdir(), "rm-shared-out-must-stay-empty"), RM_MCP_LOG: path.join(tmpdir(), "rm-shared-log-must-not-exist.jsonl") });
  at = { alice: await signIn(srv.url, "alice", users.alice.pw), bob: await signIn(srv.url, "bob", users.bob.pw) };
});
after(() => { srv?.proc.kill(); fake?.close(); });

const idOf = (u: string) => (new OAuthStore(path.join(srv.data, "state", "oauth.db")).db.prepare("SELECT id FROM users WHERE username = ?").get(u) as { id: string }).id;

test("each user's calls carry only their own Rent Manager session", async () => {
  seen.length = 0;
  await callTool(srv.url, at.alice, "count", { resource: "Units" });
  await callTool(srv.url, at.bob, "count", { resource: "Units" });
  const a = seen.filter((s) => s.user === "alice").length, b = seen.filter((s) => s.user === "bob").length;
  assert.ok(a > 0 && b > 0 && seen.every((s) => s.user), JSON.stringify(seen));
});

test("a saved result of one user cannot be read by the other (by id or by path)", async () => {
  const r = await callTool(srv.url, at.alice, "query", { resource: "Units", fields: "UnitID,Name", max_records: 200 });
  assert.equal(r.isError, false, r.text);
  const rid = /result_id='([^']+)'/.exec(r.text)?.[1];
  assert.ok(rid, `alice got a saved result id: ${r.text.slice(0, 400)}`);
  const own = await callTool(srv.url, at.alice, "read_result", { result_id: rid });
  assert.equal(own.isError, false, own.text); assert.match(own.text, /alice-unit-/);
  const theirs = await callTool(srv.url, at.bob, "read_result", { result_id: rid });
  assert.equal(theirs.isError, true); assert.doesNotMatch(theirs.text, /alice-unit-/);
  const aliceDir = path.basename(userDir(srv.data, idOf("alice")));
  for (const trick of [`../${aliceDir}/out/${rid}`, `../../u/${aliceDir}/out/${rid}.csv`, `/${srv.data}/u/${aliceDir}/out/${rid}`]) {
    const t = await callTool(srv.url, at.bob, "read_result", { result_id: trick });
    assert.equal(t.isError, true, trick); assert.doesNotMatch(t.text, /alice-unit-/, trick);
  }
});

test("files live only in the owner's private folder", () => {
  const a = userDir(srv.data, idOf("alice")), b = userDir(srv.data, idOf("bob"));
  assert.notEqual(a, b);
  for (const d of [a, b]) assert.equal(statSync(d).mode & 0o077, 0, `${d} is private`);
  const files = (d: string) => (existsSync(d) ? (readdirSync(d, { recursive: true }) as string[]) : []);
  const aliceOut = files(path.join(a, "out")).filter((f) => /\.(csv|json)$/.test(f));
  assert.ok(aliceOut.length > 0, "alice has a saved result on disk");
  for (const f of aliceOut) assert.ok(!existsSync(path.join(b, "out", f)), `bob has no copy of ${f}`);
  assert.ok(!existsSync(path.join(tmpdir(), "rm-shared-out-must-stay-empty")) && !existsSync(path.join(tmpdir(), "rm-shared-log-must-not-exist.jsonl")), "the server's RM_OUT / RM_MCP_LOG were not used");
  assert.ok(existsSync(path.join(a, "local", "mcp_calls.jsonl")), "each user's call log is in their own folder");
});

test("one user's access token never reaches the other's session", async () => {
  seen.length = 0;
  await callTool(srv.url, at.bob, "query", { resource: "Units", fields: "UnitID,Name", max_records: 5 });
  assert.ok(seen.length > 0 && seen.every((s) => s.user === "bob"), JSON.stringify(seen));
});
