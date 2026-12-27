// Reading rows from Rent Manager: one GET (api), paged pulls with parallel pages, the newest-rows slice, the out-of-memory
// page-size ladder, the per-record fan-out budget and the 'given key was not present' diagnosis. Ported from server.py api /
// api_error / _chunk / _pull / fetch / fetch_ordered / diagnose_key_error / check_fanout / cap_line / cap_kind.
import type { Ctx } from "./context.ts";
import { ToolError } from "./errors.ts";
import { dumps, parseJson, pyStr, type Cell, type Dict } from "./py.ts";
import { END_DATE } from "./rows.ts";
import { reportHint } from "./spec.ts";

export const DEFAULT_TIMEOUT_S = 90;
export type Resp = [number, Map<string, string>, Cell];

/** One GET: [status, lower-case headers, body parsed with Python number semantics (text when not JSON, null when empty)]. */
export async function api(ctx: Ctx, path: string, params: Record<string, Cell | undefined> = {}, timeoutS?: number): Promise<Resp> {
  if (!ctx.rmGet) throw new ToolError("No Rent Manager connection for this call");
  const p: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") p[k] = pyStr(v);
  let r;
  try { r = await ctx.rmGet(path, p, { timeoutMs: timeoutS ? timeoutS * 1000 : undefined, location: ctx.location }); }
  catch (e) {
    if (e instanceof ToolError) throw e;
    const err = e as Error;
    if (err.name === "TimeoutError" && timeoutS && timeoutS < DEFAULT_TIMEOUT_S)
      throw new ToolError(`Too large to size quickly (>${timeoutS}s): the filters sent (if any) did not narrow it enough for Rent Manager to count ` +
        "the rows in time; add a date or PropertyID filter, or tighten the ones sent (PropertyID only where the resource has one).");
    if (err.name === "TimeoutError") throw new ToolError(`Rent Manager did not answer within ${DEFAULT_TIMEOUT_S}s; narrow the request (property, dates) and retry.`);
    if (err.name === "RmError" || err.constructor?.name === "RmError" || err.constructor?.name === "SessionExpired") throw new ToolError(err.message);
    throw new ToolError(`Network error talking to Rent Manager: ${err.message}`);
  }
  const h = new Map<string, string>(); r.headers.forEach((v, k) => h.set(k.toLowerCase(), v));
  let body: Cell = null;
  if (r.text) { try { body = parseJson(r.text); } catch { body = r.text; } }
  return [r.status, h, body];
}

/** 'HTTP <status>: <message>' from a Rent Manager error body. */
export function apiError(s: number, d: Cell): string {
  if (d instanceof Map) {
    const ms = d.get("ModelState");
    if (ms instanceof Map && ms.size) return `HTTP ${s}: ${[...ms.values()].flatMap((v) => (Array.isArray(v) ? v.map(pyStr) : [pyStr(v)])).join("; ")}`;
    const m = [d.get("DeveloperMessage"), d.get("Message"), d.get("UserMessage")].find((x) => x !== undefined && x !== null && x !== "" && !(x === false || x === 0 || x === 0n));
    return `HTTP ${s}: ${pyStr(m ?? d.get("UserMessage") ?? null)}`;
  }
  return `HTTP ${s}: ${Array.from(pyStr(d)).slice(0, 300).join("")}`;
}

export class RMOutOfMemory extends ToolError {
  override name = "RMOutOfMemory";
  rows: Cell[];
  constructor(msg: string, rows: Cell[] = []) { super(msg); this.rows = rows; }
}
export const isOom = (s: number, d: Cell) => s === 500 && (typeof d === "string" ? d : dumps(d)).toLowerCase().includes("outofmemoryexception");
const OOM_PREFIX = "Rent Manager ran out of memory on this request (its limit, not a bug here). Narrow it: date range, property, tenant, fewer embeds. ";
export function oomMessage(ctx: Ctx, path: string) {
  const h = reportHint(ctx.specDir, path);
  return OOM_PREFIX + (h ? `Built-in report that covers this: ${h}.` : "Built-in report for this data: use list_reports / search_models.");
}

