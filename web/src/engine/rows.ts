// Rent Manager rows -> flat table rows, and the table operations every query, report and recipe uses (where, rename, group/sum,
// distinct counts, sort, running balance, newest first, first per key, columns, top). Ported from server.py flatten / explode /
// _fmt / _near_values / post_process, on Python value semantics (engine/py.ts): a flat row is a Map, counts are ints (bigint).
import { ToolError } from "./errors.ts";
import { didYouMean, suggest } from "./fuzzy.ts";
import { dumps, keyOf, num, pyStr, repr, round, fixed, truthy, type Cell, type Dict } from "./py.ts";

export type Row = Dict;
const isDict = (v: Cell | undefined): v is Dict => v instanceof Map;
const scalarList = (v: Cell[]) => v.every((x) => !(isDict(x) || Array.isArray(x)));
const blank = (v: Cell | undefined) => v === null || v === undefined || v === "";
const cpLen = (s: string) => (/[\uD800-\uDFFF]/.test(s) ? Array.from(s).length : s.length);
const cpSlice = (s: string, n: number) => (/[\uD800-\uDFFF]/.test(s) ? Array.from(s).slice(0, n).join("") : s.slice(0, n));
/** Python string order (code points). */
export const cmpStr = (a: string, b: string) => {
  if (!/[\uD800-\uDFFF]/.test(a + b)) return a < b ? -1 : a > b ? 1 : 0;
  const x = Array.from(a), y = Array.from(b);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i].codePointAt(0)! - y[i].codePointAt(0)!;
  return x.length - y.length;
};

// ---- the Rent Manager records a row names (weblinks.ts builds the links): kept beside the row, so no column step can lose them
export type Rec = { type: string; id: string };
type Records = { about: boolean; all: Rec[] };   // about: all[0] is the record this row is about
const records = new WeakMap<Row, Records>();
export const recordsOf = (r: Row) => records.get(r);
export const setRecords = (r: Row, x: Records) => { records.set(r, x); };
export const carryRecords = <T extends Row>(from: Row, to: T): T => { const x = records.get(from); if (x) records.set(to, x); return to; };
/** Which record types a group_by column can name: a grouped row is about a record only if the column names its type. */
const NAMES: [RegExp, string[]][] = [[/tenant|customer|resident|^Accounts(Account)?(Name|ID)$/i, ["tenant", "prospect", "owner"]], [/prospect/i, ["prospect"]], [/owner/i, ["owner"]], [/vendor|payee/i, ["vendor"]],
  [/unit(?!.*(type|status|count))|^SubEntities/i, ["unit"]], [/prop(?!.*(type|group|status))|^Entities/i, ["property"]], [/journal/i, ["journal"]], [/bill/i, ["bill"]], [/check/i, ["check"]], [/deposit/i, ["deposit"]]];
const namedBy = (cols: string[]) => new Set(cols.flatMap((c) => NAMES.filter(([re]) => re.test(c)).flatMap(([, t]) => t)));

/** One raw row -> one flat row (nested objects as dotted columns, up to 3 levels). */
export function flatten(row: Dict | null, prefix = "", out: Row = new Map(), depth = 0): Row {
  for (const [k, v] of row ?? []) {
    const key = prefix + k;
    if (isDict(v) && depth < 3) flatten(v, key + ".", out, depth + 1);
    else if (Array.isArray(v)) {
      if (v.length && scalarList(v)) out.set(key, v.map(pyStr).join(","));
      else if (v.length === 1 && isDict(v[0]) && depth < 3) flatten(v[0], key + ".", out, depth + 1);
      else out.set(key, v.length ? dumps(v, true).slice(0, 2000) : "");
    } else out.set(key, v);
  }
  return out;
}

const emptyish = (v: Cell) => v === null || v === "" || (Array.isArray(v) && !v.length) || (isDict(v) && !v.size);
/** A list the table cannot spread over rows -> readable one-line text. */
function shortText(items: Cell[]): string {
  return items.map((it) => isDict(it)
    ? [...flatten(it)].filter(([, v]) => !emptyish(v)).slice(0, 4).map(([k, v]) => `${k}=${pyStr(v)}`).join(", ")
    : pyStr(it)).join(" ; ");
}

