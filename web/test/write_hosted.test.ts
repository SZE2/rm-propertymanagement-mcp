// Hosted write beta over the real HTTP app (docs/HOSTING.md "Hosted write beta"): a fake Rent Manager, never the real one.
// Two doors: /mcp is always exactly the read-only server; /mcp-write exists only with RM_WRITE=1, only for users who may write.
// Writes only after a form a person answered, and only for clients that can show the form.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startFake, startServer, signIn, WEB, SPEC, ORIGIN, CB } from "./helpers.ts";

const posts: { path: string; body: unknown }[] = [];
const propGets: (string | undefined)[] = [];   // the location header of each GET /Properties
const values = new Map<number, { UserDefinedValueID: number; UserDefinedFieldID: number; Value: string }>();
let fake: Awaited<ReturnType<typeof startFake>>;
const METHODS = path.join(SPEC(path.join(WEB, "..")), "methods");
const servers: Awaited<ReturnType<typeof startServer>>[] = [];
const server = async (extra: Record<string, string>) => { const s = await startServer(fake.url, { RM_WEB_METHODS: METHODS, ...extra }); servers.push(s); return s; };

before(async () => {
  fake = await startFake((req, body, json) => {
    const p = req.url!.split("?")[0];
    if (p === "/Authentication/AuthorizeUser") return json(200, "tok-1");
    if (p === "/Current/User") return json(200, { UserID: 7 });
    if (p === "/Tenants/20") return json(200, { Name: "T20", PropertyID: 3 });
    if (p === "/Tenants/UserDefinedFields") return json(200, [{ UserDefinedFieldID: 1, Name: "Pet", FieldType: "Text" }]);
    if (p === "/Prospects/UserDefinedFields") return json(200, []);
    if (p === "/Tenants/20/UserDefinedValues" && req.method === "POST") {
      posts.push({ path: p, body: JSON.parse(body) });
      for (const v of JSON.parse(body)) values.set(v.UserDefinedFieldID, { UserDefinedValueID: 901, ...v });
      return json(200, JSON.parse(body));
    }
    if (p === "/Tenants/20/UserDefinedValues") return json(200, [...values.values()]);
    if (p === "/Properties") { propGets.push(req.headers["x-rm12api-locationid"] as string | undefined); return json(200, [{ PropertyID: 3, Name: "Test One", ShortName: "T1" }]); }
    return json(200, [{ LocationID: 1, Name: "x" }]);
  });
});
after(() => { for (const s of servers) s.proc.kill(); fake.fake.close(); });

