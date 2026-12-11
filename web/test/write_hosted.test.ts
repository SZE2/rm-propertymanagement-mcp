// Hosted write beta over the real HTTP app (docs/HOSTING.md "Hosted write beta"): a fake Rent Manager, never the real one.
// Writes only when the service has RM_WRITE=1, only after a form a person answered, and only for clients that can show the form.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startFake, startServer, signIn, WEB, SPEC } from "./helpers.ts";

const posts: { path: string; body: unknown }[] = [];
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
    return json(200, [{ LocationID: 1, Name: "x" }]);
  });
});
after(() => { for (const s of servers) s.proc.kill(); fake.fake.close(); });

async function client(url: string, at: string, mode: "auto" | "legacy", form: boolean, answer = () => ({ action: "accept", content: { confirm: true } })) {
  const c = new Client({ name: "t", version: "0" }, { versionNegotiation: { mode }, capabilities: form ? { elicitation: { form: {} } } : {} });
  let asked = 0;
  if (form) c.setRequestHandler("elicitation/create", async () => { asked++; return answer() as never; });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${at}` } } }));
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

test("RM_WRITE_EMAILS set: a user not on it (here a password sign-in) gets exactly the read-only server", async () => {
  const s = await server({ RM_WRITE: "1", RM_WRITE_PROPERTIES: "3", RM_WRITE_EMAILS: "someone@example.com" }), at = await signIn(s.url, "max", "Pw-1");
  posts.length = 0;
  const { c } = await client(s.url, at, "auto", true);
  try {
    assert.equal(c.getServerVersion()?.name, "rentmanager-readonly");
    assert.ok(!(await c.listTools()).tools.some((t) => ["set_custom_field", "write_access"].includes(t.name)));
    assert.doesNotMatch(String(c.getInstructions()), /write-basics|WRITES/);
    const r = await c.callTool(SET);
    assert.equal(r.isError, true); assert.equal(posts.length, 0);
  } finally { await c.close(); }
});
