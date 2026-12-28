// The count and query tools: one validated, paged read of a resource, local table steps, rent and ledger summaries, history-note
// routing, the scope line and delivery. Ported from server.py scope_from_filters / t_count / summarize_rent / rent_type_label /
// summarize_ledger / tenant_statuses / _date_col / route_history_filters / t_query / _query_one.
import path from "node:path";
import type { Ctx } from "./context.ts";
import { chargeFamily, loadChargeFamilies, type Families } from "./charges.ts";
import { expandDates, parseDate } from "./dates.ts";
import { clip, deliver, liftNotice, MAX_TEXT, INLINE_RESERVE, save, showPlan } from "./deliver.ts";
import { ToolError } from "./errors.ts";
import { api, apiError, capKind, capLine, checkFanout, fetchOrdered, fetchRows, isCapped, knownTotal, rowLimit, totalHeader } from "./fetch.ts";
import { allScopeLabel, properties } from "./props.ts";
import { fixed, keyOf, num, pyStr, round, truthy, type Cell, type Dict } from "./py.ts";
import { findResource, fetchPostCols, normalizeIn, splitTop, today, validate, type Resource } from "./resource.ts";
import { cmpStr, flattenRows, pySum, postProcess, type Row } from "./rows.ts";
import { concepts, modelInfo } from "./spec.ts";
import { fitLinked, linkField, noteRecords, withLinks } from "./weblinks.ts";

const seconds = (ctx: Ctx, t0: number) => fixed((ctx.now().getTime() - t0) / 1000, 1);
const families = (ctx: Ctx): Families | null => loadChargeFamilies(path.join(ctx.dataDir, "local", "charge_types.json"));
const idKey = (ctx: Ctx, r: Resource) => { const mi = r.model ? modelInfo(ctx.specDir, r.model) : null; return mi ? Object.keys(mi.fields)[0] ?? null : null; };

const ID_SCOPE = /(?:^|;)\s*((?:Unit|Tenant|Lease|LeaseRenewal|Owner|Vendor|EntityKey|ParentLease)ID|Unit\.UnitID|Tenant\.TenantID)\s*,\s*(eq|in)\s*,\s*\(?([\d,\s]+)\)?/i;
/** The Scope line for the filters sent: the properties (by name), or the records an ID filter narrows to; null = whole portfolio. */
export async function scopeFromFilters(ctx: Ctx, filters: string, key: string | null = null): Promise<string | null> {
  const f = filters || "";
  let m = /(?:^|;)\s*()PropertyID\s*,\s*(eq|in)\s*,\s*\(?([\d,\s]+)\)?/i.exec(f);
  if (!m) m = /(?:^|;)\s*([\w.]*PropertyID)\s*,\s*(eq|in)\s*,\s*\(?([\d,\s]+)\)?/i.exec(f);
  if (!m) {
    let m2 = ID_SCOPE.exec(f);
    if (!m2 && key && /^\w+ID$/.test(key) && key.toLowerCase() !== "propertyid") m2 = new RegExp(`(?:^|;)\\s*(${key})\\s*,\\s*(eq|in)\\s*,\\s*\\(?([\\d,\\s]+)\\)?`, "i").exec(f);
    if (!m2) return null;
    const ids = m2[3].match(/\d+/g) ?? [];
    return `filtered by ${m2[1]} in (${ids.slice(0, 8).join(",")}${ids.length > 8 ? `,... (${ids.length} ids)` : ""}) (not the whole portfolio)`;
  }
  const ids = (m[3].match(/\d+/g) ?? []).map((x) => BigInt(x)), via = m[1] ? ` (filtered by ${m[1]})` : "";
  let names = new Map<string, string>();
  try { names = new Map((await properties(ctx)).map((p) => [keyOf(p.id), p.name])); } catch (e) { if (!(e instanceof ToolError)) throw e; }
  return "Property: " + ids.map((i) => `${names.get(keyOf(i)) ?? "?"} (ID ${i})`).join(", ") + via;
}

