// OAuth server end to end: the real server process + the same SQLite file opened here. Codes are minted only through the
// store (in production only the Rent Manager sign-in handler does that); no HTTP route can mint one.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OAuthStore, redirectUriAllowed } from "../src/oauth.ts";

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = "http://127.0.0.1";
const RESOURCE = `${ORIGIN}/mcp`;
const CB = "https://claude.ai/api/mcp/auth_callback";
const data = mkdtempSync(path.join(tmpdir(), "rmoauth-"));
let srv: ChildProcess, url = "", store: OAuthStore, fake: http.Server;

before(async () => {
  fake = http.createServer((_q, s) => s.writeHead(200, { "content-type": "application/json" }).end("[]"));
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  srv = spawn(process.execPath, ["src/main.ts"], { cwd: WEB, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH!, PORT: "0",
    RM_COMPANY: "examplecompany", RM_WEB_OPEN_SIGNUP: "1", RM_BASE_URL: `http://127.0.0.1:${(fake.address() as { port: number }).port}`, RM_WEB_DATA: data,
    RM_WEB_STATE: path.join(data, "state"), RM_WEB_PUBLIC_URL: ORIGIN, RM_WEB_KEY: Buffer.alloc(32, 7).toString("base64"), RM_WEB_METHODS: path.join(WEB, "test/fixtures/methods") } });
  url = await new Promise((resolve, reject) => {
    let o = ""; srv.stdout!.on("data", (d) => { o += d; const m = o.match(/listening on (\S+)/); if (m) resolve(m[1]); });
    srv.stderr!.on("data", (d) => (o += d)); srv.on("exit", () => reject(new Error(o)));
  });
  store = new OAuthStore(path.join(data, "state", "oauth.db"));
});
after(() => { srv?.kill(); fake?.close(); });

const post = (p: string, body: Record<string, string>, type = "form") => fetch(url + p, { method: "POST",
  headers: { "content-type": type === "json" ? "application/json" : "application/x-www-form-urlencoded" },
  body: type === "json" ? JSON.stringify(body) : new URLSearchParams(body).toString() });
const pkce = () => { const v = randomBytes(32).toString("base64url"); return { v, c: createHash("sha256").update(v).digest("base64url") }; };
async function register(redirect = CB) {
  const r = await fetch(url + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirect], client_name: "Test" }) });
  assert.equal(r.status, 201); return (await r.json()).client_id as string;
}
async function grant(clientId: string, userId = store.upsertUser({ company: "examplecompany", rmUserId: "7", location: "1", username: "u" })) {
  const { v, c } = pkce();
  const code = store.createCode({ clientId, redirectUri: CB, challenge: c, resource: RESOURCE, userId });
  const r = await post("/oauth/token", { grant_type: "authorization_code", client_id: clientId, code, redirect_uri: CB, code_verifier: v, resource: RESOURCE });
  return { status: r.status, body: await r.json(), code, v, userId };
}
const listTools = (token: string) => fetch(url + "/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });

test("metadata: resource + authorization server, iss parameter supported, both well-known paths", async () => {
  for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    const m = await (await fetch(url + p)).json();
    assert.equal(m.resource, RESOURCE); assert.deepEqual(m.authorization_servers, [ORIGIN]);
  }
  const a = await (await fetch(url + "/.well-known/oauth-authorization-server")).json();
  assert.equal(a.issuer, ORIGIN); assert.equal(a.authorization_response_iss_parameter_supported, true);
  assert.deepEqual(a.code_challenge_methods_supported, ["S256"]);
});

test("registration: redirect allowlist", async () => {
  for (const ok of [CB, "https://claude.com/api/mcp/auth_callback", "https://chatgpt.com/connector_platform_oauth_redirect", "https://chatgpt.com/connector/oauth/abc_123", "http://localhost:3333/cb", "http://127.0.0.1:9/x"])
    assert.ok(redirectUriAllowed(ok), ok);
  for (const bad of ["https://evil.example/cb", "http://claude.ai/api/mcp/auth_callback", "https://claude.ai.evil.example/api/mcp/auth_callback", "http://localhost.evil.example/cb", "http://u:p@localhost/cb", "javascript:alert(1)"])
    assert.ok(!redirectUriAllowed(bad), bad);
  const r = await post("/oauth/register", { redirect_uris: "x" } as never, "json");
  assert.equal(r.status, 400);
});

test("code flow: PKCE, one use only, wrong verifier burns the code; the token opens /mcp", async () => {
  const cid = await register();
  const g = await grant(cid);
  assert.equal(g.status, 200); assert.equal(g.body.token_type, "Bearer"); assert.ok(g.body.refresh_token);
  assert.equal((await listTools(g.body.access_token)).status, 200);
  const replay = await post("/oauth/token", { grant_type: "authorization_code", client_id: cid, code: g.code, redirect_uri: CB, code_verifier: g.v });
  assert.equal(replay.status, 400);
  const { c } = pkce();
  const code = store.createCode({ clientId: cid, redirectUri: CB, challenge: c, resource: RESOURCE, userId: g.userId });
  const wrong = await post("/oauth/token", { grant_type: "authorization_code", client_id: cid, code, redirect_uri: CB, code_verifier: randomBytes(32).toString("base64url") });
  assert.equal(wrong.status, 400);
  assert.equal((await post("/oauth/token", { grant_type: "authorization_code", client_id: cid, code, redirect_uri: CB, code_verifier: "x".repeat(43) })).status, 400, "burned");
});

