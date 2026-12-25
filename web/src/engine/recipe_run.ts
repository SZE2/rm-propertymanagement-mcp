// Recipes, part 2: running one (params typed and resolved, a report or a query, chunked portfolio runs, bundles of recipes, calc
// columns, extra fetches that add or mark rows, lookups, multi-tenant ledgers with the ledger's own running balance). Ported from
// server.py t_run_recipe ... _ledger_recipe.
import type { Ctx } from "./context.ts";
import { parseDate } from "./dates.ts";
import { clip, deliver, INLINE_RESERVE, liftNotice, MAX_TEXT, save, showPlan } from "./deliver.ts";
import { NotRun, ToolError } from "./errors.ts";
import { api, capKind, capLine, checkFanout, fetchOrdered, isCapped, knownTotal, rowLimit, totalHeader } from "./fetch.ts";
import { allScopeLabel, properties, resolvePropertyIds, scopeWarning } from "./props.ts";
import { fixed, num, pyStr, round, type Cell, type Dict } from "./py.ts";
import { rentTypeLabel } from "./query.ts";
import { findResource, today, validate } from "./resource.ts";
import { carryRecords, flatten, postProcess, pySum, type Row } from "./rows.ts";
import { buildReportParams, propParam, reportBy, runReportChunked, splitChunks, stateReminder, tRunReport, auditNoteFor, type ReportOpts } from "./reports.ts";
import { reportHint } from "./spec.ts";
import { fitLinked, linkField, noteRecords, withLinks } from "./weblinks.ts";
import { loadChargeFamilies } from "./charges.ts";
import path from "node:path";
import { computeFacts, fill, hasPeriod, jsonStr, loadRecipes, money, parseBasis, recipeKey, recipeSpec, renderHeadline, resolveTenant, tenantTerms,
  unknownRecipeMsg, type Recipe, type RecipeParam } from "./recipes.ts";

type Vals = Map<string, any>;
type Opts = ReportOpts & { cap?: string[]; facts?: Map<string, Cell>; headline?: string };
export type RecipeResult = { text: string; headline: string; facts: Map<string, Cell>; scope: string | null; rows?: Row[] | null; params_used?: string; ok?: boolean; label?: string; secs?: number; error?: string };

const blank = (v: unknown) => v === null || v === undefined || v === "";
const secsSince = (ctx: Ctx, t: number) => fixed((ctx.now().getTime() - t) / 1000, 1);
/** str() of a value: whole numbers from tool arguments arrive as bigint (Python int); a JS number is a Python float. */
const pyVal = (v: unknown): string => (typeof v === "string" ? v : v === undefined ? "None"
  : v !== null && typeof v === "object" && !(v instanceof Map) && !Array.isArray(v) ? pyStr(new Map(Object.entries(v)) as Dict) : pyStr(v as Cell));
const used = (parts: string[], more: string) => {
  let out = "Parameters used: ";
  for (let i = 0; i < parts.length; i++) { if (out.length + parts[i].length + 2 > 700) return `${out}; +${parts.length - i} more at defaults (${more})`; out += (i ? "; " : "") + parts[i]; }
  return parts.length ? out : out + "(none)";
};
const LEAD = (l: string) => l.startsWith("CAPPED") || l.startsWith("PARTIAL") || /^MORE: \d+ of \d+ rows shown/.test(l);
/** Puts block at the top of a reply, below any leading CAPPED/PARTIAL/MORE notices. */
export function leadInsert(text: string, block: string): string {
  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length && LEAD(lines[i])) i++;
  return [...lines.slice(0, i), block, ...lines.slice(i)].join("\n");
}

/** A number param: float of the text without $ and commas. */
function paramNum(v: unknown, pname: string, name: string): number {
  const n = num(pyVal(v).replaceAll("$", "").replaceAll(",", "").trim());
  if (n === null) throw new NotRun(`Param '${pname}' must be a number, got '${pyVal(v)}'. e.g. run_recipe(name='${name}', params={'${pname}': 100})`);
  return n;
}

/** The run_recipe tool. */
export async function tRunRecipe(ctx: Ctx, name: unknown, params: unknown = null, allProperties = false, show: unknown = 0): Promise<string> {
  const res = await runRecipeResult(ctx, name, params, allProperties, show);
  let text = res.text;
  if (res.params_used) text = leadInsert(text, res.params_used);   // first, below CAPPED/MORE notices
  const rec = loadRecipes(ctx.root).find((r) => recipeKey(r.name) === recipeKey(String(name)));
  return text + auditNoteFor(rec?.name, rec?.report);
}

