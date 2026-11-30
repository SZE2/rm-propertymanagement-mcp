// MCP surface: the low-level SDK Server passes the Python engine's tools and skills through unchanged (docs/WEB.md).
import { Server, createMcpHandler, ProtocolError, inputRequired, inputResponse, type McpHttpHandler, type Tool } from "@modelcontextprotocol/server";
import { createHash } from "node:crypto";
import { z } from "zod";
import { PyWorker, WorkerPool, PoolBusy, type Json, type WorkerOptions } from "./worker.ts";
import type { Sessions, Renewal } from "./session.ts";
import { resolveDownload, type Links } from "./links.ts";
import { GUIDE_TOOL } from "./guide.ts";
import { promptGet, promptList } from "./prompts.ts";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

export interface AppOptions extends Omit<WorkerOptions, "dataDir"> {
  dataRoot: string;         // per-user folders live under here
  maxWorkers: number;
  idleMs: number;
  locationOf?: (userKey: string) => string | undefined;   // each user's Rent Manager location (part of their identity)
  companyOf?: (userKey: string) => string | undefined;    // each user's Rent Manager company (part of their identity)
  sessions?: Sessions;      // signed-in users: renew the Rent Manager session with the stored login (absent in dev mode)
  reloginUrl?: (userId: string) => string;
  links?: Links;
  guide?: (userId: string, topic: unknown) => string;   // company_guide: this user's company guide, or the generic stub
  feedback?: (userId: string, f: { kind: string; tool: string; summary: string; details: string }) => string;   // returns the reply text
  // tools ported to TypeScript: name -> runner; null = not available for this user (falls back to the Python worker)
  native?: Record<string, (userId: string, args: Json) => Promise<Json | null>>;            // files a tool saved for the user -> expiring download links instead of server paths   // a fresh single-use re-login link for this user (URL-mode elicitation)
}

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
const renewalError = (r: Renewal) => (r === "invalid" ? text(SIGN_IN_AGAIN) : text(UNAVAILABLE));
const expired = (r: Json) => r.isError === true && JSON.stringify(r.content ?? "").includes("RM_SESSION_EXPIRED");

const anyObj = z.object({}).passthrough();
const noMeta = (p: Json) => { const { _meta, ...rest } = p; return rest; };   // the worker speaks the initialize era

/** Error from a worker -> JSON-RPC error with the worker's own code and words (e.g. -32602 unknown skill). */
function rethrow(e: unknown): never {
  const rpc = (e as { rpc?: { code: number; message: string } }).rpc;
  if (rpc) throw new ProtocolError(rpc.code, rpc.message);
  throw e;
}

// user folder = hash of the full identity: distinct users never share a folder, no path tricks possible
export const userDir = (dataRoot: string, key: string) => `${dataRoot}/u/${createHash("sha256").update(key).digest("hex")}`;

