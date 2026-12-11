// Running on the user's own computer: the login from .env (the user typed it into setup), the token cache, and the user context.
// Never prints a password or token; .env values win over RM_* variables in the OS environment, as before.
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildAllowlist, LoginRejected, RmClient, RmError, SessionExpired, writeScope } from "./rm.ts";
import { CMD, makeCtx, type Ctx } from "./engine/context.ts";
export { CMD };


/** The project folder: --root <folder>, else the folder above web/. */
export function rootFromArgs(argv = process.argv): string {
  const i = argv.indexOf("--root");
  return path.resolve(i > 0 ? argv[i + 1] : path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".."));
}

/** A .env value: "double quoted" with \\ and \" escapes, 'single quoted' literal, else trimmed. */
export function parseEnvValue(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && v[0] === '"' && v[v.length - 1] === '"') {
    let out = "", i = 0; const body = v.slice(1, -1);
    while (i < body.length) { if (body[i] === "\\" && i + 1 < body.length && '\\"'.includes(body[i + 1])) { out += body[i + 1]; i += 2; } else out += body[i++]; }
    return out;
  }
  return v.length >= 2 && v[0] === "'" && v[v.length - 1] === "'" ? v.slice(1, -1) : v;
}
/** The OS environment, then .env on top (values in .env win over stale RM_* variables). */
export function loadEnv(root: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base }, p = path.join(root, ".env");
  if (existsSync(p)) for (const line0 of readFileSync(p, "utf8").split(/\r?\n/)) {
    const line = line0.trim();
    if (line && !line.startsWith("#") && line.includes("=")) { const i = line.indexOf("="); env[line.slice(0, i).trim()] = parseEnvValue(line.slice(i + 1)); }
  }
  return env;
}

const TOKEN_TTL_S = 14 * 60, TOUCH_EVERY_S = 60;   // Rent Manager ends a session after 15 minutes without use
/** The cached session token (.token_cache.json, private); one login at a time; a rejected login is never retried. */
export class LocalSession {
  private pending: Promise<string> | null = null;
  private rm: RmClient; private env: NodeJS.ProcessEnv; private file: string; private now: () => number;
  constructor(rm: RmClient, env: NodeJS.ProcessEnv, file: string, now = () => Date.now() / 1000) { this.rm = rm; this.env = env; this.file = file; this.now = now; }
  private read(): { token: string; ts: number } | null { try { return JSON.parse(readFileSync(this.file, "utf8")); } catch { return null; } }
  private write(t: { token: string; ts: number }) {
    const tmp = `${this.file}.${process.pid}.tmp`;
    try { writeFileSync(tmp, JSON.stringify(t), { mode: 0o600 }); try { chmodSync(tmp, 0o600); } catch { /* not POSIX */ } renameSync(tmp, this.file); }
    finally { if (existsSync(tmp)) rmSync(tmp, { force: true }); }
  }
  async token(force = false): Promise<string> {
    const t = this.read();
    if (!force && t && this.now() - t.ts < TOKEN_TTL_S) return t.token;
    this.pending ??= (async () => {
      const u = this.env.RM_USERNAME, p = this.env.RM_PASSWORD;
      if (!u || !p) throw new RmError("Missing RM_USERNAME / RM_PASSWORD in .env (run setup)");
      try { const tok = await this.rm.login(u, p); this.write({ token: tok, ts: this.now() }); return tok; }
      catch (e) { if (e instanceof LoginRejected) throw new RmError(`Auth failed: ${e.message}`); throw e; }
    })().finally(() => { this.pending = null; });
    return this.pending;
  }
  /** Each successful call extends the session; the cache time is rewritten at most once a minute. */
  touch() { const t = this.read(); if (t && this.now() - t.ts >= TOUCH_EVERY_S) { try { this.write({ ...t, ts: this.now() }); } catch { /* best effort */ } } }
}

/** The Rent Manager client and session for this folder's .env (setup and doctor use them directly). `allow` replaces the GET
 *  allowlist built from spec/methods (the structure download needs /APIInformation before spec/methods exists). */
export function localClient(root: string, env = loadEnv(root), allow?: RegExp) {
  const company = env.RM_COMPANY ?? "";
  const baseUrl = env.RM_BASE_URL || `https://${company}.api.rentmanager.com`;
  if (!allow) { try { allow = buildAllowlist(path.join(root, "spec", "methods")); } catch { allow = /^\/[^?#]*$/; } }   // without the API structure every GET path (still GET only)
  const rm = new RmClient({ baseUrl, allow, writes: env.RM_WRITE === "1", scope: writeScope(env), ratePerSec: Number(env.RM_RATE || 7), timeoutMs: Number(env.RM_TIMEOUT || 90) * 1000 });
  const session = new LocalSession(rm, env, path.join(root, ".token_cache.json"));
  /** GET with the cached token; one re-login and one retry when the session expired. The default location is RM_LOCATION. */
  const get: NonNullable<Ctx["rmGet"]> = async (p, params, o) => {
    if (!/^[A-Za-z0-9-]{1,63}$/.test(company) && !env.RM_BASE_URL) throw new RmError(`RM_COMPANY missing in .env (run ${CMD.setup})`);
    const opts = { params, timeoutMs: o.timeoutMs, location: o.location === undefined ? env.RM_LOCATION || undefined : o.location || undefined, text: !o.bytes, bytes: o.bytes, rawQuery: o.rawQuery };
    let r;
    try { r = await rm.get(p, await session.token(), opts); }
    catch (e) { if (!(e instanceof SessionExpired)) throw e; r = await rm.get(p, await session.token(true), opts); }
    if (r.status < 400) session.touch();
    return o.bytes ? { status: r.status, headers: r.headers, text: "", bytes: r.body as Uint8Array } : { status: r.status, headers: r.headers, text: r.body as string };
  };
  /** One listed write as this user. A 401 means nothing was written, so one re-login and one more try is safe. */
  const write: NonNullable<Ctx["rmWrite"]> = async (p, body) => {
    const o = { location: env.RM_LOCATION || undefined };
    try { return await rm.write("POST", p, await session.token(), body, o); }
    catch (e) { if (!(e instanceof SessionExpired)) throw e; return rm.write("POST", p, await session.token(true), body, o); }
  };
  return { rm, company, baseUrl, session, get, write };
}

/** The local user context: .env login, GET allowlist from the API structure, the default location from RM_LOCATION. */
export function localCtx(root: string, env = loadEnv(root)): Ctx {
  const { baseUrl, get, write } = localClient(root, env);
  return makeCtx({ root, dataDir: root, hosted: false, env, rmBase: baseUrl, now: () => new Date(), rmGet: get, rmWrite: env.RM_WRITE === "1" ? write : undefined });
}