/** Runs a recipe: {text, headline, facts, scope, rows, params_used}; the text is rendered from the same facts. */
export async function runRecipeResult(ctx: Ctx, name0: unknown, params0: unknown = null, _all = false, show: unknown = 0): Promise<RecipeResult> {
  const t0 = ctx.now().getTime(), name = String(name0);
  let params0b = params0;
  if (typeof params0b === "string") {
    try { params0b = params0b.trim() ? JSON.parse(params0b) : {}; }
    catch { throw new NotRun("params must be a JSON object, e.g. {\"property\": \"Oak Court\", \"period\": \"last month\"}"); }
  }
  const params: Record<string, unknown> = { ...((params0b as Record<string, unknown>) ?? {}) };
  const all = loadRecipes(ctx.root), recs = new Map(all.map((r) => [r.name, r]));
  const r = recs.get(name) ?? [...recs].find(([k]) => k.toLowerCase() === recipeKey(name))?.[1];
  if (!r) throw new NotRun(unknownRecipeMsg(ctx, name, [...recs.keys()]));
  const spec = recipeSpec(r), gave = new Set(Object.entries(params).filter(([, v]) => !blank(v)).map(([k]) => k.toLowerCase()));
  if (hasPeriod(spec) && !blank(params.period)) {   // one 'period' sets start + end
    const sp = pyVal(params.period).trim(); delete params.period;
    if (/^\d{4}-\d\d-\d\d$/.test(sp)) throw new NotRun(`period takes a month, quarter or year (this_month, last_month, ytd, t12, 2026-09, 'September 2026', 'Q3 2026', 2025); for exact dates pass start and end, e.g. start='${sp}', end='${sp}'.`);
    if (!("start" in params)) params.start = parseDate(sp, today(ctx));
    if (!("end" in params)) params.end = parseDate(sp, today(ctx), true);
    gave.add("start"); gave.add("end");
  }
  delete params.period;
  const lowp = new Map(Object.entries(params).map(([k, v]) => [k.toLowerCase(), v]));
  const amap = new Map(Object.entries(spec).flatMap(([pn, ps]) => (ps.aliases ?? []).map((a): [string, string] => [a.toLowerCase(), pn])));   // old param names -> current
  for (const [a, pn] of amap) { if (lowp.has(a) && !lowp.has(pn.toLowerCase())) lowp.set(pn.toLowerCase(), lowp.get(a)); if (gave.has(a)) gave.add(pn.toLowerCase()); }
  const specLow = new Set(Object.keys(spec).map((s) => s.toLowerCase()));
  const bad = Object.keys(params).filter((k) => !specLow.has(k.toLowerCase()) && !amap.has(k.toLowerCase()));
  if (bad.length) throw new ToolError(`Unknown param(s) ${pyStr(bad)} for ${name}. Params: ${Object.entries(spec).map(([k, v]) => paramLine(k, v)).join("; ")}. e.g. run_recipe(name='${name}', params={${Object.keys(spec).slice(0, 2).map((k) => `'${k}': ...`).join(", ")}})`);
  const vals: Vals = new Map();
  let scope: string | null = null, propIds: Cell[] = [], warn = "", basisLabel = "";
  const ordered = Object.entries(spec).map((e, i) => [e, i] as const).sort((a, b) => Number(a[0][1].type !== "property") - Number(b[0][1].type !== "property") || a[1] - b[1]).map(([e]) => e);
  for (const [pname, p] of ordered) {   // property first (it narrows the tenant search)
    let v: any = lowp.has(pname.toLowerCase()) ? lowp.get(pname.toLowerCase()) : p.default;
    const typ = p.type ?? "str";
    if ((v === undefined || v === null) && !("default" in p)) throw new ToolError(`Missing required param '${pname}': ${p.description ?? ""}. e.g. run_recipe(name='${name}', params={'${pname}': ...})`);
    if (v === undefined) v = null;
    if (typ === "date") v = blank(v) ? "" : parseDate(v, today(ctx), ["end", "end_date", "to", "until"].includes(pname.toLowerCase()));
    else if (typ === "int") v = blank(v) ? "" : BigInt(Math.trunc(paramNum(v, pname, name))) + BigInt(Math.trunc(Number((p as any).offset ?? 0)));
    else if (typ === "number") v = blank(v) ? "" : round(paramNum(v, pname, name) + Number((p as any).offset ?? 0), 2);
    else if (typ === "basis") [v, basisLabel] = parseBasis(v);
    else if (typ === "bool") v = ["1", "true", "yes", "y"].includes(pyVal(v).toLowerCase()) ? "True" : "False";
    else if (typ === "property") {
      if (typeof v === "string" && ["all", "*"].includes(v.toLowerCase())) v = "";
      const [ids, pl] = await resolvePropertyIds(ctx, toCell(v));
      propIds = ids; v = ids.map((x) => pyStr(x)).join(",");
      if (pl) scope = pl + (scope ? "; " + scope : "");
    } else if (typ === "tenant") {
      const ids: Cell[] = [], tls: string[] = [];
      for (const term of tenantTerms(v)) { const [i, tl] = await resolveTenant(ctx, term, propIds); if (!ids.some((x) => pyStr(x) === pyStr(i))) { ids.push(i); tls.push(tl); } }
      if (ids.length > 1 && !r.multi_tenant) throw new ToolError(`${name} takes one tenant per call.`);
      v = ids[0];
      vals.set("_tenants", ids.map((i, k) => [i, tls[k].replace(/^Tenant:? ?/, "")]));
      scope = (scope ? scope + "; " : "") + tls.join("; ");
    }
    vals.set(pname, v);
  }
  vals.set("as_of_is_today", blank(vals.get("as_of")) || vals.get("as_of") === today(ctx) ? "True" : "False");
  if (!scope) {
    if (r.heavy && Object.values(spec).some((p) => p.type === "property")) warn = scopeWarning(`Recipe ${name}`);
    scope = await allScopeLabel(ctx);
  }
  const req = r.request!;
  vals.set("_scope", scope);
  if ("bundle" in req) {
    const res = await runBundle(ctx, r, vals, show, t0);
    res.params_used = recipeUsed(r, spec, vals, lowp, gave, basisLabel);
    return res;
  }
  const opts: Opts = { no_small_grids: Boolean(r.no_small_grids), no_total: Boolean(r.no_total) };
  const post: Record<string, any> = Object.fromEntries(Object.entries(r.post ?? {}).map(([k, v]) => [k, typeof v === "string" ? fill(v, vals) : v]));
  const common = { columns: post.columns ?? "", group_by: post.group_by ?? "", sum: post.sum ?? "", sort: post.sort ?? "", top: post.top ?? 0, where: post.where ?? "", show };
  let res: string;
  if ("report" in req) {
    let rp = new Map<string, Cell>(Object.entries(req.parameters ?? {}).map(([k, v]) => [k, fill(v, vals) as Cell]).filter(([, v]) => v !== null && v !== undefined) as [string, Cell][]);
    if (!blank(vals.get("report_params"))) {   // any other report option, checked against the report's parameter list
      let rep;
      try { rep = reportBy(ctx, req.report); } catch (e) { if (e instanceof NotRun) throw new ToolError(`Recipe ${r.name} cannot run its report on this Rent Manager: ${e.message}`); throw e; }
      for (const [k, v] of Object.entries(buildReportParams(ctx, rep, vals.get("report_params")))) rp.set(k, v);   // the caller's own options: a mistake here is NOT RUN
      basisLabel = sentBasisLabel(spec, req, rp, basisLabel);
    }
    let pre: [Cell, string] | undefined;
    const pkeys = Object.entries(req.parameters ?? {}).filter(([, v]) => typeof v === "string" && v.includes("{property}")).map(([k]) => k);
    try {   // from here a NotRun comes from the recipe's own report parameters: a real error
      if (Math.trunc(Number(r.chunks || 1)) > 1 && !propIds.length && req.grid && pkeys.length === 1 && !rp.has(pkeys[0])) {
        let props: { id: Cell; active?: Cell }[] = [];
        try { props = await properties(ctx, true); } catch (e) { if (!(e instanceof ToolError)) throw e; }   // never the alias file; on failure unchunked
        const chunks = splitChunks(props, Number(r.chunks));
        if (chunks.length > 1) {   // a portfolio-wide run: split the property list
          const rep = reportBy(ctx, req.report);
          pre = await runReportChunked(ctx, rep, buildReportParams(ctx, rep, rp), propParam(rep) || pkeys[0], chunks, req.grid);
        }
      }
      res = await tRunReport(ctx, reportBy(ctx, req.report).id, { parameters: rp, property: "", grid: req.grid ?? "", rename: post.rename ?? null, save_as: name, ...common }, null, opts, pre);
    } catch (e) {
      if (e instanceof NotRun) throw new ToolError(`Recipe ${r.name} cannot run its report on this Rent Manager: ${e.message}`);
      throw e;
    }
    const sc = "Scope: " + scope!.replaceAll("\\", "/") + (basisLabel ? "\nBasis: " + basisLabel : "");
    res = res.replace(/Scope: [^\n]*/, () => sc);
  } else {
    const qd = req.query, flt = (qd.filters ?? []).map((c: string) => fill(c, vals)).filter(Boolean).join(";");
    res = r.multi_tenant ? await ledgerRecipe(ctx, r, vals, flt, post, name, scope!, common, opts) : await queryRenamed(ctx, r, qd, vals, flt, post, name, scope!, common, opts);
  }
  let facts = new Map<string, Cell>(), headline = "";
  if (r.reconcile && opts.rows) {
    try { res += await reconcileRecipes(ctx, r.reconcile as Record<string, any>, vals, opts.rows); }
    catch (e) { if (!(e instanceof ToolError)) throw e; res += `\n(reconciliation not available: ${e.message})`; }
  }
  if (opts.rows !== undefined) {
    facts = opts.facts && opts.facts.size ? opts.facts : computeFacts(r, opts.rows, vals as Map<string, Cell>, scope);
    try {
      if (opts.headline) headline = opts.headline;
      else if (r.headline) headline = renderHeadline(r.headline, opts.rows, vals as Map<string, Cell>, facts);
    } catch (e) { if (!(e instanceof ToolError)) throw e; res += `\n(headline not available: ${e.message})`; }
  }
  let text = `Recipe ${name}. ${(r.answer_hint as string) ?? ""}${warn ? "\n" + warn : ""}\n${res}\n(total ${secsSince(ctx, t0)}s)`;
  if (headline) text = `Answer: ${headline}\n${text}`;
  if (opts.cap?.length) text = opts.cap.join("\n") + "\n" + text;   // CAPPED / PARTIAL lines come FIRST
  text = liftNotice(text);
  return { text, headline, facts, scope, rows: opts.rows ?? null, params_used: recipeUsed(r, spec, vals, lowp, gave, basisLabel) };
}

