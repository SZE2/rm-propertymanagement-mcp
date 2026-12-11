// MCP surface (docs/WEB.md): the TypeScript engine in this process, one context per signed-in user, plus the hosted extras
// (sign-in renewal, download links, embedded files, the table card, prompts, completion, company guide, feedback).
import { createMcpHandler, ProtocolError, ResourceTemplate, inputRequired, inputResponse, type McpHttpHandler, type Tool } from "@modelcontextprotocol/server";
import { createHash } from "node:crypto";
import type { Ctx } from "./engine/context.ts";
import { toolList, toolsCall } from "./engine/registry.ts";
import { buildServer, loadSkillCatalog } from "./engine/server.ts";
import { WRITE_TOOLS, switchedOff, writeCall } from "./engine/write.ts";
import type { Sessions, Renewal } from "./session.ts";
import { resolveDownload, type Links } from "./links.ts";
import { GUIDE_TOOL } from "./guide.ts";
import { promptGet, promptList } from "./prompts.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export type Json = Record<string, unknown>;
export interface AppOptions {
  root: string;             // the repo: recipes/, skills/, spec/, the built card
  dataRoot: string;         // per-user folders live under here
  ctxFor: (userKey: string, write?: boolean) => Ctx;   // this user's engine context (their folder, their Rent Manager session); the catalog for "" (no user).
                            // write = the /mcp-write door: their write context if they may write; never write without it
  maxCalls: number;         // tool calls running at once in this process (memory: a 20,000-row answer can take ~350 MB)
  callTimeoutMs: number;    // answer "did not answer" after this; the call itself still finishes and keeps its slot
  sessions?: Sessions;      // signed-in users: renew the Rent Manager session with the stored login (absent in dev mode)
  reloginUrl?: (userId: string) => string;
  links?: Links;
  guide?: (userId: string, topic: unknown) => string;   // company_guide: this user's company guide, or the generic stub
  feedback?: (userId: string, f: { kind: string; tool: string; summary: string; details: string }) => string;   // returns the reply text
  onCall?: (e: CallEvent) => void;   // every tool call, after it answered: the hosted usage log (never throws into the call)
  onRunStart?: (userId: string) => void;   // an engine run starts (after any queue): the usage log resets its Rent Manager counter
  write?: boolean;          // the service has RM_WRITE=1: writeHandler (/mcp-write) gives users who may write the write tools, guides and name
}
/** One answered tool call, for the usage log. `args` is what the engine got; `purpose` the optional words the AI added. */
export interface CallEvent {
  user: string; endpoint: "/mcp" | "/mcp-write"; clientId?: string; conn?: string; userAgent?: string; client?: { name?: string; version?: string };
  tool: string; args: Json; purpose?: string; secs: number; result: Json;
  runSecs?: number;   // the engine run itself; secs also counts waiting behind this user's other calls and session renewal
}

// Every tool takes an optional `purpose`: the user's request in a few words, written by the AI. It only goes to the usage log
// (to learn what people ask and improve the server); the engine never sees it.
const PURPOSE = { type: "string", maxLength: 300, description: "Optional: what the user asked for, in a few words (e.g. 'vacant units at one property for a rent roll'). " +
  "Only used to improve this server. Leave out names, emails and phone numbers." };
const withPurpose = (t: Tool): Tool => ({ ...t, inputSchema: { ...t.inputSchema, properties: { ...(t.inputSchema.properties ?? {}), purpose: PURPOSE } } as Tool["inputSchema"] });

/** Property names from a resolve answer ("score | id | name | short | match" rows), at most 10, no duplicates. */
export function completionNames(r: Json): string[] {
  const text = ((r.content as { text?: string }[] | undefined) ?? []).map((c) => c.text ?? "").join("\n");
  const names = text.split("\n").map((l) => l.split(" | ")).filter((c) => c.length >= 4 && /^\d+$/.test(c[0].trim()) && /^\d+$/.test(c[1].trim())).map((c) => c[2].trim());
  return [...new Set(names.filter(Boolean))].slice(0, 10);
}

