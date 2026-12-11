// Rent Manager sign-in page end to end against a fake Rent Manager (never the real API: rule 9).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OAuthStore } from "../src/oauth.ts";
import { Sealer } from "../src/seal.ts";
import { userDir } from "../src/app.ts";

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = "http://127.0.0.1";
const CB = "https://claude.ai/api/mcp/auth_callback";
const PW = "Right-Pw-7f3a9";
const KEY = randomBytes(32).toString("base64");
const data = mkdtempSync(path.join(tmpdir(), "rmsignin-"));
const seen: { method: string; path: string; token?: string; loc?: string; body: string }[] = [];
let srv: ChildProcess, url = "", out = "", store: OAuthStore, fake: http.Server;

before(async () => {
  fake = http.createServer((req, res) => {
    let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
      const p = req.url!.split("?")[0];
      seen.push({ method: req.method!, path: p, token: req.headers["x-rm12api-apitoken"] as string, loc: req.headers["x-rm12api-locationid"] as string, body });
      const j = (s: number, b: unknown) => res.writeHead(s, { "content-type": "application/json" }).end(JSON.stringify(b));
      if (req.method === "POST" && p === "/Authentication/AuthorizeUser") {
        const b = JSON.parse(body);
        return b.Password === PW ? j(200, `rm-token-for-${b.UserName}`) : j(401, { Message: "Invalid" });
      }
      if (p === "/Current/User") return j(200, { UserID: 42 });
      if (p === "/Current/Locations") return j(200, [{ LocationID: 1 }, { LocationID: 3 }]);
      return j(200, []);
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  srv = spawn(process.execPath, ["src/main.ts"], { cwd: WEB, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH!, PORT: "0",
    RM_COMPANY: "examplecompany", RM_WEB_OPEN_SIGNUP: "1", RM_BASE_URL: `http://127.0.0.1:${(fake.address() as { port: number }).port}`, RM_WEB_DATA: data,
    RM_WEB_STATE: path.join(data, "state"), RM_WEB_PUBLIC_URL: ORIGIN, RM_WEB_KEY: KEY, RM_WEB_METHODS: path.join(WEB, "test/fixtures/methods") } });
  srv.stdout!.on("data", (d) => (out += d)); srv.stderr!.on("data", (d) => (out += d));
  url = await new Promise((resolve, reject) => {
    const t = setInterval(() => { const m = out.match(/listening on (\S+)/); if (m) { clearInterval(t); resolve(m[1]); } }, 20);
    srv.on("exit", () => reject(new Error(out)));
  });
  store = new OAuthStore(path.join(data, "state", "oauth.db"));
});
after(() => { srv?.kill(); fake?.close(); });

async function startAuth() {
  const reg = await (await fetch(url + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [CB], client_name: "Claude" }) })).json();
  const v = randomBytes(32).toString("base64url"), c = createHash("sha256").update(v).digest("base64url");
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: CB, response_type: "code", state: "st-1", code_challenge: c, code_challenge_method: "S256", resource: `${ORIGIN}/mcp` });
  const page = await fetch(`${url}/oauth/authorize?${q}`);
  const html = await page.text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1];
  const cookie = /rm_csrf=([^;]+)/.exec(page.headers.get("set-cookie") ?? "")![1];
  return { clientId: reg.client_id as string, v, q, csrf, cookie, page, html };
}
const submit = (a: Awaited<ReturnType<typeof startAuth>>, fields: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(url + "/oauth/authorize", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, cookie: `rm_csrf=${a.cookie}`, ...headers },
    body: new URLSearchParams({ ...Object.fromEntries(a.q), csrf: a.csrf, company: "examplecompany", ...fields }).toString() });

