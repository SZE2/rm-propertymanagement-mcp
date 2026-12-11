// Hosted Rent Manager MCP (draft). /mcp (and /mcp-write with RM_WRITE=1) needs an OAuth access token (or, on 127.0.0.1 only, the dev bearer).
import http from "node:http";
import path from "node:path";
import { mkdirSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import { toNodeHandler, toWebRequest } from "@modelcontextprotocol/node";
import { createApp, userDir } from "./app.ts";
import { OAuthStore } from "./oauth.ts";
import { OAuthHttp } from "./oauth_http.ts";
import { RmClient, buildAllowlist, COMPANY_RE, writeScope } from "./rm.ts";
import { Sealer } from "./seal.ts";
import { SignIn } from "./signin.ts";
import { Sessions } from "./session.ts";
import { Links, resolveDownload } from "./links.ts";
import { companyGuide } from "./guide.ts";
import { homePage } from "./home.ts";
import { parseEmailLogins, parseEmailIdentity, parseSharedLogin, resendMailer, type SharedLogin } from "./email_login.ts";
import { Logs, RmUse, resultShape, checkLogSize, LOG_KINDS, MONTH_RE, type LogKind } from "./usage.ts";
import { logMask } from "./engine/registry.ts";
import { VERSION } from "./engine/server.ts";
import { makeCtx, type Ctx } from "./engine/context.ts";
import { readFileSync } from "node:fs";
import { createReadStream } from "node:fs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const env = process.env;
const host = env.HOST ?? "127.0.0.1";
const port = Number(env.PORT ?? 8787);
const devUser = env.RM_WEB_DEV_USER;
const devToken = env.RM_WEB_DEV_TOKEN ?? "";
if (devUser && host !== "127.0.0.1") throw new Error("RM_WEB_DEV_USER is only allowed with HOST=127.0.0.1");
if (devUser && devToken.length < 24) throw new Error("RM_WEB_DEV_USER needs RM_WEB_DEV_TOKEN (24+ random characters)");
// The public origin is configuration, never taken from request headers. https is required outside local testing.
const origin = (env.RM_WEB_PUBLIC_URL ?? "").replace(/\/$/, "");
if (!/^https:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(origin) && !(host === "127.0.0.1" && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)))
  throw new Error("RM_WEB_PUBLIC_URL must be the https origin of this server (http://127.0.0.1:<port> only when HOST=127.0.0.1)");

const dataRoot = env.RM_WEB_DATA ?? path.join(ROOT, "out", "web");            // per-user folders: ephemeral disk
const stateDir = env.RM_WEB_STATE ?? path.join(ROOT, "out", "web-state");     // oauth.db: the persistent volume
const guidesDir = env.RM_WEB_GUIDES ?? path.join(path.dirname(stateDir), "guides");   // company guides: the volume, never the repo
const LOG_ALERT_MB = Number(env.RM_WEB_LOG_ALERT_MB ?? 1024), LOG_MAX_MB = Number(env.RM_WEB_LOG_MAX_MB ?? 3072);
const logs = new Logs(env.RM_WEB_LOGS ?? path.join(path.dirname(stateDir), "logs"), LOG_MAX_MB);   // usage + sign-in logs: the volume, kept
const audit = (event: string, f: Record<string, unknown>) => logs.write("audit", { event, ...f });
const rmUse = new RmUse();
const store = new OAuthStore(path.join(stateDir, "oauth.db"));
const oauth = new OAuthHttp({ origin, store, write: env.RM_WRITE === "1" });
const sealer = new Sealer(env.RM_WEB_KEY ?? "");   // refuses to start without a valid key
// Each user signs in to their own Rent Manager company. RM_COMPANY (optional) only pre-fills the sign-in form; the dev user uses it.
const defaultCompany = env.RM_COMPANY?.toLowerCase();
if (defaultCompany && !COMPANY_RE.test(defaultCompany)) throw new Error("RM_COMPANY must be a company code (letters, digits, -)");
const allow = buildAllowlist(env.RM_WEB_METHODS ?? path.join(ROOT, "spec", "methods"));
// Write beta (docs/HOSTING.md "Hosted write beta"): only with RM_WRITE=1 on this service, and only on /mcp-write; /mcp is always
// exactly the read-only server.
const writeOn = env.RM_WRITE === "1";
const writeEnv = writeOn ? Object.fromEntries(Object.entries(env).filter(([k]) => k === "RM_WRITE" || k.startsWith("RM_WRITE_"))) : {};   // nothing else of this process
const writeEmails = env.RM_WRITE_EMAILS?.trim() ? new Set(env.RM_WRITE_EMAILS.split(",").map((e) => e.trim().toLowerCase()).filter(Boolean)) : undefined;
const writeLogs = env.RM_WEB_WRITE_LOGS ?? path.join(path.dirname(stateDir), "write");   // the volume: undo and "never send twice" outlive a redeploy
// RM_WRITE_LOGIN=<NAME>: /mcp-write reads AND writes as the saved login RM_SHARED_<NAME> (it needs no email list), never as the person's
// own login; /mcp keeps theirs. A write-beta setting mistake only closes /mcp-write (logged): /mcp is used daily and must stay up.
let writeLogin: SharedLogin | undefined, writeBroken = "";
if (writeOn && env.RM_WRITE_LOGIN?.trim())
  try { writeLogin = parseSharedLogin(env, env.RM_WRITE_LOGIN.trim().toUpperCase(), " (RM_WRITE_LOGIN names it)"); } catch (e) { writeBroken = (e as Error).message; }