// A bug report / feature request filed from the chat for the maintainer (the runner) to fix. It writes only to this server's own
// feedback list, never to Rent Manager.
export const FEEDBACK_TOOL = {
  name: "send_feedback", title: "Send feedback",
  description: "Report a bug, a wrong answer or a missing feature of this Rent Manager server to its maintainer. Use when a tool failed or " +
    "answered wrongly, or the user asks for something it cannot do. Describe it by tool name, what was asked and what happened; " +
    "no tenant names, amounts or personal data.",
  inputSchema: { type: "object" as const, properties: {
    kind: { type: "string", enum: ["bug", "feature", "question"], description: "bug (wrong or failed), feature (missing), question" },
    summary: { type: "string", description: "One line, what is wrong or wanted" },
    details: { type: "string", description: "What was asked, what happened, what was expected; error text if any" },
    tool: { type: "string", description: "The tool involved, if any" } }, required: ["kind", "summary"] },
  annotations: { title: "Send feedback", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};
const mask = (t: string) => t.replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, "<email>").replace(/\+?\d[\d\s().-]{7,}\d/g, "<number>");
function sendFeedback(store: NonNullable<AppOptions["feedback"]>, user: string, a: Json) {
  const kind = String(a.kind ?? ""), summary = String(a.summary ?? "").trim(), details = String(a.details ?? "").trim(), tool = String(a.tool ?? "").trim();
  if (!["bug", "feature", "question"].includes(kind)) return text("kind must be bug, feature or question.");
  if (!summary || summary.length > 300) return text("Give a one-line summary (at most 300 characters).");
  if (details.length > 4000 || tool.length > 60) return text("details: at most 4000 characters; tool: a tool name.");
  return { content: [{ type: "text", text: store(user, { kind, tool, summary: mask(summary), details: mask(details) }) }] };
}

// MCP Apps table card: hosts that support it draw the tool's own text answer as sortable tables; the text is unchanged.
export const CARD_URI = "ui://rentmanager/table-v3.html";   // hosts cache by URI: a breaking change needs a new name
const CARD_MIME = "text/html;profile=mcp-app";
const CARD_TOOLS = new Set(["run_recipe", "run_report", "query"]);

const EMBED_TOOLS = new Set(["report_pdf", "download_file"]);
const EMBED_MAX_FILE = 8 * 1024 * 1024, EMBED_MAX_TOTAL = 10 * 1024 * 1024, EMBED_MAX_FILES = 3;
const MIME: Record<string, string> = { ".pdf": "application/pdf", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".txt": "text/plain", ".csv": "text/csv", ".json": "application/json", ".xml": "application/xml", ".html": "text/html" };

/** The saved files themselves as embedded resources (base64), within size caps; files over the cap get a note instead. */
export function embedFiles(files: string[], outDir: string, uriFor: (abs: string) => string): unknown[] {
  const blocks: unknown[] = [];
  let total = 0;
  for (const abs of files.slice(0, EMBED_MAX_FILES)) {
    const file = resolveDownload(outDir, path.relative(outDir, abs));
    if (!file) continue;
    const size = statSync(file).size;
    if (size > EMBED_MAX_FILE || total + size > EMBED_MAX_TOTAL) {
      blocks.push({ type: "text", text: `${path.basename(file)} is too large to include (${Math.round(size / 1024)} KB); use the download link.` });
      continue;
    }
    total += size;
    blocks.push({ type: "resource", resource: { uri: uriFor(file), mimeType: MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream",
      blob: readFileSync(file).toString("base64") } });
  }
  if (files.length > EMBED_MAX_FILES) blocks.push({ type: "text", text: `Only the first ${EMBED_MAX_FILES} files are included; use the links for the rest.` });
  return blocks;
}