const toCell = (v: any): Cell => (v === undefined ? null : Array.isArray(v) ? v.map(toCell) : typeof v === "number" && Number.isInteger(v) ? BigInt(v) : v);
const paramLine = (name: string, p: RecipeParam) => `${name} (${p.type ?? "str"}${"default" in p ? (p.default !== "" ? `, default ${jsonStr(p.default)}` : ", optional") : ", REQUIRED"})${p.description ? ": " + p.description : ""}`;

/** The basis label for what is actually sent: report_params may override the report key a basis param fills ('Basis,1'). */
function sentBasisLabel(spec: Record<string, RecipeParam>, req: Record<string, any>, rp: Map<string, Cell>, label: string): string {
  for (const [pname, p] of Object.entries(spec)) {
    if (p.type !== "basis") continue;
    const tok = `{${pname}}`;
    for (const [key, tmpl] of Object.entries(req.parameters ?? {})) {
      if (!(typeof tmpl === "string" && tmpl.includes(tok))) continue;
      const sent = [...rp].filter(([k]) => k.toLowerCase() === key.toLowerCase()).map(([, v]) => pyStr(v));
      if (!sent.length) continue;
      const s = (sent.filter((v) => v.trim()).length ? sent.filter((v) => v.trim()) : [""]).slice(-1)[0];   // empty is not sent: Rent Manager's default
      try { return parseBasis(s)[1]; } catch (e) { if (e instanceof ToolError) return `${key}=${s} (as sent)`; throw e; }
    }
  }
  return label;
}