async function client(url: string, at: string, mode: "auto" | "legacy", form: boolean, door = "/mcp-write", answer = () => ({ action: "accept", content: { confirm: true } })) {
  const c = new Client({ name: "t", version: "0" }, { versionNegotiation: { mode }, capabilities: form ? { elicitation: { form: {} } } : {} });
  let asked = 0;
  if (form) c.setRequestHandler("elicitation/create", async () => { asked++; return answer() as never; });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${url}${door}`), { requestInit: { headers: { authorization: `Bearer ${at}` } } }));
  return { c, asked: () => asked };
}
const textOf = (r: { content?: unknown }) => (r.content as { text?: string }[]).map((x) => x.text ?? "").join("\n");
const SET = { name: "set_custom_field", arguments: { kind: "tenant", id: 20, field: "Pet", value: "Dog" } };

test("write service: a client with the form confirms, the fake receives the POST, the log on the volume names the user", async () => {
  const s = await server({ RM_WRITE: "1", RM_WRITE_PROPERTIES: "3" }), at = await signIn(s.url, "kim", "Pw-1");
  posts.length = 0; values.clear();
  const { c, asked } = await client(s.url, at, "auto", true);
  try {
    assert.equal(c.getServerVersion()?.title, "Rent Manager (write beta)");
    assert.match(String(c.getServerVersion()?.version), /-write-beta$/);
    assert.ok((await c.listTools()).tools.some((t) => t.name === "set_custom_field"));
    assert.match(String(c.getInstructions()), /skill:\/\/write-basics/);
    const r = await c.callTool(SET);
    assert.equal(asked(), 1); assert.match(textOf(r), /^DONE: /, textOf(r));
    assert.equal(posts.length, 1);
    const dir = path.join(s.data, "write", "u"), [u] = readdirSync(dir);
    const line = JSON.parse(readFileSync(path.join(dir, u, "write_log.jsonl"), "utf8").trim());
    assert.equal(line.who, "kim"); assert.equal(line.result, "written");
  } finally { await c.close(); }

  for (const [mode, form] of [["auto", false], ["legacy", true]] as const) {   // no form support, or a 2025-era client: refused, nothing sent
    posts.length = 0; values.clear();
    const k = await client(s.url, at, mode, form);
    try {
      const r = await k.c.callTool(SET);
      assert.equal(r.isError, true); assert.match(textOf(r), /^NOT WRITTEN: this app cannot show the confirmation form/);
      assert.equal(k.asked(), 0); assert.equal(posts.length, 0, `${mode}: nothing reaches Rent Manager`);
    } finally { await k.c.close(); }
  }
});

test("RM_WRITE_PROPERTIES empty: every write is refused before the form, nothing sent", async () => {
  const s = await server({ RM_WRITE: "1", RM_WRITE_PROPERTIES: "" }), at = await signIn(s.url, "lee", "Pw-1");
  posts.length = 0;
  const { c, asked } = await client(s.url, at, "auto", true);
  try {
    const r = await c.callTool(SET);
    assert.match(textOf(r), /^NOT RUN: .*not a test property/);
    assert.equal(asked(), 0); assert.equal(posts.length, 0);
  } finally { await c.close(); }
});

test("RM_WRITE_EMAILS set: a user not on it (here a password sign-in) is refused on /mcp-write and gets exactly the read-only server on /mcp", async () => {
  const s = await server({ RM_WRITE: "1", RM_WRITE_PROPERTIES: "3", RM_WRITE_EMAILS: "someone@example.com" }), at = await signIn(s.url, "max", "Pw-1");
  posts.length = 0;
  const r403 = await fetch(`${s.url}/mcp-write`, { method: "POST", headers: { authorization: `Bearer ${at}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
  assert.equal(r403.status, 403); assert.equal(r403.headers.get("www-authenticate"), null);   // no challenge: signing in again cannot help
  assert.match((await r403.json()).error.message, /may not make changes.*\/mcp instead/);
  await assert.rejects(client(s.url, at, "auto", true));   // a real client cannot connect there either
  const { c } = await client(s.url, at, "auto", true, "/mcp");
  try {
    assert.equal(c.getServerVersion()?.name, "rentmanager-readonly");
    assert.ok(!(await c.listTools()).tools.some((t) => ["set_custom_field", "write_access"].includes(t.name)));
    assert.doesNotMatch(String(c.getInstructions()), /write-basics|WRITES/);
    const r = await c.callTool(SET);
    assert.equal(r.isError, true); assert.equal(posts.length, 0);
  } finally { await c.close(); }
});

// Everything a client sees on connect, for comparing two servers.
async function surface(url: string, at: string, door: string) {
  const { c } = await client(url, at, "auto", true, door);
  try {
    return { version: c.getServerVersion(), instructions: c.getInstructions(), caps: c.getServerCapabilities(), tools: (await c.listTools()).tools,
      resources: (await c.listResources()).resources, templates: (await c.listResourceTemplates()).resourceTemplates, prompts: (await c.listPrompts()).prompts };
  } finally { await c.close(); }
}

test("RM_WRITE=1: /mcp is exactly the read-only server even for a user who may write; write tool names there are unknown", async () => {
  const plain = await server({}), w = await server({ RM_WRITE: "1", RM_WRITE_PROPERTIES: "3" });
  const want = await surface(plain.url, await signIn(plain.url, "kim", "Pw-1"), "/mcp");
  const at = await signIn(w.url, "kim", "Pw-1");
  assert.deepEqual(await surface(w.url, at, "/mcp"), want);
  const wr = await surface(w.url, at, "/mcp-write");   // the same sign-in, on the write door: read + write
  assert.equal(wr.version?.title, "Rent Manager (write beta)");
  assert.ok(wr.tools.some((t) => t.name === "set_custom_field"));
  assert.ok(want.tools.every((t) => wr.tools.some((x) => x.name === t.name)), "the write door keeps every read tool");
  const skillErr = async (url: string, token: string) => { const { c } = await client(url, token, "auto", true, "/mcp");
    try { return await c.readResource({ uri: "skill://write-basics/SKILL.md" }).then(() => "read", (e: Error) => e.message); } finally { await c.close(); } };
  assert.notEqual(await skillErr(w.url, at), "read", "a write guide is not served on /mcp");
  assert.equal(await skillErr(w.url, at), await skillErr(plain.url, await signIn(plain.url, "kim", "Pw-1")));
  posts.length = 0; values.clear();
  const { c, asked } = await client(w.url, at, "auto", true, "/mcp");
  try {
    const r = await c.callTool(SET);
    assert.equal(r.isError, true); assert.match(textOf(r), /unknown tool/i, textOf(r));
    assert.equal(asked(), 0); assert.equal(posts.length, 0);
  } finally { await c.close(); }
  const k = await client(w.url, at, "auto", true);
  try { assert.match(textOf(await k.c.callTool(SET)), /^DONE: /); } finally { await k.c.close(); }
  // the usage log names the door each call came through
  const dir = path.join(w.data, "logs"), log = readdirSync(dir, { recursive: true }).map(String).find((f) => f.includes("usage"))!;
  const ends = readFileSync(path.join(dir, log), "utf8").trim().split("\n").map((l) => JSON.parse(l).endpoint);   // the form round logs twice
  assert.equal(ends[0], "/mcp"); assert.ok(ends.length > 1 && ends.slice(1).every((e) => e === "/mcp-write"), String(ends));
});