/** A confirmation form is asked for only on 2026-07-28 requests whose client declares form elicitation (a bare elicitation: {} counts). */
function canElicitForm(meta: Json | undefined): boolean {
  if (!meta || typeof meta["io.modelcontextprotocol/protocolVersion"] !== "string") return false;
  const e = (meta["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: { form?: unknown; url?: unknown } } | undefined)?.elicitation;
  return !!e && (!!e.form || !e.url);
}
const NO_FORM = "NOT WRITTEN: this app cannot show the confirmation form this server needs before any change to Rent Manager, so nothing was sent. " +
  "Make the change in Rent Manager, or use an app that supports MCP forms (elicitation).";

/** URL-mode elicitation is offered only on 2026-07-28 requests whose client declares elicitation.url. */
function canElicitUrl(meta: Json | undefined): boolean {
  if (!meta || typeof meta["io.modelcontextprotocol/protocolVersion"] !== "string") return false;
  const caps = meta["io.modelcontextprotocol/clientCapabilities"] as { elicitation?: { url?: unknown } } | undefined;
  return !!caps?.elicitation?.url;
}

const text = (t: string) => ({ content: [{ type: "text", text: t }], isError: true });
const SIGN_IN_AGAIN = "Your Rent Manager sign-in no longer works (the password was changed, or access was removed). " +
  "Disconnect this app and connect it again to sign in with your current Rent Manager password.";
const UNAVAILABLE = "Rent Manager could not be reached to renew your session. Try again in a minute.";
const RENEWAL_ERRORS: Partial<Record<Renewal, string>> = { invalid: SIGN_IN_AGAIN,
  refused: "Rent Manager refused the shared login your administrator assigned to your email. Ask the administrator to check it.",
  ended: "Your access to this server was removed. Ask the administrator if you still need it.",
  write_refused: "NOT RUN: Rent Manager refused the login the administrator set for this write beta (RM_WRITE_LOGIN), so nothing was read or written here. " +
    "Ask the administrator to check it. The read-only address ending in /mcp is not affected." };
const renewalError = (r: Renewal) => text(RENEWAL_ERRORS[r] ?? UNAVAILABLE);
const expired = (r: Json) => r.isError === true && JSON.stringify(r.content ?? "").includes("RM_SESSION_EXPIRED");

const BUSY = "The server is busy answering other requests. Try again in a minute.";

// user folder = hash of the full identity: distinct users never share a folder, no path tricks possible
export const userDir = (dataRoot: string, key: string) => `${dataRoot}/u/${createHash("sha256").update(key).digest("hex")}`;

/** At most `max` calls at once, and one at a time per user (as each user's own engine process did before). A call that runs past
 *  timeoutMs is answered "did not answer" but keeps its slot until it really ends (no unbounded pile-up). */
export class CallLimiter {
  private running = 0;
  private tails = new Map<string, Promise<void>>();   // per user: the end of their queue
  private max: number; private timeoutMs: number;
  constructor(max: number, timeoutMs: number) { this.max = max; this.timeoutMs = timeoutMs; }
  async run<T>(user: string, work: () => Promise<T>): Promise<T | "busy" | "timeout"> {
    const deadline = Date.now() + this.timeoutMs, prev = this.tails.get(user) ?? Promise.resolve();
    let done!: () => void;
    // the user's turn ends when the call ends or at its deadline (as the old worker was killed then), so a stuck call never locks
    // the user out; it keeps its global slot until it really ends. The callback runs before the await below, so done is set.
    const tail = prev.then(() => new Promise<void>((r) => { done = r; setTimeout(r, Math.max(0, deadline - Date.now())).unref(); }));
    this.tails.set(user, tail);
    void tail.then(() => { if (this.tails.get(user) === tail) this.tails.delete(user); });
    // the clock starts at submission: a call still queued behind a stuck one answers "timeout" and never runs
    const exec = (async (): Promise<T | "busy" | "timeout"> => {
      await prev;
      if (Date.now() >= deadline) { done(); return "timeout"; }
      if (this.running >= this.max) { done(); return "busy"; }
      this.running++;
      return work().finally(() => { this.running--; done(); });
    })();
    exec.catch(() => {});   // a call answered "timeout" may still fail later: nobody waits for it any more
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), this.timeoutMs); });
    try { return await Promise.race([exec, late]); } finally { clearTimeout(timer); }
  }
}

