// Rent Manager's built-in reports: finding one, its parameters in plain words, building and running a report call (also split
// into property chunks for portfolio runs), and the list_reports / report_info / run_report tools. Ported from server.py
// report_by ... _run_report.
import path from "node:path";
import { readFileSync } from "node:fs";
import type { Ctx } from "./context.ts";
import { parseDate } from "./dates.ts";
import { clip, deliver, INLINE_RESERVE, MAX_TEXT, save, showPlan, table } from "./deliver.ts";
import { NotRun, ToolError } from "./errors.ts";
import { api, apiError, isOom } from "./fetch.ts";
import { suggest } from "./fuzzy.ts";
import { allScopeLabel, norm, resolvePropertyIds } from "./props.ts";
import { fixed, parseJson, pyStr, type Cell } from "./py.ts";
import { scopeFromFilters } from "./query.ts";
import { splitTop, today } from "./resource.ts";
import { flatten, postProcess, type Row } from "./rows.ts";
import { index, readJson, type Report, type ReportParam } from "./spec.ts";
import { fitLinked, noteRecords, withLinks } from "./weblinks.ts";
import { searchSpec } from "../tools/search.ts";

const OOM_PREFIX = "Rent Manager ran out of memory on this request (its limit, not a bug here). Narrow it: date range, property, tenant, fewer embeds. ";
const set = (v: unknown) => v !== undefined && v !== null && v !== "";

export function reportBy(ctx: Ctx, idOrName: unknown): Report {
  const i = index(ctx.specDir), key = pyStr(idOrName as Cell).trim();
  for (const r of i.reports)
    if (r.id === key || r.name.toLowerCase() === key.toLowerCase() || r.name.toLowerCase().replaceAll(" ", "") === key.toLowerCase().replaceAll(" ", "")) return r;
  const hits = searchSpec(ctx.specDir, key, "reports", 5).map(([, x]) => x), names = new Map(i.reports.map((r) => [r.id, r.name]));
  throw new NotRun(`Unknown report '${key}'. Close: ${hits.map((h) => `${names.get(h)} (id ${h})`).join(", ") || "use list_reports"}`);
}
export const recipeReport = (ctx: Ctx, req: { report: string }) => reportBy(ctx, req.report).id;

const visible = (rep: Report) => (rep.params ?? []).filter((p) => p.key && !p.hidden);
const isBasis = (p: ReportParam) => String(p.key ?? "").toLowerCase() === "basis" || String(p.enum ?? "").toLowerCase() === "ebasis";
const isDateTyped = (p?: ReportParam | null) => String(p?.type ?? "").toLowerCase() === "date";
const isDate = (p: ReportParam) => { const t = String(p.type ?? "").toLowerCase(); return t === "date" || (t !== "bool" && !p.ids_of && /period|year|month/i.test(p.key ?? "")); };
const isToggle = (p: ReportParam) => String(p.type ?? "").toLowerCase() === "bool" && /inactive|include|exclude|zero|prospect|closed|former|past|hidden|restrict|only/i.test(`${p.key ?? ""} ${p.label ?? ""}`);
export const propParam = (rep: Report) => (rep.params ?? []).find((p) => p.ids_of === "Property")?.key ?? null;
const STD_BASIS: [string, string][] = [["1", "Accrual"], ["2", "Cash"]];   // Rent Manager's eBasis values, when the enum file is missing
const PARAMS_TTL_S = 1800, PARAMS_CAP = 3000, USED_CAP = 700;

