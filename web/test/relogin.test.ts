// URL-mode re-login (docs/WEB.md "WHERE USERS TYPE THEIR LOGIN" 2): a stored login stops working mid-use.
// 2026-07-28 clients that declare elicitation.url get a single-use, user-bound link; everyone else gets 401 next.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { OAuthStore } from "../src/oauth.ts";

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ORIGIN = "http://127.0.0.1";
const CB = "https://claude.ai/api/mcp/auth_callback";
const data = mkdtempSync(path.join(tmpdir(), "rmrelogin-"));
const pw = new Map<string, string>();                       // username -> current password
const ids = new Map<string, number>([["kim", 11], ["lee", 12], ["max", 13], ["ned", 14], ["oz", 15], ["zed", 99]]);
const tokens = new Map<string, string>();                   // valid token -> username
let n = 0;
let srv: ChildProcess, fake: http.Server, url = "", store: OAuthStore;

before(async () => {
  fake = http.createServer((req, res) => {
    let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
      const p = req.url!.split("?")[0];
      const j = (s: number, b: unknown) => res.writeHead(s, { "content-type": "application/json" }).end(JSON.stringify(b));
      if (p === "/Authentication/AuthorizeUser") {
        const b = JSON.parse(body);
        if ((pw.get(b.UserName) ?? "Pw-1") !== b.Password) return j(401, {});
        const t = `tok-${++n}`; tokens.set(t, b.UserName); return j(200, t);
      }
      const who = tokens.get(req.headers["x-rm12api-apitoken"] as string);
      if (!who) return j(401, {});
      if (p === "/Current/User") return j(200, { UserID: ids.get(who) });
      return j(200, [{ LocationID: 1, Name: "x" }]);
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  srv = spawn(process.execPath, ["src/main.ts"], { cwd: WEB, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH!, PORT: "0",
    RM_COMPANY: "examplecompany", RM_WEB_OPEN_SIGNUP: "1", RM_BASE_URL: `http://127.0.0.1:${(fake.address() as { port: number }).port}`, RM_WEB_DATA: data,
    RM_WEB_STATE: path.join(data, "state"), RM_WEB_PUBLIC_URL: ORIGIN, RM_WEB_KEY: randomBytes(32).toString("base64"), RM_WEB_METHODS: path.join(WEB, "test/fixtures/methods") } });
  url = await new Promise((resolve, reject) => {
    let o = ""; srv.stdout!.on("data", (d) => { o += d; const m = o.match(/listening on (\S+)/); if (m) resolve(m[1]); });
    srv.stderr!.on("data", (d) => (o += d)); srv.on("exit", () => reject(new Error(o)));
  });
  store = new OAuthStore(path.join(data, "state", "oauth.db"));
});
after(() => { srv?.kill(); fake?.close(); });

async function formOf(page: Response) {
  const html = await page.text();
  return { html, csrf: /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "", cookie: /rm_csrf=([^;]+)/.exec(page.headers.get("set-cookie") ?? "")?.[1] ?? "" };
}
async function signIn(username: string): Promise<string> {
  const reg = await (await fetch(url + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [CB] }) })).json();
  const v = randomBytes(32).toString("base64url"), c = createHash("sha256").update(v).digest("base64url");
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: CB, response_type: "code", code_challenge: c, code_challenge_method: "S256" });
  const f = await formOf(await fetch(`${url}/oauth/authorize?${q}`));
  const r = await fetch(url + "/oauth/authorize", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, cookie: `rm_csrf=${f.cookie}` },
    body: new URLSearchParams({ ...Object.fromEntries(q), csrf: f.csrf, company: "examplecompany", username, password: pw.get(username) ?? "Pw-1" }).toString() });
  const code = new URL(r.headers.get("location")!).searchParams.get("code")!;
  return (await (await fetch(url + "/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", client_id: reg.client_id, code, redirect_uri: CB, code_verifier: v }) })).json()).access_token;
}
/** The stored login stops working: password changed in Rent Manager, current session ended. */
function breakLogin(username: string) { pw.set(username, `Pw-new-${username}`); for (const [t, u] of tokens) if (u === username) tokens.delete(t); }
async function relogin(link: string, username: string, password: string) {
  const f = await formOf(await fetch(link.replace(ORIGIN, url)));   // the configured origin has no port; the test server does
  const r = await fetch(url + "/relogin", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, cookie: `rm_csrf=${f.cookie}` },
    body: new URLSearchParams({ t: new URL(link).searchParams.get("t")!, csrf: f.csrf, username, password }).toString() });
  return { status: r.status, html: await r.text() };
}
async function client(at: string, mode: "legacy" | "auto", urlCap: boolean, onUrl?: (u: string) => Promise<"accept" | "decline">) {
  const c = new Client({ name: "t", version: "0" }, { versionNegotiation: { mode }, capabilities: urlCap ? { elicitation: { url: {} } } : {} });
  if (onUrl && urlCap) c.setRequestHandler("elicitation/create", async (req) => ({ action: await onUrl((req.params as { url: string }).url) }));
  await c.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${at}` } } }));
  return c;
}
const textOf = (r: { content?: unknown }) => (r.content as { text?: string }[]).map((x) => x.text ?? "").join("\n");

test("2026-07-28 client with elicitation.url: a re-login link; after signing in again the same call continues", async () => {
  const at = await signIn("kim");
  breakLogin("kim");
  let link = "", page = { status: 0, html: "" };
  const c = await client(at, "auto", true, async (u) => { link = u; page = await relogin(u, "kim", "Pw-new-kim"); return "accept"; });
  const r = await c.callTool({ name: "locations", arguments: {} });
  assert.match(link, /^http:\/\/127\.0\.0\.1\/relogin\?t=/);
  assert.equal(page.status, 200, page.html); assert.match(page.html, /Signed in again/);
  assert.ok(!r.isError, textOf(r));
  assert.equal((await fetch(link.replace(ORIGIN, url))).status, 410, "the link works once");
  await c.close();
});

test("the link is bound to its user: another Rent Manager user restores nothing", async () => {
  const at = await signIn("lee");
  breakLogin("lee");
  let page = { status: 0, html: "" };
  const c = await client(at, "auto", true, async (u) => { page = await relogin(u, "zed", "Pw-1"); return "accept"; });
  const r = await c.callTool({ name: "locations", arguments: {} });
  assert.match(page.html, /different Rent Manager user/);
  assert.equal(r.isError, true); assert.match(textOf(r), /not signed in again yet/, "asked once, not in a loop");
  const id = (store.db.prepare("SELECT id FROM users WHERE username = 'lee'").get() as { id: string }).id;
  assert.equal(store.getUser(id)?.cred, null, "lee's login was not replaced by zed's");
  await c.close();
});

test("declining the link ends the grant (plain message, next request 401)", async () => {
  const at = await signIn("max");
  breakLogin("max");
  const c = await client(at, "auto", true, async () => "decline");
  const r = await c.callTool({ name: "locations", arguments: {} });
  assert.equal(r.isError, true); assert.match(textOf(r), /connect it again/);
  await c.close();
  const again = await fetch(url + "/mcp", { method: "POST", headers: { authorization: `Bearer ${at}`, "content-type": "application/json" }, body: "{}" });
  assert.equal(again.status, 401);
});

for (const [name, mode, cap] of [["2026-07-28 client without elicitation.url", "auto", false], ["legacy client", "legacy", true]] as const) {
  test(`${name}: no link; plain 'sign in again', then 401 so the app runs the sign-in`, async () => {
    const user = mode === "auto" ? "ned" : "oz";
    const at = await signIn(user);
    breakLogin(user);
    let asked = false;
    const c = await client(at, mode, cap, async () => { asked = true; return "accept"; });
    const r = await c.callTool({ name: "locations", arguments: {} });
    assert.equal(asked, false); assert.equal(r.isError, true); assert.match(textOf(r), /connect it again/);
    await c.close();
    assert.equal((await fetch(url + "/mcp", { method: "POST", headers: { authorization: `Bearer ${at}`, "content-type": "application/json" }, body: "{}" })).status, 401);
  });
}
