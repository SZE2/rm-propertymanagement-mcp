// Recipes, part 1 (offline): loading and finding recipes, the catalog, find_recipe, template filling, headline tokens and facts,
// tenant lookup. Ported from server.py load_recipes ... resolve_tenant. Recipe files are plain JSON data (recipes/*.json).
import { readdirSync } from "node:fs";
import path from "node:path";
import type { Ctx } from "./context.ts";
import { fmt } from "./rows.ts";
import { NotRun, ToolError } from "./errors.ts";
import { api, apiError } from "./fetch.ts";
import { didYouMean, getCloseMatches } from "./fuzzy.ts";
import { norm } from "./props.ts";
import { fixed, num, pyStr, round, strRepr, type Cell, type Dict } from "./py.ts";
import { pySum, type Row } from "./rows.ts";
import { paramBlock, propParam, readyCall } from "./reports.ts";
import { conceptLines, index, readJson, suggestionLines, type Report } from "./spec.ts";
import { queryTerms, searchSpec, tokens } from "../tools/search.ts";

export type RecipeParam = { type?: string; default?: unknown; description?: string; aliases?: string[]; advanced?: boolean };
export type Recipe = { name: string; description?: string; use?: string; keywords?: string[]; catalog?: boolean; params?: Record<string, RecipeParam>;
  request?: Record<string, any>; post?: Record<string, any>; headline?: string; facts?: Record<string, string>; report?: string; _file?: string; [k: string]: unknown };

/** Every recipe file, sorted by file name; a broken file is skipped with a note on stderr (never stdout: it carries the protocol). */
export function loadRecipes(root: string): Recipe[] {
  const dir = path.join(root, "recipes"), out: Recipe[] = [];
  let files: string[];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)); } catch { return out; }
  for (const fn of files) {
    try { const r = readJson(path.join(dir, fn)) as Recipe; r._file = fn; out.push(r); }
    catch (e) { process.stderr.write(`bad recipe ${fn}: ${(e as Error).message}\n`); }
  }
  return out;
}

/** [score, recipe] best first: keywords count 3, name/description words 1.5, times the query term weight. */
export function recipeSearch(root: string, query: string): [number, Recipe][] {
  const qt = queryTerms(query), res: [number, Recipe][] = [];
  for (const r of loadRecipes(root)) {
    const terms = new Set([...tokens(r.name), ...tokens(r.description ?? "")]);
    const kw = new Set([...(r.keywords ?? []).flatMap((k) => tokens(k)), ...(r.keywords ?? []).map((k) => k.toLowerCase().replaceAll(" ", ""))]);
    let sc = 0;
    for (const [t, w] of qt) sc += w * (kw.has(t) ? 3 : terms.has(t) ? 1.5 : 0);
    if (sc > 0) res.push([round(sc, 1), r]);
  }
  return res.sort((a, b) => b[0] - a[0]);
}

export const hasPeriod = (spec: Record<string, unknown>) => { const low = new Set(Object.keys(spec).map((k) => k.toLowerCase())); return low.has("start") && low.has("end"); };
/** A JSON value as Python's str() shows it (recipe files hold text, whole numbers and true/false). */
export const jsonStr = (v: unknown) => (v === null || v === undefined ? "None" : v === true ? "True" : v === false ? "False" : String(v));