const jsStr = (v: unknown) => (v === null || v === undefined ? "None" : v === true ? "True" : v === false ? "False" : String(v));
/** [value, name] of an enum parameter (without excluded values unless every); [] without the enum file. */
function enumPairs(ctx: Ctx, p: ReportParam, every = false): [string, string][] {
  if (!p.enum) return [];
  let vals: unknown;
  try { vals = readJson(path.join(ctx.specDir, "enums", p.enum + ".json")); } catch { return []; }
  const ex = every ? new Set<string>() : new Set((p.exclude ?? []).map(String));
  return (Array.isArray(vals) ? vals : []).filter((e) => e && typeof e === "object" && !Array.isArray(e) && !ex.has(jsStr(e.Value)))
    .map((e): [string, string] => [jsStr(e.Value), jsStr(e.Name)]).slice(0, 12);
}
const dateDefault = (ctx: Ctx, p: ReportParam) => { const d = p.default ?? "", t = today(ctx); return !d ? "blank" : d.includes(" - ") ? `today - today (${t})` : `today (${t})`; };
function enumName(ctx: Ctx, p: ReportParam, v: unknown): string | undefined {
  let m = new Map(enumPairs(ctx, p, true));
  if (!m.size && isBasis(p)) m = new Map(STD_BASIS);
  return m.get(String(v).trim());
}
const basisDefault = (ctx: Ctx, p: ReportParam) => { const d = (p.default ?? "").trim(); return enumName(ctx, p, d) || (d === "" || d === "2" ? "Cash" : d); };
function plainType(p: ReportParam) {
  const t = String(p.type ?? "").toLowerCase();
  if (p.ids_of) return `IDs of ${p.ids_of}${p.multi ? ", list like (1,2)" : ""}`;
  if (p.enum || p.values?.length || isBasis(p)) return "choice";
  return ({ bool: "True/False", date: "date YYYY-MM-DD", int: "whole number", decimal: "number", string: "text" } as Record<string, string>)[t] ?? "value";
}
const word = (ctx: Ctx, p: ReportParam, v: unknown) => { const s = v === null || v === undefined ? "" : String(v); if (s === "") return "blank"; const n = enumName(ctx, p, s); return n ? `${s} = ${n}` : s; };
function paramDesc(ctx: Ctx, p: ReportParam): string {
  const label = String(p.label ?? "");
  let out = `- ${p.key} (${plainType(p)})${label && norm(label).replaceAll(" ", "") !== p.key.toLowerCase() ? ": " + label : ""}.`;
  out += isDateTyped(p) ? ` Default ${dateDefault(ctx, p)} when not set.` : ` Default ${word(ctx, p, p.default)}.`;
  let allowed = enumPairs(ctx, p).map(([a, b]) => `${a} = ${b}`);
  if (!allowed.length && isBasis(p)) allowed = STD_BASIS.map(([a, b]) => `${a} = ${b}`);
  if (!allowed.length && p.values?.length) allowed = p.values.slice(0, 12).map((v) => (String(v) !== "" ? String(v) : "blank"));
  if (!allowed.length && p.enum) allowed = [`see enum_values('${p.enum}')`];
  if (String(p.type ?? "").toLowerCase() === "bool") allowed = ["True", "False"];
  if (allowed.length) out += ` Allowed: ${allowed.join(", ")}.`;
  return out;
}

/** Warnings for the parameters whose value changes what the numbers mean: basis, dates/periods, include/exclude switches. */
export function paramNudges(ctx: Ctx, rep: Pick<Report, "params">): string[] {
  const ps = (rep.params ?? []).filter((p) => p.key && !p.hidden), out: string[] = [], b = ps.find(isBasis);
  if (b) {
    const pairs = enumPairs(ctx, b).length ? enumPairs(ctx, b) : STD_BASIS;
    out.push(`${b.key} changes the numbers: ${pairs.map(([a, c]) => `${a}=${c}`).join(", ")} (default ${basisDefault(ctx, b)}). Choose deliberately and tell the user which basis you used.`);
  }
  const dates = ps.filter(isDate).map((p) => p.key);
  if (dates.length) out.push(`${dates.slice(0, 6).join(", ")} set${dates.length > 1 ? "" : "s"} the period the numbers cover: set ${dates.length > 1 ? "them" : "it"} to what the user asked for and tell the user the period you used.`);
  const tg = ps.filter(isToggle);
  if (tg.length) out.push(`${tg.slice(0, 6).map((p) => p.key).join(", ")} change${tg.length > 1 ? "" : "s"} which records count (default ${tg.slice(0, 6).map((p) => `${p.key}=${word(ctx, p, p.default)}`).join(", ")}): change only on purpose and tell the user.`);
  return out;
}

const shownKey = (ctx: Ctx, rep: Report) => `${ctx.location ?? "None"}\u0000${rep.id}`;
/** True when this report's full parameter list has not been shown recently (first use, or 30 minutes ago). */
export const paramsDue = (ctx: Ctx, rep: Report) => ctx.now().getTime() / 1000 - (ctx.cache.paramsShown.get(shownKey(ctx, rep)) ?? 0) > PARAMS_TTL_S;

