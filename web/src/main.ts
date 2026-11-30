// Hosted Rent Manager MCP (draft). /mcp needs an OAuth access token (or, on 127.0.0.1 only, the dev bearer).
import http from "node:http";
import path from "node:path";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import { toNodeHandler, toWebRequest } from "@modelcontextprotocol/node";
import { createApp, userDir } from "./app.ts";
import { OAuthStore } from "./oauth.ts";
import { OAuthHttp } from "./oauth_http.ts";
import { RmClient, buildAllowlist, COMPANY_RE } from "./rm.ts";
import { Sealer } from "./seal.ts";
import { SignIn } from "./signin.ts";
import { Sessions } from "./session.ts";
import { Links, resolveDownload } from "./links.ts";
import { companyGuide } from "./guide.ts";
import { homePage } from "./home.ts";
import { locationsText } from "./tools/locations.ts";
import { enumValuesText } from "./tools/enums.ts";
import { describeModelText } from "./tools/describe.ts";
import { searchModelsText } from "./tools/search.ts";
import { SessionExpired } from "./rm.ts";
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
const store = new OAuthStore(path.join(stateDir, "oauth.db"));
const oauth = new OAuthHttp({ origin, store });
const sealer = new Sealer(env.RM_WEB_KEY ?? "");   // refuses to start without a valid key
// Each user signs in to their own Rent Manager company. RM_COMPANY (optional) only pre-fills the sign-in form; the dev user uses it.
const defaultCompany = env.RM_COMPANY?.toLowerCase();
if (defaultCompany && !COMPANY_RE.test(defaultCompany)) throw new Error("RM_COMPANY must be a company code (letters, digits, -)");
const allow = buildAllowlist(env.RM_WEB_METHODS ?? path.join(ROOT, "spec", "methods"));
const clients = new Map<string, RmClient>();
// One client per company; the code is validated before it becomes part of the hostname. RM_BASE_URL: tests only (fake server).
const rmFor = (company: string) => {
  if (!COMPANY_RE.test(company)) throw new Error("bad company code");
  let c = clients.get(company);
  if (!c) { c = new RmClient({ baseUrl: env.RM_BASE_URL || `https://${company}.api.rentmanager.com`, allow }); clients.set(company, c); }
  return c;
};
// the Python workers enforce the very same allowlist (one rule, one source)
mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
const allowFile = path.join(dataRoot, "_get_allow.re");
writeFileSync(allowFile, allow.source, { mode: 0o600 });

const sessions = new Sessions({ store, sealer, rmFor, dataRoot });
const links = new Links(env.RM_WEB_KEY ?? "", origin);
const app = await createApp({
  root: ROOT, python: env.PYTHON ?? "python3", company: defaultCompany ?? "catalog", baseUrl: env.RM_BASE_URL, dataRoot, allowFile,
  timeoutMs: Number(env.RM_WEB_CALL_TIMEOUT_MS ?? 300_000), maxWorkers: Number(env.RM_WEB_MAX_WORKERS ?? 20),
  idleMs: Number(env.RM_WEB_IDLE_MS ?? 15 * 60_000), location: env.RM_LOCATION,
  locationOf: (key) => store.getUser(key)?.location || undefined, companyOf: (key) => store.getUser(key)?.company, sessions,
  links,
  native: {
    enum_values: async (_userId, args) => {   // offline: the API structure only
      const t = typeof args.name === "string" ? enumValuesText(path.join(ROOT, "spec"), args.name) : null;
      return t === null ? null : { content: [{ type: "text", text: t }] };
    },
    search_models: async (_userId, args) => {   // offline: index, concepts, recipes
      const t = searchModelsText(path.join(ROOT, "spec"), args);
      return t === null ? null : { content: [{ type: "text", text: t }] };
    },
    describe_model: async (_userId, args) => {   // offline too; extra arguments (location) fall back to the engine
      const t = describeModelText(path.join(ROOT, "spec"), args);
      return t === null ? null : { content: [{ type: "text", text: t }] };
    },
    // ported tools run here with the user's own session token; an ended session answers like the engine, so renewal works the same
    locations: async (userId) => {
      const u = store.getUser(userId);
      if (!u) return null;
      let token = "";
      try { token = JSON.parse(readFileSync(path.join(userDir(dataRoot, userId), "token.json"), "utf8")).token; } catch { /* none yet */ }
      try { return { content: [{ type: "text", text: await locationsText(rmFor(u.company), token, u.location) }] }; }
      catch (e) {
        const msg = e instanceof SessionExpired ? `ERROR: ${e.message}` : `ERROR: ${(e as Error).message}`;
        return { content: [{ type: "text", text: msg }], isError: true };
      }
    },
  },
  guide: (userId, topic) => {
    const u = store.getUser(userId);
    return companyGuide(guidesDir, u?.company ?? (userId === devUser ? defaultCompany : undefined), u?.location ?? (userId === devUser ? env.RM_LOCATION : undefined), topic);
  },
  feedback: (userId, f) => {
    if (store.feedbackToday(userId) >= 20) return "Feedback limit reached for today (20). Try again tomorrow.";
    return `Thank you. Recorded as feedback #${store.addFeedback(userId, f)}; the maintainer reviews it and fixes what can be fixed.`;
  },
  reloginUrl: (userId) => `${origin}/relogin?t=${store.createRelogin(userId)}`,
});
// A user whose last grant ended: their stored login is already cleared by the store; stop the worker, delete the folder.
store.onUserGone = (ids) => { for (const id of ids) { sessions.forget(id); app.pool.drop(id); rmSync(userDir(dataRoot, id), { recursive: true, force: true }); } };
const sweeper = setInterval(() => store.sweep(), 10 * 60_000); sweeper.unref();
const mcp = toNodeHandler(app.handler);
// Invite-only unless RM_WEB_OPEN_SIGNUP=1: RM_WEB_ALLOWED_USERS lists "company/username" pairs (empty = nobody yet).
const allowedUsers = env.RM_WEB_OPEN_SIGNUP === "1" ? undefined
  : new Set((env.RM_WEB_ALLOWED_USERS ?? "").split(",").map((u) => u.trim().toLowerCase()).filter(Boolean));
const signin = new SignIn({ oauth, store, rmFor, sealer, defaultCompany, dataRoot, secureCookies: origin.startsWith("https://"), onSignedIn: (id) => sessions.touch(id), allowedUsers });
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
    if (url.pathname === "/" && req.method === "GET") { await send(res, homePage(origin, !!allowedUsers)); return; }
    if (url.pathname === "/health") { res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true })); return; }
    if (url.pathname === "/mcp") {
      if (devOk(req)) { (req as { auth?: unknown }).auth = { token: "dev", clientId: "dev", scopes: [], extra: { user: devUser, dev: true } }; await mcp(req, res); return; }
      const auth = await oauth.authenticate(req.headers.authorization ?? null);   // 401 + WWW-Authenticate before the SDK sees anything
      if (auth instanceof Response) { await send(res, auth); return; }
      (req as { auth?: unknown }).auth = auth;
      await mcp(req, res);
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
