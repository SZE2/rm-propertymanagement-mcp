// The tool registry: the tool list (names, descriptions and schemas exactly as the engine published them, from tools.json),
// argument checks, the location argument, dispatch to the TypeScript tools, and the reply envelope (NOT RUN / ERROR). Ported from
// server.py TOOLS / tool_list / call_tool / tools_call / call_log.
import { appendFileSync, mkdirSync, renameSync, statSync, readdirSync, rmSync, lstatSync } from "node:fs";
import path from "node:path";
import type { Ctx } from "./context.ts";
import { liftNotice, maskRaw, piiKey, readResult } from "./deliver.ts";
import { NotRun, ToolError } from "./errors.ts";
import { tDownloadFile, tFindAttachments } from "./files.ts";
import { loadLocations, resolveLocation, tagLocation, tLocations, type Loc } from "./locations.ts";
import { tReportPdf } from "./pdf.ts";
import { tResolve } from "./props.ts";
import { pyStr, repr, type Cell } from "./py.ts";
import { tCount, tQuery, type QueryKw } from "./query.ts";
import { flattenRecipeArgs, hasPeriod, loadRecipes, recipeCatalog, recipeKey, recipeSpec, tFindRecipe, unknownRecipeMsg, jsonStr } from "./recipes.ts";
import { tRunRecipe } from "./recipe_run.ts";
import { tListReports, tReportInfo, tRunReport } from "./reports.ts";
import { whereProblem } from "./rows.ts";
import { readJson } from "./spec.ts";
import { describeModel } from "../tools/describe.ts";
import { enumValues } from "../tools/enums.ts";
import { searchModels } from "../tools/search.ts";

type ToolDef = { name: string; description: string; properties: Record<string, unknown>; required: string[]; fn: string; positional: string[] };
type Meta = { tools: ToolDef[]; LOCATION_ARG: unknown; HIDDEN: string[]; TITLES: Record<string, string>; LOCAL_ONLY: string[]; NO_LOCATION: string[];
  ARG_ALIASES: Record<string, Record<string, string>>; FLAT_ARG: unknown; EMBED_TOOLS: string[]; INSTRUCTIONS: string };
const META = readJson(new URL("./tools.json", import.meta.url).pathname) as Meta;
export const INSTRUCTIONS = META.INSTRUCTIONS, EMBED_TOOLS = new Set(META.EMBED_TOOLS);
const HIDDEN = new Set(META.HIDDEN), NO_LOCATION = new Set(META.NO_LOCATION), LOCAL_ONLY = new Set(META.LOCAL_ONLY);
const DESC_LIMIT = 1900;

type Args = Record<string, any>;
const num = (v: unknown) => (v === undefined || v === null || v === "" ? v : Number(v));
const HANDLERS: Record<string, (ctx: Ctx, a: Args) => Promise<string> | string> = {
  find_recipe: (c, a) => tFindRecipe(c, a.query, a.limit ?? 3),
  run_recipe: (c, a) => tRunRecipe(c, a.name, a.params ?? null, a.all_properties ?? false, a.show ?? 0),
  resolve: (c, a) => tResolve(c, a.term ?? "", a.kind ?? "property", a.property ?? ""),
  search_models: (c, a) => searchModels(c.specDir, a.query, a.limit ?? 8),
  describe_model: (c, a) => describeModel(c.specDir, pyStr(a.model), a.section ?? "summary", a.contains ?? "", Number(a.limit ?? 150)),
  enum_values: (c, a) => enumValues(c.specDir, a.name),
  count: (c, a) => tCount(c, pyStr(a.resource), a.filters ?? ""),
  query: (c, a) => { const { resource, filters, ...kw } = a; return tQuery(c, pyStr(resource), filters ?? "", kw as QueryKw); },
  list_reports: (c, a) => tListReports(c, a.search ?? "", a.limit ?? 20),
  report_info: (c, a) => tReportInfo(c, a.id),
  run_report: (c, a) => { const { id, ...rest } = a; return tRunReport(c, id, rest); },
  find_attachments: (c, a) => { const { source, ids, ...rest } = a; return tFindAttachments(c, source, ids, rest); },
  download_file: (c, a) => tDownloadFile(c, a.file_ref ?? null, a.download_url ?? "", a.mode ?? "auto", a.save_as ?? "", a.return_text ?? true),
  locations: (c) => tLocations(c),
  report_pdf: (c, a) => tReportPdf(c, a.report, a.properties ?? "", a.parameters ?? "", a.save_as ?? ""),
  read_result: (c, a) => readResult(c, a.result_id, a.offset ?? 0, a.limit ?? 0, a.columns ?? "", a.max_chars ?? 20000),
};
const NUMERIC = new Set(["limit", "show", "max_records", "page_size", "parallel", "top", "offset", "max_chars"]);