/** The count tool. */
export async function tCount(ctx: Ctx, resource: string, filters = ""): Promise<string> {
  const t0 = ctx.now().getTime(), r = findResource(ctx.specDir, resource);
  if (r.sub_all && !filters) throw new ToolError(`${r.path} across all records is very slow (can time out). Add filters or use ${r.ctrl}/{id}/${r.sub}.`);
  const [, , flt, , probs] = validate(ctx, r.model, "", "", filters);
  if (probs.length) throw new ToolError("Fix and retry:\n- " + probs.join("\n- "));
  const key = idKey(ctx, r);
  const [s, h, d] = await api(ctx, r.path, { filters: flt, pageSize: 1n, ...(key ? { fields: key } : {}) }, 10);
  let n: number | string, how = "";
  if (s === 204) n = 0;
  else if (s !== 200) throw new ToolError(apiError(s, d));
  else if (totalHeader(h) !== null) n = totalHeader(h)!;
  else if (!Array.isArray(d)) n = 1;
  else {   // Rent Manager sent no total: count the rows page by page (only the ID column), up to RM_MAX_ROWS_HARD
    const [rows, tot] = await fetchRows(ctx, r.path, { filters: flt, ...(key ? { fields: key } : {}) }, { maxRecords: ctx.maxRowsHard });
    n = rows.more ? `at least ${rows.rows.length}` : tot;
    how = `; counted page by page (Rent Manager sent no total)${rows.more ? `, stopped at ${ctx.maxRowsHard} (RM_MAX_ROWS_HARD): add filters for an exact count` : ""}`;
  }
  const scope = (await scopeFromFilters(ctx, flt, key)) || (await allScopeLabel(ctx));
  return `count ${r.path}${flt ? " where " + flt : ""} = ${n}\nScope: ${scope}\n(${seconds(ctx, t0)}s, live${how})`;
}

const d10 = (v: Cell | undefined) => Array.from(truthy(v) ? pyStr(v!) : "").slice(0, 10).join("");
const amt = (r: Row, k = "Amount") => { const n = num(r.get(k)); return n === null || n === 0 ? 0 : n; };
const sum2 = (xs: number[]): bigint | number => { const t = pySum(xs); return typeof t === "bigint" ? t : round(t, 2); };   // sum([]) is the int 0, as in Python
const add2 = (a: bigint | number, b: bigint | number): bigint | number => (typeof a === "bigint" && typeof b === "bigint" ? a + b : round(Number(a) + Number(b), 2));