/** 'Parameters used: ...' + reminder: every recipe param with the value used (defaults marked). */
function recipeUsed(r: Recipe, spec: Record<string, RecipeParam>, vals: Vals, lowp: Map<string, unknown>, gave: Set<string>, basisLabel: string): string {
  const parts: string[] = [];
  for (const [pname, p] of Object.entries(spec)) {
    const typ = p.type ?? "str", given = gave.has(pname.toLowerCase());
    if (pname === "report_params" && !given) continue;
    let v: any = vals.get(pname);
    if (typ === "property" || typ === "tenant") v = given ? lowp.get(pname.toLowerCase()) : typ === "property" ? "all" : v;
    else if (typ === "basis") {
      let d = "";
      try { d = parseBasis(p.default)[1]; } catch (e) { if (!(e instanceof ToolError)) throw e; }
      const lab = (basisLabel || d).replace(/\s*\(Rent Manager default\)/, "");
      parts.push(`${pname}=${lab}${!given && (basisLabel || d) === d ? " (default)" : ""}`);
      continue;
    }
    if (Array.isArray(v)) v = v.map((x) => pyVal(x)).join(", ");
    const w = blank(v) ? "not set" : pyVal(v);
    parts.push(`${pname}=${w.length <= 60 ? w : w.slice(0, 57) + "..."}${given ? "" : " (default)"}`);
  }
  const hasBasis = Object.values(spec).some((p) => p.type === "basis") || pyVal(lowp.get("report_params") || "").toLowerCase().includes("basis");
  return used(parts, `find_recipe('${r.name}')`) + "\n" + stateReminder(hasBasis, Object.values(spec).some((p) => p.type === "date"));
}

/** Compare this recipe's units with another recipe's and say why units differ (never hides a difference). */
async function reconcileRecipes(ctx: Ctx, rec: Record<string, any>, vals: Vals, rows: Row[]): Promise<string> {
  const other = await runRecipeResult(ctx, rec.recipe, { property: vals.get("property") ?? "", as_of: vals.get("as_of") ?? "" }, false, 1);
  const orows = other.rows ?? [], key = (x: Row) => pyStr(x.get("UnitID") ?? null);
  const mine = new Map(rows.filter((x) => !blank(x.get("UnitID"))).map((x) => [key(x), x])), theirs = new Map(orows.map((x) => [key(x), x]));
  const onlyOther = [...theirs].filter(([k]) => !mine.has(k)).map(([, x]) => x), onlyMine = [...mine].filter(([k]) => !theirs.has(k)).map(([, x]) => x);
  const s = (v: Cell | undefined, d = "") => (v === null || v === undefined || v === "" || v === false || v === 0 || v === 0n ? d : pyStr(v));
  const f = (lst: Row[], why: (x: Row) => string) => lst.slice(0, 15).map((x) => `${s(x.get("property"))} ${s(x.get("unit"), "?")} (${why(x)})`).join("; ") + (lst.length > 15 ? ` ... +${lst.length - 15} more` : "");
  const out = [`Reconciliation (${rec.recipe}): ${mine.size} units here vs ${theirs.size} in ${rec.recipe}. Definition used by ${rec.recipe}: ${rec.definition ?? "see that recipe"}`];
  if (!onlyOther.length && !onlyMine.length) out.push("Same units in both.");
  if (onlyOther.length) out.push(`In ${rec.recipe} but NOT here (${onlyOther.length}): ${f(onlyOther, (x) => (rec.why_other ?? "omitted by this report") + (s(x.get("unit_type")) ? `, unit type ${pyStr(x.get("unit_type")!)}` : ""))}`);
  if (onlyMine.length) out.push(`Here but NOT in ${rec.recipe} (${onlyMine.length}): ${f(onlyMine, () => rec.why_mine ?? "excluded by that recipe's scope (inactive property, other rentable item)")}`);
  return "\n" + out.join("\n");
}

/** A bundle recipe: its parts run in parallel; one combined answer (scope, each part's headline, failed parts, the part outputs). */
async function runBundle(ctx: Ctx, r: Recipe, vals: Vals, _show: unknown, t0: number): Promise<RecipeResult> {
  const parts = r.request!.bundle as Record<string, any>[], deadline = Number(ctx.env.RM_DEADLINE ?? "50");
  const one = async (part: Record<string, any>): Promise<RecipeResult> => {
    const p = Object.fromEntries(Object.entries(part.params ?? {}).map(([k, v]) => [k, fill(v, vals)]).filter(([, v]) => !blank(v)));
    const t1 = ctx.now().getTime(), label = part.label || part.recipe;
    let res: RecipeResult;
    try { res = { ...(await runRecipeResult({ ...ctx, linkLines: true }, part.recipe, p, false, part.show ?? 15)), ok: true }; }
    catch (e) { res = { ok: false, text: `FAILED: ${(e as Error).message}`, headline: "", facts: new Map(), scope: null, error: (e as Error).message }; }   // one failed part never hides the others
    return { ...res, label, secs: (ctx.now().getTime() - t1) / 1000 };
  };
  const left = () => Math.max(0.1, deadline - (ctx.now().getTime() - t0) / 1000) * 1000;
  const results: RecipeResult[] = [];
  const tasks = parts.map(one);   // shortcut: at most 8 at a time in Python; bundles have fewer parts than that
  for (let i = 0; i < parts.length; i++) {
    const label = parts[i].label || parts[i].recipe;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((res) => { timer = setTimeout(() => res(null), left()); });
    const x = await Promise.race([tasks[i], late]);
    clearTimeout(timer);
    results.push(x ?? { ok: false, text: "", headline: "", facts: new Map(), scope: null, label, secs: (ctx.now().getTime() - t0) / 1000,
      error: `not finished within ${fixed(deadline, 0)}s; rerun this part alone or with a property filter` });
  }
  const failed = results.filter((x) => !x.ok);
  const out = [`Bundle ${r.name}: ${parts.length} parts run in parallel (${results.length - failed.length} ok, ${failed.length} FAILED). ${(r.answer_hint as string) ?? ""}`,
    `Scope: ${(vals.get("_scope") || (await allScopeLabel(ctx))).replaceAll("\\", "/")}`];
  for (const x of results) { if (!x.ok) out.push(`FAILED part [${x.label}]: ${x.error}`); else if (x.headline) out.push(`Answer [${x.label}]: ${x.headline}`); }
  for (const x of results) out.push(`\n=== ${x.label} (${fixed(x.secs!, 1)}s) ===\n${x.text.replace(/^Answer: [^\n]*\n/m, "")}`);
  out.push(`(bundle total ${secsSince(ctx, t0)}s)`);
  let text = liftNotice(out.join("\n"));
  if (text.length > MAX_TEXT * 3) text = text.slice(0, MAX_TEXT * 3) + "\n...[clipped; each part's full data is in its saved file]";
  return { text, headline: "", scope: vals.get("_scope"),
    facts: new Map<string, Cell>([["parts", new Map(results.map((x) => [x.label!, x.facts as Cell]))], ["failed", failed.map((x) => x.label!)]]) };
}