/** Every param name (and old alias) of any recipe, plus period: the only top-level names run_recipe accepts besides its own. */
function recipeArgNames(root: string): string[] {
  const out: string[] = [];
  for (const r of loadRecipes(root)) {
    const spec = recipeSpec(r), names = [...Object.keys(spec), ...Object.values(spec).flatMap((p) => p.aliases ?? []), ...(hasPeriod(r.params ?? {}) ? ["period"] : [])];
    for (const k of names) if (!out.includes(k)) out.push(k);
  }
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
function toolDesc(root: string, name: string, desc: string): string {
  if (name !== "run_recipe") return desc;
  const head = "Rent Manager: run a ready-made recipe (tenants, delinquency, vacancy, units, rent roll, P&L/NOI, ledgers, GL). " +
    "If one fits, call it directly; find_recipe is optional. Params go in params or at top level; property takes a name or ID; " +
    "date-range recipes take period (ytd|t12|last_month|2026-09|'Q3 2026'|2025). Report recipes take report_params='Key,Value;..'. " +
    "Other reports (balance sheet...): list_reports + run_report.\nRecipes:\n";
  return head + recipeCatalog(root, DESC_LIMIT - head.length - 20);
}

/** tools/list, exactly as the engine published it. */
export function toolList(ctx: Ctx): Record<string, unknown>[] {
  return META.tools.map((t) => {
    const props: Record<string, unknown> = Object.fromEntries(Object.entries(t.properties).filter(([k]) => !HIDDEN.has(k)));
    if (!NO_LOCATION.has(t.name)) props.location = META.LOCATION_ARG;
    const schema: Record<string, unknown> = { type: "object", properties: props, required: t.required };
    if (t.name === "run_recipe") { for (const k of recipeArgNames(ctx.root)) if (!(k in props)) props[k] = META.FLAT_ARG; schema.additionalProperties = false; }
    const title = META.TITLES[t.name] ?? t.name;
    return { name: t.name, title, description: toolDesc(ctx.root, t.name, t.description), inputSchema: schema,
      annotations: { title, readOnlyHint: true, idempotentHint: true, openWorldHint: !LOCAL_ONLY.has(t.name) } };
  });
}

const paramLine = (name: string, p: { type?: string; default?: unknown; description?: string }) =>
  `${name} (${p.type ?? "str"}${"default" in p ? (p.default !== "" ? `, default ${jsonStr(p.default)}` : ", optional") : ", REQUIRED"})${p.description ? ": " + p.description : ""}`;
/** Whole numbers in tool arguments become Python ints (bigint), as json.loads gives them; other values keep their JSON form. */
const ints = (v: unknown): any => (typeof v === "number" && Number.isInteger(v) ? BigInt(v) : Array.isArray(v) ? v.map(ints)
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, ints(x)])) : v);

/** query spellings agents guess. "Field desc" in sort/orderby = -Field. limit = rows wanted in the answer: top when a local step
 *  (sort, group, filter, total, descending non-date order) must see every row first, else max_records (reads no more than needed). */
function queryArgs(args: Args) {
  for (const k of ["sort", "orderby"]) if (typeof args[k] === "string")
    args[k] = args[k].split(",").map((c: string) => c.replace(/^\s*[-+]*([\w.]+)\s+(asc|desc)(?:ending)?\s*$/i, (_, f, d) => (d.toLowerCase() === "desc" ? "-" : "") + f)).join(",");
  if (!("limit" in args)) return;
  if (!(Number(args.limit) > 0)) { delete args.limit; return; }   // 0, -1, "all" = no limit
  const local = ["sort", "group_by", "sum", "where", "first_per", "count_distinct", "summary"].some((k) => args[k]) || /^\s*-(?!.*date)/i.test(String(args.orderby ?? ""));
  const to = local ? "top" : "max_records";
  if (!(to in args)) { args[to] = args.limit; delete args.limit; }
}

