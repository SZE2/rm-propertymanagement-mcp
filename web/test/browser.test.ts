// The sign-in page in a real browser (headless Chromium): the browser, not the test, sets Origin/Referer and cookies.
// Skipped when Playwright's Chromium is not installed.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PW = "Browser-Pw-55a1";
let chromium: typeof import("playwright").chromium | undefined;
try { chromium = (await import("playwright")).chromium; await (await chromium.launch()).close(); } catch { chromium = undefined; }

let srv: ChildProcess, fake: http.Server, url = "", fakePort = 0;
before(async () => {
  if (!chromium) return;
  fake = http.createServer((req, res) => {
    let body = ""; req.on("data", (d) => (body += d)); req.on("end", () => {
      const p = req.url!.split("?")[0];
      const j = (s: number, b: unknown) => res.writeHead(s, { "content-type": "application/json" }).end(JSON.stringify(b));
      if (p === "/Authentication/AuthorizeUser") return JSON.parse(body).Password === PW ? j(200, "tok") : j(401, {});
      if (p === "/Current/User") return j(200, { UserID: 9 });
      if (p === "/cb") return res.writeHead(200, { "content-type": "text/plain" }).end("callback");
      return j(200, []);
    });
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  fakePort = (fake.address() as { port: number }).port;
  // fixed port so RM_WEB_PUBLIC_URL (the origin) matches what the browser sees
  const port = 20000 + Math.floor(Math.random() * 20000);
  const data = mkdtempSync(path.join(tmpdir(), "rmbrowser-"));
  srv = spawn(process.execPath, ["src/main.ts"], { cwd: WEB, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH!, PORT: String(port),
    RM_COMPANY: "examplecompany", RM_WEB_OPEN_SIGNUP: "1", RM_BASE_URL: `http://127.0.0.1:${fakePort}`, RM_WEB_DATA: data, RM_WEB_STATE: path.join(data, "state"),
    RM_WEB_PUBLIC_URL: `http://127.0.0.1:${port}`, RM_WEB_KEY: randomBytes(32).toString("base64"), RM_WEB_METHODS: path.join(WEB, "test/fixtures/methods") } });
  url = await new Promise((resolve, reject) => {
    let o = ""; srv.stdout!.on("data", (d) => { o += d; if (/listening on/.test(o)) resolve(`http://127.0.0.1:${port}`); });
    srv.stderr!.on("data", (d) => (o += d)); srv.on("exit", () => reject(new Error(o)));
  });
});
after(() => { srv?.kill(); fake?.close(); });

test("a real browser signs in and is sent back with code, state and iss", { skip: !chromium && "Playwright Chromium not installed" }, async () => {
  const cb = `http://127.0.0.1:${fakePort}/cb`;
  const reg = await (await fetch(url + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [cb], client_name: "Browser test" }) })).json();
  const c = createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url");
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: cb, response_type: "code", state: "b1", code_challenge: c, code_challenge_method: "S256" });
  const browser = await chromium!.launch();
  try {
    const page = await browser.newPage();
    await page.goto(`${url}/oauth/authorize?${q}`);
    await page.getByLabel("Rent Manager username").fill("frank");
    await page.getByLabel("Password").fill(PW);
    await Promise.all([page.waitForURL((u) => u.toString().startsWith(cb)), page.getByRole("button", { name: /sign in/i }).click()]);
    const back = new URL(page.url());
    assert.ok(back.searchParams.get("code")); assert.equal(back.searchParams.get("state"), "b1"); assert.equal(back.searchParams.get("iss"), url);
  } finally { await browser.close(); }
});