test("no or bad token: 401 + resource_metadata before the SDK", async () => {
  const r = await listTools("not-a-token");
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate") ?? "", /resource_metadata="http:\/\/127\.0\.0\.1\/\.well-known\/oauth-protected-resource"/);
});

test("refresh rotates; reusing an old refresh token ends the family and clears the stored login", async () => {
  const cid = await register();
  const userId = store.upsertUser({ company: "examplecompany", rmUserId: "8", location: "1", username: "v" });
  store.setCred(userId, new Uint8Array([1, 2, 3]));
  const g = await grant(cid, userId);
  const r1 = await (await post("/oauth/token", { grant_type: "refresh_token", client_id: cid, refresh_token: g.body.refresh_token })).json();
  assert.ok(r1.access_token && r1.refresh_token !== g.body.refresh_token);
  assert.equal((await listTools(g.body.access_token)).status, 401, "rotated access token is dead");
  assert.equal((await listTools(r1.access_token)).status, 200);
  const reuse = await post("/oauth/token", { grant_type: "refresh_token", client_id: cid, refresh_token: g.body.refresh_token });
  assert.equal(reuse.status, 400);
  assert.equal((await listTools(r1.access_token)).status, 401, "whole family revoked");
  assert.equal(store.getUser(userId)?.cred, null, "stored login deleted when the last grant ended");
});

test("revoke ends the family", async () => {
  const cid = await register();
  const g = await grant(cid);
  assert.equal((await post("/oauth/revoke", { token: g.body.refresh_token, client_id: cid })).status, 200);
  assert.equal((await listTools(g.body.access_token)).status, 401);
});

test("download links need a live sign-in: a revoked or never-connected user has none", async () => {
  const cid = await register();
  const userId = store.upsertUser({ company: "examplecompany", rmUserId: "41", location: "1", username: "dl" });
  assert.equal(store.hasLiveGrant(userId), false, "signed in but never connected");
  const g = await grant(cid, userId);
  assert.equal(store.hasLiveGrant(userId), true);
  await post("/oauth/revoke", { token: g.body.refresh_token, client_id: cid });
  assert.equal(store.hasLiveGrant(userId), false, "disconnecting ends every link at once");
});

test("authorize: unknown client = page (no redirect); bad PKCE = redirect with error and iss; no code without a login", async () => {
  const cid = await register();
  const q = (o: Record<string, string>) => `${url}/oauth/authorize?${new URLSearchParams(o)}`;
  const r1 = await fetch(q({ client_id: "oc_nope", redirect_uri: CB, response_type: "code" }), { redirect: "manual" });
  assert.equal(r1.status, 400); assert.equal(r1.headers.get("location"), null);
  const r2 = await fetch(q({ client_id: cid, redirect_uri: CB, response_type: "code", state: "s1" }), { redirect: "manual" });
  assert.equal(r2.status, 303);
  const loc = new URL(r2.headers.get("location")!);
  assert.equal(loc.searchParams.get("error"), "invalid_request"); assert.equal(loc.searchParams.get("iss"), ORIGIN); assert.equal(loc.searchParams.get("state"), "s1");
  const { c } = pkce();
  const r3 = await fetch(q({ client_id: cid, redirect_uri: CB, response_type: "code", code_challenge: c, code_challenge_method: "S256" }), { redirect: "manual" });
  assert.equal(r3.status, 200); assert.equal(r3.headers.get("location"), null, "the sign-in form, not a code");
  assert.equal((await fetch(url + "/oauth/authorize", { method: "POST", redirect: "manual" })).status, 403, "POST without same-origin/CSRF");
});

test("only hashes stored; the database file is private", () => {
  const rows = store.db.prepare("SELECT access_hash, refresh_hash FROM tokens").all() as { access_hash: string }[];
  assert.ok(rows.length > 0 && rows.every((r) => /^[0-9a-f]{64}$/.test(r.access_hash)));
  assert.equal(statSync(path.join(data, "state", "oauth.db")).mode & 0o077, 0);
});

test("sweep: an abandoned sign-in (code never exchanged) loses its stored login; a pending one keeps it", () => {
  const st = new OAuthStore(":memory:");
  const gone: string[] = []; st.onUserGone = (ids) => gone.push(...ids);
  const cid = (st.registerClient({ redirect_uris: [CB] }) as unknown as { body: { client_id: string } }).body.client_id;
  const old = st.upsertUser({ company: "c", rmUserId: "1", location: "", username: "a" });
  const fresh = st.upsertUser({ company: "c", rmUserId: "2", location: "", username: "b" });
  for (const u of [old, fresh]) st.setCred(u, new Uint8Array([1]));
  st.createCode({ clientId: cid, redirectUri: CB, challenge: "x".repeat(43), resource: RESOURCE, userId: old });
  st.createCode({ clientId: cid, redirectUri: CB, challenge: "x".repeat(43), resource: RESOURCE, userId: fresh });
  st.db.prepare("UPDATE codes SET expires_at = 0 WHERE user_id = ?").run(old);
  st.sweep();
  assert.deepEqual(gone, [old]);
  assert.equal(st.getUser(old)?.cred, null);
  assert.ok(st.getUser(fresh)?.cred);
});