/** Every visible parameter of ONE report in plain words, the meaning-changing ones flagged first; bounded to `cap` characters. */
export function paramBlock(ctx: Ctx, rep: Report, cap = PARAMS_CAP): string {
  const head = [`Parameters of ${rep.name} (id ${rep.id}); omit a key to use its default:`, ...paramNudges(ctx, rep).map((n) => "IMPORTANT: " + n)];
  const pk = propParam(rep), tail = pk ? [`Property scope key: ${pk} (run_report also accepts property='name or ID').`] : [];
  const lines: string[] = [], ps = visible(rep);
  let budget = cap - [...head, ...tail].join("\n").length - 80;
  for (let i = 0; i < ps.length; i++) {
    const d = paramDesc(ctx, ps[i]);
    if (d.length + 1 > budget) { lines.push(`... ${ps.length - i} more: report_info('${rep.id}')`); break; }
    lines.push(d); budget -= d.length + 1;
  }
  ctx.cache.paramsShown.set(shownKey(ctx, rep), ctx.now().getTime() / 1000);
  return [...head, ...(lines.length ? lines : ["(no options)"]), ...tail].join("\n");
}

function used(ctx: Ctx, p: ReportParam, v: unknown, isDefault = false): string {
  const s = v === null || v === undefined ? "" : String(v), n = s ? enumName(ctx, p, s) : undefined;
  if (isDefault) return `${n || (isBasis(p) ? basisDefault(ctx, p) : s || "blank")} (default)`;
  if (n) return `${n} (${s})`;
  return s.length <= 60 ? s : s.slice(0, 57) + "...";
}
const usedLine = (parts: string[], more: string) => {
  let out = "Parameters used: ";
  for (let i = 0; i < parts.length; i++) {
    if (out.length + parts[i].length + 2 > USED_CAP) return `${out}; +${parts.length - i} more at defaults (${more})`;
    out += (i ? "; " : "") + parts[i];
  }
  return parts.length ? out : out + "(none)";
};
/** 'Parameters used: ...': every value sent, then every other visible parameter at its default, meaning-changing ones first. */
export function paramsUsed(ctx: Ctx, rep: Report, sent: Record<string, string>, extra?: Record<string, string>): string {
  const by = new Map((rep.params ?? []).filter((p) => p.key).map((p) => [p.key.toLowerCase(), p])), items: [number, string][] = [], seen = new Set<string>();
  for (const [k, v] of Object.entries(sent ?? {})) {
    if (!set(v)) continue;
    seen.add(k.toLowerCase());
    items.push([0, `${k}=${extra && Object.hasOwn(extra, k) ? extra[k] : used(ctx, by.get(k.toLowerCase()) ?? ({} as ReportParam), v)}`]);
  }
  for (const p of visible(rep)) {
    if (seen.has(p.key.toLowerCase())) continue;
    const w = isDateTyped(p) ? `${dateDefault(ctx, p)} (default)` : used(ctx, p, p.default, true);
    items.push([isBasis(p) || isDate(p) || isToggle(p) || p.ids_of === "Property" ? 1 : 2, `${p.key}=${w}`]);
  }
  items.sort((a, b) => a[0] - b[0]);
  return usedLine(items.map(([, t]) => t), `report_info('${rep.id}')`);
}

export const stateReminder = (basis = false, period = false) => {
  const what = [...(basis ? ["basis"] : []), ...(period ? ["period"] : []), "property scope"];
  return `In your answer, tell the user the ${what.length > 1 ? what.slice(0, -1).join(", ") + " and " + what[what.length - 1] : what[0]} these results use.`;
};
export const reportReminder = (rep: Report) => { const ps = visible(rep); return stateReminder(ps.some(isBasis), ps.some(isDate)); };

/** Runs fn(); when it fails and this report's parameter list was not shown recently, the list is added to the message. */
export async function withParams<T>(ctx: Ctx, rep: Report, fn: () => Promise<T>): Promise<T> {
  try { return await fn(); }
  catch (e) {
    if (e instanceof ToolError && paramsDue(ctx, rep)) e.message = `${e.message}\n${paramBlock(ctx, rep)}`;
    throw e;
  }
}

