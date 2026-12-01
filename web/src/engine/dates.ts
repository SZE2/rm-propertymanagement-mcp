// Date words for recipes and reports. `today` is passed in (YYYY-MM-DD), never read from the clock here, so answers are testable.
// All math is on UTC calendar days: no time zone can shift a date.
import { ToolError } from "./errors.ts";

const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTHS: Record<string, number> = { sept: 9 };
MONTH_NAMES.forEach((n, i) => { MONTHS[n] = i + 1; MONTHS[n.slice(0, 3)] = i + 1; });

type Ymd = [number, number, number];
const ymd = (iso: string): Ymd => iso.split("-").map(Number) as Ymd;
const iso = (y: number, m: number, d: number) => {   // also normalizes overflow (day 0 = last day of the month before)
  const t = new Date(0); t.setUTCFullYear(y, m - 1, d); return t.toISOString().slice(0, 10);   // setUTCFullYear: no 1900+ for years < 100
};
const monthLast = (y: number, m: number) => iso(y, m + 1, 0);
const valid = (y: number, m: number, d: number) => y >= 1 && m >= 1 && m <= 12 && d >= 1 && iso(y, m, d) === `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

/** '2026-09' | 'september 2026' | 'sep 2026' | 'sept' -> [year, month]; no year = the most recent such month. */
function monthOf(s: string, today: string): [number, number] | null {
  let m = /^(\d{4})-(\d{1,2})$/.exec(s);
  if (m && +m[2] >= 1 && +m[2] <= 12) return [+m[1], +m[2]];
  m = /^([a-z]+)\.?,?\s*(\d{4})?$/.exec(s);
  if (m && m[1] in MONTHS) {
    const mo = MONTHS[m[1]], [ty, tm] = ymd(today);
    return [m[2] ? +m[2] : mo <= tm ? ty : ty - 1, mo];
  }
  return null;
}

/** 'q3 2026' | '2026 q3' | 'this quarter' | 'last quarter' | '2025' | 'last year' -> [[y, first month], [y, last month]]. */
function quarterYear(s: string, today: string): [[number, number], [number, number]] | null {
  const [ty, tm] = ymd(today);
  let qi: number, y: number;
  if (["this quarter", "current quarter", "last quarter", "previous quarter"].includes(s)) {
    qi = Math.floor((tm - 1) / 3) + ("tc".includes(s[0]) ? 0 : -1);
    y = ty + Math.floor(qi / 4); qi = ((qi % 4) + 4) % 4;
  } else {
    const m = /^(?:q([1-4])[\s,-]*(\d{4})|(\d{4})[\s,-]*q([1-4]))$/.exec(s);
    if (m) { qi = +(m[1] ?? m[4]) - 1; y = +(m[2] ?? m[3]); }
    else if (/^\d{4}$/.test(s)) return [[+s, 1], [+s, 12]];
    else if (s === "last year" || s === "previous year") return [[ty - 1, 1], [ty - 1, 12]];
    else return null;
  }
  return [[y, qi * 3 + 1], [y, qi * 3 + 3]];
}

// Python's strptime for the formats the engine accepts: same field regexes, case-insensitive, matched from the start; any text left over fails.
const MON_FULL = [...MONTH_NAMES].sort((a, b) => b.length - a.length).join("|");
const MON_ABBR = MONTH_NAMES.map((n) => n.slice(0, 3)).join("|");
const F: Record<string, string> = { Y: "(\\d\\d\\d\\d)", y: "(\\d\\d)", m: "(1[0-2]|0[1-9]|[1-9])", d: "(3[01]|[12]\\d|0[1-9]|[1-9]| [1-9])",
  H: "(2[0-3]|[0-1]\\d|\\d)", M: "([0-5]\\d|\\d)", S: "(6[0-1]|[0-5]\\d|\\d)", B: `(${MON_FULL})`, b: `(${MON_ABBR})` };
const FORMATS = ["%Y-%m-%d", "%m/%d/%Y", "%m/%d/%y", "%Y/%m/%d", "%Y-%m-%dT%H:%M:%S", "%B %d %Y", "%b %d %Y", "%B %d, %Y", "%b %d, %Y", "%b. %d, %Y", "%d %B %Y", "%d %b %Y"]
  .map((f) => {
    const keys: string[] = [];
    const src = f.replace(/\s+/g, "\u0000").replace(/[.]/g, "\\.").replace(/%(\w)/g, (_, k) => { keys.push(k); return F[k]; }).replace(/\u0000/g, "\\s+");
    return { re: new RegExp(src, "iy"), keys };
  });

function strptime(t: string): string | null {
  for (const { re, keys } of FORMATS) {
    re.lastIndex = 0;
    const m = re.exec(t);
    if (!m || m[0].length !== t.length) continue;
    const v: Record<string, string> = {}; keys.forEach((k, i) => (v[k] = m[i + 1].trim().toLowerCase()));
    const y = v.Y ? +v.Y : v.y ? (+v.y < 69 ? 2000 + +v.y : 1900 + +v.y) : 1900;
    const mo = v.m ? +v.m : v.B ? MONTHS[v.B] : v.b ? MONTHS[v.b] : 1;
    const d = +v.d;
    if (valid(y, mo, d)) return iso(y, mo, d);
  }
  return null;
}

/** today | today+N | today-N | month_start | month_end | last_month_start | last_month_end | year_start | t12_start | YYYY-MM-DD,
 *  YYYY-MM, 'September 2026', 'Q3 2026', 'last month', 'this month', 'ytd', 't12' and more (period words give the first day, or the
 *  last day when end=true). Returns YYYY-MM-DD. */
export function parseDate(v: unknown, today: string, end = false): string {
  const s = String(v ?? "").trim().toLowerCase();
  const [ty, tm, td] = ymd(today);
  const rel = /^today\s*([+-])\s*(\d+)$/.exec(s);
  if (s === "" || s === "today" || s === "now") return today;
  if (rel) return iso(ty, tm, td + +rel[2] * (rel[1] === "+" ? 1 : -1));
  if (s === "month_start") return iso(ty, tm, 1);
  if (s === "month_end") return monthLast(ty, tm);
  if (s === "last_month_end") return iso(ty, tm, 0);
  if (s === "last_month_start") return iso(ty, tm - 1, 1);
  if (s === "year_start") return iso(ty, 1, 1);
  if (s === "t12_start") return iso(ty - 1, tm, 1);
  if (["last month", "last_month", "previous month"].includes(s)) return parseDate(end ? "last_month_end" : "last_month_start", today);
  if (["this month", "this_month", "current month"].includes(s)) return parseDate(end ? "month_end" : "month_start", today);
  if (["ytd", "year to date", "year_to_date", "this year"].includes(s)) return parseDate(end ? "today" : "year_start", today);
  if (["t12", "ttm", "trailing 12", "trailing twelve months", "last 12 months"].includes(s)) return parseDate(end ? "last_month_end" : "t12_start", today);
  const mo = monthOf(s, today);
  if (mo) return end ? monthLast(mo[0], mo[1]) : iso(mo[0], mo[1], 1);
  const q = quarterYear(s, today);
  if (q) return end ? monthLast(q[1][0], q[1][1]) : iso(q[0][0], q[0][1], 1);
  const got = strptime(String(v ?? "").trim().replace(/^sept\b/i, "sep"));
  if (got) return got;
  throw new ToolError(`Bad date '${String(v)}'. Use YYYY-MM-DD, YYYY-MM, 'September 2026', 'Q3 2026', 'last month', 'ytd' or today/today+30/month_start (e.g. start='2026-09-01', end='2026-09-30', or period='September 2026').`);
}

const DATE_WORD = /\b(today(?:\s*[+-]\s*\d+)?|month_start|month_end|last_month_start|last_month_end|year_start|t12_start)\b/gi;
/** Replace every date word inside a text (report parameters) with its date. */
export const expandDates = (s: string | null | undefined, today: string) => (s ?? "").replace(DATE_WORD, (_, w) => parseDate(w, today));