/** 'Rent Roll' | 'rent-roll' | ' Collections ' -> 'rent_roll' | 'collections'. */
export const recipeKey = (n: unknown) => String(n ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
const REPORT_PARAMS_SPEC: RecipeParam = { type: "str", default: "", description: "Any other option of the built-in report as 'Key,Value;Key2,Value2' (keys from report_info); the report's own defaults apply" };
/** The recipe's params plus, for report recipes, the pass-through `report_params`. */
export function recipeSpec(r: Recipe): Record<string, RecipeParam> {
  const spec = { ...(r.params ?? {}) };
  if (r.request && "report" in r.request && !("report_params" in spec)) spec.report_params = REPORT_PARAMS_SPEC;
  return spec;
}

/** Built-in reports for a recipe-like name -> [reports, exact]: exact when a report's name equals the words (balance_sheet -> BalanceSheet). */
export function builtinReportMatches(ctx: Ctx, words: unknown, n = 3): [Report[], boolean] {
  let reps: Report[];
  try { reps = index(ctx.specDir).reports; } catch (e) { if (e instanceof ToolError) return [[], false]; throw e; }
  const key = String(words).toLowerCase().replace(/[\s_-]+/g, ""), exact = reps.filter((r) => r.name.toLowerCase().replace(/[\s_-]+/g, "") === key);
  const byId = new Map(reps.map((r) => [r.id, r]));
  const hits = searchSpec(ctx.specDir, String(words).replace(/[_-]+/g, " "), "reports", n).filter(([, h]) => byId.has(h)).map(([, h]) => byId.get(h)!);
  return [[...exact, ...hits.filter((r) => !exact.includes(r))].slice(0, n), exact.length > 0];
}

/** basis param -> [eBasis value or "", label]: Cash=2, Accrual=1; unspecified keeps Rent Manager's default (Cash). */
export function parseBasis(v: unknown): [bigint | "", string] {
  const t = String(v || "").trim().toLowerCase();
  if (["", "default", "none"].includes(t)) return ["", "Cash (Rent Manager default)"];
  if (t === "cash" || t === "2") return [2n, "Cash"];
  if (t === "accrual" || t === "1") return [1n, "Accrual"];
  throw new NotRun("basis must be Cash or Accrual, e.g. params={'basis': 'Accrual'}");
}

const blankArg = (v: unknown) => v === null || v === undefined || v === "";
/** A ready run_report call carrying over what a wrong run_recipe call asked for (basis, as_of, property). */
export function reportCall(ctx: Ctx, rep: Report, args: Record<string, unknown> | null = null): string {
  let a: Record<string, unknown> = { ...(args ?? {}) };
  if (a.params && typeof a.params === "object" && !Array.isArray(a.params)) { const p = a.params as Record<string, unknown>; delete a.params; a = { ...p, ...a }; }
  a = Object.fromEntries(Object.entries(a).map(([k, v]) => [String(k).toLowerCase(), v]));
  const keys = new Map((rep.params ?? []).filter((p) => p.key).map((p) => [p.key.toLowerCase(), p.key]));
  const rpb = /(?:^|;)\s*basis\s*,\s*([^;]+)/i.exec(String(a.report_params || ""));
  if (blankArg(a.basis) && rpb) a.basis = rpb[1].trim();
  const pars: string[] = [];
  if (!blankArg(a.basis) && keys.has("basis")) {
    let b: bigint | "" = "";
    try { b = parseBasis(a.basis)[0]; } catch (e) { if (!(e instanceof ToolError)) throw e; }
    if (b !== "") pars.push(`${keys.get("basis")},${b}`);
  }
  const asof = a.as_of || a.asofdate;
  if (!blankArg(asof) && keys.has("asofdate")) pars.push(`${keys.get("asofdate")},${jsonStr(asof)}`);
  const prop = a.property;
  if (!pars.length && blankArg(prop)) return readyCall(ctx, rep);
  const pp = propParam(rep) ? (!blankArg(prop) ? `, property=${strRepr(jsonStr(prop))}` : ", property='...'") : "";
  return `run_report(id='${rep.id}'${pars.length ? `, parameters='${pars.join(";")}'` : ""}${pp})`;
}

/** A near-miss recipe name -> the exact call (never run automatically); a built-in report of that name is offered first. */
export function unknownRecipeMsg(ctx: Ctx, name: unknown, recs: string[], args: Record<string, unknown> | null = null): string {
  const cand = getCloseMatches(String(name).toLowerCase(), recs.map((k) => k.toLowerCase()), 1, 0.6);
  let guess = cand.length ? recs.find((k) => k.toLowerCase() === cand[0]) ?? null : null;
  if (!guess) { const hit = recipeSearch(ctx.root, String(name).replaceAll("_", " ")); guess = hit.length ? hit[0][1].name : null; }
  const [reps, exact] = builtinReportMatches(ctx, name);
  if (exact) {
    const rep = reps[0];
    let msg = `Unknown recipe '${name}'. It is a built-in Rent Manager report: ${rep.id} ${rep.name}. Run it with ${reportCall(ctx, rep, args)} (report_info('${rep.id}') lists every option). ` +
      "Recipes are only shortcuts; any standard report runs by name with list_reports + run_report.";
    if (reps.length > 1) msg += ` Related reports: ${reps.slice(1).map((r) => `${r.id} ${r.name}`).join(", ")}.`;
    return msg + ` Recipes: ${recs.join(", ")}\n${paramBlock(ctx, rep)}`;
  }
  const more = reps.length && !cand.length ? ` Built-in reports that may fit: ${reps.map((r) => `${r.id} ${r.name}`).join(", ")}; run one with run_report(id='<id>') (report_info('<id>') lists its options).` : "";
  if (guess) return `Unknown recipe '${name}'. Did you mean run_recipe(name='${guess}')? (not run automatically).${more} Available: ${recs.join(", ")}`;
  return `Unknown recipe '${name}'.${more} Available: ${recs.join(", ")}. e.g. run_recipe(name='${recs[0] ?? "collections"}')`;
}

/** Top-level keys that are params of the named recipe move into params (also a JSON-string or nested params). */
export function flattenRecipeArgs(root: string, args0: Record<string, unknown>): Record<string, unknown> {
  const args = { ...args0 }, recs = new Map(loadRecipes(root).map((r) => [r.name.toLowerCase(), r])), r = recs.get(recipeKey(args.name ?? ""));
  if (!r) return args;
  args.name = r.name;
  const rs = recipeSpec(r), spec = new Set([...Object.keys(rs).map((k) => k.toLowerCase()), ...Object.values(rs).flatMap((p) => (p.aliases ?? []).map((a) => a.toLowerCase()))]);
  if (hasPeriod(r.params ?? {})) spec.add("period");
  let params: unknown = args.params;
  if (typeof params === "string") { try { params = params.trim() ? JSON.parse(params) : {}; } catch { return args; } }
  let p: Record<string, unknown> = { ...((params as Record<string, unknown>) ?? {}) };
  let inner: unknown = p.params;
  if (typeof inner === "string") { try { inner = JSON.parse(inner); } catch { inner = null; } }
  if (inner && typeof inner === "object" && !Array.isArray(inner)) { delete p.params; p = { ...(inner as Record<string, unknown>), ...p }; }
  for (const k of Object.keys(args).filter((k) => !["name", "params", "show", "all_properties"].includes(k) && spec.has(k.toLowerCase())))
    if (!(k in p)) { p[k] = args[k]; delete args[k]; } else delete args[k];
  if (Object.keys(p).length) args.params = p;
  return args;
}

/** One line per recipe: name(params): purpose; total length <= limit (purposes shortened to fit). */
export function recipeCatalog(root: string, limit = 1500): string {
  const lines: [string, string, string][] = [];
  for (const r of loadRecipes(root)) {
    if (r.catalog === false) continue;   // rare recipes stay runnable and findable but are not advertised
    const spec = r.params ?? {}, names = Object.entries(spec).filter(([k, v]) => !["start", "end"].includes(k.toLowerCase()) && !v.advanced).map(([k]) => k);
    if (hasPeriod(spec)) names.splice(names[0] === "property" ? 1 : 0, 0, "period");
    const first = (r.description ?? "").trim().replace(/\.+$/, "").split(/(?<=[a-z)])\.\s|;\s|\s\(/)[0];
    lines.push([`${r.name}(${names.slice(0, 3).join(",")})`, first, r.use ?? ""]);
  }
  const render = (n: number) => lines.map(([h, d, u]) => (u ? `${h}: ${u}` : n && d ? `${h}: ${d.slice(0, n).trimEnd()}` : h)).join("\n");
  let n = 120;
  while (n > 0 && render(n).length > limit) n -= 4;
  return render(Math.max(n, 0));
}

const paramLine = (name: string, p: RecipeParam) => `${name} (${p.type ?? "str"}${"default" in p ? (p.default !== "" ? `, default ${jsonStr(p.default)}` : ", optional") : ", REQUIRED"})${p.description ? ": " + p.description : ""}`;

/** The find_recipe tool. */
export function tFindRecipe(ctx: Ctx, query: string, limit: unknown = 3): string {
  if (/\bpdfs?\b/i.test(query)) {   // PDF export is a tool, not a recipe
    const q = query.replace(/\bpdfs?\b/gi, " ");
    const rid = /rent\s*roll/i.test(q) ? "67" : searchSpec(ctx.specDir, q, "reports", 1)[0]?.[1] ?? "67";
    return `PDF requested: use report_pdf(report=${rid}, properties='name1, name2'): one PDF file per property in out/ (add parameters='Key,Value;...' for report options; report_info(${rid}) lists them).`;
  }
  const hits = recipeSearch(ctx.root, query).slice(0, Math.trunc(Number(limit))), cl = [...conceptLines(ctx.specDir, query), ...suggestionLines(ctx.specDir, query)];
  const [reps, exact] = builtinReportMatches(ctx, query, 1), recipes = loadRecipes(ctx.root);
  const same = recipes.some((r) => recipeKey(r.name).replaceAll("_", "") === query.toLowerCase().replace(/[\s_-]+/g, ""));
  if (exact && !same) cl.unshift(`Built-in report ${reps[0].id} ${reps[0].name} matches by name: ${readyCall(ctx, reps[0])} (report_info('${reps[0].id}') lists its options).`);
  if (!hits.length) return [...cl, `No recipe matches '${query}'. Available: ${recipes.map((r) => r.name).join(", ")}\nOtherwise use search_models / list_reports.`].join("\n");
  const out = hits.map(([, r]) => `${r.name}: ${r.description}\n  params: ${Object.entries(recipeSpec(r)).map(([k, v]) => paramLine(k, v)).join("; ") || "none"}`);
  out.push(`Next: run_recipe(name='${hits[0][1].name}', params={...})`);
  return [...cl, ...out].join("\n");
}

const truthyVal = (v: unknown) => ["true", "1", "yes", "y"].includes(jsonStr(v).toLowerCase());
const emptyVal = (v: unknown) => v === null || v === undefined || v === "";
/** Replace {name} placeholders; null when the template is only a placeholder whose value is empty (the clause is dropped). */
export function fill(template: unknown, values: Map<string, unknown>): unknown {
  if (typeof template !== "string") return template;
  let t = template;
  if (t.startsWith("?") && t.includes("|")) {   // '?flag|clause' keeps the clause only when the flag is true ('?!flag|' when false)
    const cond = t.slice(1, t.indexOf("|")); t = t.slice(t.indexOf("|") + 1);
    if (truthyVal(values.get(cond.replace(/^!+/, ""))) === cond.startsWith("!")) return null;
  }
  const m = /^\{(\w+)\}$/.exec(t);
  if (m && emptyVal(values.get(m[1]))) return null;
  const res = t.replace(/\{(\w+)\}/g, (_, k) => { const v = values.has(k) ? values.get(k) : ""; return v === null || v === undefined ? "" : typeof v === "string" ? v : pyStr(v as Cell); });
  if (/\(\)$|,\s*$|,\)$/.test(res) && [...t.matchAll(/\{(\w+)\}/g)].some(([, k]) => emptyVal(values.get(k)))) return null;   // 'PropertyID,in,({property})' with no property
  return res;
}

