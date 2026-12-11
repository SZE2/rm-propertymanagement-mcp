// Sign-in by emailed code end to end: a fake Rent Manager and a fake mail API (never the real ones: rule 9).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OAuthStore } from "../src/oauth.ts";
import { Sealer } from "../src/seal.ts";
import { CodeBook, parseEmailLogins } from "../src/email_login.ts";
import { resultShape } from "../src/usage.ts";

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = "http://127.0.0.1";
const CB = "https://claude.ai/api/mcp/auth_callback";
const PW = "Sh/ared,Pw=9";   // slashes, commas and = are allowed in the password
const KEY = randomBytes(32).toString("base64");
const ADMIN = "a".repeat(40);
const data = mkdtempSync(path.join(tmpdir(), "rmemail-"));
const rmSeen: { method: string; path: string; body: string }[] = [];
const mails: { to: string[]; subject: string; text: string }[] = [];
let rmPw = PW;
let srv: ChildProcess, url = "", fake: http.Server, mailApi: http.Server;

const portOf = (s: http.Server) => (s.address() as { port: number }).port;
const baseEnv = () => ({ PATH: process.env.PATH!, PORT: "0", RM_COMPANY: "examplecompany", RM_BASE_URL: `http://127.0.0.1:${portOf(fake)}`,
  RM_WEB_DATA: data, RM_WEB_STATE: path.join(data, "state"), RM_WEB_PUBLIC_URL: ORIGIN, RM_WEB_KEY: KEY, RM_WEB_METHODS: path.join(WEB, "test/fixtures/methods"),
  RM_WEB_ADMIN_TOKEN: ADMIN, RM_WEB_TRUST_PROXY: "1", RESEND_API_KEY: "test-key", MAIL_FROM: "Sign-in <login@example.com>", RM_WEB_MAIL_URL: `http://127.0.0.1:${portOf(mailApi)}/emails`,
  RM_SHARED_TEAM: `examplecompany/shared-user/${PW}` });

async function start(extra: Record<string, string>): Promise<{ proc: ChildProcess; url: string; out: () => string }> {
  let out = "";
  const proc = spawn(process.execPath, ["src/main.ts"], { cwd: WEB, stdio: ["ignore", "pipe", "pipe"], env: { ...baseEnv(), ...extra } });
  proc.stdout!.on("data", (d) => (out += d)); proc.stderr!.on("data", (d) => (out += d));
  const u: string = await new Promise((resolve, reject) => {
    const t = setInterval(() => { const m = out.match(/listening on (\S+)/); if (m) { clearInterval(t); resolve(m[1]); } }, 20);
    proc.on("exit", () => { clearInterval(t); reject(new Error(out)); });
  });
  return { proc, url: u, out: () => out };
}

before(async () => {
  fake = http.createServer((req, res) => {
    let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
      const p = req.url!.split("?")[0];
      rmSeen.push({ method: req.method!, path: p, body });
      const j = (s: number, b: unknown) => res.writeHead(s, { "content-type": "application/json" }).end(JSON.stringify(b));
      if (req.method === "POST" && p === "/Authentication/AuthorizeUser") {
        const b = JSON.parse(body);
        return b.UserName === "shared-user" && b.Password === rmPw ? j(200, `rm-token-${randomBytes(4).toString("hex")}`) : j(401, { Message: "Invalid" });
      }
      return j(200, []);
    });
  });
  mailApi = http.createServer((req, res) => {
    let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
      assert.equal(req.headers.authorization, "Bearer test-key");
      mails.push(JSON.parse(body));
      res.writeHead(200, { "content-type": "application/json" }).end('{"id":"m1"}');
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => mailApi.listen(0, "127.0.0.1", r));
  const s = await start({ RM_SHARED_TEAM_EMAILS: "Ann@Example.com, bea@example.com" });
  srv = s.proc; url = s.url;
});
after(() => { srv?.kill(); fake?.close(); mailApi?.close(); });

async function startAuth(base = url) {
  const reg = await (await fetch(base + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [CB], client_name: "ChatGPT" }) })).json();
  const v = randomBytes(32).toString("base64url"), c = createHash("sha256").update(v).digest("base64url");
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: CB, response_type: "code", state: "st-1", code_challenge: c, code_challenge_method: "S256", resource: `${ORIGIN}/mcp` });
  const page = await fetch(`${base}/oauth/authorize?${q}`);
  const html = await page.text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1];
  const cookie = /rm_csrf=([^;]+)/.exec(page.headers.get("set-cookie") ?? "")![1];
  return { base, clientId: reg.client_id as string, v, q, csrf, cookie, html };
}
const post = (a: Awaited<ReturnType<typeof startAuth>>, fields: Record<string, string>, ip = "10.0.0.1") =>
  fetch(a.base + "/oauth/authorize", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, cookie: `rm_csrf=${a.cookie}`, "x-forwarded-for": ip },
    body: new URLSearchParams({ ...Object.fromEntries(a.q), csrf: a.csrf, ...fields }).toString() });