/** Rent Manager's row count (x-total-results); null when it is missing or not a whole number (then the pages are read to the end). */
export function totalHeader(h: Map<string, string>): number | null {
  const v = (h.get("x-total-results") ?? "").trim();
  return /^\d+$/.test(v) ? parseInt(v, 10) : null;
}

/** Fetched rows plus how the pull went. single = the API answered with one object instead of a list.
 *  Without a total from Rent Manager: totalKnown = false when the read stopped at the cap, so the real total was not measured,
 *  and more = true when rows exist after the cap. Both stay unset when Rent Manager sent its total. */
export type Rows = { rows: Cell[]; partial: string; newest: boolean; orderDropped: boolean; chrono: boolean; single?: Dict; totalKnown?: boolean; more?: boolean };
const mkRows = (rows: Cell[] = []): Rows => ({ rows, partial: "", newest: false, orderDropped: false, chrono: false });

/** The one-line CAPPED notice (kind: newest | oldest | first). */
export function capLine(ctx: Ctx, shown: number, total: number | null, kind: string, path: string, limit?: number) {
  const tot = total && total >= shown ? String(total) : "an unknown number of", h = reportHint(ctx.specDir, path);
  return `CAPPED: showing the ${kind} ${shown} of ${tot} rows. More exist. To see them: narrow by date range or property/tenant${h ? ", or use " + h : ""}. ` +
    `Limit here: ${limit || ctx.maxRows} rows (default RM_MAX_ROWS); an explicit max_records raises it up to ${ctx.maxRowsHard} (RM_MAX_ROWS_HARD).`;
}
/** The total to report: null when Rent Manager sent none and the read stopped before the end (never the row count as a total). */
export const knownTotal = (r: Rows, total: number): number | null => (r.totalKnown === false ? null : total);
/** Rows exist beyond those read: more than the total, or (no total sent) the read stopped at the cap with rows after it. */
export const isCapped = (r: Rows, total: number, n: number) => r.more === true || total > n;
export function capKind(r: Rows, order = "") {
  if (r.newest) return "newest";
  if (r.chrono || (order && order.toLowerCase().includes("date") && !r.orderDropped)) return "oldest";
  return "first";
}

/** Rows to pull: no max_records = RM_MAX_ROWS; an explicit one is honoured up to RM_MAX_ROWS_HARD; hard = the ceiling. */
export function rowLimit(ctx: Ctx, maxRecords: unknown = 0, hard = false) {
  if (hard) return ctx.maxRowsHard;
  const n = Math.trunc(Number(maxRecords || 0)) || 0;
  return n > 0 ? Math.min(n, ctx.maxRowsHard) : ctx.maxRows;
}

const OOM_LADDER = [1000, 500, 250, 100, 50];
const CHRONO_DEFAULT = new Set(["transactions"]);   // the API cannot sort these but returns them oldest first
/** An eq/in clause on an ID, one of a linked record first (BillDetails.UnitID,eq,7): [, clause, field]. */
function idClause(filters: string): RegExpMatchArray | null {
  const all = [...filters.matchAll(/(?:^|;)\s*(([\w.]*ID)\s*,\s*(?:eq|in)\s*,\s*(?:\([^)]*\)|[^;]*))/g)];
  return all.find((m) => m[2].includes(".")) ?? all[0] ?? null;
}
const aligned = (pos: number, below: number) => OOM_LADDER.find((x) => x < below && pos % x === 0) ?? 0;
type St = { max: number; total: number | null; oom: boolean; single: Dict | null };
type Params = Record<string, Cell | undefined>;

/** Rows [start, start+size) via pages that start on a page boundary; an out-of-memory answer steps the page size down the ladder. */
async function chunk(ctx: Ctx, path: string, params: Params, start: number, size: number, st: St): Promise<Cell[]> {
  let es = Math.max(1, Math.min(size, st.max)), pos = start;
  const out: Cell[] = [], end = start + size;
  while (pos < end) {
    if (pos % es) { es = aligned(pos, es); if (!es) throw new RMOutOfMemory(oomMessage(ctx, path), out); }
    const [s, h, d] = await api(ctx, path, { ...params, pageSize: BigInt(es), pageNumber: BigInt(Math.floor(pos / es) + 1) });
    if (s === 204) break;
    if (isOom(s, d)) {
      st.oom = true;
      const nxt = aligned(pos, es);
      if (!nxt) throw new RMOutOfMemory(oomMessage(ctx, path), out);
      st.max = Math.min(st.max, nxt); es = nxt;
      continue;
    }
    if (s !== 200) throw new ToolError(apiError(s, d));
    if (!Array.isArray(d)) { st.single = d as Dict; return []; }
    if (st.total === null) st.total = totalHeader(h);
    out.push(...d.slice(0, end - pos));
    if (d.length < es) break;
    pos += es;
  }
  return out;
}

