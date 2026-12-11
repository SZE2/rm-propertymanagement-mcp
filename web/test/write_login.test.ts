// RM_WRITE_LOGIN over the real HTTP app (docs/HOSTING.md "Hosted write beta"): /mcp-write reads and writes as its own saved login,
// /mcp keeps the person's own (read-only) login. A fake Rent Manager and a fake mail API, never the real ones.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startFake, startServer, signIn, WEB, SPEC, ORIGIN, CB } from "./helpers.ts";

const seen: { method: string; path: string; token: string }[] = [];
const logins: string[] = [];          // UserName of every login POST
const valid = new Set<string>();      // tokens the fake accepts
let writerPw = "pw-w", n = 0, values: unknown[] = [];   // values: what the fake keeps after a write (the engine reads it back)
let fake: Awaited<ReturnType<typeof startFake>>, mailApi: http.Server;
const mails: { to: string[]; text: string }[] = [];
const servers: Awaited<ReturnType<typeof startServer>>[] = [];
const METHODS = path.join(SPEC(path.join(WEB, "..")), "methods");
const base = () => ({ RM_WEB_METHODS: METHODS, RESEND_API_KEY: "k", MAIL_FROM: "Sign-in <login@example.com>", RM_WEB_MAIL_URL: `http://127.0.0.1:${(mailApi.address() as { port: number }).port}/emails`,
  RM_SHARED_READER: "examplecompany/reader/pw-r", RM_SHARED_READER_EMAILS: "ann@example.com, bob@example.com" });
const WRITE = { RM_WRITE: "1", RM_WRITE_PROPERTIES: "3", RM_WRITE_EMAILS: "ann@example.com", RM_WRITE_LOGIN: "WRITER", RM_SHARED_WRITER: "examplecompany/writer/pw-w" };
const server = async (extra: Record<string, string>) => { const s = await startServer(fake.url, { ...base(), ...extra }); servers.push(s); return s; };

before(async () => {
  fake = await startFake((req, body, json) => {
    const p = req.url!.split("?")[0], token = String(req.headers["x-rm12api-apitoken"] ?? "");
    if (p === "/Authentication/AuthorizeUser") {
      const b = JSON.parse(body), ok = (b.UserName === "reader" && b.Password === "pw-r") || (b.UserName === "writer" && b.Password === writerPw);
      logins.push(b.UserName);
      if (!ok) return json(401, { Message: "Invalid" });
      const t = `tok-${b.UserName}-${++n}`; valid.add(t); return json(200, t);
    }
    seen.push({ method: req.method!, path: p, token });
    if (!valid.has(token)) return json(401, { Message: "session expired" });
    if (p === "/Current/User") return json(200, { UserID: 7 });
    if (p === "/Tenants/20") return json(200, { Name: "T20", PropertyID: 3 });
    if (p === "/Tenants/UserDefinedFields") return json(200, [{ UserDefinedFieldID: 1, Name: "Pet", FieldType: "Text" }]);
    if (p === "/Prospects/UserDefinedFields") return json(200, []);
    if (p === "/Tenants/20/UserDefinedValues" && req.method === "POST") { values = JSON.parse(body).map((v: object) => ({ UserDefinedValueID: 901, ...v })); return json(200, JSON.parse(body)); }
    if (p === "/Tenants/20/UserDefinedValues") return json(200, values);
    if (p === "/Properties") return json(200, [{ PropertyID: 3, Name: "Test One", ShortName: "T1" }]);
    return json(200, [{ LocationID: 1, Name: "x" }]);
  });
  mailApi = http.createServer((req, res) => { let b = ""; req.on("data", (d) => (b += d)); req.on("end", () => { mails.push(JSON.parse(b)); res.writeHead(200).end("{}"); }); });
  await new Promise<void>((r) => mailApi.listen(0, "127.0.0.1", r));
});
after(() => { for (const s of servers) s.proc.kill(); fake.fake.close(); mailApi.close(); });