// ---- headline + facts: {count} | {sum:Col} {sum$:Col} | {top1:Col} {last:Col} {newest:Col} | {sumif:Col|MatchCol|text} | {pct:a/b} | {name} {name$}
const group3 = (s: string) => s.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
export const money = (x: bigint | number) => { const n = Number(x); return (n < 0 ? "-" : "") + "$" + (() => { const [i, f] = fixed(Math.abs(n), 2).split("."); return group3(i) + "." + f; })(); };
const plain = (x: bigint | number) => { if (typeof x === "bigint") return group3((x < 0n ? -x : x).toString()).replace(/^/, x < 0n ? "-" : "");
  if (Number.isInteger(x)) return (x < 0 ? "-" : "") + group3(BigInt(Math.abs(x)).toString()); const [i, f] = fixed(Math.abs(x), 2).split("."); return (x < 0 ? "-" : "") + group3(i) + "." + f; };
const colCheck = (rows: Row[], col: string) => { if (rows.length && !rows[0].has(col)) throw new ToolError(`unknown column '${col}'. Did you mean: ${didYouMean(col, rows[0].keys())}`); };
const intIfWhole = (v: bigint | number): bigint | number => (typeof v === "bigint" ? v : Number.isInteger(v) ? BigInt(v) : v);
const sumRows = (rows: Row[], col: string, keep: (r: Row) => boolean = () => true) =>
  intIfWhole(((t) => (typeof t === "bigint" ? t : round(t, 2)))(pySum(rows.filter(keep).map((r) => { const n = num(r.get(col)); return n === null || n === 0 ? 0 : n; }))));