/** Recurring-charge rows -> one row per tenant: tenant and subsidy portions (subsidy IS rent), the effective date, notes. */
export function summarizeRent(ctx: Ctx, flat: Row[], asOf = "", status: Map<string, Cell> | null = null, info?: { not_counted?: [string, string, number][]; stale?: number }): Row[] {
  const td = today(ctx), refIn = asOf ? parseDate(asOf, td) : "", fam = families(ctx);
  const by = new Map<string, { key: [Cell, Cell]; items: [string, Row][] }>(), other = new Map<string, { key: [Cell, Cell]; rows: Row[] }>();
  const notCounted = new Map<string, { c: string; d: string; t: Set<string> }>();
  for (const r of flat) {
    const key: [Cell, Cell] = [r.get("EntityKeyID") ?? null, r.get("UnitID") ?? null], kk = keyOf(key[0]) + "\u0000" + keyOf(key[1]);
    const f = chargeFamily(fam, r.get("ChargeType.Name"), r.get("ChargeType.Description"));
    if (f) { if (!by.has(kk)) by.set(kk, { key, items: [] }); by.get(kk)!.items.push([f, r]); }
    else {
      if (!other.has(kk)) other.set(kk, { key, rows: [] }); other.get(kk)!.rows.push(r);
      const c = truthy(r.get("ChargeType.Name")) ? pyStr(r.get("ChargeType.Name")!) : "", d = truthy(r.get("ChargeType.Description")) ? pyStr(r.get("ChargeType.Description")!) : "";
      const nk = c + "\u0000" + d;
      if (!notCounted.has(nk)) notCounted.set(nk, { c, d, t: new Set() });
      notCounted.get(nk)!.t.add(keyOf(r.get("EntityKeyID")));
    }
  }
  const out: Row[] = [];
  let stale = 0;
  for (const kk of [...by.keys(), ...[...other.keys()].filter((k) => !by.has(k))]) {
    const [tid, uid] = (by.get(kk) ?? other.get(kk))!.key, items = by.get(kk)?.items ?? [], oth = other.get(kk)?.rows ?? [];
    const row: Row = new Map<string, Cell>([["TenantID", tid], ["UnitID", uid], ["rent_as_of", refIn], ["tenant_portion", 0], ["subsidy_portion", 0], ["total_rent", 0], ["charge_types", ""], ["since", ""]]);
    let note = "";
    if (items.length) {
      let ref = refIn;
      if (!ref) { const ends = items.map(([, r]) => d10(r.get("ToDate"))); ref = ends.some((e) => e === "" || e >= td) ? td : ends.reduce((a, b) => (b > a ? b : a)); }
      const eff = items.filter(([, r]) => d10(r.get("FromDate")) <= ref && (!d10(r.get("ToDate")) || d10(r.get("ToDate")) >= ref));
      row.set("rent_as_of", ref);
      if (eff.length) {
        const tenant = sum2(eff.filter(([f]) => f === "rent").map(([, r]) => amt(r))), sub = sum2(eff.filter(([f]) => f === "subsidy").map(([, r]) => amt(r)));
        row.set("tenant_portion", tenant); row.set("subsidy_portion", sub); row.set("total_rent", add2(tenant, sub));
        row.set("charge_types", eff.map(([f, r]) => `${pyStr(r.get("ChargeType.Name") ?? null)} ${fixed(amt(r))}${f === "subsidy" ? " (subsidy)" : ""}`).join(" + "));
        row.set("since", eff.map(([, r]) => d10(r.get("FromDate"))).reduce((a, b) => (b < a ? b : a)));
        const st = status ? status.get(pyStr(tid)) || status.get(keyOf(tid)) || "" : "";
        if (status && pyStr(truthy(st) ? st : "").toLowerCase() === "past" && eff.some(([, r]) => !d10(r.get("ToDate")))) {
          note = "STALE? tenant moved out (status Past) but this rent charge is open-ended"; stale++;
        }
      } else note = `no rent charge in effect on ${ref}`;
    } else {
      row.set("rent_as_of", refIn || "");
      note = "no rent-type charge; other: " + oth.slice(0, 4).map((r) => `${pyStr(r.get("ChargeType.Name") ?? null)} ${fixed(amt(r))}`).join(", ");
    }
    if (status) { const st = status.get(pyStr(tid)); row.set("tenant_status", truthy(st) ? st! : ""); }
    row.set("note", note);
    out.push(row);
  }
  if (info) {
    info.not_counted = [...notCounted.values()].map((x): [string, string, number] => [x.c, x.d, x.t.size]).sort((a, b) => b[2] - a[2]);
    info.stale = stale;
  }
  return out;
}

/** Ledger row label: 'rent (tenant portion)' / 'rent (subsidy portion)' for rent-family charge rows, else ''. */
export function rentTypeLabel(fam: Families | null, description: Cell, transactionType: Cell = "Charge"): string {
  const f = pyStr(transactionType) === "Charge" ? chargeFamily(fam, description, description) : null;
  return f === "rent" ? "rent (tenant portion)" : f === "subsidy" ? "rent (subsidy portion)" : "";
}