const strip = (html: string) => html.replace(/value="[A-Za-z0-9_-]{30,}"/g, "").replace(/[a-z]+@example\.com/g, "EMAIL");
const codeIn = (m: { text: string }) => /\b(\d{6})\b/.exec(m.text)![1];
// the mail is sent after the page answers (so timing tells nothing): wait for it
async function nextMail() {
  for (let i = 0; i < 100 && !mails.length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(mails.length, 1, "one mail");
  return mails[0];
}

async function signIn(email: string) {
  const a = await startAuth();
  mails.length = 0;
  await post(a, { step: "email", email });
  const r = await post(a, { step: "code", email, code: codeIn(await nextMail()) });
  assert.equal(r.status, 303);
  const loc = new URL(r.headers.get("location")!);
  const tok = await (await fetch(a.base + "/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", client_id: a.clientId, code: loc.searchParams.get("code")!, redirect_uri: CB, code_verifier: a.v }) })).json();
  assert.ok(tok.access_token);
  return tok.access_token as string;
}
const mcp = (base: string, token: string, body: unknown = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "locations", arguments: {} } }) => fetch(base + "/mcp", { method: "POST",
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream", "user-agent": "test-app/1.0" },
  body: JSON.stringify(body) });
const adminLog = async (q: string) => (await (await fetch(`${url}/admin/logs?${q}`, { headers: { authorization: `Bearer ${ADMIN}` } })).text())
  .split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>);

test("config: several saved logins, each with its own email list; the password may hold / , =; mistakes stop the start without naming an email or password", () => {
  const env = { RESEND_API_KEY: "k", MAIL_FROM: "f", RM_SHARED_READONLY: "Co-1/viewer/p/w,=x", RM_SHARED_READWRITE: "co-1/editor/pw2" };
  const m = parseEmailLogins({ ...env, RM_SHARED_READONLY_EMAILS: " A@Example.com , b@example.com,", RM_SHARED_READWRITE_EMAILS: "c@example.com" })!;
  assert.deepEqual(m.get("a@example.com"), { name: "READONLY", company: "co-1", username: "viewer", password: "p/w,=x" });
  assert.equal(m.get("b@example.com")?.name, "READONLY"); assert.equal(m.get("c@example.com")?.username, "editor");
  assert.equal(m.size, 3);
  assert.equal(parseEmailLogins(env), undefined, "no list = the route is off");
  assert.equal(parseEmailLogins({ ...env, RM_SHARED_READONLY_EMAILS: " " }), undefined, "an empty list = off");
  assert.throws(() => parseEmailLogins({ ...env, RM_SHARED_OTHER_EMAILS: "secret@example.com" }), (e: Error) => /RM_SHARED_OTHER must/.test(e.message) && !e.message.includes("secret"));
  assert.throws(() => parseEmailLogins({ ...env, RM_SHARED_READONLY_EMAILS: "not-an-email" }), /entry 1 is not an email/);
  assert.throws(() => parseEmailLogins({ ...env, RM_SHARED_READONLY_EMAILS: "a@example.com", RM_SHARED_READWRITE_EMAILS: "A@example.com" }), (e: Error) => /one login per email/.test(e.message) && !e.message.includes("a@"));
  assert.throws(() => parseEmailLogins({ RM_SHARED_READONLY: "c/u/p", RM_SHARED_READONLY_EMAILS: "a@example.com" }), /RESEND_API_KEY/);
  assert.throws(() => parseEmailLogins({ ...env, RM_SHARED_READONLY: "c/u", RM_SHARED_READONLY_EMAILS: "a@example.com" }), /company\/username\/password/);
});

test("codes: single use, 10 minutes, burned after 5 wrong tries", () => {
  const b = new CodeBook();
  const c = b.issue("a@example.com");
  assert.ok(/^\d{6}$/.test(c));
  assert.equal(b.check("b@example.com", c), false, "bound to the address");
  assert.equal(b.check("a@example.com", c), true);
  assert.equal(b.check("a@example.com", c), false, "single use");
  const d = b.issue("a@example.com");
  for (let i = 0; i < 5; i++) assert.equal(b.check("a@example.com", d === "000000" ? "000001" : "000000"), false);
  assert.equal(b.check("a@example.com", d), false, "5 wrong tries burn it");
  const old = new CodeBook(-1), e = old.issue("a@example.com");
  assert.equal(old.check("a@example.com", e), false, "expired");
});

