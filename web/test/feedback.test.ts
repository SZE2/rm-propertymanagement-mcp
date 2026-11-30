// send_feedback: bug reports / feature requests from the chat, read by the maintainer through a token-protected admin page.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type http from "node:http";
import type { ChildProcess } from "node:child_process";
import { startFake, startServer, signIn, callTool } from "./helpers.ts";

const ADMIN = "admin-token-for-tests-0123456789abcdef";
let fake: http.Server, srv: { proc: ChildProcess; url: string }, at = "";
before(async () => {
  const f = await startFake((req, body, json) => {
    const p = req.url!.split("?")[0];
    if (p === "/Authentication/AuthorizeUser") return json(200, "tok-fb");
    if (p === "/Current/User") return json(200, { UserID: 77 });
    return json(200, []);
  });
  fake = f.fake;
  srv = await startServer(f.url, { RM_WEB_ADMIN_TOKEN: ADMIN });
  at = await signIn(srv.url, "fiona", "pw");
});
after(() => { srv?.proc.kill(); fake?.close(); });
const admin = (token?: string) => fetch(srv.url + "/admin/feedback", { headers: token ? { authorization: `Bearer ${token}` } : {} });

test("a report is recorded with a number; emails and phone numbers are masked", async () => {
  const r = await callTool(srv.url, at, "send_feedback", { kind: "bug", tool: "run_recipe", summary: "rent roll missing a unit",
    details: "asked for the rent roll; call me at +1 (555) 123-4567 or a.b@example.com" });
  assert.equal(r.isError, false, r.text); assert.match(r.text, /Recorded as feedback #\d+/);
  const list = await (await admin(ADMIN)).json() as { kind: string; tool: string; summary: string; details: string; company: string; username?: string }[];
  assert.equal(list[0].kind, "bug"); assert.equal(list[0].tool, "run_recipe"); assert.equal(list[0].company, "examplecompany");
  assert.ok(!("username" in list[0]), "the maintainer sees the company, not who");
  assert.doesNotMatch(list[0].details, /555|example\.com/); assert.match(list[0].details, /<number>.*<email>/);
});

test("bad input is refused with a plain message", async () => {
  assert.match((await callTool(srv.url, at, "send_feedback", { kind: "rant", summary: "x" })).text, /kind must be/);
  assert.match((await callTool(srv.url, at, "send_feedback", { kind: "feature", summary: "" })).text, /one-line summary/);
});

test("the admin page needs the exact token; otherwise it does not exist (404)", async () => {
  assert.equal((await admin()).status, 404);
  assert.equal((await admin("wrong-token-wrong-token-wrong-token-xx")).status, 404);
  assert.equal((await admin(ADMIN)).status, 200);
});

test("at most 20 reports per user per day", async () => {
  for (let i = 0; i < 20; i++) await callTool(srv.url, at, "send_feedback", { kind: "feature", summary: `idea ${i}` });
  assert.match((await callTool(srv.url, at, "send_feedback", { kind: "feature", summary: "one more" })).text, /limit reached/);
});