/** calc = {"newcol": "col" | "a-b" | "pct:a/b"} on one row (pct: percent with 1 decimal, null when b is 0). */
export function applyCalc(row: Row, calc: Record<string, string>) {
  const z = (v: Cell | undefined) => { const n = num(v); return n === null || n === 0 ? 0 : n; };
  for (const [name, expr] of Object.entries(calc)) {
    const e = expr.trim();
    if (e.startsWith("pct:")) {
      const s = e.slice(4), i = s.indexOf("/"), a = i < 0 ? s : s.slice(0, i), b = i < 0 ? "" : s.slice(i + 1), den = num(row.get(b.trim()));
      row.set(name, !den ? null : round((100 * z(row.get(a.trim()))) / den, 1));
    } else if (e.includes("-")) {
      const i = e.indexOf("-"), v = round(z(row.get(e.slice(0, i).trim())) - z(row.get(e.slice(i + 1).trim())), 2);
      row.set(name, Number.isInteger(v) ? BigInt(v) : v);
    } else {
      const v = row.get(e);
      row.set(name, typeof v === "number" && Number.isInteger(v) ? BigInt(v) : v ?? null);
    }
  }
}

function recLimit(ctx: Ctx, qd: Record<string, any>, vals?: Vals): number {
  let mr: unknown = qd.max_records ?? ctx.maxRowsHard;
  if (typeof mr === "string") mr = fill(mr, vals ?? new Map());
  const n = typeof mr === "number" ? mr : typeof mr === "string" && /^\s*[+-]?\d+\s*$/.test(mr) ? parseInt(mr, 10) : NaN;
  return Number.isNaN(n) ? ctx.maxRowsHard : rowLimit(ctx, n);
}

const asRows = (r: { rows: Cell[]; single?: Dict }) => (r.single ? [r.single] : r.rows);
/** post.also: a second fetch that ADDS rows the main filter cannot express; keep = a column that must be truthy. */
async function alsoRows(ctx: Ctx, r: Recipe, qd: Record<string, any>, al: Record<string, any>, vals: Vals, have: Row[], rpath: string, model?: string): Promise<Row[]> {
  const aflt = (al.filters ?? []).map((x: string) => fill(x, vals)).filter(Boolean).join(";"), keyf = al.key ?? "UnitID", keep = al.keep;
  const flds = [qd.fields ?? "", keep].filter(Boolean).join(","), emb = [qd.embeds ?? "", keep].filter(Boolean).join(",");
  const [fl, em, flt, , probs] = validate(ctx, model, flds, emb, aflt, "");
  if (probs.length) throw new ToolError("Recipe also query invalid (fix recipe file): " + probs.join("; "));
  const [rows] = await fetchOrdered(ctx, rpath, { fields: fl, embeds: em, filters: flt, orderingOptions: "" }, { maxRecords: recLimit(ctx, qd) });
  const seen = new Set(have.map((x) => pyStr(x.get(keyf) ?? null))), out: Row[] = [];
  for (const x of asRows(rows)) {
    const f = flatten(x instanceof Map ? x : null);
    if (keep && !truthyC(f.get(keep))) continue;
    if (seen.has(pyStr(f.get(keyf) ?? null))) continue;
    for (const k of fl.split(",")) if (!f.has(k)) f.set(k, null);
    out.push(f);
  }
  void r;
  return out;
}
const truthyC = (v: Cell | undefined) => !(v === null || v === undefined || v === false || v === 0 || v === 0n || v === "" || (Array.isArray(v) && !v.length) || (v instanceof Map && !v.size));

/** post.mark with require: flag rows whose key is in a second fetch whose columns equal every require value (drop_if not truthy). */
async function markHeld(ctx: Ctx, rpath: string, model: string | undefined, qd: Record<string, any>, mk: Record<string, any>, vals: Vals, flat: Row[], defNotes: string[]) {
  const keyf = mk.key ?? "UnitID", drop = mk.drop_if, req = mk.require as Record<string, unknown>;
  const flds = [keyf, ...Object.keys(req), drop].filter(Boolean).join(","), emb = [mk.embeds ?? "", drop].filter(Boolean).join(",");
  const mflt = (mk.filters ?? []).map((x: string) => fill(x, vals)).filter(Boolean).join(";");
  const [fl, em, flt, , probs] = validate(ctx, model, flds, emb, mflt, "");
  if (probs.length) throw new ToolError("Recipe mark query invalid (fix recipe file):\n- " + probs.join("\n- "));
  const [rows] = await fetchOrdered(ctx, rpath, { fields: fl, embeds: em, filters: flt, orderingOptions: "" }, { maxRecords: recLimit(ctx, qd) });
  const hit = new Set<string>();
  for (const x of asRows(rows)) {
    const f = flatten(x instanceof Map ? x : null);
    if (Object.entries(req).every(([k, v]) => pyStr(f.get(k) ?? null) === pyVal(v)) && !(drop && truthyC(f.get(drop)))) hit.add(pyStr(f.get(keyf) ?? null));
  }
  let n = 0;
  for (const f of flat) { const v = hit.has(pyStr(f.get(keyf) ?? null)) && !(mk.unless && truthyC(f.get(mk.unless))) ? 1n : 0n; f.set(mk.col, v); n += Number(v); }
  if (n && mk.note) defNotes.push(mk.note.replace("{n}", String(n)) + (String(vals.get("as_of_is_today")) !== "True" ? " (judged by their unit status TODAY; a past status is not knowable)" : ""));
}

