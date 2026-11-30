// The ONLY module allowed to talk to Rent Manager (docs/WEB.md "Read-only"). It exposes exactly two calls:
// get(path) for documented GET reads on the allowlist, and login() = POST /Authentication/AuthorizeUser.
// There is no method parameter, no raw URL and no request body anywhere else, so no caller can write.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export class RmError extends Error {}
export class SessionExpired extends RmError { constructor() { super("RM_SESSION_EXPIRED: the Rent Manager session ended; sign in again"); } }
export class LoginRejected extends RmError {}

const LOGIN_PATH = "/Authentication/AuthorizeUser";
// Workflow GET endpoints can act (clone, merge, generate files, take numbers, prepare imports): refused unless listed here.
const WORKFLOW_ALLOWED = new Set(["Reports/RunReport", "Reports/DownloadFile"]);
const SEG = "(?:\\d+|\\(\\d+(?:,\\d+)*\\))";   // an id or an id list "(1,2)"
// Method names that read like actions are refused even when documented as GET (belt and braces; the engine needs none).
const ACTION = /^(?:Generate|Prepare|Clone|Replace|Merge|Print|Send|Run|Process|Post|Void|Reverse|Approve|Import|Apply|Calculate|Execute|Save|Delete|Create|Update|Close|Download|Get)(?=[A-Z]|$)|Next[A-Za-z]*Number/;
const ACTION_OK = /^(?:Create|Update|Close|Delete)(?:Web)?User$/;   // the related user record (who created/updated/closed it)

interface Method { Name: string; HasGet: boolean; HasSingleGet: boolean; HasMultiGet: boolean; HasGetAll: boolean; IDIsParameter: boolean; IsWorkflowEndpoint?: boolean }

/** GET path patterns from the API structure (spec/methods/<Controller>.json): only methods documented as GET reads. */
export function buildAllowlist(methodsDir: string): RegExp {
  const alts: string[] = [];
  for (const f of readdirSync(methodsDir)) {
    if (!f.endsWith(".json")) continue;
    const c = f.slice(0, -5);
    if (!/^[A-Za-z0-9]+$/.test(c)) continue;
    for (const m of JSON.parse(readFileSync(path.join(methodsDir, f), "utf8")) as Method[]) {
      if (!m.HasGet || !/^[A-Za-z0-9]+$/.test(m.Name)) continue;
      const needed = WORKFLOW_ALLOWED.has(`${c}/${m.Name}`);
      if (!needed && (m.IsWorkflowEndpoint || (m.Name !== "Get" && ACTION.test(m.Name) && !ACTION_OK.test(m.Name)))) continue;
      if (m.Name === "Get") {
        if (m.HasMultiGet || m.HasGetAll) alts.push(`${c}`);
        if (m.HasSingleGet) alts.push(`${c}/${SEG}`);
      } else {
        if (m.IDIsParameter) alts.push(`${c}/${SEG}/${m.Name}`);
        if (m.HasGetAll || !m.IDIsParameter) alts.push(`${c}/${m.Name}`);
      }
    }
  }
  if (!alts.length) throw new RmError(`no GET methods found in ${methodsDir}`);
  return new RegExp(`^/(?:${alts.join("|")})$`);
}

/** A Rent Manager company code: it becomes part of a hostname, so only letters, digits and dashes. */
export const COMPANY_RE = /^[A-Za-z0-9-]{1,63}$/;
export type RmFor = (company: string) => RmClient;

export interface RmOptions { baseUrl: string; allow: RegExp; timeoutMs?: number; ratePerSec?: number; fetchImpl?: typeof fetch }
export interface RmResponse { status: number; headers: Headers; body: unknown }
export type GetOpts = { params?: Record<string, unknown>; location?: string; timeoutMs?: number; text?: boolean; bytes?: boolean; rawQuery?: string; checkedPrivileges?: boolean };

export class RmClient {
  private o: Required<Omit<RmOptions, "fetchImpl">> & { fetchImpl: typeof fetch };
  private next = 0;   // throttle: earliest time of the next request
  private rate: { remaining: string | null; reset: string | null } = { remaining: null, reset: null };   // last x-ratelimit-* seen
  constructor(o: RmOptions) {
    if (!/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(o.baseUrl)) throw new RmError("bad Rent Manager base URL");
    this.o = { timeoutMs: 90_000, ratePerSec: 7, fetchImpl: fetch, ...o };
  }

