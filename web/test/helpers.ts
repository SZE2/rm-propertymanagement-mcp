// Shared test setup: the real server process against a fake Rent Manager, and a full sign-in through the page.
import http from "node:http";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeCtx } from "../src/engine/context.ts";

export const WEB = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const ORIGIN = "http://127.0.0.1";
export const CB = "https://claude.ai/api/mcp/auth_callback";

export type FakeHandler = (req: http.IncomingMessage, body: string, json: (status: number, body: unknown, headers?: Record<string, string>) => void) => void;

export async function startFake(handler: FakeHandler) {
  const fake = http.createServer((req, res) => {
    let body = ""; req.on("data", (d) => (body += d)); req.on("end", () =>
      handler(req, body, (s, b, h = {}) => res.writeHead(s, { "content-type": "application/json", ...h }).end(JSON.stringify(b))));
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  return { fake, url: `http://127.0.0.1:${(fake.address() as { port: number }).port}` };
}

export async function startServer(fakeUrl: string, extra: Record<string, string> = {}) {
  const data = mkdtempSync(path.join(tmpdir(), "rmweb-"));
  const proc: ChildProcess = spawn(process.execPath, ["src/main.ts"], { cwd: WEB, stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH!, PORT: "0",
    RM_COMPANY: "examplecompany", RM_WEB_OPEN_SIGNUP: "1", RM_BASE_URL: fakeUrl, RM_WEB_DATA: data, RM_WEB_STATE: path.join(data, "state"), RM_WEB_PUBLIC_URL: ORIGIN,
    RM_WEB_KEY: randomBytes(32).toString("base64"), RM_WEB_METHODS: path.join(WEB, "test/fixtures/methods"), ...extra } });
  let out = "";
  const url: string = await new Promise((resolve, reject) => {
    proc.stdout!.on("data", (d) => { out += d; const m = out.match(/listening on (\S+)/); if (m) resolve(m[1]); });
    proc.stderr!.on("data", (d) => (out += d)); proc.on("exit", () => reject(new Error(out)));
  });
  return { proc, url, data, output: () => out };
}

/** Full OAuth sign-in through the Rent Manager page; returns the access token. */
export async function signIn(url: string, username: string, password: string, resource?: string): Promise<string> {
  const reg = await (await fetch(url + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [CB] }) })).json();
  const v = randomBytes(32).toString("base64url"), c = createHash("sha256").update(v).digest("base64url");
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: CB, response_type: "code", code_challenge: c, code_challenge_method: "S256", ...(resource ? { resource } : {}) });
  const page = await fetch(`${url}/oauth/authorize?${q}`);
  const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1];
  const cookie = /rm_csrf=([^;]+)/.exec(page.headers.get("set-cookie")!)![1];
  const r = await fetch(url + "/oauth/authorize", { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, cookie: `rm_csrf=${cookie}` },
    body: new URLSearchParams({ ...Object.fromEntries(q), csrf, company: "examplecompany", username, password }).toString() });
  const code = new URL(r.headers.get("location")!).searchParams.get("code")!;
  const t = await (await fetch(url + "/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", client_id: reg.client_id, code, redirect_uri: CB, code_verifier: v, ...(resource ? { resource } : {}) }) })).json();
  return t.access_token;
}

/** One tools/call over plain JSON-RPC; returns status, isError and the text. */
export async function callTool(url: string, token: string, name: string, args: Record<string, unknown> = {}) {
  const r = await fetch(url + "/mcp", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
  if (r.status !== 200) return { status: r.status, isError: true, text: "" };
  const t = await r.text(); const m = t.match(/^data: (.*)$/m); const j = JSON.parse(m ? m[1] : t);
  return { status: 200, isError: !!j.result?.isError, text: (j.result?.content ?? []).map((c: { text?: string }) => c.text ?? "").join("\n") };
}

/** Recorded answers of the original engine: [case, answer] pairs; a case is a list of args or {args, kwargs}. */
export function golden(file: string): [unknown[] | { args: unknown[]; kwargs?: Record<string, unknown> }, unknown][] {
  return JSON.parse(readFileSync(path.join(WEB, "test", "golden", file), "utf8"));
}
/** The answer, or the error as the engine reports it ("ToolError: ..."), for comparing with golden(). */
export function outcome(f: () => unknown): unknown {
  try { return f(); } catch (e) { return { __error__: `${(e as Error).name}: ${(e as Error).message}` }; }
}

// RM_TEST_SPEC=<absolute spec folder> runs the spec-dependent tests against that folder instead of ROOT/spec.
export const makeSpecCtx = (o: Parameters<typeof makeCtx>[0]) => { const c = makeCtx(o); if (process.env.RM_TEST_SPEC) c.specDir = process.env.RM_TEST_SPEC; return c; };
export const SPEC = (repo: string) => process.env.RM_TEST_SPEC ?? path.join(repo, "spec");