/** Chunks in parallel (at most `parallel`, max 8 at once); stop at the first out-of-memory one, in chunk order. */
async function pull(ctx: Ctx, path: string, params: Params, chunks: [number, number][], st: St, parallel: number, keepPartial: boolean):
  Promise<[[number, Cell[]][], RMOutOfMemory | null]> {
  const limit = Math.max(1, Math.min(Math.trunc(parallel) || 4, 8)), waiting: (() => void)[] = [];
  let active = 0, stop = false;
  const run = async (s: number, n: number) => {
    if (active >= limit) await new Promise<void>((r) => waiting.push(r));
    active++;
    try { if (stop) return null; return await chunk(ctx, path, params, s, n, st); }
    finally { active--; waiting.shift()?.(); }
  };
  const tasks = chunks.map(([s, n]) => run(s, n));
  tasks.forEach((t) => t.catch(() => {}));   // later chunks are not awaited once one fails
  const done: [number, Cell[]][] = [];
  try {
    for (let i = 0; i < chunks.length; i++) {
      try { done.push([chunks[i][0], (await tasks[i])!]); }
      catch (e) {
        if (!(e instanceof RMOutOfMemory)) throw e;
        if (keepPartial && e.rows.length) done.push([chunks[i][0], e.rows]);
        return [done, e];
      }
    }
    return [done, null];
  } finally { stop = true; }   // chunks not started yet are skipped (Python cancels them)
}

export type FetchOpts = { maxRecords?: number; pageSize?: number; parallel?: number; onPages?: (n: number) => void; newestCol?: string; partialOk?: boolean; size?: number };