  /** True when the path is a documented GET read (no query string). */
  allowed(p: string): boolean { return this.o.allow.test(p); }

  /** GET a documented read. Refused before sending when the path is not on the allowlist. 401 -> SessionExpired.
   *  text=true returns the body as text (the engine parses it with Python number semantics). */
  async get(p: string, token: string, opts: GetOpts = {}): Promise<RmResponse> {
    if (!this.allowed(p)) throw new RmError(`read-only: GET ${p} is not a documented Rent Manager read`);
    const headers: Record<string, string> = { "x-rm12api-apitoken": token };
    if (opts.location) {
      if (!/^\d{1,9}$/.test(opts.location)) throw new RmError("bad location id");
      headers["x-rm12api-locationid"] = opts.location;
    }
    if (opts.checkedPrivileges) headers["x-rm12api-checkedprivileges"] = "true";   // doctor: Rent Manager names the privileges it checked
    const q = opts.rawQuery ?? urlencode(opts.params ?? {}), url = this.o.baseUrl + p + (q ? `?${q}` : "");   // rawQuery: a link Rent Manager gave us, sent as is
    for (let attempt = 0, r429 = 0; ; attempt++) {
      let r: Response;
      try { r = await this.send("GET", url, headers, undefined, opts.timeoutMs); }
      catch (e) {   // a network failure (not a timeout) is retried once: a GET is safe to repeat
        if (attempt > 0 || (e as Error).name === "TimeoutError") throw e;
        await sleep(1000); continue;
      }
      this.rate = { remaining: r.headers.get("x-ratelimit-remaining"), reset: r.headers.get("x-ratelimit-reset") };
      if (r.status === 401) throw new SessionExpired();
      if (r.status === 429 && r429++ < 5) { await sleep(retryAfter(r.headers)); continue; }
      if ([502, 503, 504].includes(r.status) && attempt === 0) { await sleep(1000); continue; }
      if (opts.bytes) return { status: r.status, headers: r.headers, body: new Uint8Array(await r.arrayBuffer()) };
      const t = (await r.text()).replace(/^\uFEFF/, "");
      return { status: r.status, headers: r.headers, body: opts.text ? t : parse(t) };
    }
  }

  /** The single non-GET call. Returns the session token. The password is never put in an error, log or return value. */
  async login(username: string, password: string): Promise<string> {
    const r = await this.send("POST", this.o.baseUrl + LOGIN_PATH, { "content-type": "application/json" },
      JSON.stringify({ UserName: username, Password: password }));
    const body = parse((await r.text()).replace(/^\uFEFF/, ""));
    if (r.status === 200) {
      const tok = typeof body === "string" ? body : (body as { Token?: string })?.Token;
      if (tok) return tok;
    }
    if (r.status === 401 || r.status === 400 || r.status === 403) throw new LoginRejected("Rent Manager did not accept this username and password");
    throw new RmError(`Rent Manager sign-in failed (HTTP ${r.status})`);
  }