/** One raw row -> flat rows: a list of objects (one-to-many embed) becomes one row per child with the parent's columns repeated
 *  (children of children too, along one chain); a second unrelated list becomes short text. */
export function explode(row: Dict | null, prefix = "", depth = 0, st: { path: string | null } = { path: null }): Row[] {
  let rows: Row[] = [new Map()];
  const cross = (alts: Row[]) => rows.flatMap((a) => alts.map((b) => { const m = new Map(a); for (const [k, v] of b) m.set(k, v); return m; }));
  for (const [k, v] of row ?? []) {
    const key = prefix + k;
    if (isDict(v) && depth < 3) rows = cross(explode(v, key + ".", depth + 1, st));
    else if (Array.isArray(v)) {
      const kids = v.filter(isDict);
      if (!v.length) rows = cross([new Map([[key, ""]])]);
      else if (!kids.length && scalarList(v)) rows = cross([new Map([[key, v.map(pyStr).join(",")]])]);
      else if (kids.length && kids.length === v.length && depth < 3 && (st.path === null || key === st.path || key.startsWith(st.path + "."))) {
        if (st.path === null) st.path = key;
        rows = cross(kids.flatMap((x) => explode(x, key + ".", depth + 1, st)));
      } else rows = cross([new Map([[key, shortText(v)]])]);
    } else rows = cross([new Map([[key, v]])]);
  }
  return rows;
}

export const flattenRows = (raw: Cell[]) => raw.flatMap((r) => explode(isDict(r) ? r : null));

/** A cell as table text: floats with 2 decimals, midnight timestamps as dates, cut at `width` characters. */
export function fmt(v: Cell | undefined, width = 40): string {
  if (v === null || v === undefined) return "";
  let s = typeof v === "number" ? fixed(v) : pyStr(v);
  if (/^\d{4}-\d\d-\d\dT00:00:00$/.test(s)) s = s.slice(0, 10);
  s = s.replaceAll("\n", " ").replaceAll("|", "/");
  return cpLen(s) <= width ? s : cpSlice(s, width - 1) + "~";
}

/** Distinct column values close to a where value that matched nothing. Empty when the column has too many distinct values. */
export function nearValues(val: string, values: Iterable<Cell | undefined>, n = 5, cap = 5000): string[] {
  const seen: string[] = [], have = new Set<string>();
  for (const v of values) {
    if (v === null || v === undefined || isDict(v) || Array.isArray(v) || v === "") continue;
    const s = pyStr(v);
    if (!have.has(s)) { have.add(s); seen.push(s); if (seen.length > cap) return []; }
  }
  const squash = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const key = squash(val);
  const same = seen.filter((s) => key && (squash(s) === key || squash(s).includes(key))).slice(0, n);
  return [...same, ...suggest(val, seen, n).filter((s) => !same.includes(s)).slice(0, n - same.length)];
}

/** Python 3.12+ sum() of ints and floats (from 0): exact while all ints, then Neumaier-compensated for floats. */
export function pySum(items: Iterable<bigint | number>): bigint | number {
  let i: bigint = 0n, f = 0, c = 0, isFloat = false;
  for (const x of items) {
    if (!isFloat) { if (typeof x === "bigint") { i += x; continue; } f = Number(i) + x; isFloat = true; continue; }
    if (typeof x === "bigint") { f += Number(x); continue; }
    const t = f + x;
    c += Math.abs(f) >= Math.abs(x) ? (f - t) + x : (x - t) + f;
    f = t;
  }
  if (!isFloat) return i;
  return c && Number.isFinite(c) ? f + c : f;
}
const round2 = (x: bigint | number) => (typeof x === "bigint" ? x : round(x, 2));
const orZero = (n: number | null) => (n === null || n === 0 ? 0 : n);   // Python `x or 0.0` (NaN stays NaN)