/** Paged GET; parallel pages after the first. Returns [rows, total, pages, status]. `params` may be changed (orderingOptions), as before. */
export async function fetchRows(ctx: Ctx, path: string, orig: Params, o: FetchOpts = {}): Promise<[Rows, number, number, number]> {
  const params: Params = Object.fromEntries(Object.entries(orig).filter(([, v]) => v !== undefined && v !== null && v !== ""));
  const cap = params.fields ? 20000 : 1000, maxRecords = Math.max(1, Math.trunc(o.maxRecords ?? 500));
  let ps = o.pageSize ? Math.trunc(o.pageSize) : Math.min(cap, Math.max(1, maxRecords));
  ps = Math.min(ps, cap);
  const st: St = { max: ps, total: null, oom: false, single: null }, parallel = o.parallel ?? 4;
  let total: number | null = null;
  const chrono = CHRONO_DEFAULT.has(path.split("?")[0].replace(/\/+$/, "").split("/").pop()!.toLowerCase());
  if (chrono && params.orderingOptions) { delete params.orderingOptions; orig.orderingOptions = ""; }
  let slowId: ReturnType<typeof idClause> = null;
  if (o.size !== undefined) total = o.size;   // already counted by the slow read below
  else if (o.newestCol || (maxRecords > ps && o.onPages)) {   // a big pull: size it first (one cheap call)
    let r0: Resp | null = null;
    const p0 = { ...params, pageSize: 1n, pageNumber: 1n }; delete (p0 as Params).orderingOptions;
    try { r0 = await api(ctx, path, p0, 10); }
    catch (e) {
      const slow = e instanceof ToolError && e.message.startsWith("Too large to size");
      // Filters on an ID (mostly of a linked record) can take Rent Manager 10-25 s and still match few rows: when one page is enough, read it.
      if (slow && maxRecords <= ps) slowId = idClause(pyStr(params.filters ?? ""));
      if (slowId) { /* read below; its reply carries the count */ }
      else if (slow) { const h = reportHint(ctx.specDir, path); throw new ToolError(`${(e as Error).message}${h ? ` Built-in report that covers this: ${h}.` : ""}`); }
      else throw e;
    }
    if (r0) {
      const [s0, h0, d0] = r0;
      if (s0 === 204) return [mkRows(), 0, 1, s0];
      if (isOom(s0, d0)) throw new RMOutOfMemory(oomMessage(ctx, path));
      if (s0 !== 200) throw new ToolError(apiError(s0, d0));
      if (Array.isArray(d0) && totalHeader(h0) !== null) {
        total = totalHeader(h0)!;
        if (o.onPages && !(o.newestCol && total > maxRecords)) o.onPages(Math.ceil(Math.min(total, maxRecords) / ps));
      }
    }
  }
  if (o.newestCol && total !== null && total > maxRecords) {   // the NEWEST rows: the last pages of the ascending date sort
    if (!chrono && params.orderingOptions !== o.newestCol) params.orderingOptions = orig.orderingOptions = o.newestCol;
    const start0 = total - maxRecords, first = Math.floor(start0 / ps) * ps, chunks: [number, number][] = [];
    for (let x = Math.floor((total - 1) / ps) * ps; x >= first; x -= ps) chunks.push([x, ps]);   // newest page first
    o.onPages?.(chunks.length);
    const [done, err] = await pull(ctx, path, params, chunks, st, parallel, false);   // whole pages only (a half page leaves a hole)
    done.sort((a, b) => a[0] - b[0]);
    const rows = mkRows(done.flatMap(([, r]) => r));
    if (done.length && done[0][0] < start0) rows.rows.splice(0, start0 - done[0][0]);
    rows.newest = true; rows.chrono = chrono;
    if (err) { if (!rows.rows.length || !o.partialOk) { err.rows = [...rows.rows]; throw err; } rows.partial = err.message; }
    return [rows, total, done.length, 200];
  }
  let rows0: Cell[];
  try { rows0 = await chunk(ctx, path, params, 0, ps, st); }
  catch (e) {
    if (slowId && e instanceof ToolError && e.message.startsWith("Rent Manager did not answer")) throw new ToolError(slowIdMessage(slowId));
    if (!(e instanceof RMOutOfMemory) || !(e.rows.length && o.partialOk)) throw e;
    const r0 = mkRows(e.rows); r0.partial = e.message;
    return [r0, st.total || e.rows.length, 1, 200];
  }
  if (st.single !== null) { const r = mkRows(); r.single = st.single; return [r, 1, 1, 200]; }
  if (!rows0.length && !st.total) return [mkRows(), 0, 1, 204];
  if (st.total === null && total === null) return readToEnd(ctx, path, params, o, rows0, ps, maxRecords, st, chrono);
  if (slowId && o.newestCol && st.total !== null && st.total > maxRecords)   // more than one page after all: now the count is known, take the newest rows
    try { return await fetchRows(ctx, path, orig, { ...o, pageSize: st.max, size: st.total }); }
    catch (e) { throw e instanceof ToolError && e.message.startsWith("Rent Manager did not answer") ? new ToolError(slowIdMessage(slowId)) : e; }
  total = st.total ?? total ?? rows0.length;
  const rows = mkRows(rows0), want = Math.min(total, maxRecords), pages = Math.ceil(want / ps);
  o.onPages?.(pages);
  if (pages > 1 && rows0.length >= ps) {
    const chunks: [number, number][] = [];
    for (let x = 1; x < pages; x++) chunks.push([x * ps, ps]);
    const [done, err] = await pull(ctx, path, params, chunks, st, parallel, true);
    for (const [, r] of done) rows.rows.push(...r);
    if (err) { if (!o.partialOk) { err.rows = [...rows.rows]; throw err; } rows.partial = err.message; }
  }
  rows.rows.length = Math.min(rows.rows.length, maxRecords);
  rows.chrono = chrono;
  return [rows, total, pages, 200];
}