export const colSum = (rows: Row[], col: string) => { colCheck(rows, col); return sumRows(rows, col); };

/** The raw value of one token (number, text or null). */
export function evalToken(kind: string, arg: string | undefined, rows: Row[], vals: Map<string, Cell>, facts: Map<string, Cell>): Cell {
  if (kind === "count") return BigInt(rows.length);
  if (kind === "sum") return colSum(rows, arg ?? "");
  if (kind === "sumif") {
    const [col, mcol, text] = [...(arg ?? "").split("|").map((x) => x.trim()), "", "", ""].slice(0, 3);
    colCheck(rows, col); colCheck(rows, mcol);
    return sumRows(rows, col, (r) => { const v = r.get(mcol); return (v === null || v === undefined || v === "" || v === false || v === 0 || v === 0n ? "" : pyStr(v)).toLowerCase().includes(text.toLowerCase()); });
  }
  const cellVal = (v: Cell | undefined): Cell => (v !== undefined && v !== null && typeof v !== "string" && num(v) !== null ? num(v) : v ?? null);
  if (kind === "newest") {
    if (!rows.length) return null;
    colCheck(rows, arg ?? "");
    const dk = ["TransactionDate", "MoveOutDate", "FromDate"].find((k) => rows[0].has(k));
    const s = (r: Row) => { const v = r.get(dk!); return v === null || v === undefined || v === "" ? "" : pyStr(v); };
    return cellVal((dk && s(rows[0]) >= s(rows[rows.length - 1]) ? rows[0] : rows[rows.length - 1]).get(arg ?? ""));
  }
  if (kind === "top1" || kind === "last") {
    if (!rows.length) return null;
    colCheck(rows, arg ?? "");
    return cellVal((kind === "top1" ? rows[0] : rows[rows.length - 1]).get(arg ?? ""));
  }
  if (kind === "pct") {
    const i = (arg ?? "").indexOf("/"), a = i < 0 ? arg ?? "" : arg!.slice(0, i), b = i < 0 ? "" : arg!.slice(i + 1);
    const den = colSum(rows, b.trim());
    return !den ? null : round((100 * Number(colSum(rows, a.trim()))) / Number(den), 1);
  }
  if (facts.has(kind)) return facts.get(kind)!;
  if (vals.has(kind)) return vals.get(kind)!;
  throw new ToolError(`unknown headline token '${kind}'`);
}