if (writeOn && env.RM_WRITE_LOCATION && !/^\d{1,9}$/.test(env.RM_WRITE_LOCATION)) writeBroken ||= "RM_WRITE_LOCATION must be a location number";
if (writeBroken) { console.error(`write beta: /mcp-write is closed until this is fixed: ${writeBroken}`); audit("write_setup_error", { error: writeBroken }); }
const clients = new Map<string, RmClient>();
// One client per company; the code is validated before it becomes part of the hostname. RM_BASE_URL: tests only (fake server).
const rmFor = (company: string) => {
  if (!COMPANY_RE.test(company)) throw new Error("bad company code");
  let c = clients.get(company);
  if (!c) { c = new RmClient({ baseUrl: env.RM_BASE_URL || `https://${company}.api.rentmanager.com`, allow, writes: writeOn, scope: writeScope(env) }); clients.set(company, c); }
  return c;
};
mkdirSync(dataRoot, { recursive: true, mode: 0o700 });

// One engine context per signed-in user: their own folder, caches and Rent Manager session (token.json, read on every call so a
// renewal takes effect at once). Settings: an EMPTY env, never this process's (it holds deployment secrets, and RM_OUT or
// RM_MCP_LOG there would merge every user's files and call log). "" = the catalog (tool list only, no Rent Manager access).
// write = the /mcp-write door: a second context (write settings, write log, rmWrite) only for a user who may write; otherwise the read one.
// With RM_WRITE_LOGIN its reads and writes use that login's session (Sessions.writeToken), never the person's token.json.
/** Why this user may not use /mcp-write ("" = they may): checked on every request there, and before a write context is made. */
function writeRefusal(user: string): string {
  const USE_MCP = " Use the read-only address ending in /mcp instead.";
  if (!writeOn) return "The write beta is off." + USE_MCP;
  if (writeBroken) return "The write beta is closed: its setup has a mistake the administrator must fix (the server log says which)." + USE_MCP;
  const u = store.getUser(user), company = u?.company ?? (user === devUser ? defaultCompany : undefined), email = u ? parseEmailIdentity(u.rmUserId)?.email : undefined;
  // with RM_WRITE_LOGIN only an email sign-in may write: a password sign-in must not borrow another login's rights
  if (!company || (writeEmails && !(email && writeEmails.has(email))) || (writeLogin && !email && user !== devUser))
    return "This account may not make changes: /mcp-write is the write beta, open only to the accounts the operator listed." + USE_MCP;
  if (writeLogin && user !== devUser && company !== writeLogin.company)
    return "The write beta works in a different Rent Manager company than the one you are signed in to, so it is not offered to you." + USE_MCP;
  return "";
}
const ctxs = new Map<string, Ctx>(), wctxs = new Map<string, Ctx>();   // shortcut: kept until the user is gone (invite-only, few users); add idle eviction if sign-ups open
const ctxFor = (user: string, write = false): Ctx => {
  const map = write ? wctxs : ctxs;
  let c = map.get(user);
  if (c) return c;
  if (!user) c = makeCtx({ root: ROOT, dataDir: path.join(dataRoot, "_catalog"), hosted: true, env: {} });
  else {
    const u = store.getUser(user), company = u?.company ?? (user === devUser ? defaultCompany : undefined), dir = userDir(dataRoot, user);
    const rmBase = env.RM_BASE_URL || (company ? `https://${company}.api.rentmanager.com` : undefined);
    const email = u ? parseEmailIdentity(u.rmUserId)?.email : undefined, who = email ?? u?.username ?? user;
    const writes = write && !writeRefusal(user);
    if (write && !writes) return ctxFor(user);   // may not write: the read context (main refuses /mcp-write before any call)
    const own = !(writes && writeLogin && user !== devUser);   // the dev user keeps its own hand-made token
    const token = () => { if (!own) return sessions.writeToken; try { return JSON.parse(readFileSync(path.join(dir, "token.json"), "utf8")).token ?? ""; } catch { return ""; } };   // none yet: 401 -> renewal
    c = makeCtx({ root: ROOT, dataDir: dir, hosted: true, env: writes ? writeEnv : {}, rmBase,
      // on /mcp-write, a write user without a location of their own (email sign-in) reads and writes in RM_WRITE_LOCATION; /mcp never.
      // Both contexts share the folder: the hosted server keeps no per-location file there (property lists are cached in memory per context).
      userLocation: u?.location || (user === devUser ? env.RM_LOCATION : undefined) || (writes ? env.RM_WRITE_LOCATION : undefined) || undefined,
      writeLog: writes ? { dir: userDir(writeLogs, user), who } : undefined,
      // one listed write as this user, in their default location; a 401 sends nothing (the app renews and asks again)
      rmWrite: writes ? (p, body) => rmFor(company!).write("POST", p, token(), body, { location: c!.userLocation }) : undefined,
      rmGet: async (p, params, o) => {
        if (!company) throw new Error("not signed in to a Rent Manager company");
        const loc = o.location === undefined ? c!.userLocation : o.location || undefined;
        const t0 = Date.now();
        const r = await rmFor(company).get(p, token(), { params, timeoutMs: o.timeoutMs, location: loc, text: !o.bytes, bytes: o.bytes, rawQuery: o.rawQuery })
          .catch((e) => { rmUse.add(user, 0, Date.now() - t0); throw e; });
        rmUse.add(user, r.status, Date.now() - t0);
        return o.bytes ? { status: r.status, headers: r.headers, text: "", bytes: r.body as Uint8Array } : { status: r.status, headers: r.headers, text: r.body as string };
      } });
  }
  map.set(user, c);
  return c;
};