/** One tool call -> its text (throws ToolError / NotRun like the engine's call_tool). */
export async function callTool(ctx0: Ctx, name: string, args0: Args = {}): Promise<string> {
  const def = META.tools.find((t) => t.name === name), handler = HANDLERS[name];
  if (!def || !handler) throw new ToolError(`Unknown tool '${name}'`);
  let args: Args = Object.fromEntries(Object.entries(ints(args0 ?? {}) as Args).filter(([, v]) => v !== null && v !== undefined));
  maybePrune(ctx0);
  let locArg = args.location; delete args.location;
  if (NO_LOCATION.has(name)) locArg = undefined;
  for (const [a, b] of Object.entries(META.ARG_ALIASES[name] ?? {})) if (a in args && !(b in args)) { args[b] = args[a]; delete args[a]; }
  if (name === "query") queryArgs(args);
  if (name === "run_recipe") {
    args = flattenRecipeArgs(ctx0.root, args);
    const recs = loadRecipes(ctx0.root);
    if (!(args.name === undefined || args.name === null || args.name === "") && !recs.some((r) => recipeKey(r.name) === recipeKey(args.name)))
      throw new NotRun(unknownRecipeMsg(ctx0, args.name, recs.map((r) => r.name), args));   // before the argument check: other args may suit the right tool
    const r = recs.find((x) => recipeKey(x.name) === recipeKey(args.name ?? "")), p = args.params;
    if (r && p && typeof p === "object" && !Array.isArray(p)) {   // a param the recipe does not take: nothing ran, so NOT RUN (not an error)
      const spec = recipeSpec(r), known = new Set(["period", ...Object.keys(spec), ...Object.values(spec).flatMap((s) => s.aliases ?? [])].map((k) => k.toLowerCase()));
      const badP = Object.keys(p).filter((k) => !known.has(k.toLowerCase()));
      if (badP.length) {
        const elsewhere = badP.map((k) => [k, recs.filter((x) => x !== r && Object.keys(recipeSpec(x)).some((n) => n.toLowerCase() === k.toLowerCase())).map((x) => x.name)] as const)
          .filter(([, ns]) => ns.length).map(([k, ns]) => ` '${k}' is a param of ${ns.join(", ")}, not of ${r.name}.`).join("");
        throw new NotRun(`Unknown param(s) ${pyStr(badP)} for ${r.name}; nothing was run.${elsewhere} Params: ${Object.entries(spec).map(([k, v]) => paramLine(k, v)).join("; ") || "none"}. ` +
          `${r.description ? `About ${r.name}: ${r.description} ` : ""}e.g. run_recipe(name='${r.name}', params={${Object.keys(spec).slice(0, 2).map((k) => `'${k}': ...`).join(", ")}})`);
      }
    }
  }
  const bad = Object.keys(args).filter((k) => !(k in def.properties));
  if (bad.length && name === "run_recipe") {
    const r = loadRecipes(ctx0.root).find((x) => recipeKey(x.name) === recipeKey(args.name ?? ""));
    if (r) {
      const spec = recipeSpec(r);
      throw new ToolError(`Unknown argument(s) ${repr(bad)}: not params of recipe ${r.name}. Its params: ${Object.entries(spec).map(([k, v]) => paramLine(k, v)).join("; ") || "none"}. Allowed arguments: name, params, show, location. ` +
        `e.g. run_recipe(name='${r.name}', params={${Object.keys(spec).slice(0, 2).map((k) => `'${k}': ...`).join(", ")}})`);
    }
  }
  if (bad.length) throw new ToolError(`Unknown argument(s) ${repr(bad)}. Allowed: ${[...Object.keys(def.properties), "location"].filter((k) => !HIDDEN.has(k)).join(", ")}`);
  const missing = def.positional.filter((k) => !(k in args));   // the engine's own TypeError for a missing required argument
  if (missing.length) throw new TypeError(`${def.fn}() missing ${missing.length} required positional argument${missing.length > 1 ? "s" : ""}: ${missing.map((k) => `'${k}'`).join(missing.length > 2 ? ", " : " and ").replace(/, ('[^']*')$/, ", and $1")}`);
  const badWhere = typeof args.where === "string" ? whereProblem(args.where) : "";
  if (badWhere) throw new NotRun(`${badWhere}; nothing was run.`);
  let loc: Loc | null = locArg === undefined || locArg === null || locArg === "" ? null : await resolveLocation(ctx0, locArg);
  if (loc?.default) loc = null;   // the default location needs no override (and keeps local/aliases.json valid)
  const ctx: Ctx = loc ? { ...ctx0, location: loc.id } : ctx0;
  if (EMBED_TOOLS.has(name)) delete args.embed;   // handled by the hosted server (it attaches the saved file)
  for (const k of NUMERIC) if (k in args && name !== "run_recipe") args[k] = num(args[k]);
  if (name === "run_recipe" && "show" in args) args.show = num(args.show);
  if ((name === "run_report" || name === "report_pdf") && args.parameters && typeof args.parameters === "object" && !Array.isArray(args.parameters))
    args.parameters = new Map(Object.entries(args.parameters)) as Cell;   // a dict of report options, as the engine received it
  let out = await handler(ctx, args);
  out = liftNotice(out);
  return loc ? tagLocation(out, loc) : out;
}