test("the page offers both routes; a listed and an unlisted address get the same answer, only the listed one gets mail", async () => {
  const a = await startAuth();
  assert.match(a.html, /name="step" value="email"/); assert.match(a.html, /type="password"/, "the Rent Manager route stays");
  mails.length = 0; rmSeen.length = 0;
  const listed = await post(a, { step: "email", email: "ANN@example.com " }), unlisted = await post(a, { step: "email", email: "zed@example.com" });
  assert.equal(listed.status, unlisted.status);
  assert.equal(strip(await listed.text()), strip(await unlisted.text()));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(mails.length, 1); assert.deepEqual(mails[0].to, ["ann@example.com"], "sent to the listed address");
  assert.equal(rmSeen.length, 0, "Rent Manager is not asked before a code is checked");
});

test("wrong code: the code page again; right code: connected as the shared login, tagged with the email", async () => {
  const a = await startAuth();
  mails.length = 0;
  await post(a, { step: "email", email: "ann@example.com" });
  const code = codeIn(await nextMail());
  const bad = await post(a, { step: "code", email: "ann@example.com", code: code === "123456" ? "654321" : "123456" });
  assert.equal(bad.status, 401); assert.match(await bad.text(), /wrong or has expired/);
  const other = await post(a, { step: "code", email: "bea@example.com", code });
  assert.equal(other.status, 401, "a code works only for its own address");
  rmSeen.length = 0;
  const ok = await post(a, { step: "code", email: "ann@example.com", code });
  assert.equal(ok.status, 303);
  assert.deepEqual(rmSeen.map((s) => [s.method, s.path, JSON.parse(s.body).UserName]), [["POST", "/Authentication/AuthorizeUser", "shared-user"]]);
  assert.equal((await post(a, { step: "code", email: "ann@example.com", code })).status, 401, "single use");
  const token = await signIn("bea@example.com");
  assert.equal((await mcp(url, token)).status, 200);
  // two people on one shared login are two users; the database never holds the shared password
  const store = new OAuthStore(path.join(data, "state", "oauth.db"));
  const rows = store.db.prepare("SELECT id, username, rm_user_id, cred FROM users WHERE rm_user_id LIKE 'email:%' ORDER BY username").all() as { id: string; username: string; rm_user_id: string; cred: Uint8Array }[];
  assert.deepEqual(rows.map((r) => [r.username, r.rm_user_id]), [["ann@example.com", "email:ann@example.com|TEAM"], ["bea@example.com", "email:bea@example.com|TEAM"]]);
  assert.deepEqual(new Sealer(KEY).open(rows[0].id, rows[0].cred), { username: "shared:TEAM", password: "" });
  assert.ok(!readFileSync(path.join(data, "state", "oauth.db")).includes(Buffer.from(PW)), "shared password not in the database file");
  const admin = await (await fetch(url + "/admin/users", { headers: { authorization: `Bearer ${ADMIN}` } })).json() as { who: string; signIn: string; sharedLogin: string; app: string }[];
  assert.ok(admin.some((r) => r.who === "bea@example.com" && r.signIn === "email" && r.sharedLogin === "TEAM" && r.app === "ChatGPT"), JSON.stringify(admin));
  assert.equal((await fetch(url + "/admin/users")).status, 404, "no token, no page");
});

test("usage log: who, connection, app, tool, purpose (masked, never given to the engine), outcome and Rent Manager calls", async () => {
  const token = await signIn("bea@example.com");
  const list = await (await mcp(url, token, { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })).text();
  assert.match(list, /"purpose"/, "every tool offers the optional purpose");
  const r = await mcp(url, token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "count", arguments: { resource: "Properties", purpose: "how many buildings, ask zed@example.com" } } });
  assert.equal(r.status, 200); assert.doesNotMatch(await r.text(), /Unknown argument/, "the engine never sees purpose");
  const line = (await adminLog("kind=usage&who=BEA@example.com")).filter((l) => l.tool === "count").pop()!;
  assert.ok(line, "logged, found by email");
  assert.equal(line.via, "email"); assert.equal(line.login, "TEAM"); assert.equal(line.app, "ChatGPT"); assert.ok(line.conn, "connection id");
  assert.equal(line.client.userAgent, "test-app/1.0"); assert.match(line.v, /^\d+\.\d+\.\d+/);
  assert.equal(line.purpose, "how many buildings, ask [masked]"); assert.deepEqual(line.args, { resource: "Properties" });
  assert.equal(line.outcome, "ok"); assert.ok(line.rm.calls >= 1, JSON.stringify(line.rm)); assert.equal(typeof line.secs, "number");
  assert.ok(typeof line.runSecs === "number" && line.runSecs <= line.secs, "engine time measured inside the queue");
  assert.ok(!JSON.stringify(line).includes(PW));
  const all = await adminLog("kind=usage");
  assert.ok(all.every((l) => l.who !== "bea@example.com" || l.conn), "every line names its connection");
  // the sign-in log: codes asked (listed or not), wrong codes, sign-ins; never a code or a password
  const au = await adminLog("kind=audit");
  assert.ok(au.some((l) => l.event === "code_requested" && l.who === "zed@example.com" && l.listed === false && l.sent === false));
  assert.ok(au.some((l) => l.event === "code_requested" && l.who === "bea@example.com" && l.listed === true));
  assert.ok(au.some((l) => l.event === "code_wrong" && l.who === "ann@example.com"));
  assert.ok(au.some((l) => l.event === "signin" && l.via === "email" && l.who === "bea@example.com" && l.login === "TEAM" && l.app === "ChatGPT"));
  assert.ok(!JSON.stringify(au).includes(PW));
  assert.equal((await fetch(`${url}/admin/logs?kind=usage`)).status, 404, "no token, no page");
  assert.equal((await fetch(`${url}/admin/logs?month=2026-13`, { headers: { authorization: `Bearer ${ADMIN}` } })).status, 400);
});