function render(kind: string, isMoney: boolean, raw: Cell): string {
  if (raw === null || raw === "") return "n/a";
  if (kind === "pct") return `${fixed(Number(raw), 1)}%`;
  if (typeof raw === "bigint" || typeof raw === "number") return isMoney ? money(raw) : plain(raw);
  return fmt(raw, 80);
}
export const renderHeadline = (template: string, rows: Row[], vals: Map<string, Cell>, facts: Map<string, Cell>) =>
  template.replace(/\{(\w+)(\$?)(?::([^{}]+))?\}/g, (_, k, d, arg) => render(k, d === "$", evalToken(k, arg, rows, vals, facts)));

/** The numbers of a recipe result, one source of truth for the headline and the text. */
export function computeFacts(recipe: Recipe, rows: Row[], vals: Map<string, Cell>, scope: string | null = null): Map<string, Cell> {
  const facts = new Map<string, Cell>([["count", BigInt(rows.length)]]);
  for (const c of String(recipe.post?.sum ?? "").split(",").map((x) => x.trim()).filter(Boolean)) { try { facts.set("sum." + c, colSum(rows, c)); } catch (e) { if (!(e instanceof ToolError)) throw e; } }
  const noi = recipe.post?.noi;
  if (noi) {   // P&L: NOI = income - expense computed here, so the model never subtracts (the grid's TOTAL row mixes both)
    const part = (label: string) => ((t) => (typeof t === "bigint" ? t : round(t, 2)))(pySum(rows.filter((r) => { const v = r.get(noi.label); return (v === null || v === undefined || v === "" ? "" : pyStr(v)).toLowerCase() === String(label).toLowerCase(); })
      .map((r) => { const n = num(r.get(noi.value)); return n === null || n === 0 ? 0 : n; })));
    const inc = part(noi.income), exp = part(noi.expense);
    facts.set("income", inc); facts.set("expense", exp);
    facts.set("noi", typeof inc === "bigint" && typeof exp === "bigint" ? inc - exp : round(Number(inc) - Number(exp), 2));
  }
  for (const [name, tok] of Object.entries(recipe.facts ?? {})) {   // named aliases, e.g. total_owed -> sum:Owed
    const i = tok.indexOf(":");
    facts.set(name, evalToken(i < 0 ? tok : tok.slice(0, i), i < 0 ? "" : tok.slice(i + 1), rows, vals, facts));
  }
  for (const k of ["as_of", "start", "end"]) { const v = vals.get(k); if (v !== undefined && v !== null && v !== "" && v !== false && v !== 0n && v !== 0) facts.set(k, v); }
  if (scope) facts.set("scope", scope);
  return facts;
}