type Ext = { shown?: Row[]; flat?: Row[]; raw?: Cell[]; total?: number; nrec?: number; path?: string; capline?: string; notes?: string[]; newest?: boolean; partial?: boolean; pages?: number; more?: boolean; unknown?: boolean; cap?: string[]; open?: number | null };

/** A recipe query, with renamed columns, extra fetches, marks, lookups and calc columns. ext: collect rows and cap info instead of text. */
async function queryRenamed(ctx: Ctx, r: Recipe, qd: Record<string, any>, vals: Vals, flt: string, post: Record<string, any>, name: string, scope: string,
  common: Record<string, any>, opts: Opts | null = null, ext: Ext | null = null): Promise<string> {
  const t0 = ctx.now().getTime();
  let res;
  try { res = findResource(ctx.specDir, fill(qd.resource, vals) as string); } catch (e) { if (e instanceof NotRun) throw new ToolError(`Recipe query invalid (fix recipe file): ${e.message}`); throw e; }
  const [fl, em, flt2, [lsort0, order], probs] = validate(ctx, res.model, qd.fields ?? "", qd.embeds ?? "", flt, qd.orderby ?? "");
  let lsort = lsort0;
  if (probs.length) throw new ToolError("Recipe query invalid (fix recipe file):\n- " + probs.join("\n- "));
  const prm: Record<string, Cell | undefined> = { fields: fl, embeds: em, filters: flt2, orderingOptions: order };
  const limit = recLimit(ctx, qd, vals), nc = post.newest_first && order === post.newest_first ? post.newest_first : "";   // keep the NEWEST rows under the cap
  const linkKey = linkField(ctx, res.model, fl);   // the ID a link needs, fetched but not shown
  if (linkKey) prm.fields = `${fl},${linkKey}`;
  const [rowsObj, total0, pages] = await fetchOrdered(ctx, res.path, prm, { maxRecords: limit, newestCol: nc, partialOk: true });
  let total = total0;
  if (order && !prm.orderingOptions && !common.sort) lsort = order;
  const rows = asRows(rowsObj), kt = knownTotal(rowsObj, total);
  let capline = "";
  if (rowsObj.partial) capline = `PARTIAL: only the first ${rows.length} of ${kt !== null && kt >= rows.length ? kt : "an unknown number of"} rows were read before Rent Manager stopped. ${rowsObj.partial}`;
  else if (!rowsObj.single && isCapped(rowsObj, total, rows.length)) capline = capLine(ctx, rows.length, kt, capKind(rowsObj, order), res.path, limit);
  if (capline && opts) (opts.cap ??= []).push(capline);
  let flat = rows.map((x) => flatten(x instanceof Map ? x : null));
  for (const f of flat) for (const k of [...fl.split(",").filter(Boolean), ...Object.keys(post.rename ?? {})]) if (!f.has(k)) f.set(k, null);
  const src = { model: res.model, ctrl: res.ctrl, id: res.id };
  noteRecords(ctx, flat, src);
  if (linkKey) for (const f of flat) f.delete(linkKey);
  const al = post.also, defNotes: string[] = [];
  if (al && String(vals.get("as_of_is_today")) === "True") {   // reserved/held units are physically vacant; only knowable for today
    const added = await alsoRows(ctx, r, qd, al, vals, flat, res.path, res.model);
    noteRecords(ctx, added, src);
    flat = [...flat, ...added];
    if (added.length) { total += added.length; defNotes.push(`includes ${added.length} reserved/held unit(s) that the strict vacancy filter leaves out`); }
  } else if (al) {   // a past date: only the strict filter exists; say so with the difference to today (no silent switch)
    let diff: string;
    try { diff = `today's definition would add ${(await alsoRows(ctx, r, qd, al, vals, flat, res.path, res.model)).length} unit(s) that are reserved/held and physically vacant NOW`; }
    catch (e) { if (!(e instanceof ToolError)) throw e; diff = "the difference to today's definition could not be computed"; }
    defNotes.push(`STRICT definition for past as_of ${pyVal(vals.get("as_of"))}: units reserved by a prospect or on a unit-status hold are NOT counted (their past state is unknowable); ${diff}, so this count is NOT comparable to a count for today`);
  }
  for (const [col, mp] of Object.entries((post.value_map ?? {}) as Record<string, Record<string, unknown>>))   // friendly labels for coded columns
    for (const f of flat) { const v = f.get(col); if (f.has(col) && typeof v === "string" && Object.hasOwn(mp, v)) f.set(col, toCell(mp[v])); }
  const fc = post.family_col;   // label rent-family charge rows
  if (fc) { const fam = loadChargeFamilies(path.join(ctx.dataDir, "local", "charge_types.json")); for (const f of flat) f.set(fc.col, rentTypeLabel(fam, f.get(fc.from) ?? null, f.get("TransactionType") ?? "Charge")); }
  const lk = post.lookup;
  if (lk && flat.length) {   // a live join against a small reference table (one extra GET)
    const [ls, , ld] = await api(ctx, "/" + lk.resource, { pageSize: 1000n });
    const ref = new Map<string, Dict>(ls === 200 && Array.isArray(ld) ? (ld as Dict[]).map((x) => [pyStr(x.get(lk.key) ?? null), x]) : []);
    for (const f of flat) {
      const hit = ref.get(pyStr(f.get(lk.col) ?? null));
      for (const [src, dst] of Object.entries(lk.values as Record<string, string>))
        f.set(dst, hit !== undefined && src.startsWith("Is") ? (hit.has(src) ? hit.get(src)! : false) : hit !== undefined ? hit.get(src) ?? null : null);
    }
  }
  const marks = post.mark ?? [];
  for (const mk of (Array.isArray(marks) ? marks : [marks]) as Record<string, any>[]) {   // one mark or a list, in order
    if (!flat.length) break;
    if (mk.when && fill(`?${mk.when}|1`, vals) === null) { for (const f of flat) f.set(mk.col, 0n); continue; }
    if (mk.require) { await markHeld(ctx, res.path, res.model, qd, mk, vals, flat, defNotes); continue; }
    const mflt = (mk.filters ?? []).map((x: string) => fill(x, vals)).filter(Boolean).join(";");
    const [mf, , mflt2, , mprobs] = validate(ctx, res.model, mk.key, "", mflt, "");
    if (mprobs.length) throw new ToolError("Recipe mark query invalid (fix recipe file):\n- " + mprobs.join("\n- "));
    const [mrows] = await fetchOrdered(ctx, res.path, { fields: mf, embeds: "", filters: mflt2, orderingOptions: "" }, { maxRecords: recLimit(ctx, qd) });
    const hit = new Set(asRows(mrows).map((x) => pyStr((x as Dict).get(mk.key) ?? null)));
    if (mk.also && String(vals.get("as_of_is_today")) === "True") {
      for (const x of await alsoRows(ctx, r, { fields: mk.key, max_records: recLimit(ctx, qd) }, mk.also, vals, [], res.path, res.model)) hit.add(pyStr(x.get(mk.key) ?? null));
    } else if (mk.also) {
      let diff: string;
      try { diff = `today's definition would add ${(await alsoRows(ctx, r, { fields: mk.key, max_records: recLimit(ctx, qd) }, mk.also, vals, [], res.path, res.model)).length} reserved/held unit(s) that are physically vacant NOW`; }
      catch (e) { if (!(e instanceof ToolError)) throw e; diff = "the difference to today's definition could not be computed"; }
      defNotes.push(`STRICT vacancy definition for past as_of ${pyVal(vals.get("as_of"))}: units reserved by a prospect or on a unit-status hold are NOT counted; ${diff}, so this is NOT comparable to a count for today`);
    }
    for (const f of flat) f.set(mk.col, hit.has(pyStr(f.get(mk.key) ?? null)) ? 1n : 0n);
  }
  const rename = (post.rename ?? {}) as Record<string, string>;
  let shown: Row[], tot: Row | null, notes: string[];
  if (post.calc) {   // group first, then derived columns, then sort/columns/top/total
    [shown, tot, notes] = postProcess(flat, { rename, group_by: common.group_by, sum_cols: post.group_sum ?? "", where: common.where, running: post.running });
    for (const row of shown) applyCalc(row, post.calc);
    const [s2, t2, n2] = postProcess(shown, { columns: common.columns, sum_cols: common.sum, sort: common.sort || lsort || "", top: common.top });
    shown = s2; tot = t2; notes = [...notes, ...n2];
  } else [shown, tot, notes] = postProcess(flat, { columns: common.columns, rename, group_by: common.group_by, sum_cols: common.sum, sort: common.sort || lsort || "",
    top: common.top, where: common.where, running: post.running, newest_first: post.newest_first || undefined });
  notes = [...notes, ...defNotes];
  const renamed = flat.map((f) => { const m: Row = new Map(); for (const [k, v] of f) m.set(Object.hasOwn(rename, k) ? rename[k] : k, v); return carryRecords(f, m); });
  if (opts) { opts.rows = shown; if (opts.no_total) tot = null; }
  if (ext) { Object.assign(ext, { shown, flat, raw: [...rows], total, nrec: flat.length, path: res.path, capline, notes, newest: rowsObj.newest, partial: Boolean(rowsObj.partial), pages, more: rowsObj.more === true, unknown: kt === null }); return ""; }
  const saved = withLinks(ctx, renamed), linked = withLinks(ctx, shown), [jp, cp] = save(ctx, name, rowsObj.single ?? rowsObj.rows, saved);
  const head = `${res.path}: ${flat.length} of ${kt === null ? "an unknown number of" : total} record(s)${notes.length ? "; " + notes.join("; ") : ""}. Scope: ${scope}`;
  const [lim, large] = showPlan(ctx, common.show, shown.length), [body, nshown, links] = fitLinked(ctx, shown, linked, lim, tot, MAX_TEXT - INLINE_RESERVE - head.length, jp, cp, saved);
  return clip(`${head}\n${body}${links}\n${deliver(ctx, linked, nshown, jp, cp, saved, large)}\n(${secsSince(ctx, t0)}s, ${pages} page(s), live)`);
}