export function tReportInfo(ctx: Ctx, id: unknown): string {
  const rep = reportBy(ctx, id);
  return `Report ${rep.id} ${rep.name}.\n${paramBlock(ctx, rep, 12000)}\nDates: YYYY-MM-DD. Example: run_report(id='${rep.id}', parameters='Key,Value;Key2,Value2'${propParam(rep) ? ", property='...'" : ""})`;
}

function paramSummary(rep: Report, maxn = 6): string {
  const ps = visible(rep).map((p, i) => [p, i] as const).sort((a, b) => (a[0].ids_of === "Property" ? 0 : 1) - (b[0].ids_of === "Property" ? 0 : 1) || a[1] - b[1]).map(([p]) => p);
  return ps.slice(0, maxn).map((p) => `${p.key}=${isDateTyped(p) && set(p.default) ? "today" : set(p.default) ? p.default : ""}`).join(", ") + (ps.length > maxn ? `, +${ps.length - maxn} more` : "");
}
export function readyCall(ctx: Ctx, rep: Report): string {
  const vis = (rep.params ?? []).filter((p) => p.key && !p.hidden && !p.ids_of), ex = vis.find(isBasis) ?? vis[0] ?? null;
  const dv = ex ? (isDateTyped(ex) && set(ex.default) ? today(ctx) : ex.default) : null;
  return `run_report(id='${rep.id}', parameters='${ex ? `${ex.key},${set(dv) ? dv : ""}` : ""}'${propParam(rep) ? ", property='...'" : ""})`;
}
/** The one report a search clearly means (the only hit, or the one whose name equals the words); null for a broad search. */
function singleMatch(words: string, reps: Report[]): Report | null {
  if (reps.length === 1) return reps[0];
  const key = words.toLowerCase().replace(/[\s_-]+/g, ""), exact = reps.filter((r) => r.name.toLowerCase().replace(/[\s_-]+/g, "") === key);
  return exact.length === 1 ? exact[0] : null;
}

export function tListReports(ctx: Ctx, search = "", limit: unknown = 20): string {
  const i = index(ctx.specDir), byId = new Map(i.reports.map((r) => [r.id, r])), n = Math.trunc(Number(limit));
  const ids = search ? searchSpec(ctx.specDir, search, "reports", n).map(([, h]) => h) : i.reports.map((r) => r.id).slice(0, n);
  const rows = ids.map((h) => { const rep = byId.get(h)!; return `${h}  ${rep.name}` + (rep.params?.length ? `  [${paramSummary(rep)}]` : ""); });
  const calls = search ? ids.slice(0, 3).map((h) => readyCall(ctx, byId.get(h)!)) : [];
  let tail = "Next: run_report(id, parameters='Key,Value;...') (report_info(id) for every option and allowed values).";
  if (calls.length) tail = "Ready to run (fill Key,Value from the [params]; omit a key for its default):\n" + calls.join("\n") + "\n" + tail;
  const one = search ? singleMatch(search, ids.map((h) => byId.get(h)!)) : null;
  if (one) tail += "\n" + paramBlock(ctx, one);   // one report is clearly meant: its whole parameter list
  else if (calls.length) {   // a broad search: name the basis choice once when a suggested report has one
    const b = ids.slice(0, 3).flatMap((h) => visible(byId.get(h)!)).find(isBasis);
    if (b) tail += "\n" + paramNudges(ctx, { params: [b] })[0];
  }
  return `Reports (id  name  [parameters = defaults])${search ? ` for '${search}'` : ""}:\n${rows.join("\n") || "(none)"}\n${tail}`;
}

/** (Key, value) when `word` is the name of an allowed value of one of the report's enum parameters ('Accrual' -> Basis 1). */
function enumKeyFor(ctx: Ctx, known: Map<string, ReportParam>, w0: string): [string, Cell] | null {
  const w = w0.trim().toLowerCase();
  for (const p of known.values()) {
    if (!p.enum) continue;
    let vals: Cell;
    try { const t = readFileSync(path.join(ctx.specDir, "enums", p.enum + ".json"), "utf8"); if (t.startsWith("﻿")) continue; vals = parseJson(t); } catch { continue; }   // read as utf-8: a BOM file fails, as before
    for (const e of Array.isArray(vals) ? vals : [])
      if (e instanceof Map && pyStr(e.get("Name") ?? "").trim().toLowerCase() === w && !(p.exclude ?? []).map(String).includes(pyStr(e.get("Value") ?? null))) return [p.key, e.get("Value") ?? null];
  }
  return null;
}