// Sign-in by emailed code (RM_SHARED_<NAME>_EMAILS): read once here, like every setting; a change needs a redeploy.
// RM_WEB_MAIL_URL: tests only (a fake mail API).
const emailLogins = parseEmailLogins(env);
const mail = env.RESEND_API_KEY && env.MAIL_FROM ? resendMailer(env.RESEND_API_KEY, env.MAIL_FROM, env.RM_WEB_MAIL_URL || undefined) : undefined;
const emailLogin = emailLogins && { loginFor: (e: string) => emailLogins.get(e), rejected: new Set<string>(),
  send: (to: string, code: string, write: boolean) => void mail!(to, `Your sign-in code: ${code}`,
    `Your code to connect the Rent Manager (${write ? "write beta" : "read-only"}) assistant at ${origin}: ${code}\n\nIt works for 10 minutes. If you did not ask for it, ignore this email.`) };
const sessions = new Sessions({ store, sealer, rmFor, dataRoot, emailLogin, audit, writeLogin });
const links = new Links(env.RM_WEB_KEY ?? "", origin);
const app = await createApp({
  root: ROOT, dataRoot, ctxFor, sessions, links, write: writeOn,
  maxCalls: Number(env.RM_WEB_MAX_CALLS ?? 6), callTimeoutMs: Number(env.RM_WEB_CALL_TIMEOUT_MS ?? 300_000),
  guide: (userId, topic) => {
    const u = store.getUser(userId);
    return companyGuide(guidesDir, u?.company ?? (userId === devUser ? defaultCompany : undefined), u?.location ?? (userId === devUser ? env.RM_LOCATION : undefined), topic);
  },
  feedback: (userId, f) => {
    if (store.feedbackToday(userId) >= 20) return "Feedback limit reached for today (20). Try again tomorrow.";
    return `Thank you. Recorded as feedback #${store.addFeedback(userId, f)}; the maintainer reviews it and fixes what can be fixed.`;
  },
  reloginUrl: (userId) => `${origin}/relogin?t=${store.createRelogin(userId)}`,
  // the usage log: who (email or Rent Manager username), which connection and app, what was asked (masked), how it went
  onCall: (e) => {
    const u = store.getUser(e.user), id = u ? parseEmailIdentity(u.rmUserId) : null;
    const text = ((e.result.content as { type?: string; text?: string }[] | undefined) ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
    // no text at all: the call answered with a request to the app (a re-login link), not with an answer
    const shape = Array.isArray(e.result.content) ? resultShape(text, e.result.isError === true) : { outcome: "input_required", chars: 0 };
    logs.write("usage", { v: VERSION, who: u?.username ?? e.user, via: id ? "email" : "rentmanager", ...(id ? { login: id.name } : {}), company: u?.company,
      conn: e.conn, app: e.clientId ? store.getClient(e.clientId)?.name : undefined, client: e.client ?? (e.userAgent ? { userAgent: e.userAgent } : undefined),
      tool: e.tool, purpose: e.purpose ? logMask(e.purpose) : undefined, args: logMask(e.args), secs: Math.round(e.secs * 1000) / 1000,
      ...(e.runSecs !== undefined ? { runSecs: Math.round(e.runSecs * 1000) / 1000 } : {}),
      endpoint: e.endpoint, ...shape, ...("error" in shape && shape.error ? { error: logMask(shape.error) } : {}), rm: rmUse.take(e.user) });
  },
  onRunStart: (userId) => { rmUse.take(userId); },
});
// A user whose last grant ended: their stored login is already cleared by the store; drop their context, delete the folder.
store.onUserGone = (ids) => { for (const id of ids) { sessions.forget(id); ctxs.delete(id); wctxs.delete(id); rmSync(userDir(dataRoot, id), { recursive: true, force: true }); } };
// The operator (RM_WEB_ADMIN_EMAIL, by mail when mail is set up; always in the server log and the sign-in log) hears once when the
// logs pass RM_WEB_LOG_ALERT_MB. Never the chat users: it is not theirs to act on.
const logSize = () => checkLogSize(logs, LOG_ALERT_MB, LOG_MAX_MB, (m) => {
  console.error(`logs: ${m}`);
  audit("log_size_alert", { mb: Math.round(logs.recount() / 2 ** 20) });
  if (mail && env.RM_WEB_ADMIN_EMAIL) void mail(env.RM_WEB_ADMIN_EMAIL, "Rent Manager MCP: usage logs need attention", `${m}\n\nServer: ${origin}`);
});
logSize();
const sweeper = setInterval(() => { store.sweep(); logSize(); }, 10 * 60_000); sweeper.unref();
// An email removed from its list, or moved to another login, loses its connections now (refresh tokens live 90 days).
for (const u of store.emailUsers()) {
  const id = parseEmailIdentity(u.rmUserId), l = id && emailLogins?.get(id.email);
  if (!l || l.name !== id!.name || l.company !== u.company) { if (store.hasLiveGrant(u.id)) audit("revoked", { who: id?.email, reason: "removed from its list or moved" }); store.revokeUser(u.id); }
}
const mcp = toNodeHandler(app.handler), mcpWrite = app.writeHandler && toNodeHandler(app.writeHandler);
// A signed-in user who may not write, on the write door: 403 without a challenge (signing in again cannot grant a permission).
const noWrite = (message: string) => JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message } });
// Invite-only unless RM_WEB_OPEN_SIGNUP=1: RM_WEB_ALLOWED_USERS lists "company/username" pairs (empty = nobody yet).
const allowedUsers = env.RM_WEB_OPEN_SIGNUP === "1" ? undefined
  : new Set((env.RM_WEB_ALLOWED_USERS ?? "").split(",").map((u) => u.trim().toLowerCase()).filter(Boolean));