const sumAmount = (rows: Row[]) => { const t = pySum(rows.map((x) => { const n = num(x.get("Amount")); return n === null || n === 0 ? 0 : n; })); return typeof t === "bigint" ? Number(t) : round(t, 2); };
/** The ledger's own current balance (Tenants/{id}); null when it cannot be read. */
async function tenantBalance(ctx: Ctx, tid: Cell): Promise<number | null> {
  try {
    const [s, , d] = await api(ctx, `/Tenants/${Math.trunc(Number(tid))}`, { fields: "TenantID,Balance", embeds: "Balance" }, 20);
    if (s === 200 && d instanceof Map && d.get("Balance") !== null && d.get("Balance") !== undefined) { const n = num(d.get("Balance")); return n; }
  } catch (e) { if (!(e instanceof ToolError)) throw e; }
  return null;
}
/** Sum of Amount over a filtered ledger slice (one call); null when too large or failing. */
async function amountSum(ctx: Ctx, p: string, flt: string): Promise<number | null> {
  let r;
  try { r = await api(ctx, p, { fields: "Amount", filters: flt, pageSize: 20000n }, 30); } catch (e) { if (e instanceof ToolError) return null; throw e; }
  const [s, h, d] = r;
  if (s === 204) return 0;
  if (s !== 200 || !Array.isArray(d) || (totalHeader(h) ?? (d.length >= 20000 ? Infinity : d.length)) > d.length) return null;   // no total and a full page: more may exist
  return sumAmount(d as Row[]);
}
/** Opening balance: what the ledger held before the first listed row, so RunningBalance is the ledger's own balance. */
async function ledgerOpening(ctx: Ctx, tid: Cell, p: string, ext: Ext, since: string, until: string): Promise<number | null> {
  const capped = ext.more || ext.total! > ext.nrec!;
  if (!(capped || since || until)) return 0;
  const listed = sumAmount(ext.flat!);
  if (ext.newest || !capped) {
    const bal = await tenantBalance(ctx, tid), after = until ? await amountSum(ctx, p, `TransactionDate,gt,${until}`) : 0;
    return bal === null || after === null ? null : round(bal - after - listed, 2);
  }
  return since ? amountSum(ctx, p, `TransactionDate,lt,${since}`) : 0;   // oldest slice: everything before the window
}

