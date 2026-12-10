// Read-only guard of the Rent Manager client, against a fake server that records every request.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RmClient, buildAllowlist, SessionExpired, LoginRejected, RmError } from "../src/rm.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const seen: { method: string; url: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
let reply: (req: http.IncomingMessage) => [number, string] = () => [200, "[]"];
let fake: http.Server, rm: RmClient;

before(async () => {
  fake = http.createServer((req, res) => {
    let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
      const [s, b] = reply(req); res.writeHead(s, { "content-type": "application/json" }).end(b);
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  rm = new RmClient({ baseUrl: `http://127.0.0.1:${(fake.address() as { port: number }).port}`, allow: buildAllowlist(path.join(HERE, "fixtures/methods")), ratePerSec: 1000 });
});
after(() => fake.close());
const fresh = () => { seen.length = 0; reply = () => [200, "[]"]; };

test("allowlist: documented GET reads only; workflow endpoints refused unless needed", () => {
  for (const p of ["/Tenants", "/Tenants/12", "/Tenants/12/Leases", "/Tenants/Search", "/Tenants/12/Search", "/Reports/5/RunReport", "/Reports/DownloadFile", "/Current/Locations"])
    assert.ok(rm.allowed(p), p);
  for (const p of ["/Tenants/Leases", "/Tenants/12/Post", "/Owners/1/GenerateNACHAFile", "/Authentication/AuthorizeUser", "/Nope", "/Tenants/../Owners", "/Tenants/12/Leases/3", "/tenants", "/Tenants?x=1", "//evil/Tenants"])
    assert.ok(!rm.allowed(p), p);
});

test("GET sends token (+ location), only GET, query kept readable", async () => {
  fresh();
  const r = await rm.get("/Tenants", "tok", { params: { filters: "PropertyID,in,(1,2)", fields: "TenantID,Name", pageSize: 5, empty: "" }, location: "3" });
  assert.equal(r.status, 200);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].method, "GET");
  assert.equal(seen[0].headers["x-rm12api-apitoken"], "tok");
  assert.equal(seen[0].headers["x-rm12api-locationid"], "3");
  assert.equal(seen[0].url, "/Tenants?filters=PropertyID,in,(1,2)&fields=TenantID,Name&pageSize=5");
});

test("a path off the allowlist is refused before anything is sent", async () => {
  fresh();
  await assert.rejects(rm.get("/Owners/1/GenerateNACHAFile", "tok"), RmError);
  await assert.rejects(rm.get("/Tenants", "tok", { location: "1; x" }), RmError);
  assert.equal(seen.length, 0);
});

test("401 -> SessionExpired; 503 retried once; 429 waits and retries", async () => {
  fresh(); reply = () => [401, ""];
  await assert.rejects(rm.get("/Tenants", "tok"), SessionExpired);
  fresh(); let n = 0; reply = () => (n++ === 0 ? [503, ""] : [200, "[1]"]);
  assert.deepEqual((await rm.get("/Tenants", "tok")).body, [1]);
  assert.equal(seen.length, 2);
  fresh(); n = 0; reply = () => (n++ === 0 ? [429, ""] : [200, "[2]"]);
  // x-ratelimit-reset absent -> default wait; keep the test quick by checking only that it retried
  const t0 = Date.now(); assert.deepEqual((await rm.get("/Tenants", "tok")).body, [2]); assert.ok(Date.now() - t0 >= 4000);
});

test("login: exactly one POST to the login path; password never in an error", async () => {
  fresh(); reply = () => [200, '"the-token"'];
  assert.equal(await rm.login("u", "s3cret-pw"), "the-token");
  assert.deepEqual(seen.map((s) => [s.method, s.url]), [["POST", "/Authentication/AuthorizeUser"]]);
  assert.deepEqual(JSON.parse(seen[0].body), { UserName: "u", Password: "s3cret-pw" });
  fresh(); reply = () => [401, '{"Message":"bad"}'];
  const e = await rm.login("u", "s3cret-pw").catch((x) => x);
  assert.ok(e instanceof LoginRejected);
  assert.ok(!String(e.message + e.stack).includes("s3cret-pw"));
});

test("no other source file talks to the network (only rm.ts may reach Rent Manager)", () => {
  const src = path.join(HERE, "..", "src");
  const bad: string[] = [];
  for (const f of readdirSync(src, { recursive: true }) as string[]) {
    const p = path.join(src, f);
    if (!statSync(p).isFile() || !p.endsWith(".ts") || f === "rm.ts") continue;
    const t = readFileSync(p, "utf8");
    if (/\bfetch\s*\(|node:https|https\.request|http\.request|http\.get\(|undici|XMLHttpRequest|node:net\b|node:tls\b/.test(t)) bad.push(f);
  }
  // the one exception: sign-in codes go out by email, one fetch to the mail API, never to Rent Manager
  const mail = readFileSync(path.join(src, "email_login.ts"), "utf8");
  assert.equal(mail.match(/\bfetch\s*\(/g)?.length, 1); assert.match(mail, /"https:\/\/api\.resend\.com\/emails"/);
  assert.deepEqual(bad, ["email_login.ts"]);
});

test("real API structure (when present): the reads the engine uses are allowed, writes are not", { skip: !existsSync(path.join(HERE, "../../spec/methods")) }, () => {
  const allow = buildAllowlist(path.join(HERE, "../../spec/methods"));
  for (const p of ["/Properties", "/Units", "/Tenants", "/Leases", "/Charges", "/Payments", "/Owners", "/Reports", "/GLAccounts", "/Current/Locations", "/Reports/1/RunReport", "/Reports/DownloadFile", "/Tenants/1/Leases"])
    assert.ok(allow.test(p), p);
  for (const p of ["/Authentication/AuthorizeUser", "/Owners/1/GenerateNACHAFile", "/Applications/PrepareTenantImport", "/PurchaseOrders/GetNextPurchaseOrderNumber", "/LetterTemplates/MergeLetterTemplate"])
    assert.ok(!allow.test(p), p);
});

test("a network failure is retried once; text=true keeps the body as text; query encoded like the engine", async () => {
  let calls = 0;
  const flaky = new RmClient({ baseUrl: "http://127.0.0.1:9", allow: buildAllowlist(path.join(HERE, "fixtures/methods")), ratePerSec: 1000,
    fetchImpl: (async () => { if (calls++ === 0) throw new TypeError("fetch failed"); return new Response('[{"Amount":1200.0}]'); }) as typeof fetch });
  const r = await flaky.get("/Units", "t", { text: true });
  assert.equal(calls, 2);
  assert.equal(r.body, '[{"Amount":1200.0}]');
  seen.length = 0; reply = () => [200, "[]"];
  await rm.get("/Units", "t", { params: { filters: "Name,ct,a b~c*;x", fields: "", embeds: undefined, pageSize: 5 } });
  assert.equal(seen[0].url, "/Units?filters=Name,ct,a+b~c%2A;x&pageSize=5");
});