/** Full OAuth sign-in by emailed code; returns the access token. */
async function signInEmail(url: string, email: string): Promise<string> {
  const reg = await (await fetch(url + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [CB] }) })).json();
  const v = randomBytes(32).toString("base64url"), q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: CB, response_type: "code",
    code_challenge: createHash("sha256").update(v).digest("base64url"), code_challenge_method: "S256" });
  const page = await fetch(`${url}/oauth/authorize?${q}`);
  const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1], cookie = /rm_csrf=([^;]+)/.exec(page.headers.get("set-cookie")!)![1];
  const post = (f: Record<string, string>) => fetch(url + "/oauth/authorize", { method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, cookie: `rm_csrf=${cookie}` }, body: new URLSearchParams({ ...Object.fromEntries(q), csrf, ...f }).toString() });
  mails.length = 0;
  await post({ step: "email", email });
  for (let i = 0; i < 100 && !mails.length; i++) await new Promise((r) => setTimeout(r, 20));
  const r = await post({ step: "code", email, code: /\b(\d{6})\b/.exec(mails[0].text)![1] });
  const code = new URL(r.headers.get("location")!).searchParams.get("code")!;
  return (await (await fetch(url + "/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", client_id: reg.client_id, code, redirect_uri: CB, code_verifier: v }) })).json()).access_token;
}
async function client(url: string, at: string, door: string) {
  const c = new Client({ name: "t", version: "0" }, { versionNegotiation: { mode: "auto" }, capabilities: { elicitation: { form: {} } } });
  c.setRequestHandler("elicitation/create", async () => ({ action: "accept", content: { confirm: true } }) as never);
  await c.connect(new StreamableHTTPClientTransport(new URL(`${url}${door}`), { requestInit: { headers: { authorization: `Bearer ${at}` } } }));
  return c;
}
const textOf = (r: { content?: unknown }) => (r.content as { text?: string }[]).map((x) => x.text ?? "").join("\n");
const SET = { name: "set_custom_field", arguments: { kind: "tenant", id: 20, field: "Pet", value: "Dog" } };
const RESOLVE = { name: "resolve", arguments: { term: "Test One", kind: "property" } };
const tool = async (url: string, at: string, door: string, call: { name: string; arguments: Record<string, unknown> }) => {
  const c = await client(url, at, door); try { return await c.callTool(call); } finally { await c.close(); } };