/** Ledger rows -> ONE summary row: last rent charge (+ subsidy portion, same date), last payment, balance. */
export function summarizeLedger(ctx: Ctx, flat: Row[]): Row[] {
  const fm = families(ctx), fam = (r: Row) => (r.get("TransactionType") === "Charge" ? chargeFamily(fm, r.get("Description"), r.get("Description")) : null);
  const rentRows = flat.filter((r) => fam(r)), last = rentRows.map((r) => d10(r.get("TransactionDate"))).reduce((a, b) => (b > a ? b : a), "");
  const same = rentRows.filter((r) => d10(r.get("TransactionDate")) === last);
  const tenant = sum2(same.filter((r) => fam(r) === "rent").map((r) => amt(r))), sub = sum2(same.filter((r) => fam(r) === "subsidy").map((r) => amt(r)));
  const pays = flat.filter((r) => r.get("TransactionType") === "Payment");
  const lp = pays.reduce<Row | null>((a, r) => (a === null || d10(r.get("TransactionDate")) > d10(a.get("TransactionDate")) ? r : a), null);   // first of the latest, like max()
  const sid = lp?.get("SubsidyID");
  return [new Map<string, Cell>([["last_rent_charge_date", last], ["tenant_portion", tenant], ["subsidy_portion", sub], ["total_rent", add2(tenant, sub)],
    ["charge_types", same.map((r) => `${pyStr(r.get("Description") ?? null)} ${fixed(amt(r))}`).join(" + ")],
    ["last_payment_date", lp ? d10(lp.get("TransactionDate")) : ""], ["last_payment_amount", lp ? num(lp.get("Amount")) : null],
    ["last_payment_from_subsidy", lp ? !(sid === null || sid === undefined || keyOf(sid) === keyOf(-1n) || sid === "-1") : null],
    ["balance", sum2(flat.map((r) => amt(r)))], ["rows", BigInt(flat.length)]])];
}

/** {str(TenantID): Status} for the tenants (batched in()); null when it cannot be determined (failure or too many). */
export async function tenantStatuses(ctx: Ctx, ids0: Iterable<Cell | undefined>, maxCalls = 25): Promise<Map<string, Cell> | null> {
  const ids = [...new Set([...ids0].filter((i) => i !== null && i !== undefined && i !== "").map((i) => pyStr(i!)))].sort((a, b) => a.length - b.length || cmpStr(a, b));
  if (!ids.length) return new Map();
  if (ids.length > 200 * maxCalls) return null;
  const out = new Map<string, Cell>();
  try {
    for (let i = 0; i < ids.length; i += 200) {
      const [s, , d] = await api(ctx, "/Tenants", { pageSize: 1000n, fields: "TenantID,Status", filters: `TenantID,in,(${ids.slice(i, i + 200).join(",")})` });
      if (s === 200 && Array.isArray(d)) { for (const t of d) out.set(pyStr((t as Dict).get("TenantID") ?? null), (t as Dict).get("Status") ?? null); }
      else if (s !== 204) return null;
    }
  } catch { return null; }
  return out;
}

const modelDateFields = (ctx: Ctx, model?: string) => { const mi = model ? modelInfo(ctx.specDir, model) : null; return Object.keys(mi?.fields ?? {}).filter((n) => n.toLowerCase().endsWith("date") && !n.includes(".")); };
/** The column to order newest-first: the orderby field if it is a date, else the first *Date field requested. */
export function dateCol(fl: string, orderby = ""): string {
  const cols = (fl || "").split(",").filter(Boolean), ob = (orderby || "").replace(/^[-+]+/, "");
  if (ob && ob.toLowerCase().includes("date")) return ob;
  for (const p of ["TransactionDate", "MoveOutDate", "PostDate", "FromDate", "StartDate"]) if (cols.includes(p)) return p;
  return cols.find((c) => c.toLowerCase().endsWith("date")) ?? "";
}