test("RM_WRITE_LOCATION: only /mcp-write reads in it; /mcp keeps the login's default location", async () => {
  const s = await server({ RM_WRITE: "1", RM_WRITE_PROPERTIES: "3", RM_WRITE_LOCATION: "9" }), at = await signIn(s.url, "pat", "Pw-1");
  for (const door of ["/mcp-write", "/mcp"]) {
    propGets.length = 0;
    const { c } = await client(s.url, at, "auto", true, door);
    try { await c.callTool({ name: "resolve", arguments: { term: "Test One", kind: "property" } }); } finally { await c.close(); }
    assert.ok(propGets.length > 0, `${door}: no GET /Properties`);
    assert.ok(propGets.every((l) => l === (door === "/mcp" ? undefined : "9")), `${door}: ${propGets}`);
  }
});

test("OAuth for two doors: /mcp metadata unchanged, /mcp-write has its own; a token from either door works on both", async () => {
  const plain = await server({}), w = await server({ RM_WRITE: "1", RM_WRITE_PROPERTIES: "3" });
  const get = async (u: string) => { const r = await fetch(u); return { status: r.status, body: await r.text() }; };
  for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server"])
    assert.deepEqual(await get(w.url + p), await get(plain.url + p), p);
  const prm = JSON.parse((await get(w.url + "/.well-known/oauth-protected-resource/mcp-write")).body);
  assert.equal(prm.resource, `${ORIGIN}/mcp-write`); assert.deepEqual(prm.authorization_servers, [ORIGIN]);
  assert.equal((await get(w.url + "/.well-known/oauth-authorization-server/mcp-write")).status, 200);
  const challenge = async (u: string, door: string) => (await fetch(u + door, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).headers.get("www-authenticate");
  assert.equal(await challenge(w.url, "/mcp"), await challenge(plain.url, "/mcp"));
  assert.match(String(await challenge(w.url, "/mcp-write")), /resource_metadata="[^"]*\/\.well-known\/oauth-protected-resource\/mcp-write"/);
  // a client connecting to /mcp-write sends resource=<origin>/mcp-write (RFC 8707); the token is the origin's and works on both doors
  const at = await signIn(w.url, "ann", "Pw-1", `${ORIGIN}/mcp-write`);
  assert.ok(at, "sign-in with the write resource");
  for (const door of ["/mcp", "/mcp-write"]) { const { c } = await client(w.url, at, "auto", true, door); await c.close(); }
  posts.length = 0; values.clear();
  const { c, asked } = await client(w.url, at, "auto", true);
  try { assert.match(textOf(await c.callTool(SET)), /^DONE: /); assert.equal(asked(), 1); assert.equal(posts.length, 1); } finally { await c.close(); }
});

test("without RM_WRITE: /mcp-write and its metadata answer like any unknown path; its resource is refused", async () => {
  const plain = await server({});
  const same = async (method: string, p: string) => {
    const a = await fetch(plain.url + p, { method, headers: { "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined });
    const b = await fetch(plain.url + "/no-such-path", { method, headers: { "content-type": "application/json" }, body: method === "POST" ? "{}" : undefined });
    assert.deepEqual([a.status, await a.text()], [b.status, await b.text()], `${method} ${p}`);
    assert.equal(a.status, 404);
  };
  await same("POST", "/mcp-write"); await same("GET", "/mcp-write");
  await same("GET", "/.well-known/oauth-protected-resource/mcp-write"); await same("GET", "/.well-known/oauth-authorization-server/mcp-write");
  const reg = await (await fetch(plain.url + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [CB] }) })).json();
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: CB, response_type: "code", code_challenge: "a".repeat(43), code_challenge_method: "S256", resource: `${ORIGIN}/mcp-write` });
  const r = await fetch(`${plain.url}/oauth/authorize?${q}`, { redirect: "manual" });
  assert.equal(new URL(r.headers.get("location")!).searchParams.get("error"), "invalid_target");
});