const mdY = (iso: string) => `${iso.slice(5, 7)}/${iso.slice(8, 10)}/${iso.slice(0, 4)}`;
/** parameters 'K,V;K2,V2' or a dict -> {Key: value} with keys checked (any case), dates parsed, lists in parentheses. */
export function buildReportParams(ctx: Ctx, rep: Report, parameters: Cell | undefined): Record<string, string> {
  let items: [string, Cell][];
  if (parameters instanceof Map) items = [...parameters];
  else {
    items = [];
    for (const clause of splitTop(pyStr(parameters || ""))) {
      if (!clause.includes(",")) throw new NotRun(`parameter '${clause}' must be Key,Value`);
      const k = clause.slice(0, clause.indexOf(",")), v = clause.slice(clause.indexOf(",") + 1);
      items.push([k.trim(), v.trim()]);
    }
  }
  const known = new Map((rep.params ?? []).filter((p) => p.key).map((p) => [p.key.toLowerCase(), p]));
  const out: Record<string, string> = {}, probs: string[] = [];
  for (const [k, v0] of items) {
    const p = known.get(String(k).toLowerCase()), ekv = p ? null : enumKeyFor(ctx, known, k);
    if (ekv) { probs.push(`'${k}' is a value of ${ekv[0]}, not a parameter of ${rep.name}: use parameters='${ekv[0]},${pyStr(ekv[1])}' (report_info(${rep.id}) lists all keys)`); continue; }
    if (!p) {
      const ex = [...known.values()].find((x) => !["propertyids", "propownerids"].includes(x.key.toLowerCase()));
      probs.push(`'${k}' is not a parameter of ${rep.name}. Close: ${suggest(k, [...known.values()].map((x) => x.key)).join(", ") || "(see report_info)"}. e.g. parameters='${ex ? `${ex.key},${ex.default || ""}` : "Key,Value"}' (all keys: report_info(${rep.id}))`);
      continue;
    }
    let v: string;
    if (v0 === null || v0 === undefined) v = "";
    else if (Array.isArray(v0)) v = "(" + v0.map((x) => pyStr(x)).join(",") + ")";
    else v = pyStr(v0);
    if (String(p.type).toLowerCase() === "date" && v && !v.includes(" - ") && v.toLowerCase() !== "all") v = parseDate(v, today(ctx));
    else if (v.includes(" - ")) v = v.split(" - ").map((x) => mdY(parseDate(x, today(ctx)))).join(" - ");   // date ranges only parse as MM/DD/YYYY - MM/DD/YYYY
    if ((v.toLowerCase() === "true" || v.toLowerCase() === "false") && String(p.type).toLowerCase() === "bool") v = v[0].toUpperCase() + v.slice(1).toLowerCase();
    if (p.multi && v && !v.startsWith("(") && v.toLowerCase() !== "all") v = "(" + v + ")";
    out[p.key] = v;
  }
  if (probs.length) throw new NotRun("Nothing was run. Fix these and retry:\n- " + probs.join("\n- "));
  return out;
}