const NESTED_HIST: Record<string, string> = { "tenant.tenantid": "Tenants", "unit.unitid": "Units", "owner.ownerid": "Owners", "vendor.vendorid": "Vendors",
  "property.propertyid": "Properties", "servicemanagerissue.servicemanagerissueid": "ServiceManagerIssues" };
/** HistoryNotes + a nested owner filter (Tenant.TenantID eq|in ...) -> [parent, ids, other filters], or null. */
export function routeHistoryFilters(ctx: Ctx, filters: string): [string, bigint[], string] | null {
  const keep: string[] = [];
  let hit: [string, bigint[]] | null = null;
  for (const clause of splitTop(normalizeIn(expandDates(filters || "", today(ctx))))) {
    const parts = clause.split(","), k = parts[0].trim().toLowerCase();
    if (Object.hasOwn(NESTED_HIST, k)) {
      if (parts.length < 3 || !["eq", "in"].includes(parts[1].trim().toLowerCase()) || hit)
        throw new ToolError(`Filter '${clause}' does not work on the HistoryNotes collection. Use eq/in on ONE of ${Object.keys(NESTED_HIST).join(", ")}, or the sub-resource directly: Tenants/{id}/HistoryNotes.`);
      hit = [NESTED_HIST[k], (parts.slice(2).join(",").match(/\d+/g) ?? []).map((x) => BigInt(x))];
    } else if (clause.trim()) keep.push(clause);
  }
  if (!hit) return null;
  if (!hit[1].length) throw new ToolError(`No ids in the ${hit[0]} filter.`);
  return [hit[0], hit[1], keep.join(";")];
}

export type QueryKw = { fields?: string; embeds?: string; orderby?: string; page_size?: number; max_records?: number; parallel?: number; columns?: string;
  group_by?: string; sum?: string; sort?: string; top?: number | string; where?: string; show?: unknown; save_as?: string; allow_fanout?: boolean;
  most_recent_first?: boolean; first_per?: string; summary?: string; as_of?: string; count_distinct?: string; _scope?: string | null };

/** The query tool: routes the nested HistoryNotes filters the API cannot answer to the sub-resource, else one query. */
export async function tQuery(ctx: Ctx, resource: string, filters = "", kw: QueryKw = {}): Promise<string> {
  let r0: Resource | null = null;
  try { r0 = findResource(ctx.specDir, resource); } catch (e) { if (!(e instanceof ToolError)) throw e; }
  if (r0 && r0.ctrl === "HistoryNotes" && !r0.id && !r0.sub) {
    const routed = routeHistoryFilters(ctx, filters);
    if (routed) {
      const [parent, ids, rest] = routed;
      if (ids.length > 25) throw new ToolError(`Routing by ${parent} needs one call per id; at most 25 ids (got ${ids.length}). Narrow the ids.`);
      const outs: string[] = [];
      for (const i of ids) outs.push(await queryOne(ctx, `${parent}/${i}/HistoryNotes`, rest, { ...kw, save_as: kw.save_as || `${parent}_${i}_HistoryNotes` }));
      return liftNotice(`Routed: nested filters on the HistoryNotes collection fail in the API, so ${ids.length} call(s) to ${parent}/{id}/HistoryNotes were used instead.\n` + outs.join("\n----\n"));
    }
  }
  return queryOne(ctx, resource, filters, kw);
}