test("answer shape: outcome, rows shown of total, capped, feedback id, error text", () => {
  const t = "MORE: 50 of 812 rows shown; the rest...\nScope: x";
  assert.deepEqual(resultShape(t, false), { outcome: "ok", chars: t.length, shown: 50, total: 812 });
  assert.equal(resultShape("(no rows)", false).outcome, "empty");
  assert.equal(resultShape("No property matches 'x'.", false).outcome, "empty");
  assert.equal(resultShape("NOT RUN: Unknown argument", false).outcome, "not_run");
  assert.deepEqual(resultShape("ERROR: boom", true), { outcome: "error", chars: 11, error: "ERROR: boom" });
  assert.equal(resultShape("CAPPED at 100\nrows", false).capped, true);
  assert.equal(resultShape("Thank you. Recorded as feedback #7; the maintainer reviews it.", false).feedbackId, 7);
});

test("removing an email (or moving it to another login) and redeploying ends its connections", async () => {
  const token = await signIn("ann@example.com");
  srv.kill(); await new Promise((r) => srv.once("exit", r));
  const s = await start({ RM_SHARED_TEAM_EMAILS: "bea@example.com" });
  srv = s.proc; url = s.url;
  assert.equal((await mcp(url, token)).status, 401, "ann was removed");
  const a = await startAuth(); mails.length = 0;
  await post(a, { step: "email", email: "ann@example.com" }, "10.0.0.3");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(mails.length, 0, "no code for a removed address");
});

test("after a restart the session is renewed with the shared login from the variables; a refused one says so, once", async () => {
  const token = await signIn("bea@example.com");
  const restart = async () => { srv.kill(); await new Promise((r) => srv.once("exit", r)); const n = await start({ RM_SHARED_TEAM_EMAILS: "bea@example.com" }); srv = n.proc; url = n.url; };
  await restart();
  rmSeen.length = 0;
  assert.equal((await mcp(url, token)).status, 200);
  assert.deepEqual(rmSeen.filter((s) => s.method === "POST").map((s) => JSON.parse(s.body).UserName), ["shared-user"], "renewed once, as the shared login");
  rmPw = "rotated";   // the password changed in Rent Manager but not yet in the variables
  try {
    await restart();
    rmSeen.length = 0;
    for (let i = 0; i < 2; i++) {
      const t = await (await mcp(url, token)).text();
      assert.match(t, /refused the shared login/); assert.doesNotMatch(t, /relogin/, "no Rent Manager password page for an email user");
    }
    assert.equal(rmSeen.filter((s) => s.method === "POST").length, 1, "latched: one failed login, no lockout");
  } finally { rmPw = PW; }
  await restart();   // fixed and redeployed: the same connection works again, no new sign-in
  assert.equal((await mcp(url, token)).status, 200);
});

test("a refused shared login: one failed Rent Manager login, then a plain message without asking Rent Manager again", async () => {
  rmPw = "rotated";
  try {
    const tryIt = async () => { const a = await startAuth(); mails.length = 0; await post(a, { step: "email", email: "bea@example.com" }, "10.0.0.2");
      return post(a, { step: "code", email: "bea@example.com", code: codeIn(await nextMail()) }, "10.0.0.2"); };
    rmSeen.length = 0;
    const r1 = await tryIt();
    assert.equal(r1.status, 503); assert.match(await r1.text(), /Ask the administrator/);
    const r2 = await tryIt();
    assert.equal(r2.status, 503);
    assert.equal(rmSeen.filter((s) => s.method === "POST").length, 1, "latched: no lockout from repeated tries");
  } finally { rmPw = PW; }
});

test("a bad setup stops the server at start, without naming the email", async () => {
  await assert.rejects(start({ RM_SHARED_NOPE_EMAILS: "hidden@example.com", PORT: "0" }), (e: Error) => /RM_SHARED_NOPE/.test(e.message) && !e.message.includes("hidden@"));
});