export const END_DATE = /(moveout|todate|enddate|expir|thru|enddt|end_date|lease_?end)/i;
/** where= operators. Callers are checked by whereProblem() before anything is read; postProcess() itself skips an unknown one. */
const WHERE_OPS = ["eq", "ne", "gt", "ge", "lt", "le", "ct", "in", "ni"];
/** The values of an in/ni list: (7,8) | 7,8 | [7,8] | ("Smith, John",O'Brien). Quotes around a whole value are dropped; '' = blank. */
function listValues(val: string): string[] {
  const inner = /^\(.*\)$|^\[.*\]$/s.test(val) ? val.slice(1, -1) : val;
  return [...inner.matchAll(/\s*(?:"([^"]*)"|'([^']*)')\s*(?=,|$)|[^,]+/g)].filter((m) => (m[1] ?? m[2]) !== undefined || m[0].trim()).map((m) => m[1] ?? m[2] ?? m[0].trim());
}
/** What is wrong with a caller's where= ("" = fine): an unknown operator must never come back as if the rows were filtered. */
export function whereProblem(where: string): string {
  for (const w of where.split(";").filter((x) => x.trim())) {
    const p = splitN(w, ",", 2), op = (p[1] ?? "").trim().toLowerCase();
    if (p.length < 3) continue;   // postProcess() says what is missing
    if (!WHERE_OPS.includes(op)) return `where: unknown operator '${op}' in '${w.trim()}'. Use Column,op,value with ops ${WHERE_OPS.join(" ")}`;
    if ((op === "in" || op === "ni") && !listValues(p[2].trim()).length) return `where: empty list in '${w.trim()}'. Give values: ${p[0].trim()},${op},(1,2,3)`;
  }
  return "";
}
const splitN = (s: string, sep: string, max: number) => { const p = s.split(sep); return p.length > max + 1 ? [...p.slice(0, max), p.slice(max).join(sep)] : p; };
const cmpGeneric = (a: number | string, b: number | string) => (typeof a === "number" ? (a < (b as number) ? -1 : a > (b as number) ? 1 : 0) : cmpStr(a, b as string));
/** list.sort(key=..., reverse=...): stable; reverse keeps ties in their original order, as Python does. */
function sortBy<T>(arr: T[], cmp: (a: T, b: T) => number, reverse = false) { arr.sort(reverse ? (a, b) => cmp(b, a) : cmp); }

export type PostOpts = { columns?: string; rename?: Record<string, string>; group_by?: string; sum_cols?: string; sort?: string; top?: number | string;
  where?: string; running?: string; newest_first?: string; first_per?: string; count_distinct?: string };

/** rows (flat Maps) -> [rows, total row or null, notes]. */
export function postProcess(input: Row[], o: PostOpts = {}): [Row[], Row | null, string[]] {
  const notes: string[] = [];
  const allk: string[] = [], seenK = new Set<string>();
  for (const r of input) for (const k of r.keys()) if (!seenK.has(k)) { seenK.add(k); allk.push(k); }
  let rows = input.map((r) => (r.size === allk.length ? r : carryRecords(r, new Map(allk.map((k): [string, Cell] => [k, r.get(k) ?? null])))));
  const unknown = (what: string, c: string) => new ToolError(`${what} '${c}'. Did you mean: ${didYouMean(c, rows[0].keys())}`);
  let sort = o.sort;
  if (o.where) {
    const miss: string[] = [];
    for (const clause of o.where.split(";").filter((w) => w.trim())) {
      const parts = splitN(clause, ",", 2);
      if (parts.length !== 3) throw new ToolError("where must be 'Column,op,value' (ops eq ne gt ge lt le ct)");
      const col = parts[0].trim(), op = parts[1].trim().toLowerCase(), val = parts[2].trim();
      if (rows.length && !rows[0].has(col)) throw unknown("where: unknown column", col);
      const list = op === "in" || op === "ni" ? listValues(val) : null;
      const ok = (r: Row): boolean => (list ? list.some((v) => test(r, "eq", v)) === (op === "in") : test(r, op, val));
      const test = (r: Row, op: string, val: string): boolean => {
        const a = r.get(col) ?? null, na = num(a), nv = num(val);
        if (op === "ct") return pyStr(truthy(a) ? a : "").toLowerCase().includes(val.toLowerCase());
        let c: number;
        if (na !== null && nv !== null) c = na < nv ? -1 : na > nv ? 1 : na === nv ? 0 : NaN;
        else c = cmpStr((a === null ? "" : pyStr(a)).toLowerCase(), val.toLowerCase());
        return ({ eq: c === 0, ne: c !== 0, gt: c > 0, ge: c >= 0, lt: c < 0, le: c <= 0 } as Record<string, boolean>)[op] ?? true;
      };
      const before = rows;
      rows = rows.filter(ok);
      if (before.length && !rows.length && (op === "eq" || op === "ct") && num(val) === null) {
        const near = nearValues(val, before.map((r) => r.get(col)));
        miss.push(`where ${col},${op},${val} matched none of ${before.length} row(s)${near.length ? `; closest ${col} values: ${near.map((x) => fmt(x, 60)).join(", ")}` : ""}`);
      }
    }
    notes.push(`where ${o.where}`, ...miss);
  }
  if (o.rename) { const rn = o.rename; rows = rows.map((r) => { const m: Row = new Map(); for (const [k, v] of r) m.set(Object.hasOwn(rn, k) ? rn[k] : k, v); return carryRecords(r, m); }); }
  let total: Row | null = null;
  if (o.group_by) {
    const gcols = o.group_by.split(",").map((g) => g.trim()).filter(Boolean);
    const scols = (o.sum_cols ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    const dcol = (o.count_distinct ?? "").trim(), dname = "distinct_" + dcol;
    if (rows.length) for (const c of [...gcols, ...scols, ...(dcol ? [dcol] : [])]) if (!rows[0].has(c)) throw unknown("Unknown column", c);
    const groups = new Map<string, { key: (Cell | undefined)[]; g: Row; recs: Rec[] }>(), seen = new Map<string, Set<string>>(), allseen = new Set<string>();
    let nokey = 0;
    for (const r of rows) {
      const k = gcols.map((g) => r.get(g)), kk = k.map(keyOf).join("\u0000");
      let e = groups.get(kk);
      if (!e) {
        const g: Row = new Map(gcols.map((c, i): [string, Cell] => [c, k[i] ?? null]));
        g.set("count", 0n); if (dcol) g.set(dname, 0n); for (const s of scols) g.set(s, 0);
        groups.set(kk, (e = { key: k, g, recs: records.get(r)?.all ?? [] }));
      } else if (e.recs.length) { const all = records.get(r)?.all ?? []; e.recs = e.recs.filter((x) => all.some((y) => y.type === x.type && y.id === x.id)); }   // only what every row of the group shares
      const g = e.g;
      g.set("count", (g.get("count") as bigint) + 1n);
      if (dcol) {
        const dv = r.get(dcol);
        if (blank(dv)) nokey++;
        else {
          let sk = seen.get(kk); if (!sk) seen.set(kk, (sk = new Set()));
          const dk = keyOf(dv);
          if (!sk.has(dk)) { sk.add(dk); allseen.add(dk); g.set(dname, (g.get(dname) as bigint) + 1n); }
        }
      }
      for (const s of scols) g.set(s, (g.get(s) as number) + orZero(num(r.get(s))));
    }
    const vals = [...groups.values()];
    total = new Map<string, Cell>([[gcols[0], "TOTAL"], ["count", pySum(vals.map((e) => e.g.get("count") as bigint))]]);
    if (dcol) total.set(dname, BigInt(allseen.size));
    for (const s of scols) total.set(s, round2(pySum(vals.map((e) => e.g.get(s) as number))));
    const nblank = vals.filter((e) => e.key.every(blank)).reduce((a, e) => a + (e.g.get("count") as bigint), 0n);
    if (nblank) notes.push(`${nblank} row(s) have an empty ${o.group_by} (shown as a blank group)`);
    if (dcol) notes.push(`${dname} = distinct non-empty ${dcol} per group; TOTAL counts each ${dcol} once even if it is in several groups${nokey ? `; ${nokey} row(s) without a ${dcol} not counted` : ""}`);
    const named = namedBy(gcols);
    rows = vals.map((e) => { const all = e.recs.filter((x) => named.has(x.type)); if (all.length) records.set(e.g, { about: true, all }); return e.g; });
    for (const r of rows) for (const s of scols) r.set(s, round(r.get(s) as number, 2));
    if (!sort) sort = "-" + (scols[0] ?? "count");
    notes.push(`grouped by ${o.group_by}`);
  } else {
    if (o.count_distinct && rows.length) {
      const dcol = o.count_distinct.trim();
      if (!rows[0].has(dcol)) throw unknown("count_distinct: unknown column", dcol);
      const d = new Set(rows.map((r) => r.get(dcol)).filter((v) => !blank(v)).map(keyOf));
      notes.push(`${d.size} distinct non-empty ${dcol} in ${rows.length} row(s)`);
    }
    if (o.sum_cols && rows.length) {
      const scols = o.sum_cols.split(",").map((s) => s.trim()).filter(Boolean);
      for (const c of scols) if (!rows[0].has(c)) throw unknown("Unknown column", c);
      total = new Map<string, Cell>([["TOTAL", "TOTAL"], ["count", BigInt(rows.length)]]);
      for (const s of scols) total.set(s, round2(pySum(rows.map((r) => { const n = num(r.get(s)); return n === null || n === 0 ? 0n : n; }))));
    }
  }
  const endFirst = (k: string) => (a: Row, b: Row) => {   // blanks last; an empty END date (open lease) first
    const end = END_DATE.test(k), f = (r: Row) => Number(end ? !blank(r.get(k)) : blank(r.get(k)));
    return f(a) - f(b);
  };
  if (sort) {
    const keys = sort.split(",").map((k) => k.trim()).filter(Boolean);
    for (const k0 of keys.reverse()) {
      const desc = k0.startsWith("-"), k = k0.replace(/^[-+]+/, "");
      if (rows.length && !rows[0].has(k)) throw unknown("Unknown sort column", k);
      const key = (r: Row): [number, number | string] => { const n = num(r.get(k)); return n === null ? [1, pyStr(truthy(r.get(k)) ? r.get(k)! : "").toLowerCase()] : [0, n]; };
      sortBy(rows, (a, b) => { const x = key(a), y = key(b); return x[0] - y[0] || cmpGeneric(x[1], y[1]); }, desc);
      if (desc) sortBy(rows, endFirst(k));
    }
  }
  if (o.running && rows.length) {
    if (!rows[0].has(o.running)) throw new ToolError(`running: unknown column '${o.running}'`);
    let bal = 0;
    for (const r of rows) { bal += orZero(num(r.get(o.running))); r.set("RunningBalance", round(bal, 2)); }
    notes.push(`RunningBalance = cumulative ${o.running}`);
  }
  if (o.newest_first && rows.length) {
    const nf = o.newest_first;
    if (!rows[0].has(nf)) throw unknown("most_recent_first: unknown column", nf);
    rows.reverse();
    sortBy(rows, (a, b) => cmpStr(pyStr(truthy(a.get(nf)) ? a.get(nf)! : ""), pyStr(truthy(b.get(nf)) ? b.get(nf)! : "")), true);
    sortBy(rows, endFirst(nf));
    notes.push(`newest first by ${nf}`);
  }
  if (o.first_per && rows.length) {
    const fp = o.first_per;
    if (!rows[0].has(fp)) throw unknown("first_per: unknown column", fp);
    const seen = new Set<string>(), kept: Row[] = [];
    let nokey = 0;
    for (const r of rows) {
      const k = r.get(fp);
      if (blank(k)) { kept.push(r); nokey++; continue; }
      const kk = keyOf(k);
      if (seen.has(kk)) continue;
      seen.add(kk); kept.push(r);
    }
    notes.push(`first row per ${fp} (${kept.length} of ${rows.length}${nokey ? `; ${nokey} row(s) without a key kept as is` : ""})`);
    rows = kept;
  }
  if (o.columns) {
    const cols = o.columns.split(",").map((c) => c.trim()).filter(Boolean);
    if (rows.length) {
      const bad = cols.filter((c) => !rows[0].has(c));
      if (bad.length) throw new ToolError(`Unknown column(s) ${repr(bad)}. Available: ${[...rows[0].keys()].slice(0, 60).join(", ")}`);
    }
    rows = rows.map((r) => carryRecords(r, new Map(cols.map((c): [string, Cell] => [c, r.get(c) ?? null]))));
  }
  if (o.top) rows = rows.slice(0, Math.trunc(Number(o.top)));
  return [rows, total, notes];
}