export async function createApp(o: AppOptions) {
  // Catalog worker: no login, no user data. Tool definitions, instructions and the shipped skills come from it.
  const newCatalog = () => new PyWorker({ ...o, dataDir: `${o.dataRoot}/_catalog` });
  let catalogWorker = newCatalog();
  const catalog = () => (catalogWorker.dead ? (catalogWorker = newCatalog()) : catalogWorker);   // restarted if it ever dies
  const init = await catalog().init();
  const pyTools = (await catalog().request("tools/list")).tools as Tool[];
  // the card is optional: without its built file the tools carry no _meta and nothing else changes
  const cardFile = path.join(o.root, "web", "src", "cards", "dist", "table-v3.html");
  const card = existsSync(cardFile) ? readFileSync(cardFile, "utf8") : null;
  const tools = card ? pyTools.map((t) => (CARD_TOOLS.has(t.name) ? { ...t, _meta: { ...t._meta, ui: { resourceUri: CARD_URI }, "ui/resourceUri": CARD_URI } } : t)) : pyTools;
  // the web server adds ready-made questions and auto-complete for their property argument
  const caps = { ...(init.capabilities as Json), prompts: { listChanged: false }, completions: {} };
  const instructions = init.instructions as string;
  const pool = new WorkerPool((key) => new PyWorker({ ...o, company: o.companyOf?.(key) ?? o.company, location: o.locationOf ? o.locationOf(key) : o.location, dataDir: userDir(o.dataRoot, key) }), o.maxWorkers, o.idleMs);

  const factory = (ctx: { authInfo?: { extra?: Record<string, unknown> } }) => {
    const user = ctx.authInfo?.extra?.user as string | undefined;
    const dev = ctx.authInfo?.extra?.dev === true;   // local dev user: no stored login, its token file is managed by hand
    const s = new Server({ name: "rentmanager", version: "0.1.0" }, { capabilities: caps, instructions });
    s.setRequestHandler("tools/list", async () => ({ tools: [...tools, ...(o.guide ? [GUIDE_TOOL] : []), ...(o.feedback ? [FEEDBACK_TOOL] : [])] }));
    s.setRequestHandler("tools/call", async (req, ctx) => {
      if (!user) return { content: [{ type: "text", text: "Not signed in." }], isError: true };
      if (req.params.name === GUIDE_TOOL.name && o.guide) return { content: [{ type: "text", text: o.guide(user, (req.params.arguments as Json | undefined)?.topic) }] } as never;
      if (req.params.name === FEEDBACK_TOOL.name && o.feedback) return sendFeedback(o.feedback, user, (req.params.arguments ?? {}) as Json) as never;
      try {
        const ss = dev ? undefined : o.sessions;
        const p = req.params as Json;
        const params = { name: p.name, arguments: p.arguments ?? {} };   // the worker gets the call only (no _meta, inputResponses, requestState)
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
          const r = await ss.ensure(user);
          if (r === "invalid") return onInvalid() as never;
          if (r !== "ok") return renewalError(r) as never;
        }
        const run = async () => (!dev && (await o.native?.[String(p.name)]?.(user, (p.arguments ?? {}) as Json))) || pool.get(user).request("tools/call", params);
        let res = await run();
        if (ss && expired(res)) {   // the session lapsed anyway: renew once and retry once
          const r = await ss.renew(user);
          if (r === "invalid") return onInvalid() as never;
          if (r !== "ok") return renewalError(r) as never;
          res = await run();
          if (expired(res)) return renewalError("unavailable") as never;
        }
        ss?.touch(user);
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
        if ((e as { rpc?: unknown }).rpc) rethrow(e);
        if (e instanceof PoolBusy) return { content: [{ type: "text", text: "The server is busy answering other requests. Try again in a minute." }], isError: true };
        return { content: [{ type: "text", text: `The Rent Manager engine did not answer (${(e as Error).message}). Try again.` }], isError: true };
      }
    });
    // skills are shipped files (no user data): served by the catalog worker
    for (const m of ["skills/list", "skills/get"]) {   // custom methods: the handler receives params
      s.setRequestHandler(m, { params: anyObj, result: anyObj }, async (params: Json) => {
        try { return await catalog().request(m, noMeta(params)); } catch (e) { rethrow(e); }
      });
    }
    s.setRequestHandler("resources/read", async (req) => {   // spec method: the handler receives the request
      // older card addresses (cached tool lists in chat apps) get the current card too
      if (card && (req.params.uri === CARD_URI || /^ui:\/\/rentmanager\/table-v\d+\.html$/.test(req.params.uri))) return { contents: [{ uri: req.params.uri, mimeType: CARD_MIME, text: card }] } as never;
      try { return (await catalog().request("resources/read", noMeta(req.params as Json))) as never; } catch (e) { rethrow(e); }
    });
    s.setRequestHandler("prompts/list", async () => ({ prompts: promptList() }));
    // Auto-complete a prompt's property argument from THIS user's own property list (their worker, their Rent Manager login).
    s.setRequestHandler("completion/complete", async (req) => {
      const none = { completion: { values: [] as string[], hasMore: false } };
      const { ref, argument } = req.params as { ref: { type: string }; argument: { name: string; value: string } };
      const typed = String(argument?.value ?? "").trim();
      if (!user || ref?.type !== "ref/prompt" || argument?.name !== "property" || typed.length < 2) return none;
      try {
        if (o.sessions && !dev && (await o.sessions.ensure(user)) !== "ok") return none;
        const r = await pool.get(user).request("tools/call", { name: "resolve", arguments: { term: typed.slice(0, 60), kind: "property" } });
        return { completion: { values: completionNames(r), hasMore: false } };
      } catch { return none; }
    });
    s.setRequestHandler("prompts/get", async (req) => {
      const r = promptGet(req.params.name, req.params.arguments ?? {});
      if (!r) throw new ProtocolError(-32602, `Unknown prompt: ${req.params.name}. Use prompts/list.`);
      return r;
    });
    s.setRequestHandler("resources/list", async () => ({ resources: card ? [{ uri: CARD_URI, name: "Rent Manager table", mimeType: CARD_MIME }] : [] }));
    return s;
  };
  const handler: McpHttpHandler = createMcpHandler(factory as never);
  return { handler, pool, close: () => { pool.close(); catalogWorker.kill(); return handler.close(); } };
}