/** The ID filter was too slow even for a full read: say which one, and the route that avoids it. */
function slowIdMessage([, clause, field]: RegExpMatchArray): string {
  const way = field.includes(".") ? `Adding more filters next to it may not help; filter on the record's own fields instead (e.g. a short date range) and keep the matching lines here with ${clause.length > 80 ? "that same clause in where=" : `where='${clause.replace(/["']/g, "")}'`}.`
    : "Use a short date range, or a built-in report (list_reports).";
  return `Rent Manager did not answer within ${DEFAULT_TIMEOUT_S}s: the filter on ${field} is the likely cause. ${way}`;
}

/** No total from Rent Manager: request the next page while the last one was full and the cap is not reached (one page at a time,
 *  each one told to onPages). A short or empty page ends the data, so the total is measured. A full page at the cap leaves it open:
 *  one single-row request after the cap tells whether more rows exist; the total is then not known and is not claimed. */
async function readToEnd(ctx: Ctx, path: string, params: Params, o: FetchOpts, rows0: Cell[], ps: number, maxRecords: number, st: St, chrono: boolean):
  Promise<[Rows, number, number, number]> {
  const rows = mkRows([...rows0]);
  rows.chrono = chrono;
  let pages = 1, last = rows0.length;
  o.onPages?.(pages);
  while (last >= ps && rows.rows.length < maxRecords) {
    pages++;
    o.onPages?.(pages);
    try { const got = await chunk(ctx, path, params, rows.rows.length, ps, st); rows.rows.push(...got); last = got.length; }
    catch (e) {
      if (!(e instanceof RMOutOfMemory)) throw e;
      rows.rows.push(...e.rows);
      if (!o.partialOk) { e.rows = [...rows.rows]; throw e; }
      rows.partial = e.message; rows.totalKnown = false; rows.more = true;   // stopped before the end: the rest exists but was not read
      rows.rows.length = Math.min(rows.rows.length, maxRecords);
      return [rows, rows.rows.length, pages, 200];
    }
  }
  const read = rows.rows.length;
  if (last < ps) rows.totalKnown = true;   // a short (or empty) page: that was all of it
  else if (read > maxRecords) rows.totalKnown = false;
  else {   // exactly at the cap after a full page: is there a row after it?
    let after = true;
    try {
      const [s, , d] = await api(ctx, path, { ...params, pageSize: 1n, pageNumber: BigInt(read + 1) });
      if (s === 204 || (s === 200 && Array.isArray(d) && !d.length)) after = false;
    } catch (e) { if (!(e instanceof ToolError)) throw e; }   // cannot tell: say the total is unknown
    rows.totalKnown = !after;
  }
  rows.more = read > maxRecords || !rows.totalKnown;
  rows.rows.length = Math.min(read, maxRecords);
  return [rows, rows.totalKnown ? read : rows.rows.length, pages, 200];
}

const LOCAL_NEWEST_MAX = 1000;   // one page, also without a fields list
/** The API cannot sort this resource and the cap cut rows off: when all matches fit in one page, read them and keep the newest by date
 *  (oldest first, like the API's own newest slice). null = not possible or that read failed; the caller keeps the rows it has. */
