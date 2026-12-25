// Turns a table tool's plain-text answer into blocks for the table card. Pure: no DOM, testable in Node.
// The engine's format: prose lines (headline, parameters, Scope), then a table of "|"-separated lines (first = header);
// "|" inside a cell is already replaced by "/"; bundle recipes repeat prose + table several times.
// Most prose is written for the assistant (parameter lists, IMPORTANT notes): the card shows a title, the scope and the
// period, and keeps the rest behind a "details" toggle.
export interface Block { notes: string[]; header: string[]; rows: string[][]; label?: string }
export interface Parsed {
  blocks: Block[]; footer: string[]; more?: { shown: number; total: number }; error?: string;
  rid?: string; title?: string; scope?: string; period?: string; answer?: string;
}

export function parseAnswer(text: string): Parsed {
  const lines = text.split("\n");
  if (/^(ERROR|NOT RUN)\b/.test(lines[0] ?? "")) return { blocks: [], footer: [], error: text };
  const out: Parsed = { blocks: [], footer: [] };
  let notes: string[] = [];
  let cur: Block | null = null;
  for (const line of lines) {
    const m = /^MORE: (\d+) of (\d+) rows shown/.exec(line);
    if (m) out.more = { shown: Number(m[1]), total: Number(m[2]) };
    const r = /read_result\(result_id='([A-Za-z0-9_.-]+)'/.exec(line);
    if (r && !out.rid) out.rid = r[1];
    if (m || line.startsWith("See MORE above")) continue;   // the card shows its own banner for these
    if (line.includes("|")) {
      const cells = line.split("|");
      // a new table starts after prose, or right after another table with a different column count (bundle answers)
      if (!cur || cells.length !== cur.header.length) {
        const lab = /^([A-Za-z][\w ]{0,40}):$/.exec(notes[notes.length - 1] ?? "");   // "Grid2:" right above a small table
        cur = { notes, header: cells, rows: [], ...(lab ? { label: lab[1] } : {}) }; notes = []; out.blocks.push(cur);
      } else cur.rows.push(cells);
    } else {
      cur = null;
      if (line.trim()) notes.push(line);
    }
  }
  out.footer = notes;
  const prose = [...out.blocks.flatMap((b) => b.notes), ...out.footer];
  for (const n of prose) {
    const ans = /^Answer: (.+)$/.exec(n);   // the engine's one-line answer for people
    if (ans && !out.answer && ans[1].length <= 300) out.answer = ans[1];
    const rep = /^Report (.+?) \(id \d+\)/.exec(n);
    if (rep && !out.title) out.title = rep[1].replace(/([a-z])([A-Z])/g, "$1 $2").replace(/^Profit Loss\b/, "Profit & Loss");
    const sc = /Scope: (.+)$/.exec(n);
    if (sc && !out.scope && sc[1] !== "n/a") out.scope = sc[1].replace(/^(Property|Properties):\s*/i, "");
    if (!out.period) {
      const p = /\b(?:AsOfDate|Period|period)=([^;]+)/.exec(n);
      const se = /\bStartDate=([^;]+);.*\bEndDate=([^;]+)/.exec(n);
      if (se) out.period = `${se[1].trim()} to ${se[2].trim()}`.replace(/ \(default\)/g, "");
      else if (p) out.period = `as of ${p[1].trim()}`.replace(/ \(default\)/g, "");
    }
  }
  if (!out.title) {   // recipes: "Recipe profit_and_loss." -> "Profit and loss"; never a free prose line (those are for the assistant)
    const rec = prose.map((n) => /^Recipe ([a-z0-9_]+)\b/.exec(n)).find(Boolean);
    if (rec) { const t = rec[1].replace(/_/g, " "); out.title = t.charAt(0).toUpperCase() + t.slice(1); }
  }
  if (out.title && /^Recipe |[=;|]|https?:|\/[A-Z]\w+\//.test(out.title)) delete out.title;
  return out;
}

/** The address of a record's page in the Rent Manager web app: the only kind of cell the card turns into a link. */
export const isRecordLink = (s: string) => /^https:\/\/[a-z0-9-]+\.rmx\.rentmanager\.com\/#\/[a-z]+\/\d+\/details$/.test(s.trim());

/** The main table: the one with the most rows (a report's primary grid, a recipe's result). */
export function mainBlock(blocks: Block[]): number {
  let best = 0;
  blocks.forEach((b, i) => { if (b.rows.length > blocks[best].rows.length) best = i; });
  return best;
}

/** A small summary grid (a few label/value rows, e.g. "Delinquent Amount: | 57,813.50") as figures: [label, value][]; null otherwise. */
export function asStats(b: Block): [string, string][] | null {
  if (b.rows.length < 1 || b.rows.length > 6) return null;
  const summary = b.header.some((h) => /summary/i.test(h));
  const out: [string, string][] = [];
  for (const r of b.rows) {
    const cells = r.map((c) => c.trim()).filter(Boolean);
    const label = cells.find((c) => typeof sortKey(c) === "string");
    const value = cells[cells.length - 1];
    if (!label || !value || label === value || !(summary || label.endsWith(":"))) return null;
    out.push([label.replace(/:$/, ""), value]);
  }
  return out;
}

/** Financial statements (P&L, balance sheet): reports carry IndentationLevel (and often Parent and an account type). */
export interface Tree { level: number; parent: number; type: number; helpers: Set<number> }
export function treeOf(header: string[]): Tree | null {
  const at = (re: RegExp) => header.findIndex((h) => re.test(h));
  const level = at(/^IndentationLevel$/i);
  if (level < 0) return null;
  const parent = at(/^Parent$/i), type = at(/^GLAccountTypeName$|^AccountType(Name)?$/i);
  const helpers = new Set([level, parent, type, at(/^IsHeader$/i), at(/^IsTotal$/i), at(/^HideRow$/i)].filter((i) => i >= 0));
  return { level, parent, type, helpers };
}
export type TreeItem = { kind: "section" | "group"; label: string; level: number } | { kind: "row"; row: string[]; level: number };
/** Rows in report order with a section heading when the account type changes and a group heading when the parent changes. */
export function treeItems(t: Tree, rows: string[][]): TreeItem[] {
  const out: TreeItem[] = [];
  let lastType = "", lastParent = "";
  for (const r of rows) {
    const lvl = Math.max(1, Math.min(8, Number(r[t.level]) || 1));
    const ty = t.type >= 0 ? (r[t.type] ?? "").trim() : "", pa = t.parent >= 0 ? (r[t.parent] ?? "").trim() : "";
    if (ty && ty !== lastType) { out.push({ kind: "section", label: ty, level: 0 }); lastType = ty; lastParent = ""; }
    if (pa && pa !== lastParent && pa !== ty) out.push({ kind: "group", label: pa, level: Math.max(1, lvl - 1) });
    lastParent = pa;
    out.push({ kind: "row", row: r, level: lvl });
  }
  return out;
}

/** Aged receivables: the bucket columns in age order (at least three of 0-30, 31-60, 61-90, over 90) and the row-total column. */
export interface Aging { buckets: number[]; total: number }
export function agingOf(header: string[]): Aging | null {
  const buckets = BUCKET_NAMES.map(([re]) => header.findIndex((h) => re.test(h))).filter((i) => i >= 0);
  if (buckets.length < 3) return null;
  return { buckets, total: header.findIndex((h) => /^(Total|TotalLeft|Balance|Owed)$/i.test(h)) };
}
/** Bucket amounts of one row as non-negative numbers (credits count as 0 in the bar; the table shows the real value). */
export function agingParts(a: Aging, row: string[]): number[] {
  return a.buckets.map((i) => { const v = sortKey(row[i] ?? ""); return typeof v === "number" && v > 0 ? v : 0; });
}

/** Ranking lists (one amount or count per row, e.g. vacant units or amount owed per property): the column to draw as bars. */
export function rankColumn(header: string[], kinds: Kind[], rows: number): number {
  if (rows < 3) return -1;
  const nums = kinds.map((k, i) => (k === "money" || k === "number" ? i : -1)).filter((i) => i >= 0);
  return nums.length === 1 ? nums[0] : -1;
}

/** Minimal RFC 4180 CSV (quotes, doubled quotes, newlines inside quotes) for read_result pages. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
    else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
    else cell += ch;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/** One read_result page: its CSV rows (header first) and the next offset, or null when the text is not a page. */
export function parsePage(text: string): { header: string[]; rows: string[][]; next: number | null } | null {
  const m = /^Result \S+: rows \d+-\d+ of \d+ as CSV[^\n]*\n([\s\S]*)\nEND OF PAGE rows \d+-\d+ of \d+\. (.*)$/.exec(text.trim());
  if (!m) return null;
  const [header, ...rows] = parseCsv(m[1]);
  const n = /offset=(\d+)/.exec(m[2]);
  return { header: header ?? [], rows, next: n ? Number(n[1]) : null };
}

/** Column headers for people: "CustomersCustomerDisplayID" -> "Customer Display ID", "UnitTypesName" -> "Unit Type". */
const BUCKET_NAMES: [RegExp, string][] = [[/^0_30$|^LessThan30$|^Current$/i, "0–30 days"], [/^31_60$|^LessThan60$/i, "31–60 days"],
  [/^61_90$|^LessThan90$/i, "61–90 days"], [/^over_90$|^GreaterThan90$|^Over90$/i, "Over 90 days"]];
export function humanize(h: string): string {
  for (const [re, name] of BUCKET_NAMES) if (re.test(h)) return name;
  const pct = /^pct_(.+)$/i.exec(h);
  if (pct) return `% ${pct[1].replace(/_/g, " ")}`;
  const words = h.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/_/g, " ").split(/\s+/).filter(Boolean);
  const out: string[] = [];
  for (const w of words) {   // "Customers Customer" -> "Customer"; "Unit Types Name" -> "Unit Type"
    const prev = out[out.length - 1];
    if (prev && prev.toLowerCase() === w.toLowerCase() + "s") { out[out.length - 1] = w; continue; }
    out.push(w);
  }
  if (out.length > 1 && /^name$/i.test(out[out.length - 1])) { out.pop(); out[out.length - 1] = out[out.length - 1].replace(/ies$/, "y").replace(/([^s])s$/, "$1"); }
  const s = out.join(" ") || h;
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export type Kind = "money" | "number" | "id" | "date" | "datetime" | "bool" | "percent" | "text";
const NUM = /^-?\$?\(?-?[\d,]*\.?\d+\)?$/;
const MONEY_H = /amount|balance|rent|charge|payment|paid|due|value|total|deposit|price|cost|fee|owed|credit|debit|income|expense|budget|arrears|receivable|payable/i;
const ID_H = /(^|[a-z])(id|ids|number|no|zip|code|phone|year|account|reference)$/i;
/** What a column holds, from its header and its non-empty values. */
export function columnKind(header: string, values: string[]): Kind {
  const v = values.map((x) => x.trim()).filter((x) => x !== "");
  if (!v.length) return "text";
  const all = (re: RegExp) => v.every((x) => re.test(x));
  if (all(/^(true|false)$/i)) return "bool";
  if (/name$|description$|memo$|comment$/i.test(header)) return "text";   // a unit named 101 is a name, not a quantity
  if (all(/^\d{4}-\d{2}-\d{2}(T00:00:00(\.0+)?)?$/)) return "date";
  if (all(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/)) return "datetime";
  if (all(/^-?[\d,]*\.?\d+\s?%$/)) return "percent";
  if (/^pct_|percent|^occupancy$/i.test(header) && all(/^-?[\d,]*\.?\d+\s?%?$/)) return "percent";
  if (all(NUM)) {
    if (BUCKET_NAMES.some(([re]) => re.test(header))) return "money";   // aging buckets are amounts
    if (ID_H.test(header.replace(/\s/g, "")) && !MONEY_H.test(header.replace(/ID$/i, ""))) return "id";
    if (MONEY_H.test(header) && !/count|days|percent|pct|units|number/i.test(header)) return "money";
    return "number";
  }
  return "text";
}

const toNum = (s: string) => { const neg = /^\(.*\)$/.test(s.trim()) || s.trim().startsWith("-"); const n = Number(s.replace(/[$,()\s-]/g, "")); return neg ? -n : n; };
/** A cell as people read it. Sorting and filtering keep using the raw value. */
export function formatCell(kind: Kind, raw: string, locale?: string): string {
  const s = raw.trim();
  if (s === "") return "";
  switch (kind) {
    case "money": { const n = toNum(s); return Number.isFinite(n) ? n.toLocaleString(locale ?? "en-US", { style: "currency", currency: "USD" }) : raw; }
    case "number": { const n = toNum(s); return Number.isFinite(n) ? n.toLocaleString(locale ?? "en-US", { maximumFractionDigits: 2 }) : raw; }
    case "percent": { const n = Number(s.replace(/[%,\s]/g, "")); return Number.isFinite(n) ? `${n.toLocaleString(locale ?? "en-US", { maximumFractionDigits: 1 })}%` : raw; }
    case "bool": return /^true$/i.test(s) ? "Yes" : "No";
    case "date": { const [y, m, d] = s.slice(0, 10).split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString(locale ?? "en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }); }
    case "datetime": { const t = new Date(s); return Number.isNaN(t.getTime()) ? raw : t.toLocaleString(locale ?? "en-US", { year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }); }
    default: return raw;
  }
}
export const isNumericKind = (k: Kind) => k === "money" || k === "number" || k === "percent";

/** Sort key for a cell: numbers (also "1,234.50", "-3", "12%", "(5.00)") as numbers, the rest as text. */
export function sortKey(v: string): number | string {
  const t = v.trim();
  const n = /^\(.*\)$/.test(t) ? -Number(t.replace(/[(),%$\s]/g, "")) : Number(t.replace(/[,%$\s]/g, ""));
  return t !== "" && Number.isFinite(n) ? n : v.toLowerCase();
}