const query = (params: Record<string, string>, skip?: string) => Object.entries(params).filter(([k, v]) => set(v) && k !== skip).map(([k, v]) => `${k},${v}`).join(";");
/** One report run: [report JSON, the parameters line sent]. */
export async function runReportRaw(ctx: Ctx, rep: Report, params: Record<string, string>): Promise<[Cell, string]> {
  const q = query(params);
  const [s, , d0] = await api(ctx, `/Reports/${rep.id}/RunReport`, q ? { parameters: q } : {});
  let d = d0;
  if (s === 204) return [new Map(), q];
  if (isOom(s, d)) throw new ToolError(OOM_PREFIX + `For report ${rep.name} (id ${rep.id}): pass property= (PropOwnerIDs / PropertyIDs) for fewer properties, a shorter date range (StartDate/EndDate), ` +
    "or run it one property at a time and combine the results. Other built-in reports for the same data: use list_reports.");
  if (s !== 200 && /can\s*not be returned as json/i.test(apiError(s, d)))   // the report exists only as a printed document
    throw new NotRun(`Report ${rep.name} (id ${rep.id}) has no data form: Rent Manager only produces it as a document, so run_report cannot read it. ` +
      `Nothing was returned. For the document use report_pdf(report='${rep.id}') with the same properties and parameters; ` +
      "for figures to answer from, query the underlying records (search_models) or pick another report (list_reports).");
  if (s !== 200) throw new ToolError("Report failed: " + apiError(s, d));
  if (typeof d === "string") { const t = d; try { d = parseJson(t); } catch { throw new ToolError(`Report returned non-JSON output (${t.length} chars).`); } }
  return [d, q];
}

const MAX_CHUNKS = 4;
/** Properties -> up to 4 lists of IDs, round-robin over ACTIVE properties (the report's own portfolio default covers only those). */
export function splitChunks(props: { id: Cell; active?: Cell }[], k0: number): Cell[][] {
  const k = Math.max(1, Math.min(Math.trunc(k0), MAX_CHUNKS)), ids = props.filter((p) => p.active === undefined || (p.active !== false && p.active !== null && p.active !== 0n && p.active !== 0 && p.active !== "")).map((p) => p.id);
  return Array.from({ length: k }, (_, i) => ids.filter((_, j) => j % k === i)).filter((c) => c.length);
}
/** Report JSON -> {GridName: rows}. */
export function grids(d: Cell): Map<string, Cell[]> {
  if (Array.isArray(d)) return new Map([["Grid1", d]]);
  return new Map([...(d instanceof Map ? d : [])].filter(([, v]) => Array.isArray(v)) as [string, Cell[]][]);
}
/** Runs the report once per property chunk in parallel; a failed chunk is retried once, then the error is raised (never a silently
 *  partial answer). Only the named grid is merged, in chunk order. */
export async function runReportChunked(ctx: Ctx, rep: Report, params: Record<string, string>, pkey: string, chunks: Cell[][], grid: string): Promise<[Cell, string]> {
  const one = async (ids: Cell[]) => {
    const p = { ...params, [pkey]: "(" + ids.map((x) => pyStr(x)).join(",") + ")" };
    try { return await runReportRaw(ctx, rep, p); }
    catch (e) { if (e instanceof NotRun) throw e; return runReportRaw(ctx, rep, p); }   // a report that cannot be read as data gives the same answer again
  };
  const parts = await Promise.all(chunks.map(one)), q = query(params, pkey);
  return [new Map([[grid, parts.flatMap(([d]) => grids(d).get(grid) ?? [])]]), (q ? q + ";" : "") + `${pkey}=(all, ${chunks.length} chunks)`];
}

const AUDIT_NOTE = "Lease audit note: if this is the basis of a lease audit, include rental assistance (RA) charges as rent; rent roll rows can be split " +
  "(tenant row + subsidy row for the same unit), so sum the rows per unit; rent roll has no lease dates or IDs: join to Leases for those.";
export const auditNoteFor = (...names: unknown[]) => (names.some((n) => /rent\s*_?roll|recurring\s*_?charge/i.test(n === null || n === undefined || n === "" ? "" : String(n))) ? "\n" + AUDIT_NOTE : "");

export type ReportArgs = { parameters?: Cell; property?: Cell; grid?: string; columns?: string; rename?: Record<string, string> | null; group_by?: string; sum?: string;
  sort?: string; top?: number | string; where?: string; show?: unknown; save_as?: string };
export type ReportOpts = { rows?: Row[]; no_total?: boolean; no_small_grids?: boolean };

/** The run_report tool. With `opts` (a recipe) the call is not 'direct': no parameter list, the raw query line instead. */
export async function tRunReport(ctx: Ctx, id: unknown, a: ReportArgs = {}, label?: string | null, opts?: ReportOpts, pre?: [Cell, string]): Promise<string> {
  const rep = reportBy(ctx, id);
  if (opts === undefined) return withParams(ctx, rep, () => runReport(ctx, rep, a, label ?? null, undefined, pre, true));
  return runReport(ctx, rep, a, label ?? null, opts, pre, false);
}