const raw = (url: string, at: string, door: string) => fetch(url + door, { method: "POST", headers: { authorization: `Bearer ${at}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
const kinds = () => [...new Set(seen.map((s) => s.token.replace(/-\d+$/, "")))];

test("a person on a read-only login's list: /mcp uses that login, /mcp-write reads AND writes as RM_WRITE_LOGIN; the write log names the person", async () => {
  const s = await server(WRITE), at = await signInEmail(s.url, "ann@example.com");
  seen.length = 0; values = [];
  assert.doesNotMatch(textOf(await tool(s.url, at, "/mcp", RESOLVE)), /error/i);
  assert.deepEqual(kinds(), ["tok-reader"], "/mcp: only the person's own login");
  seen.length = 0;
  assert.match(textOf(await tool(s.url, at, "/mcp-write", RESOLVE)), /Test One/);
  const r = await tool(s.url, at, "/mcp-write", SET);
  assert.match(textOf(r), /^DONE: /, textOf(r));
  assert.ok(seen.some((x) => x.method === "POST") && seen.some((x) => x.method === "GET"));
  assert.deepEqual(kinds(), ["tok-writer"], "/mcp-write: reads and the write as the write login only");
  const dir = path.join(s.data, "write", "u"), [u] = readdirSync(dir);
  assert.equal(JSON.parse(readFileSync(path.join(dir, u, "write_log.jsonl"), "utf8").trim()).who, "ann@example.com");
  seen.length = 0;   // and /mcp still uses the person's login afterwards (resolve is cached now: a call that always asks)
  await tool(s.url, at, "/mcp", { name: "locations", arguments: {} });
  assert.deepEqual(kinds(), ["tok-reader"]);
  // someone on the read list but not on RM_WRITE_EMAILS: refused on /mcp-write, /mcp works
  const bt = await signInEmail(s.url, "bob@example.com"), r403 = await raw(s.url, bt, "/mcp-write");
  assert.equal(r403.status, 403); assert.match((await r403.json()).error.message, /may not make changes/);
  assert.equal((await raw(s.url, bt, "/mcp")).status, 200);
});

test("the write login has no email list: it starts cleanly and is never offered on the sign-in page", async () => {
  const page = async (url: string) => {
    const reg = await (await fetch(url + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [CB] }) })).json();
    return (await fetch(`${url}/oauth/authorize?${new URLSearchParams({ client_id: reg.client_id, redirect_uri: CB, response_type: "code", code_challenge: "a".repeat(43), code_challenge_method: "S256" })}`)).text();
  };
  const s = await server(WRITE), p1 = await page(s.url);
  assert.match(p1, /value="email"/, "the email route is on (the read list)"); assert.doesNotMatch(p1 + s.output(), /WRITER|writer/);
  const only = await startServer(fake.url, { RM_WEB_METHODS: METHODS, ...WRITE }); servers.push(only);   // no email list at all: the email route stays off
  const p2 = await page(only.url);
  assert.match(p2, /type="password"/); assert.doesNotMatch(p2, /value="email"|WRITER/);
});

test("a write-beta setup mistake never stops the server: /mcp works, /mcp-write refuses with a plain message", async () => {
  for (const bad of [{ RM_WRITE_LOGIN: "NOPE" }, { RM_SHARED_WRITER: "examplecompany/writer" }, { RM_WRITE_LOCATION: "main" }] as Record<string, string>[]) {
    const s = await server({ ...WRITE, ...bad }), at = await signInEmail(s.url, "ann@example.com");
    assert.match(s.output(), /write beta: \/mcp-write is closed/, JSON.stringify(bad));
    assert.doesNotMatch(s.output(), /pw-w/);
    const r = await raw(s.url, at, "/mcp-write");
    assert.equal(r.status, 403); assert.match((await r.json()).error.message, /setup has a mistake.*\/mcp instead/);
    assert.doesNotMatch(textOf(await tool(s.url, at, "/mcp", RESOLVE)), /error/i, JSON.stringify(bad));
  }
  // the write login is for another company than the person's: refused, and says why
  const s = await server({ ...WRITE, RM_SHARED_WRITER: "othercompany/writer/pw-w" }), at = await signInEmail(s.url, "ann@example.com");
  const r = await raw(s.url, at, "/mcp-write");
  assert.equal(r.status, 403); assert.match((await r.json()).error.message, /different Rent Manager company/);
});

test("an expired write-login session is renewed once, as the write login; the person's login is not touched", async () => {
  const s = await server(WRITE), at = await signInEmail(s.url, "ann@example.com");
  await tool(s.url, at, "/mcp-write", RESOLVE);
  for (const t of [...valid]) if (t.startsWith("tok-writer")) valid.delete(t);   // Rent Manager ended the write session
  logins.length = 0; seen.length = 0; values = [];
  assert.match(textOf(await tool(s.url, at, "/mcp-write", SET)), /^DONE: /);
  assert.deepEqual(logins, ["writer"]);
  assert.ok(seen.some((x) => x.token.startsWith("tok-writer") && x.method === "POST"));
  for (const t of [...valid]) if (t.startsWith("tok-reader")) valid.delete(t);   // and the mirror: /mcp renews the person's login only
  logins.length = 0;
  assert.notEqual((await tool(s.url, at, "/mcp", { name: "locations", arguments: {} })).isError, true);
  assert.deepEqual(logins, ["reader"]);
});

test("with RM_WRITE_LOGIN a password sign-in may not write, even without RM_WRITE_EMAILS: it must not borrow the write login", async () => {
  const s = await server({ ...WRITE, RM_WRITE_EMAILS: "" }), at = await signIn(s.url, "reader", "pw-r");
  const r = await raw(s.url, at, "/mcp-write");
  assert.equal(r.status, 403); assert.match((await r.json()).error.message, /may not make changes/);
  assert.equal((await raw(s.url, at, "/mcp")).status, 200);
});

test("Rent Manager refuses the write login: a clear error on /mcp-write, one login try only, /mcp unaffected", async () => {
  writerPw = "rotated";
  try {
    const s = await server(WRITE), at = await signInEmail(s.url, "ann@example.com");
    logins.length = 0;
    for (let i = 0; i < 2; i++) {
      const r = await tool(s.url, at, "/mcp-write", RESOLVE);
      assert.equal(r.isError, true); assert.match(textOf(r), /refused the login the administrator set for this write beta/);
    }
    assert.deepEqual(logins, ["writer"], "latched: no lockout");
    assert.match(textOf(await tool(s.url, at, "/mcp", RESOLVE)), /Test One/);
  } finally { writerPw = "pw-w"; }
});

test("/mcp answers exactly as on a server without RM_WRITE", async () => {
  const plain = await server({}), w = await server(WRITE);
  const look = async (url: string) => { const at = await signInEmail(url, "ann@example.com"), c = await client(url, at, "/mcp");
    try { return { v: c.getServerVersion(), i: c.getInstructions(), tools: (await c.listTools()).tools, prompts: (await c.listPrompts()).prompts, r: textOf(await c.callTool(RESOLVE)) }; }
    finally { await c.close(); } };
  assert.deepEqual(await look(w.url), await look(plain.url));
});