/** tenant_ledger for one or several tenants: one call per tenant (at most 4 at a time), the ledger's own running balance. */
async function ledgerRecipe(ctx: Ctx, r: Recipe, vals: Vals, flt: string, post: Record<string, any>, name: string, scope: string, common: Record<string, any>, opts: Opts): Promise<string> {
  const t0 = ctx.now().getTime(), qd = r.request!.query;
  const tenants: [Cell, string][] = vals.get("_tenants") ?? [[vals.get("tenant"), `Tenant ID ${pyVal(vals.get("tenant"))}`]];
  if (tenants.length > 25) throw new ToolError(`At most 25 tenants per call (got ${tenants.length}). For a whole property use one built-in report instead: ${reportHint(ctx.specDir, "Transactions")}`);
  for (const [tid] of tenants) checkFanout(ctx, { ctrl: "Tenants", id: pyStr(tid) }, 0, false);
  const limit = rowLimit(ctx, vals.get("max_rows") || 1000), since = vals.get("since") || "", until = vals.get("until") || "";
  const qd1 = { ...qd, max_records: limit }, multi = tenants.length > 1;
  const one = async (t: [Cell, string]): Promise<Ext> => {
    const ext: Ext = {}, o2: Opts = {}, v2 = new Map(vals); v2.set("tenant", t[0]);
    await queryRenamed(ctx, r, qd1, v2, flt, post, name, scope, common, o2, ext);
    ext.cap = o2.cap ?? [];
    ext.open = ext.flat && ext.total ? await ledgerOpening(ctx, t[0], `/Tenants/${Math.trunc(Number(t[0]))}/Transactions`, ext, since, until) : 0;
    return ext;
  };
  const exts: Ext[] = new Array(tenants.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.max(1, Math.min(4, tenants.length)) }, async () => { while (next < tenants.length) { const i = next++; exts[i] = await one(tenants[i]); } }));
  const shown: Row[] = [], raw: Cell[] = [], caps: string[] = [], ends: [string, number][] = [], unknown: string[] = [];
  let totalAll = 0, nrecAll = 0, totalUnknown = false;
  tenants.forEach(([, label], i) => {
    const e = exts[i];
    if (!e.shown?.length && !e.total) { ends.push([label, 0]); return; }
    const op = e.open ?? null;
    if (op === null) unknown.push(label);
    const base = op || 0;
    for (const row of e.shown!) {
      const rb = row.get("RunningBalance");
      if (row.has("RunningBalance") && rb !== null && rb !== undefined) row.set("RunningBalance", round(Number(rb) + base, 2));
      shown.push(multi ? carryRecords(row, new Map<string, Cell>([["Tenant", label], ...row])) : row);
    }
    ends.push([label, round(base + sumAmount(e.flat!), 2)]);
    raw.push(...e.raw!); totalAll += e.total!; nrecAll += e.nrec!; totalUnknown ||= Boolean(e.unknown);
    for (const c of e.cap!) caps.push((multi ? `${label}: ` : "") + c);
    if (e.cap!.length && (e.more || e.total! > e.nrec!) && !e.partial)
      caps[caps.length - 1] += ` The running balance shown is the ledger's own (opening balance ${op !== null ? fixed(op, 2) : "unavailable"} of the older rows included); the older rows are not listed.`;
  });
  if (unknown.length) caps.push(`Opening balance could not be read for ${unknown.join(", ")}: RunningBalance there starts at 0 at the oldest row shown.`);
  for (const c of caps) (opts.cap ??= []).push(c);
  opts.rows = shown;
  if (multi) {
    opts.headline = `${shown.length} ledger transactions for ${tenants.length} tenants (newest first within each tenant); ending balance per tenant: ${ends.map(([l, b]) => `${l} ${money(b)}`).join("; ")}.`;
    opts.facts = new Map<string, Cell>([["transactions", BigInt(shown.length)], ["tenants", BigInt(tenants.length)], ["ending_balances", new Map(ends)], ["scope", scope]]);
  } else if (ends.length) {
    opts.facts = new Map<string, Cell>([["transactions", BigInt(shown.length)], ["ending_balance", ends[0][1]], ["scope", scope]]);
    opts.headline = `${shown.length} ledger transactions (newest first unless oldest_first); ending running balance ${money(ends[0][1])}.`;
  }
  if (!shown.length && !raw.length) return `(no ledger rows for these tenants${since || until ? " in that date range" : ""})\nScope: ${scope}`;
  const linked = withLinks(ctx, shown), [jp, cp] = save(ctx, name, raw, linked);
  const head = `Tenants/{id}/Transactions: ${nrecAll} of ${totalUnknown ? "an unknown number of" : totalAll} record(s) for ${tenants.length} tenant(s). Scope: ${scope}`;
  const [lim, large] = showPlan(ctx, common.show, shown.length), [body, nshown, links] = fitLinked(ctx, shown, linked, lim, null, MAX_TEXT - INLINE_RESERVE - head.length, jp, cp, linked);
  return clip(`${head}\n${body}${links}\n${deliver(ctx, linked, nshown, jp, cp, linked, large)}\n(${secsSince(ctx, t0)}s, live)`);
}
