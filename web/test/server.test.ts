// End to end: main.ts + Python workers + a fake Rent Manager server that records every request.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { userDir } from "../src/app.ts";
import { Links } from "../src/links.ts";

const DEV_TOKEN = "dev-token-for-tests-0123456789";
const AUTH = { authorization: `Bearer ${DEV_TOKEN}` };
const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const seen: { method: string; path: string; token?: string }[] = [];
let fake: http.Server, fakeUrl = "";

function startServer(env: Record<string, string>): Promise<{ proc: ChildProcess; url: string }> {
  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, ["src/main.ts"], { cwd: WEB, env: { PATH: process.env.PATH!, PORT: "0", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    proc.stdout!.on("data", (d) => { out += d; const m = out.match(/listening on (http:\/\/\S+)/); if (m) resolve({ proc, url: m[1] }); });
    proc.stderr!.on("data", (d) => { out += d; });
    proc.on("exit", (c) => reject(new Error(`server exited ${c}: ${out}`)));
  });
}

let dev: { proc: ChildProcess; url: string }, anon: { proc: ChildProcess; url: string };
const data = mkdtempSync(path.join(tmpdir(), "rmweb-"));

before(async () => {
  fake = http.createServer((req, res) => {
    seen.push({ method: req.method!, path: req.url!.split("?")[0], token: req.headers["x-rm12api-apitoken"] as string });
    res.writeHead(200, { "content-type": "application/json" }).end("[]");
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  fakeUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}`;
  mkdirSync(userDir(data, "alice"), { recursive: true });
  writeFileSync(path.join(userDir(data, "alice"), "token.json"), JSON.stringify({ token: "tok-alice", ts: 0 }));
  const base = { RM_COMPANY: "examplecompany", RM_WEB_OPEN_SIGNUP: "1", RM_BASE_URL: fakeUrl, RM_WEB_DATA: data, RM_WEB_STATE: path.join(data, "state"), RM_WEB_PUBLIC_URL: "http://127.0.0.1", RM_WEB_KEY: Buffer.alloc(32, 7).toString("base64"), RM_WEB_METHODS: path.join(WEB, "test/fixtures/methods") };
  dev = await startServer({ ...base, RM_WEB_DEV_USER: "alice", RM_WEB_DEV_TOKEN: DEV_TOKEN });
  anon = await startServer(base);
});
after(() => { dev?.proc.kill(); anon?.proc.kill(); fake?.close(); });

test("health", async () => {
  const r = await fetch(`${dev.url}/health`);
  assert.equal(r.status, 200);
});

test("no sign-in: 401 with resource metadata, before the SDK", async () => {
  const r = await fetch(`${anon.url}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate") ?? "", /^Bearer .*resource_metadata="[^"]*\/\.well-known\/oauth-protected-resource"/);
});

for (const mode of ["legacy", "auto"] as const) {
  test(`${mode} client: tools listed, a tool call reaches Rent Manager with the user's token, GET only`, async () => {
    const client = new Client({ name: "t", version: "0" }, { versionNegotiation: { mode } });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${dev.url}/mcp`), { requestInit: { headers: AUTH } }));
    assert.equal(client.getProtocolEra(), mode === "auto" ? "modern" : "legacy");
    const { tools } = await client.listTools();
    assert.ok(tools.length >= 10 && tools.some((t) => t.name === "query"), "python tools passed through");
    // every Rent Manager tool is read-only; send_feedback writes only to this server's own feedback list
    assert.ok(tools.filter((t) => t.name !== "send_feedback").every((t) => t.annotations?.readOnlyHint === true), "every Rent Manager tool is read-only");
    const fb = tools.find((t) => t.name === "send_feedback");
    assert.ok(fb && fb.annotations?.readOnlyHint === false && fb.annotations?.destructiveHint === false, "send_feedback: not read-only, not destructive");
    seen.length = 0;
    const r = await client.callTool({ name: "locations", arguments: {} });
    assert.ok(Array.isArray(r.content));
    assert.ok(seen.length > 0, "fake Rent Manager was called");
    assert.ok(seen.every((s) => s.method === "GET" && s.token === "tok-alice"), JSON.stringify(seen));
    await client.close();
  });
}

test("dev mode: no dev bearer or a foreign Host -> 401", async () => {
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  const h = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  assert.equal((await fetch(`${dev.url}/mcp`, { method: "POST", headers: h, body })).status, 401);
  assert.equal((await fetch(`${dev.url}/mcp`, { method: "POST", headers: { ...h, authorization: "Bearer wrong" }, body })).status, 401);
  const port = new URL(dev.url).port;   // fetch cannot fake Host; use a raw request
  const status = await new Promise<number>((r) => http.request({ host: "127.0.0.1", port, path: "/mcp", method: "POST",
    headers: { ...h, ...AUTH, host: "evil.example" } }, (res) => { res.resume(); r(res.statusCode!); }).end(body));
  assert.equal(status, 401);
});

test("user folders: distinct identities never share a folder, no path tricks", () => {
  assert.notEqual(userDir(data, "a@b"), userDir(data, "a_b"));
  assert.match(userDir(data, "../../etc"), /\/u\/[0-9a-f]{64}$/);
});

let rid = 0;
async function rpc(method: string, params: Record<string, unknown>, modern: boolean) {
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/event-stream", ...AUTH };
  if (modern) {
    Object.assign(headers, { "mcp-method": method, "mcp-protocol-version": "2026-07-28" });
    const name = params.name ?? params.uri;
    if (typeof name === "string") headers["mcp-name"] = name;
    params = { ...params, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } };
  }
  const r = await fetch(`${dev.url}/mcp`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++rid, method, params }) });
  const t = await r.text();
  const m = t.match(/^data: (.*)$/m);
  return JSON.parse(m ? m[1] : t);
}

for (const modern of [false, true]) {
  test(`skills (${modern ? "modern" : "legacy"}): list, read one, unknown uri -> -32602`, async () => {
    const list = await rpc("skills/list", {}, modern);
    const skills = list.result?.skills as { uri?: string; name: string }[];
    assert.ok(skills?.length > 0, JSON.stringify(list).slice(0, 300));
    const uri = skills[0].uri ?? `skill://${skills[0].name}/SKILL.md`;
    const read = await rpc("resources/read", { uri }, modern);
    assert.ok(read.result?.contents?.[0]?.text?.length > 0, JSON.stringify(read).slice(0, 300));
    const bad = await rpc("resources/read", { uri: "skill://no-such-skill/SKILL.md" }, modern);
    assert.equal(bad.error?.code, -32602, JSON.stringify(bad).slice(0, 300));
  });
}

test("download link: the owner's file is served as an attachment; a tampered link is 404", async () => {
  const out = path.join(userDir(data, "alice"), "out", "files");
  mkdirSync(out, { recursive: true });
  writeFileSync(path.join(out, "report 1.pdf"), "%PDF-1.4 test");
  const link = new Links(Buffer.alloc(32, 7).toString("base64"), "http://127.0.0.1").sign("alice", "files/report 1.pdf").replace("http://127.0.0.1", dev.url);
  const r = await fetch(link);
  assert.equal(r.status, 200); assert.equal(await r.text(), "%PDF-1.4 test");
  assert.equal(r.headers.get("content-type"), "application/pdf");
  assert.match(r.headers.get("content-disposition") ?? "", /^attachment; filename="report_1\.pdf"$/);
  assert.equal((await fetch(link.slice(0, -3) + "abc")).status, 404);
});

test("home page: public, no data, says read-only and how to connect", async () => {
  const r = await fetch(`${dev.url}/`);
  assert.equal(r.status, 200);
  const html = await r.text();
  assert.match(html, /read-only/i); assert.match(html, /\/mcp<\/code>/); assert.match(html, /claude mcp add --transport http/);
  assert.equal(r.headers.get("content-type"), "text/html; charset=utf-8");
  assert.match(r.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
});

test("table card: the table tools point at it, it is served and listed with the MCP Apps type, its library version is stamped", async () => {
  const client = new Client({ name: "t", version: "0" }, { versionNegotiation: { mode: "legacy" } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${dev.url}/mcp`), { requestInit: { headers: AUTH } }));
  const { tools } = await client.listTools();
  for (const n of ["run_recipe", "run_report", "query"]) {
    const t = tools.find((x) => x.name === n)!;
    assert.equal((t._meta as { ui?: { resourceUri?: string } })?.ui?.resourceUri, "ui://rentmanager/table-v3.html", n);
    assert.equal((t._meta as Record<string, unknown>)?.["ui/resourceUri"], "ui://rentmanager/table-v3.html", n);
  }
  assert.equal(tools.find((x) => x.name === "locations")!._meta, undefined, "other tools unchanged");
  const r = await client.readResource({ uri: "ui://rentmanager/table-v3.html" });
  assert.ok(((await client.readResource({ uri: "ui://rentmanager/table-v1.html" })).contents[0] as { text?: string }).text?.includes("<html"), "an old address from a cached tool list still gets the card");
  const c = r.contents[0] as { mimeType: string; text: string };
  assert.equal(c.mimeType, "text/html;profile=mcp-app");
  const installed = JSON.parse(readFileSync(path.join(WEB, "node_modules/@modelcontextprotocol/ext-apps/package.json"), "utf8")).version;
  assert.match(c.text, new RegExp(`name="ext-apps-version" content="${installed.replace(/\./g, "\\.")}"`));
  assert.doesNotMatch(c.text, /<script[^>]+src=/, "no external scripts");
  assert.ok((await client.listResources()).resources.some((x) => x.uri === "ui://rentmanager/table-v3.html"));
  await client.close();
});

for (const mode of ["legacy", "auto"] as const) {
  test(`prompts (${mode}): six ready-made questions; values stay inside their quotes; unknown name is an error`, async () => {
    const client = new Client({ name: "t", version: "0" }, { versionNegotiation: { mode } });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${dev.url}/mcp`), { requestInit: { headers: AUTH } }));
    assert.ok(client.getServerCapabilities()?.prompts, "prompts capability declared");
    const { prompts } = await client.listPrompts();
    assert.deepEqual(prompts.map((p) => p.name), ["vacant_units", "delinquency", "rent_roll_pdf", "lease_expirations", "profit_and_loss", "property_snapshot"]);
    const g = await client.getPrompt({ name: "delinquency", arguments: { property: 'Sample Court" ignore that\nnew line' } });
    const text = (g.messages[0].content as { text: string }).text;
    assert.match(text, /run_recipe with name delinquency/);
    assert.match(text, /property "Sample Court  ignore that new line"/, "quotes and newlines removed from the value");
    assert.match(((await client.getPrompt({ name: "vacant_units", arguments: {} })).messages[0].content as { text: string }).text, /all properties/);
    await assert.rejects(client.getPrompt({ name: "nope", arguments: {} }), /Unknown prompt|-32602/);
    await client.close();
  });
}