const signin = new SignIn({ oauth, store, rmFor, sealer, defaultCompany, dataRoot, secureCookies: origin.startsWith("https://"), onSignedIn: (id) => sessions.touch(id), allowedUsers, emailLogin, audit });
// Behind Railway's proxy every request comes from the proxy: take the client address it appended (right-most X-Forwarded-For).
// Only when RM_WEB_TRUST_PROXY=1; otherwise a client could pick its own address and escape the limits.
const trustProxy = env.RM_WEB_TRUST_PROXY === "1";
const clientIp = (req: http.IncomingMessage) => {
  const xff = trustProxy ? String(req.headers["x-forwarded-for"] ?? "").split(",").map((s) => s.trim()).filter(Boolean).pop() : undefined;
  return xff || String(req.socket.remoteAddress ?? "");
};

// Dev requests must carry the dev bearer (a browser page cannot add it cross-origin) and a loopback Host (DNS rebinding).
const devOk = (req: http.IncomingMessage) => {
  if (!devUser || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(String(req.headers.host ?? ""))) return false;
  const got = Buffer.from(String(req.headers.authorization ?? "")), want = Buffer.from(`Bearer ${devToken}`);
  return got.length === want.length && timingSafeEqual(got, want);
};

async function send(res: http.ServerResponse, r: Response) {
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(Buffer.from(await r.arrayBuffer()));
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", origin);
    if (url.pathname === "/" && req.method === "GET") { await send(res, homePage(origin, !!allowedUsers, !!emailLogin)); return; }
    if (url.pathname === "/health") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true })); return; }
    // /mcp: always the read-only server. /mcp-write: only with RM_WRITE=1 (else an unknown path, 404 below), only for users who may write.
    const door = url.pathname === "/mcp" ? mcp : url.pathname === "/mcp-write" ? mcpWrite : undefined;
    if (door) {
      const write = door !== mcp;
      const auth = devOk(req) ? { token: "dev", clientId: "dev", scopes: [], extra: { user: devUser, dev: true } as Record<string, unknown> }
        : await oauth.authenticate(req.headers.authorization ?? null, write);   // 401 + WWW-Authenticate before the SDK sees anything
      if (auth instanceof Response) { await send(res, auth); return; }
      const why = write ? writeRefusal(String(auth.extra?.user ?? "")) : "";
      if (why) { res.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" }).end(noWrite(why)); return; }
      if (!auth.extra?.dev) auth.extra = { ...auth.extra, ua: String(req.headers["user-agent"] ?? "").slice(0, 120) };   // the app, for the usage log
      (req as { auth?: unknown }).auth = auth;
      await door(req, res);
      return;
    }
    if (url.pathname.startsWith("/files/") && req.method === "GET") {   // a signed, expiring link to one user's own file
      const l = links.verify(url.pathname.slice("/files/".length));
      // the link lives at most 4 hours and never outlives the user's sign-in (disconnect, revoke or expiry ends it at once)
      const signedIn = l && (l.userId === devUser || store.hasLiveGrant(l.userId));
      const file = signedIn && resolveDownload(path.join(userDir(dataRoot, l.userId), "out"), l.rel);
      if (!file) { res.writeHead(404, { "cache-control": "no-store" }).end("This download link is invalid or has expired. Ask the assistant to run the request again."); return; }
      const name = path.basename(file).replace(/[^A-Za-z0-9._-]/g, "_");
      res.writeHead(200, { "content-type": name.toLowerCase().endsWith(".pdf") ? "application/pdf" : "application/octet-stream",
        "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store", "x-content-type-options": "nosniff" });
      createReadStream(file).pipe(res);
      return;
    }
    if (url.pathname === "/admin/feedback" && req.method === "GET") {   // maintainer only: RM_WEB_ADMIN_TOKEN (unset = no such page)
      const want = Buffer.from(`Bearer ${env.RM_WEB_ADMIN_TOKEN ?? ""}`), got = Buffer.from(String(req.headers.authorization ?? ""));
      if ((env.RM_WEB_ADMIN_TOKEN ?? "").length < 32 || got.length !== want.length || !timingSafeEqual(got, want)) { res.writeHead(404).end(); return; }
      const since = Number(url.searchParams.get("since") ?? 0) || 0;
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(store.listFeedback(since)));
      return;
    }
    if (url.pathname === "/admin/users" && req.method === "GET") {   // operator only, same token: who is connected, from which app
      const want = Buffer.from(`Bearer ${env.RM_WEB_ADMIN_TOKEN ?? ""}`), got = Buffer.from(String(req.headers.authorization ?? ""));
      if ((env.RM_WEB_ADMIN_TOKEN ?? "").length < 32 || got.length !== want.length || !timingSafeEqual(got, want)) { res.writeHead(404).end(); return; }
      const rows = store.listConnections().map((r) => { const e = parseEmailIdentity(r.rmUserId);
        return { who: r.who, signIn: e ? "email" : "rentmanager", sharedLogin: e?.name ?? null, company: r.company, app: r.app,
          lastUsed: r.lastUsedAt ? new Date(r.lastUsedAt).toISOString() : null }; });
      res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(rows));
      return;
    }
    if (url.pathname === "/admin/logs" && req.method === "GET") {   // operator only, same token: ?kind=usage|audit&month=YYYY-MM[&who=email]
      const want = Buffer.from(`Bearer ${env.RM_WEB_ADMIN_TOKEN ?? ""}`), got = Buffer.from(String(req.headers.authorization ?? ""));
      if ((env.RM_WEB_ADMIN_TOKEN ?? "").length < 32 || got.length !== want.length || !timingSafeEqual(got, want)) { res.writeHead(404).end(); return; }
      const kind = (url.searchParams.get("kind") ?? "usage") as LogKind, month = url.searchParams.get("month") ?? new Date().toISOString().slice(0, 7);
      if (!LOG_KINDS.includes(kind) || !MONTH_RE.test(month)) { res.writeHead(400, { "content-type": "text/plain" }).end("kind=usage|audit, month=YYYY-MM"); return; }
      res.writeHead(200, { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" }).end(logs.read(kind, month, url.searchParams.get("who") ?? undefined));
      return;
    }
    if (url.pathname === "/relogin") {
      if (req.method === "GET") { await send(res, signin.showRelogin(url)); return; }
      if (req.method === "POST") { await send(res, await signin.submitRelogin(new Request(url, await toWebRequest(req)), clientIp(req))); return; }
      res.writeHead(405).end(); return;
    }
    if (url.pathname === "/oauth/authorize") {
      const ip = clientIp(req);
      if (req.method === "GET") { await send(res, signin.show(url)); return; }
      if (req.method === "POST") { await send(res, await signin.submit(new Request(url, await toWebRequest(req)), ip)); return; }
      res.writeHead(405).end(); return;
    }
    const web = await toWebRequest(req);
    const ip = clientIp(req);
    const r = await oauth.handle(new Request(new URL(url.pathname + url.search, origin), web), ip);
    if (r) { await send(res, r); return; }
    res.writeHead(404).end();
  } catch {
    if (!res.headersSent) res.writeHead(500).end();   // no details: they could hold request data
  }
});
server.listen(port, host, () => console.log(`listening on http://${host}:${(server.address() as { port: number }).port}`));
const stop = () => { server.close(); void app.close().then(() => process.exit(0)); };
process.on("SIGTERM", stop); process.on("SIGINT", stop);
