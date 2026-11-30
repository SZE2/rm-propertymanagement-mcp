// Silent re-login with the stored login, against a fake Rent Manager whose tokens we can expire and whose password we can change.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OAuthStore } from "../src/oauth.ts";

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = "http://127.0.0.1";
const CB = "https://claude.ai/api/mcp/auth_callback";
const KEY = randomBytes(32).toString("base64");
const data = mkdtempSync(path.join(tmpdir(), "rmsession-"));
const rm = { password: "Pw-One-1", valid: new Set<string>(), n: 0, logins: 0, loginStatus: 200 };
let srv: ChildProcess, fake: http.Server, url = "", store: OAuthStore;

before(async () => {
  fake = http.createServer((req, res) => {
    let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
      const p = req.url!.split("?")[0];
      const j = (s: number, b: unknown) => res.writeHead(s, { "content-type": "application/json" }).end(JSON.stringify(b));
      if (p === "/Authentication/AuthorizeUser") {
        rm.logins++;
        if (rm.loginStatus !== 200) return j(rm.loginStatus, {});
        if (JSON.parse(body).Password !== rm.password) return j(401, {});
        const t = `tok-${++rm.n}`; rm.valid.add(t); return j(200, t);
      }
      if (!rm.valid.has(req.headers["x-rm12api-apitoken"] as string)) return j(401, {});
      if (p === "/Current/User") return j(200, { UserID: 5 });
      return j(200, [{ LocationID: 1, Name: "x" }]);
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  srv = spawn(process.execPath, ["src/main.ts"], { cwd: WEB, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH!, PORT: "0",
    RM_COMPANY: "examplecompany", RM_WEB_OPEN_SIGNUP: "1", RM_BASE_URL: `http://127.0.0.1:${(fake.address() as { port: number }).port}`, RM_WEB_DATA: data,
    RM_WEB_STATE: path.join(data, "state"), RM_WEB_PUBLIC_URL: ORIGIN, RM_WEB_KEY: KEY, RM_WEB_METHODS: path.join(WEB, "test/fixtures/methods") } });
  url = await new Promise((resolve, reject) => {
    let o = ""; srv.stdout!.on("data", (d) => { o += d; const m = o.match(/listening on (\S+)/); if (m) resolve(m[1]); });
    srv.stderr!.on("data", (d) => (o += d)); srv.on("exit", () => reject(new Error(o)));
  });
  store = new OAuthStore(path.join(data, "state", "oauth.db"));
});
after(() => { srv?.kill(); fake?.close(); });

/** Full sign-in through the page; returns an access token. */
async function signIn(username: string): Promise<string> {
  const reg = await (await fetch(url + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [CB] }) })).json();
  const v = randomBytes(32).toString("base64url"), c = createHash("sha256").update(v).digest("base64url");
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: CB, response_type: "code", code_challenge: c, code_challenge_method: "S256" });
  const page = await fetch(`${url}/oauth/authorize?${q}`);
  const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1];
  const cookie = /rm_csrf=([^;]+)/.exec(page.headers.get("set-cookie")!)![1];
  const r = await fetch(url + "/oauth/authorize", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, cookie: `rm_csrf=${cookie}` },
    body: new URLSearchParams({ ...Object.fromEntries(q), csrf, company: "examplecompany", username, password: rm.password }).toString() });
  const code = new URL(r.headers.get("location")!).searchParams.get("code")!;
  const t = await (await fetch(url + "/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", client_id: reg.client_id, code, redirect_uri: CB, code_verifier: v }) })).json();
  return t.access_token;
}
async function call(token: string) {
  const r = await fetch(url + "/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "locations", arguments: {} } }) });
  if (r.status !== 200) return { status: r.status, isError: true, text: "" };
  const t = await r.text(); const m = t.match(/^data: (.*)$/m); const j = JSON.parse(m ? m[1] : t);
  return { status: 200, isError: !!j.result?.isError, text: j.result?.content?.map((c: { text: string }) => c.text).join("\n") ?? "" };
}

test("a lapsed Rent Manager session is renewed silently: one extra login, the call answers", async () => {
  const at = await signIn("gina");
  assert.equal((await call(at)).isError, false);
  rm.valid.clear();                          // Rent Manager ended the session
  const before = rm.logins;
  const r = await call(at);
  assert.equal(r.isError, false, r.text);
  assert.equal(rm.logins - before, 1, "exactly one re-login");
});

test("changed password: plain 'sign in again', stored login deleted, the grant ends (next request 401)", async () => {
  const at = await signIn("hank");
  const id = (store.db.prepare("SELECT id FROM users WHERE username = 'hank'").get() as { id: string }).id;
  rm.password = "Pw-Two-2"; rm.valid.clear();
  const r = await call(at);
  assert.equal(r.isError, true); assert.match(r.text, /connect it again to sign in/);
  assert.equal(store.getUser(id)?.cred, null);
  assert.equal((await call(at)).status, 401);
  rm.password = "Pw-One-1";
});

test("Rent Manager unreachable during renewal: a plain 'try again', the stored login is kept", async () => {
  const at = await signIn("ivy");
  const id = (store.db.prepare("SELECT id FROM users WHERE username = 'ivy'").get() as { id: string }).id;
  rm.valid.clear(); rm.loginStatus = 503;
  const r = await call(at);
  assert.equal(r.isError, true); assert.match(r.text, /could not be reached/);
  assert.ok(store.getUser(id)?.cred, "kept");
  rm.loginStatus = 200;
  assert.equal((await call(at)).isError, false, "works again once Rent Manager is back");
});

test("a stored login that cannot be opened (key changed or damaged) means sign in again, not a crash", async () => {
  const at = await signIn("jay");
  const id = (store.db.prepare("SELECT id FROM users WHERE username = 'jay'").get() as { id: string }).id;
  store.setCred(id, new Uint8Array([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 9]));
  rm.valid.clear();
  const r = await call(at);
  assert.equal(r.isError, true); assert.match(r.text, /connect it again/);
  assert.equal((await call(at)).status, 401);
});