test("the page: a Rent Manager sign-in form, read-only notice, fixed company, CSRF cookie, no framing", async () => {
  const a = await startAuth();
  assert.equal(a.page.status, 200);
  assert.match(a.html, /name="username"/); assert.match(a.html, /type="password"/); assert.match(a.html, /read-only/i); assert.match(a.html, /examplecompany/);
  assert.match(a.html, /name="company"[^>]*value="examplecompany"/, "each user types their company code (RM_COMPANY only pre-fills it)");
  assert.match(a.page.headers.get("set-cookie") ?? "", /HttpOnly; SameSite=Strict/);
  assert.equal(a.page.headers.get("referrer-policy"), "same-origin", "no-referrer would make browsers send Origin: null on the POST");
  assert.match(a.html, /sent back to <strong>claude\.ai<\/strong>/);
  assert.equal(a.page.headers.get("x-frame-options"), "DENY");
  assert.match(a.page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
});

test("refused without same origin or with a wrong CSRF token, before Rent Manager is asked", async () => {
  const a = await startAuth(); seen.length = 0;
  assert.equal((await submit(a, { username: "alice", password: PW }, { origin: "https://evil.example" })).status, 403);
  assert.equal((await submit(a, { username: "alice", password: PW, csrf: "wrong" })).status, 403);
  assert.equal(seen.length, 0);
});

test("wrong password: the form again with a plain message; the password is not echoed", async () => {
  const a = await startAuth(); seen.length = 0;
  const r = await submit(a, { username: "bob", password: "Wrong-Pw-123" });
  assert.equal(r.status, 401);
  const html = await r.text();
  assert.match(html, /did not accept/); assert.doesNotMatch(html, /Wrong-Pw-123/);
  assert.deepEqual(seen.map((s) => [s.method, s.path]), [["POST", "/Authentication/AuthorizeUser"]]);
});

test("after 5 failures for a username, no more attempts reach Rent Manager", async () => {
  const a = await startAuth();
  for (let i = 0; i < 4; i++) await submit(a, { username: "carol", password: "nope" });
  seen.length = 0;
  await submit(a, { username: "carol", password: "nope" });
  assert.equal(seen.length, 1, "5th attempt still checked");
  seen.length = 0;
  const r = await submit(a, { username: "Carol", password: PW });
  assert.match(await r.text(), /Too many attempts/); assert.equal(seen.length, 0);
});

test("a location this login cannot use is refused", async () => {
  const a = await startAuth();
  const r = await submit(a, { username: "dave", password: PW, location: "2" });
  assert.match(await r.text(), /cannot use that location/);
});

test("success: code + state + iss back to the app; tokens work; tool calls carry this user's Rent Manager token", async () => {
  const a = await startAuth();
  const r = await submit(a, { username: "erin", password: PW, location: "3" });
  assert.equal(r.status, 303);
  const loc = new URL(r.headers.get("location")!);
  assert.equal(loc.origin + loc.pathname, CB); assert.equal(loc.searchParams.get("state"), "st-1"); assert.equal(loc.searchParams.get("iss"), ORIGIN);
  const tok = await (await fetch(url + "/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", client_id: a.clientId, code: loc.searchParams.get("code")!, redirect_uri: CB, code_verifier: a.v }) })).json();
  assert.ok(tok.access_token);
  seen.length = 0;
  const call = await fetch(url + "/mcp", { method: "POST", headers: { authorization: `Bearer ${tok.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "locations", arguments: {} } }) });
  assert.equal(call.status, 200);
  assert.ok(seen.length > 0 && seen.every((s) => s.method === "GET" && s.token === "rm-token-for-erin"), JSON.stringify(seen.map((s) => [s.method, s.path, s.token])));
  seen.length = 0;   // a property read runs in this user's location (part of the identity)
  await fetch(url + "/mcp", { method: "POST", headers: { authorization: `Bearer ${tok.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "count", arguments: { resource: "Properties" } } }) });
  const props = seen.filter((s) => s.path === "/Properties");
  assert.ok(props.length > 0 && props.every((s) => s.loc === "3"), JSON.stringify(seen.map((s) => [s.path, s.loc])));
  // the stored login: identity = Rent Manager user id + location; sealed, bound to this user, unreadable without the key
  const row = store.db.prepare("SELECT id, rm_user_id, location, cred FROM users WHERE username = 'erin'").get() as { id: string; rm_user_id: string; location: string; cred: Uint8Array };
  assert.equal(row.rm_user_id, "42"); assert.equal(row.location, "3");
  assert.ok(!Buffer.from(row.cred).includes(Buffer.from(PW)), "password not stored in clear");
  assert.deepEqual(new Sealer(KEY).open(row.id, row.cred), { username: "erin", password: PW });
  assert.throws(() => new Sealer(randomBytes(32).toString("base64")).open(row.id, row.cred), "another key cannot open it");
  assert.throws(() => new Sealer(KEY).open("u_someone_else", row.cred), "another user's row cannot open it");
  assert.ok(!readFileSync(path.join(data, "state", "oauth.db")).includes(Buffer.from(PW)), "not in the database file");
  const tf = path.join(userDir(data, row.id), "token.json");
  assert.equal(statSync(tf).mode & 0o077, 0, "session token file is private");
});

test("company code: only letters, digits and dashes (it becomes part of a hostname); refused before Rent Manager is asked", async () => {
  const a = await startAuth(); seen.length = 0;
  for (const bad of ["evil.example/x", "a b", "x@y", "", "-".repeat(64)]) {
    const r = await submit(a, { company: bad, username: "zoe", password: PW });
    assert.match(await r.text(), /Enter your company code/, bad);
  }
  assert.equal(seen.length, 0);
});

test("the same Rent Manager user id in two companies is two separate users (own row, folder, stored login)", async () => {
  for (const company of ["firstco", "secondco"]) {
    const a = await startAuth();
    assert.equal((await submit(a, { company, username: "sam", password: PW })).status, 303, company);
  }
  const rows = store.db.prepare("SELECT id, company FROM users WHERE username = 'sam' ORDER BY company").all() as { id: string; company: string }[];
  assert.deepEqual(rows.map((r) => r.company), ["firstco", "secondco"]);
  assert.notEqual(rows[0].id, rows[1].id);
  assert.notEqual(userDir(data, rows[0].id), userDir(data, rows[1].id));
});

test("the password never appears in the server's output", () => {
  assert.ok(!out.includes(PW)); assert.ok(!out.includes("Wrong-Pw-123"));
});

test("usage log: a Rent Manager sign-in is logged as that username, its calls with connection and timing", () => {
  const month = new Date().toISOString().slice(0, 7);
  const lines = readFileSync(path.join(data, "logs", `usage-${month}.jsonl`), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const erin = lines.filter((l) => l.who === "erin");
  assert.ok(erin.length >= 2, "erin's calls are logged");
  assert.ok(erin.every((l) => l.via === "rentmanager" && l.conn && l.app === "Claude" && typeof l.runSecs === "number" && l.rm.calls >= 1), JSON.stringify(erin[0]));
  const audit = readFileSync(path.join(data, "logs", `audit-${month}.jsonl`), "utf8");
  assert.match(audit, /"event":"signin","via":"rentmanager","who":"erin"/);
  assert.ok(!audit.includes(PW) && !lines.some((l) => JSON.stringify(l).includes(PW)), "never a password");
});