  // The one place a request leaves this server. Only GET and the login POST can reach it (see get/login).
  private async send(method: "GET" | "POST", url: string, headers: Record<string, string>, body?: string, timeoutMs?: number): Promise<Response> {
    if (method === "POST" && url !== this.o.baseUrl + LOGIN_PATH) throw new RmError("read-only: only the login may POST");
    const now = Date.now(), wait = this.next - now;
    this.next = Math.max(now, this.next) + 1000 / this.o.ratePerSec;
    if (wait > 0) await sleep(wait);
    const rem = this.rate.remaining;   // nearly out of requests for this window: wait for the reset, as the engine did
    if (rem !== null && /^\d+$/.test(rem) && Number(rem) < 15)
      await sleep(this.rate.reset && /^\d+$/.test(this.rate.reset) ? Math.min(30_000, Math.max(1000, Number(this.rate.reset) * 1000 - Date.now())) : 5000);
    return this.o.fetchImpl(url, { method, headers, body, redirect: "error", signal: AbortSignal.timeout(timeoutMs ?? this.o.timeoutMs) });
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function retryAfter(h: Headers) {
  const reset = Number(h.get("x-ratelimit-reset"));
  return Number.isFinite(reset) && reset > 0 ? Math.min(60_000, Math.max(1000, reset * 1000 - Date.now())) : 5000;
}
function parse(t: string): unknown {
  if (!t) return null;
  try { return JSON.parse(t); } catch { return t; }
}
/** Python's urlencode(params, safe=",;()"): quote_plus, letters/digits/_.-~ and ,;() kept; None and "" dropped; values as str(). */
export function urlencode(params: Record<string, unknown>): string {
  const q = (s: string) => Array.from(new TextEncoder().encode(s)).map((b) => {
    const c = String.fromCharCode(b);
    return /[A-Za-z0-9_.\-~,;()]/.test(c) ? c : b === 0x20 ? "+" : "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }).join("");
  return Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${q(k)}=${q(typeof v === "boolean" ? (v ? "True" : "False") : String(v))}`).join("&");
}

// ---- signed file links (attachments): rentmanager.com only, no API token (the link itself is the capability), GET only
export const MAX_FILE_BYTES = 2 * 1024 ** 3, MAX_MEM_BYTES = 50 * 1024 ** 2;
export const fileHostOk = (host: string) => { const h = (host || "").toLowerCase().replace(/\.$/, ""); return h === "rentmanager.com" || h.endsWith(".rentmanager.com"); };
/** Only absolute https URLs on rentmanager.com / *.rentmanager.com, default port, no credentials. */
export function checkFileUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(String(raw).trim()); } catch { throw new RmError("not a valid file URL"); }
  if (u.protocol !== "https:") throw new RmError("file URL must be https");
  if (!fileHostOk(u.hostname) || u.username || u.password || !["", "443"].includes(u.port)) throw new RmError("file URL host is not a rentmanager.com host; refusing to fetch it");
  return u;
}
let fileNext = 0;
/** GET one signed file link (every redirect re-checked). dest: stream to '<dest>.part' then rename (never held in memory); else into memory.
 *  Over the size limit the partial file is removed and RmError thrown. Returns status, headers, data (memory mode), size, sha256 hex. */
export async function fetchFile(url: string, o: { dest?: string; maxBytes?: number; timeoutMs?: number; check?: (u: string) => URL; fetchImpl?: typeof fetch } = {}):
  Promise<{ status: number; headers: Map<string, string>; data: Uint8Array | null; size: number; sha: string | null }> {
  const { createHash } = await import("node:crypto"), fs = await import("node:fs");
  const check = o.check ?? checkFileUrl, limit = o.maxBytes ?? (o.dest ? MAX_FILE_BYTES : MAX_MEM_BYTES), f = o.fetchImpl ?? fetch;
  let u = check(url).toString(), r: Response | null = null;
  const wait = fileNext - Date.now(); fileNext = Math.max(Date.now(), fileNext) + 1000 / 7; if (wait > 0) await sleep(wait);
  for (let hop = 0; hop < 10; hop++) {
    r = await f(u, { method: "GET", headers: { "user-agent": "rm-mcp" }, redirect: "manual", signal: AbortSignal.timeout(o.timeoutMs ?? 90_000) });
    if (![301, 302, 303, 307, 308].includes(r.status)) break;
    u = check(new URL(r.headers.get("location") ?? "", u).toString()).toString();   // another host or plain http: refused
  }
  const headers = new Map<string, string>(); r!.headers.forEach((v, k) => headers.set(k.toLowerCase(), v));
  if (r!.status !== 200) { const b = new Uint8Array(await r!.arrayBuffer()).subarray(0, 2000); return { status: r!.status, headers, data: b, size: 0, sha: null }; }
  if (Number(headers.get("content-length") ?? 0) > limit) throw new RmError(`file is larger than the ${Math.floor(limit / 1024 ** 2)} MB limit`);
  const h = createHash("sha256"), part = o.dest ? o.dest + ".part" : null, chunks: Uint8Array[] = [];
  const fd = part ? fs.openSync(part, "w") : null;
  let n = 0;
  try {
    for await (const b of r!.body ?? []) {
      n += b.length;
      if (n > limit) throw new RmError(`file is larger than the ${Math.floor(limit / 1024 ** 2)} MB limit; download stopped`);
      h.update(b);
      if (fd !== null) fs.writeSync(fd, b); else chunks.push(b);
    }
    if (fd !== null) { fs.closeSync(fd); fs.renameSync(part!, o.dest!); }
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* closed */ } try { fs.rmSync(part!); } catch { /* gone */ } }
    throw e;
  }
  return { status: r!.status, headers, data: o.dest ? null : Buffer.concat(chunks), size: n, sha: h.digest("hex") };
}