/** tools/call: the reply envelope. A caller mistake is a normal result starting NOT RUN (some clients pause a server after errors). */
export async function toolsCall(ctx: Ctx, name: string, args: Args = {}): Promise<{ content: { type: "text"; text: string }[]; isError: boolean }> {
  const t0 = ctx.now().getTime();
  let text: string, err = false, notRun = false;
  try { text = await callTool(ctx, name, args); }
  catch (e) {
    if (e instanceof NotRun) { text = `NOT RUN: ${e.message}`; notRun = true; }
    else if (e instanceof ToolError) { text = `ERROR: ${e.message}`; err = true; }
    else { if (!ctx.hosted) process.stderr.write(`${(e as Error).stack ?? e}\n`); text =   // hosted: never to the logs (an error can hold tenant data)
      `ERROR (internal): ${(e as Error).name}: ${(e as Error).message}`; err = true; }
  }
  const secs = (ctx.now().getTime() - t0) / 1000;
  process.stderr.write(`[rm-mcp] ${name} ${secs.toFixed(2)}s${err ? " ERR" : notRun ? " NOT RUN" : ""}\n`);   // stderr only: stdout carries the protocol
  callLog(ctx, name, args ?? {}, secs, err, text.length, err || notRun ? text : "", notRun);
  return { content: [{ type: "text", text }], isError: err };
}

// ---- call log: one JSON line per call in local/mcp_calls.jsonl (RM_MCP_LOG=path overrides, =off disables); 5 MB rotation
const LOG_PII = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+|\(?\b\d{3}\)?[-. ]\d{3}[-. ]\d{4}\b|\b\d{3}-\d{2}-\d{4}\b|\b\d{9,}\b/g;
const LOG_HOST = /\b[a-z0-9-]+\.(api|rmx)\.rentmanager\.com/gi;   // the address names the company
export function logMask(o: unknown): unknown {
  if (o instanceof Map) o = Object.fromEntries(o);
  if (Array.isArray(o)) return o.map(logMask);
  if (o && typeof o === "object") return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, piiKey(k) && !(v === null || v === "" || v === 0) ? "[masked]" : logMask(v)]));
  if (typeof o === "string") return o.replace(LOG_PII, "[masked]").replace(LOG_HOST, "<company>.$1.rentmanager.com");
  return typeof o === "bigint" ? Number(o) : o;
}
function callLog(ctx: Ctx, tool: string, args: Args, secs: number, err: boolean, chars: number, head: string, notRun: boolean) {
  const p0 = ctx.env.RM_MCP_LOG, p = p0 === undefined ? path.join(ctx.dataDir, "local", "mcp_calls.jsonl") : p0;
  if (["", "off", "0", "false"].includes(p.toLowerCase())) return;
  try {
    mkdirSync(path.dirname(path.resolve(p)), { recursive: true });
    const d = ctx.now(), pad = (n: number) => String(n).padStart(2, "0");
    const rec: Record<string, unknown> = { ts: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`,
      tool, args: logMask(ctx.mask ? maskRaw(ctx, ints(args)) : args), secs: Math.round(secs * 1000) / 1000, isError: err, chars };
    if (notRun) rec.notRun = true;
    if (err || notRun) rec.error = logMask(head.slice(0, 300));
    try { if (statSync(p).size > 5 * 1024 * 1024) renameSync(p, p.replace(/(\.[^./]*)?$/, (x) => ".1" + (x || ".jsonl"))); } catch { /* none yet */ }
    appendFileSync(p, JSON.stringify(rec) + "\n");
  } catch { /* never raises */ }
}

// ---- pruning old saved files (out/ results with our stamp, out/files/ downloads) at most once a day per user
const STAMPED = /_\d{8}-\d{6}(?:-\d+)?\.[A-Za-z0-9]+$/;
export function pruneDownloads(ctx: Ctx, days0?: number): number {
  let days = days0 ?? Number(ctx.env.RM_OUT_KEEP_DAYS ?? "14");
  if (Number.isNaN(days)) days = 14;
  if (days <= 0) return 0;
  const cutoff = ctx.now().getTime() - days * 86400_000;
  let n = 0;
  for (const [d, onlyStamped] of [[ctx.outDir, true], [path.join(ctx.outDir, "files"), false]] as const) {
    let names: string[] = [];
    try { names = readdirSync(d); } catch { continue; }
    for (const nm of names) {
      const fp = path.join(d, nm);
      try { const st = lstatSync(fp); if (st.isFile() && (!onlyStamped || STAMPED.test(nm)) && st.mtimeMs < cutoff) { rmSync(fp); n++; } } catch { /* skip */ }
    }
  }
  return n;
}
function maybePrune(ctx: Ctx) {
  const k = "\u0000pruned", last = (ctx.cache.props.get(k)?.[0] ?? 0) as number, now = ctx.now().getTime() / 1000;
  if (now - last < 86400) return;
  ctx.cache.props.set(k, [now, null]);
  try { pruneDownloads(ctx); } catch { /* never fails a call */ }
}
void loadLocations;