async function runReport(ctx: Ctx, rep: Report, a: ReportArgs, label: string | null, opts0: ReportOpts | undefined, pre: [Cell, string] | undefined, direct: boolean): Promise<string> {
  const t0 = ctx.now().getTime(), opts = opts0 ?? {}, params = buildReportParams(ctx, rep, a.parameters), pk = propParam(rep);
  let scope: string | null = null;
  if (pk) {
    const prop = a.property;
    if (!(prop === null || prop === undefined || prop === "" || prop === "all" || prop === "*")) {
      const [ids, sc] = await resolvePropertyIds(ctx, prop); scope = sc;
      params[pk] = "(" + ids.map((x) => pyStr(x)).join(",") + ")";
    } else if (params[pk] && params[pk].toLowerCase() !== "all") scope = await scopeFromFilters(ctx, `PropertyID,in,(${(params[pk].match(/\d+/g) ?? []).join(",")})`);
    else scope = await allScopeLabel(ctx);
  }
  const first = direct && paramsDue(ctx, rep);
  const [d, q] = pre ?? (await runReportRaw(ctx, rep, params));
  const lead = direct ? [paramsUsed(ctx, rep, params), reportReminder(rep)] : [];
  const info = () => (first ? [paramBlock(ctx, rep)] : []);   // built only once nothing can fail: building it marks the list as shown
  const secs = () => fixed((ctx.now().getTime() - t0) / 1000, 1);
  const g = grids(d);
  if (!g.size) return [...lead, `Report ${rep.name} returned no data.\nScope: ${scope || "n/a"}`, ...(direct ? [] : [`Parameters: ${q || "(defaults)"}`]), ...info(), `(${secs()}s, live)`].join("\n");
  const flatAll = new Map([...g].map(([k, v]) => [k, v.map((r) => flatten(r instanceof Map ? r : null))]));
  let gname = a.grid || "";
  if (!gname) { let best = -1; for (const [k, v] of flatAll) if (v.length > best) { best = v.length; gname = k; } }
  if (!flatAll.has(gname)) throw new ToolError(`No grid '${gname}'. Grids: ${[...flatAll.keys()].join(", ")}`);
  const main = flatAll.get(gname)!;
  noteRecords(ctx, main, { report: rep.name, params });
  let [shown, tot, notes] = postProcess(main, { columns: a.columns, rename: a.rename ?? undefined, group_by: a.group_by, sum_cols: a.sum, sort: a.sort, top: a.top, where: a.where });
  opts.rows = shown;   // the facts source for recipes: post-processed rows, before the display limit
  if (opts.no_total) tot = null;
  const saved = withLinks(ctx, main), linked = withLinks(ctx, shown), [jp, cp] = save(ctx, a.save_as || label || rep.name, d, saved);
  const out = [...lead, `Report ${rep.name} (id ${rep.id}): ${gname} has ${main.length} row(s)${notes.length ? "; " + notes.join("; ") : ""}. Scope: ${scope || "n/a"}`];
  if (!direct) out.push(`Parameters: ${q || "(defaults)"}`);
  out.push(...info());
  const others = [...flatAll].filter(([k]) => k !== gname).map(([k, v]) => `${k}(${v.length} rows)`);
  if (others.length) out.push(`Other grids: ${others.join(", ")} (pass grid=...)`);
  for (const [k, v] of flatAll) if (k !== gname && v.length > 0 && v.length <= 5 && !opts.no_small_grids) out.push(`${k}:\n${table(ctx, v, 5)}`);
  if (main.length && !(a.columns || a.group_by)) out.push("Columns: " + [...main[0].keys()].slice(0, 60).join(", "));
  const [lim, large] = showPlan(ctx, a.show, shown.length);
  const [body, nshown, links] = fitLinked(ctx, shown, linked, lim, tot, MAX_TEXT - INLINE_RESERVE - out.join("\n").length, jp, cp, saved);
  out.push(body + links, deliver(ctx, linked, nshown, jp, cp, saved, large), `(${secs()}s, live)`);
  return clip(out.join("\n") + auditNoteFor(rep.name));
}