export async function queryOne(ctx: Ctx, resource: string, filters0 = "", kw: QueryKw = {}): Promise<string> {
  const t0 = ctx.now().getTime(), r = findResource(ctx.specDir, resource);
  let { fields = "", embeds = "", sort = "", most_recent_first = false } = kw;
  const { orderby = "", page_size = 0, max_records = 0, parallel = 4, columns = "", group_by = "", sum = "", top = 0, where = "", show = 0, save_as = "",
    allow_fanout = false, first_per = "", as_of = "", count_distinct = "", _scope = null } = kw;
  let filters = filters0;
  if (r.model === "Lease" && !r.sub && !fields && !kw.summary && !group_by && !columns) {   // the default Lease output has no dates: ask for the useful columns
    const roots: string[] = [];
    for (const e of (embeds || "").split(",").map((x) => x.trim()).filter(Boolean)) if (!roots.includes(e.split(".")[0])) roots.push(e.split(".")[0]);
    fields = ["LeaseID", "TenantID", "UnitID", "PropertyID", "StartDate", "EndDate", "MoveInDate", "MoveOutDate", "NoticeDate", "ExpectedMoveOutDate", ...roots].join(",");
  }
  checkFanout(ctx, r, 0, allow_fanout);
  if (r.sub_all && !filters) throw new ToolError(`${r.path} across ALL records is very slow and can fail. Add filters (e.g. PropertyID,eq,N or a date range) or use ${r.ctrl}/{id}/${r.sub}.`);
  const summary = pyStr(kw.summary || "").trim().toLowerCase();
  let hardLimit = false;   // summaries need every source row (small tables): up to RM_MAX_ROWS_HARD
  if (summary && summary !== "rent" && summary !== "ledger")
    throw new ToolError("summary must be 'rent' (on RecurringCharges: tenant + subsidy portions and total per tenant) or 'ledger' (on Tenants/{id}/Transactions: last rent charge, last payment, balance).");
  if (summary === "rent") {
    if (r.model !== "RecurringCharge") throw new ToolError("summary='rent' works on RecurringCharges, e.g. query(resource='RecurringCharges', filters='UnitID,in,(1,2,3)', summary='rent').");
    [fields, embeds] = ["EntityKeyID,EntityType,UnitID,Amount,FromDate,ToDate,ChargeType.Name,ChargeType.Description", "ChargeType"];
    if (!(filters || "").includes("EntityType")) filters = (filters ? filters + ";" : "") + "EntityType,eq,Tenant";
    hardLimit = true;
  } else if (summary === "ledger") {
    if (r.model !== "Transaction") throw new ToolError("summary='ledger' works on one tenant's ledger: query(resource='Tenants/{id}/Transactions', summary='ledger').");
    [fields, embeds] = ["TransactionDate,TransactionType,Description,Amount,SubsidyID,UnitID", ""];
    hardLimit = true;
  }
  [fields, embeds] = fetchPostCols(ctx, r.model, fields, embeds, group_by, sum, sort, columns, first_per, count_distinct, String(where || "").split(";").map((c) => c.split(",")[0]).join(";"));
  let [fl, em, flt, [lsort, order], probs] = validate(ctx, r.model, fields, embeds, filters, orderby);
  if (probs.length) throw new ToolError("Nothing was run. Fix these and retry:\n- " + probs.join("\n- "));
  for (const oc of [(lsort || "").replace(/^-+/, ""), order || ""]) if (fl && oc && !oc.includes(".") && !fl.split(",").includes(oc)) fl += "," + oc;
  const params: Record<string, Cell | undefined> = { fields: fl, embeds: em, filters: flt, orderingOptions: order };
  const maxRecords = rowLimit(ctx, max_records, hardLimit);
  let mrfCol = "", mrfIgnored = "";
  if (most_recent_first && !summary && (sort || group_by || lsort)) {
    mrfIgnored = `most_recent_first ignored: ${sort ? "sort" : group_by ? "group_by" : "a descending orderby"} given`;
    most_recent_first = false;
  }
  if (most_recent_first && !summary) {
    mrfCol = dateCol(fl, orderby);
    if (!mrfCol) throw new ToolError("most_recent_first needs a date column: add one to fields (e.g. TransactionDate) or pass orderby='-TransactionDate'.");
    if (!fl.split(",").filter(Boolean).includes(mrfCol)) fl = params.fields = (fl ? fl + "," : "") + mrfCol;
  }
  let newestCol = "";   // newest rows win the cap: read the LAST pages of the ascending date sort, unless another order or an aggregate was asked
  if (!summary && !first_per && !(sort || group_by)) {
    if (lsort && lsort.toLowerCase().includes("date") && !order) newestCol = lsort.replace(/^-+/, "");
    else if (!lsort && (!order || order === mrfCol)) newestCol = mrfCol || (order ? "" : dateCol(fl || modelDateFields(ctx, r.model).join(","), ""));
    if (newestCol && fl && !fl.split(",").filter(Boolean).includes(newestCol)) newestCol = "";
  }
  const linkKey = summary || group_by || count_distinct ? "" : linkField(ctx, r.model, fl);   // the ID a link needs, fetched but not shown
  if (linkKey) params.fields = `${fl},${linkKey}`;
  let res;
  try { res = await fetchOrdered(ctx, r.path, params, { maxRecords, pageSize: page_size, parallel, onPages: (n) => checkFanout(ctx, {}, n, allow_fanout), newestCol, partialOk: true }); }
  catch (e) {
    const fq = concepts(ctx.specDir).filter_quirks ?? {}, q = fq[r.ctrl] || fq[r.sub || ""];
    if (e instanceof ToolError && e.message.includes("Unable to locate target property") && q) throw new ToolError(`${e.message} | Filter note: ${q}`);
    throw e;
  }
  const [rowsObj, total] = res, pages = res[2];
  if (order && !params.orderingOptions && order !== mrfCol) sort = sort || order;   // the API could not sort this resource (most_recent_first sorts below)
  const raw: Cell = rowsObj.single ?? rowsObj.rows, rows: Cell[] = rowsObj.single ? [rowsObj.single] : rowsObj.rows;
  const nrec = rows.length, flat = flattenRows(rows);
  const kt = knownTotal(rowsObj, total), capped = isCapped(rowsObj, total, nrec), totTxt = kt === null ? "an unknown number of" : String(kt);
  const preExplode = flat.length !== nrec ? `${nrec} row(s) spread over ${flat.length} lines: one line per child of a one-to-many embed, parent columns repeated` : "";
  for (const f of flat) for (const k of fl.split(",").filter(Boolean)) if (!f.has(k)) f.set(k, null);   // requested fields always present as columns
  noteRecords(ctx, flat, { model: r.model, ctrl: r.ctrl, id: r.id });
  if (linkKey) for (const f of flat) f.delete(linkKey);
  if (lsort) sort = sort || lsort;
  const preNotes = mrfIgnored ? [mrfIgnored] : [];
  if (preExplode) preNotes.push(preExplode);
  let lead = "";
  const gotNewest = rowsObj.newest;
  if (gotNewest && !mrfCol && newestCol && flat.length && flat[0].has(newestCol)) mrfCol = newestCol;
  if (rowsObj.partial) lead = `PARTIAL: only the first ${nrec} of ${kt !== null && kt >= nrec ? kt : "an unknown number of"} rows were read before Rent Manager stopped. ${rowsObj.partial}\n`;
  else if (capped) {
    const kind = capKind(rowsObj, order);
    lead = capLine(ctx, nrec, kt, kind, r.path, maxRecords) + "\n";
    if (kind === "first" && (mrfCol || lsort || newestCol)) preNotes.push("the newest rows could not be selected (the API cannot sort this resource); add filters (property/date) to reach them");
  }
  let shown: Row[], tot: Row | null, notes: string[], jp: string, cp: string | null, summ: Row[] = [];
  const opts = { columns, group_by, sum_cols: sum, sort, top, where, first_per: first_per || undefined, count_distinct: count_distinct || undefined };
  if (summary) {
    const sinfo: { not_counted?: [string, string, number][]; stale?: number } = {};
    let sts: Map<string, Cell> | null = new Map();
    if (summary === "rent") { sts = await tenantStatuses(ctx, flat.map((f) => f.get("EntityKeyID"))); summ = summarizeRent(ctx, flat, as_of, sts, sinfo); }
    else summ = summarizeLedger(ctx, flat);
    if (summary !== "rent" || flat.every((f) => /^tenant$/i.test(pyStr(f.get("EntityType") ?? "")))) noteRecords(ctx, summ, { ctrl: r.ctrl, id: r.id });   // the summary calls every EntityKeyID a TenantID
    [shown, tot, notes] = postProcess(summ, opts);
    notes.unshift(`summary=${summary} of ${flat.length} row(s)${summary === "rent" ? "; total_rent = tenant_portion + subsidy_portion (subsidy IS rent)" : ""}`);
    if (capped) notes.splice(1, 0, `PARTIAL: only ${nrec} of ${totTxt} source rows were read, so the summary is incomplete (add filters)`);
    if (summary === "rent") {
      if (sinfo.not_counted?.length) notes.push("NOT counted as rent: " + sinfo.not_counted.slice(0, 12).map(([c, d, n]) => `${c}${d && d !== c ? " " + d : ""} (${n} tenants)`).join(", ") + " (edit local/charge_types.json to change)");
      if (sts === null) notes.push("tenant status could not be checked (moved-out tenants with open-ended charges are not flagged)");
      if (sinfo.stale) notes.push(`${sinfo.stale} tenant(s) already moved out still have an OPEN-ENDED rent charge (note column); their rent may be stale`);
    }
    [jp, cp] = save(ctx, save_as || r.path.replace(/^\/+|\/+$/g, "").replaceAll("/", "_") + "_summary", raw, withLinks(ctx, summ));
  } else {
    [shown, tot, notes] = postProcess(flat, { ...opts, newest_first: mrfCol && !sort && !group_by ? mrfCol : undefined });
    [jp, cp] = save(ctx, save_as || r.path.replace(/^\/+|\/+$/g, "").replaceAll("/", "_"), raw, withLinks(ctx, flat));
  }
  if ((first_per || lsort) && !mrfCol && !summary && capped && !gotNewest)
    preNotes.push(`INCOMPLETE: ${first_per ? "first_per" : "descending sort"} applied to only ${nrec} of ${totTxt} rows (max_records cap): raise max_records or add filters`);
  notes = [...preNotes, ...notes];
  const scope = _scope || (await scopeFromFilters(ctx, flt, idKey(ctx, r))) || (r.id ? `record ${r.id}` : await allScopeLabel(ctx));
  let head = `${r.path}: ${nrec} of ${totTxt} record(s)${notes.length ? "; " + notes.join("; ") : ""}. Scope: ${scope}`;
  if (r.status === 204 && !flat.length) head += "\nNote: this resource returned no rows at index time too; the API user may lack the privilege or property access.";
  const hint = fl || group_by || columns || !flat.length || summary ? "" : "\nTip: pass fields='A,B,C' to limit columns (faster, larger pages).";
  const pre = `${lead}${head}\n`;
  const [lim, large] = showPlan(ctx, show, shown.length);
  const saved = withLinks(ctx, summary ? summ : flat), linked = withLinks(ctx, shown);
  const [body, nshown, links] = fitLinked(ctx, shown, linked, lim, tot, MAX_TEXT - INLINE_RESERVE - pre.length - hint.length, jp, cp, saved);
  let more = "";
  if (nshown < shown.length) {
    const dc = dateCol(fl, orderby);
    if (dc && !(mrfCol || sort || summary)) more = `\n(rows are in the API's order, not newest first; for the newest first add most_recent_first=true or sort='-${dc}')`;
  }
  return clip(`${pre}${body}${more}${links}\n${deliver(ctx, linked, nshown, jp, cp, saved, large)}\n(${seconds(ctx, t0)}s, ${pages} page(s), live)${hint}`);
}