async function newestLocally(ctx: Ctx, path: string, params: Params, o: FetchOpts, [had, total]: [Rows, number, number, number]):
  Promise<[Rows, number, number, number] | null> {
  const col = o.newestCol!, n = had.rows.length;
  if (had.partial || had.single || had.totalKnown === false || total <= n || total > LOCAL_NEWEST_MAX) return null;
  let r;
  try { r = await fetchRows(ctx, path, params, { ...o, newestCol: "", pageSize: 0, maxRecords: LOCAL_NEWEST_MAX }); }
  catch (e) { if (e instanceof ToolError) return null; throw e; }
  const [all, tot] = r, date = (x: Cell) => { const v = x instanceof Map ? x.get(col) : null; return v ? pyStr(v) : ""; };
  const dates = all.rows.map(date).filter(Boolean);
  if (all.partial || all.rows.length !== tot || !dates.length || !dates.every((d) => /^\d{4}-\d\d-\d\d/.test(d))) return null;   // e.g. UpdateUserID is no date
  // a blank end date means still open, so it counts as the newest; any other blank date as the oldest
  const key = (x: Cell) => date(x) || (END_DATE.test(col) ? "\uffff" : "");
  const keyed = all.rows.map((x): [string, Cell] => [key(x), x]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  all.rows = keyed.slice(-Math.max(1, Math.trunc(o.maxRecords ?? 500))).map(([, x]) => x);
  all.newest = all.orderDropped = true;
  return r;
}

/** fetchRows(); if the API rejects orderingOptions for this resource (404 KeyNotFound), retry unsorted (the caller sorts locally). */
export async function fetchOrdered(ctx: Ctx, path: string, params: Params, o: FetchOpts = {}): Promise<[Rows, number, number, number]> {
  try { return await fetchRows(ctx, path, params, o); }
  catch (e) {
    if (!(e instanceof ToolError)) throw e;
    if (params.orderingOptions && e.message.includes("given key was not present")) {
      params.orderingOptions = "";
      const r = await fetchRows(ctx, path, params, { ...o, newestCol: "" });
      r[0].orderDropped = true;
      return (o.newestCol && await newestLocally(ctx, path, params, o, r)) || r;
    }
    if (e.message.includes("given key was not present")) throw new ToolError(`${e.message} | ${await diagnoseKeyError(ctx, path, params)}`);
    throw e;
  }
}

/** HTTP 404 'given key was not present': retry without one part at a time (pageSize 1, at most 4 calls) and say which part is bad. */
export async function diagnoseKeyError(ctx: Ctx, path: string, params: Params): Promise<string> {
  const truthy = (v: Cell | undefined) => v !== undefined && v !== null && v !== "" && v !== false && v !== 0 && v !== 0n;
  const sent = (["filters", "embeds", "fields", "orderingOptions"] as const).filter((k) => truthy(params[k]))
    .map((k) => `${k}=${Array.from(pyStr(params[k]!)).slice(0, 120).join("")}`).join(", ");
  try {
    for (const [key, label] of [["embeds", "an embed"], ["filters", "a filter"], ["fields", "a field"], ["orderingOptions", "the orderby"]] as const) {
      if (!truthy(params[key])) continue;
      const p: Params = Object.fromEntries(Object.entries(params).filter(([k]) => k !== key && k !== "pageNumber"));
      if (key === "embeds") delete p.fields;
      p.pageSize = 1n;
      const [s] = await api(ctx, path, p, 15);
      if (s === 200 || s === 204)
        return `Retrying without ${key !== "orderingOptions" ? key : "orderby"} works, so ${label} is the likely cause (sent: ${sent}). Nested filters such as Tenant.TenantID often fail on collections: use the sub-resource (e.g. Tenants/{id}/HistoryNotes).`;
    }
  } catch { /* never raises */ }
  return `Could not tell which part is bad (sent: ${sent || "nothing"}). Try fewer embeds/fields, top-level filters only, no orderby.`;
}

/** Refuse per-record fan-out (many calls for different IDs) and huge page counts beyond the call budget. */
export function checkFanout(ctx: Ctx, r: { ctrl?: string; id?: string | null }, pages: number, allow: boolean) {
  const msg = "Use ONE built-in report (run_report / a recipe; covers all properties) or ONE filtered bulk query " +
    "(e.g. Tenants/Transactions or Charges with PropertyID/date filters + fields) instead of many calls. If the user really wants this, call again with allow_fanout=true.";
  if (pages > ctx.fanoutBudget && !allow)
    throw new ToolError(`This pull needs ${pages} pages (> budget ${ctx.fanoutBudget}). Add filters/fields (fields allow 20000-row pages) or a smaller max_records. ${msg}`);
  if (r.id) {
    const f = ctx.fanout, now = ctx.now().getTime() / 1000;
    if (now - f.t0 > 600) { f.ids.clear(); f.t0 = now; }   // the budget window resets every 10 minutes
    f.ids.add(`${r.ctrl}\u0000${r.id}`);
    if (f.ids.size > ctx.fanoutBudget && !allow)
      throw new ToolError(`Per-record fan-out budget reached (${f.ids.size} different ${r.ctrl}/{id} calls this session, budget ${ctx.fanoutBudget}). ${msg}`);
  }
}