/** tenant param -> names/IDs: a list, a JSON list, or ONE name; several names in a string are separated by ';' ('Last, First' keeps its comma). */
export function tenantTerms(v: unknown): string[] {
  let items: unknown[];
  if (Array.isArray(v)) items = v;
  else {
    const t = (typeof v === "string" ? v : pyStr(v as Cell)).trim();
    if (t.startsWith("[")) { try { items = JSON.parse(t); } catch { items = [t]; } } else items = t.split(";");
  }
  const out = items.map((x) => (typeof x === "string" ? x : pyStr(x as Cell)).trim()).filter(Boolean);
  if (!out.length) throw new ToolError("tenant is empty: give a tenant name or TenantID (several: a list).");
  return out;
}

/** One tenant by ID or name -> [TenantID, label]; several matches ask the user. */
export async function resolveTenant(ctx: Ctx, term0: unknown, propertyIds: Cell[] | null = null): Promise<[Cell, string]> {
  const term = (typeof term0 === "string" ? term0 : pyStr(term0 as Cell)).trim();
  if (/^\d+$/.test(term)) return [BigInt(term), `Tenant ID ${term}`];   // shortcut: ASCII digits only
  let flt = `Name,ct,${term.replaceAll(",", " ")}`;
  if (propertyIds?.length) flt += `;PropertyID,in,(${propertyIds.map((x) => pyStr(x)).join(",")})`;
  const [s, , d] = await api(ctx, "/Tenants", { filters: flt, fields: "TenantID,Name,PropertyID", pageSize: 10n });
  if (s === 204 || d === null || d === "" || (Array.isArray(d) && !d.length)) throw new ToolError(`No tenant matches '${term}'. Try last name only, or resolve(term, kind='tenant').`);
  if (s !== 200) throw new ToolError(apiError(s, d));
  const list = d as Dict[], exact = list.filter((t) => norm(pyStr(t.get("Name") ?? null)) === norm(term));
  if (list.length === 1 || exact.length === 1) { const t = (exact.length ? exact : list)[0]; return [t.get("TenantID")!, `Tenant: ${pyStr(t.get("Name")!)} (ID ${pyStr(t.get("TenantID")!)})`]; }
  throw new ToolError(`'${term}' matches several tenants: ${list.slice(0, 8).map((t) => `${pyStr(t.get("Name") ?? null)}=ID ${pyStr(t.get("TenantID") ?? null)} (property ${pyStr(t.get("PropertyID") ?? null)})`).join("; ")}. Ask the user which, then pass the TenantID.`);
}