export async function createApp(o: AppOptions) {
  const skills = await loadSkillCatalog(o.root, true, {});   // the shipped guides only: never a folder's private local/skills
  // + skills-write/, only for users who can write; a broken write guide must not stop /mcp from starting
  const writeSkills = o.write ? await loadSkillCatalog(o.root, true, {}, true).catch((e) => { console.error(`write beta: write guides not loaded: ${(e as Error).message}`); return skills; }) : skills;
  const catalog = o.ctxFor("");
  // the card is optional: without its built file the tools carry no _meta and nothing else changes
  const cardFile = path.join(o.root, "web", "src", "cards", "dist", "table-v3.html");
  const card = existsSync(cardFile) ? readFileSync(cardFile, "utf8") : null;
  const engineTools = toolList(catalog) as unknown as Tool[];
  const tools = card ? engineTools.map((t) => (CARD_TOOLS.has(t.name) ? { ...t, _meta: { ...t._meta, ui: { resourceUri: CARD_URI }, "ui/resourceUri": CARD_URI } } : t)) : engineTools;
  const limiter = new CallLimiter(o.maxCalls, o.callTimeoutMs);
  const ran = new Map<string, number>();   // per user: how long the latest engine run took (each user's calls run one at a time)
  const isWrite = (name: string) => WRITE_TOOLS.some((t) => t.name === name);
  const call = async (user: string, name: string, args: Json, write: boolean, responses?: Record<string, unknown>): Promise<Json> => {
    const r = await limiter.run(user, async () => {
      o.onRunStart?.(user);
      const t = Date.now(), c = o.ctxFor(user, write);
      try { return await (c.rmWrite && isWrite(name) ? writeCall(c, name, structuredClone(args), responses) : toolsCall(c, name, structuredClone(args) as never)) as Json; }
      finally { ran.set(user, (Date.now() - t) / 1000); }
    });
    if (r === "busy") return { content: [{ type: "text", text: BUSY }], isError: true };
    if (r === "timeout") return { content: [{ type: "text", text: "The Rent Manager engine did not answer in time. Try again, or narrow the question (a property, a date range)." }], isError: true };
    return r as Json;
  };

  // One factory per door: /mcp never has write (exactly the read-only server, for everyone); /mcp-write only for users who may write
  // (main.ts refuses the others before this). Two handlers, so nothing the SDK keeps per handler can cross doors.
  const factory = (write: boolean) => (ctx: { authInfo?: { clientId?: string; extra?: Record<string, unknown> } }) => {
    const authInfo = ctx.authInfo;
    const user = ctx.authInfo?.extra?.user as string | undefined;
    const dev = ctx.authInfo?.extra?.dev === true;   // local dev user: no stored login, its token file is managed by hand
    const cx = () => o.ctxFor(user ?? "", write);
    const writes = write && !!cx().rmWrite;   // the write door and this user may write (service RM_WRITE=1, RM_WRITE_EMAILS)
    const mcp = buildServer(cx, writes ? writeSkills : skills, { prompts: { listChanged: false }, completions: {}, resources: { listChanged: false } }, writes);
    const s = mcp.server;
    if (card) {   // older card addresses (cached tool lists in chat apps) get the current card too
      mcp.registerResource("table", CARD_URI, { mimeType: CARD_MIME }, async (uri) => ({ contents: [{ uri: uri.href, mimeType: CARD_MIME, text: card }] }));
      mcp.registerResource("table-old", new ResourceTemplate("ui://rentmanager/table-v{n}.html", { list: undefined }), { mimeType: CARD_MIME },
        async (uri, v) => { if (!/^\d+$/.test(String(v.n))) throw new ProtocolError(-32602, `No resource is served at ${uri.href}`); return { contents: [{ uri: uri.href, mimeType: CARD_MIME, text: card }] }; });
    }
    s.setRequestHandler("resources/list", async () => ({ resources: card ? [{ uri: CARD_URI, name: "Rent Manager table", mimeType: CARD_MIME }] : [] }));
    const wtools = writes ? WRITE_TOOLS.filter((t) => !switchedOff(cx(), String(t.name))) as unknown as Tool[] : [];
    s.setRequestHandler("tools/list", async () => ({ tools: [...tools, ...wtools, ...(o.guide ? [GUIDE_TOOL] : []), ...(o.feedback ? [FEEDBACK_TOOL] : [])].map((t) => (o.onCall ? withPurpose(t as Tool) : t)) }));
    const handleCall = async (req: { params: { name: string; arguments?: Json } }, ctx: unknown): Promise<Json> => {
      if (!user) return { content: [{ type: "text", text: "Not signed in." }], isError: true };
      if (req.params.name === GUIDE_TOOL.name && o.guide) return { content: [{ type: "text", text: o.guide(user, (req.params.arguments as Json | undefined)?.topic) }] } as never;
      if (req.params.name === FEEDBACK_TOOL.name && o.feedback) return sendFeedback(o.feedback, user, (req.params.arguments ?? {}) as Json) as never;
      try {
        const ss = dev ? undefined : o.sessions, sk = ss?.key(user, writes) ?? user;   // sk: the write door's own session when RM_WRITE_LOGIN is set
        const p = req.params as Json;
        // the SDK lifts the 2026-07-28 envelope and the retry's inputResponses out of params into ctx.mcpReq
        const mreq = (ctx as { mcpReq?: { envelope?: Json; inputResponses?: Record<string, unknown> } }).mcpReq;
        const urlOk = canElicitUrl(mreq?.envelope) && !!o.reloginUrl;
        // A login that stopped working: a user-bound re-login link when the app can open one, otherwise end the grant (401 next).
        const onInvalid = () => {
          const answer = inputResponse(mreq?.inputResponses, "relogin");
          // the user said they finished but the sign-in did not take: say so once instead of asking again in a loop
          if (urlOk && answer.kind === "elicit" && answer.action === "accept")
            return text("You are not signed in again yet. Finish signing in on the page that opened, then ask again.");
          if (urlOk && answer.kind !== "elicit")
            return inputRequired({ inputRequests: { relogin: inputRequired.elicitUrl({
              message: "Your Rent Manager sign-in no longer works. Open this Rent Manager (read-only) server's page to sign in again; then this request continues.",
              url: o.reloginUrl!(user) }) } });
          ss!.endGrant(user);
          return text(SIGN_IN_AGAIN);
        };
        if (ss) {
          const r = await ss.ensure(sk);
          if (r === "invalid") return onInvalid() as never;
          if (r !== "ok") return renewalError(r) as never;
        }
        // form answers reach a write only from a client that declared it can show the form
        const run = () => call(user, String(p.name), (p.arguments ?? {}) as Json, writes, canElicitForm(mreq?.envelope) ? mreq?.inputResponses : undefined);
        let res = await run();
        if (ss && expired(res)) {   // the session lapsed anyway: renew once and retry once
          const r = await ss.renew(sk);
          if (r === "invalid") return onInvalid() as never;
          if (r !== "ok") return renewalError(r) as never;
          res = await run();
          if (expired(res)) return renewalError("unavailable") as never;
        }
        // a write asks for its confirmation form: only a client that can show it gets it; nothing is sent before the answer
        if (writes && "inputRequests" in res && !canElicitForm(mreq?.envelope)) return text(NO_FORM) as never;
        ss?.touch(sk);
        if (o.links && Array.isArray(res.content)) {
          const out = `${userDir(o.dataRoot, user)}/out`;
          const blocks = res.content as { type?: string; text?: string }[];
          const saved = blocks.flatMap((c) => (c.type === "text" && c.text ? o.links!.files(c.text, out) : []));
          for (const c of blocks) if (c.type === "text" && c.text) c.text = o.links.rewrite(c.text, user, out);
          // embed=true (owner decision): the user wants the assistant to work on the file, so attach it, at the cost of context
          if (EMBED_TOOLS.has(String(p.name)) && (p.arguments as Json | undefined)?.embed === true)
            (res.content as unknown[]).push(...embedFiles(saved, out, (abs) => o.links!.sign(user, path.relative(out, abs))));
        }
        return res as never;
      } catch (e) {
        return { content: [{ type: "text", text: `The Rent Manager engine did not answer (${(e as Error).message}). Try again.` }], isError: true };
      }
    };
    s.setRequestHandler("tools/call", async (req, ctx) => {
      if (!o.onCall) return handleCall(req as never, ctx) as never;
      const args = { ...((req.params.arguments ?? {}) as Json) }, purpose = typeof args.purpose === "string" ? args.purpose.slice(0, 300) : undefined;
      delete args.purpose;
      const t0 = Date.now();
      if (user) { ran.delete(user); o.onRunStart?.(user); }   // nothing left over from an earlier call or an auto-complete lookup
      const result = await handleCall({ ...req, params: { ...req.params, arguments: args } } as never, ctx);
      const env = (ctx as { mcpReq?: { envelope?: Json } }).mcpReq?.envelope;
      const ci = env?.["io.modelcontextprotocol/clientInfo"] as { name?: unknown; version?: unknown } | undefined;
      try {
        o.onCall({ user: user ?? "", endpoint: write ? "/mcp-write" : "/mcp", clientId: authInfo?.clientId, conn: authInfo?.extra?.conn as string | undefined, userAgent: authInfo?.extra?.ua as string | undefined,
          client: ci ? { name: String(ci.name ?? "").slice(0, 80), version: String(ci.version ?? "").slice(0, 40) } : undefined,
          tool: String(req.params.name), args, purpose, secs: (Date.now() - t0) / 1000, runSecs: user ? ran.get(user) : undefined, result });
      } catch { /* the log never breaks an answer */ }
      return result as never;
    });
    s.setRequestHandler("prompts/list", async () => ({ prompts: promptList() }));
    // Auto-complete a prompt's property argument from THIS user's own property list (their context, their Rent Manager login).
    s.setRequestHandler("completion/complete", async (req) => {
      const none = { completion: { values: [] as string[], hasMore: false } };
      const { ref, argument } = req.params as { ref: { type: string }; argument: { name: string; value: string } };
      const typed = String(argument?.value ?? "").trim();
      if (!user || ref?.type !== "ref/prompt" || argument?.name !== "property" || typed.length < 2) return none;
      try {
        if (o.sessions && !dev && (await o.sessions.ensure(o.sessions.key(user, writes))) !== "ok") return none;
        const r = await call(user, "resolve", { term: typed.slice(0, 60), kind: "property" }, writes);
        return { completion: { values: completionNames(r), hasMore: false } };
      } catch { return none; }
    });
    s.setRequestHandler("prompts/get", async (req) => {
      const r = promptGet(req.params.name, req.params.arguments ?? {});
      if (!r) throw new ProtocolError(-32602, `Unknown prompt: ${req.params.name}. Use prompts/list.`);
      return r;
    });
    return s;
  };
  const handler: McpHttpHandler = createMcpHandler(factory(false) as never);
  const writeHandler: McpHttpHandler | undefined = o.write ? createMcpHandler(factory(true) as never) : undefined;
  return { handler, writeHandler, close: async () => { await handler.close(); await writeHandler?.close(); } };
}
