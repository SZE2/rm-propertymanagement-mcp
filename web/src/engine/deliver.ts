// Getting a result to the assistant: PII masking, the inline table, saved JSON/CSV files, the MORE notice, read_result paging and
// the reply size cap. Ported from server.py (mask_*, table, save, write_csv, file_lines, lift_notice, clip, fit_table, save_view,
// show_plan, deliver, load_result, t_read_result). Files go to the user's own folder (ctx.outDir).
import { closeSync, mkdirSync, openSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import type { Ctx } from "./context.ts";
import { ToolError } from "./errors.ts";
import { dumps, parseJson, pyEq, pyStr, type Cell, type Dict } from "./py.ts";
import { flattenRows, fmt, type Row } from "./rows.ts";

export const MAX_TEXT = 9000, SHOW_ROWS = 40, INLINE_RESERVE = 1000, PAGE_CHARS = 20000, PAGE_CHARS_MAX = 60000;
const isDict = (v: Cell | undefined): v is Dict => v instanceof Map;

// ---- masking (RM_MASK_PII): keep the last 4 letters/digits of values under phone/email/SSN/bank-like keys
const PII_KEY = /taxid|taxpayerid|ssn|socialsec|phone|email|dob|birth|bank(account|acct|routing|number)|routing|accountnumber|acctnumber/i;
export const piiKey = (k: unknown) => PII_KEY.test(String(k));
export function maskValue(v: Cell): Cell {
  if (v === null || v === "" || typeof v === "boolean") return v;
  const t = Array.from(pyStr(v)), keep = t.map((c, i) => (/[\p{L}\p{N}]/u.test(c) ? i : -1)).filter((i) => i >= 0);
  const hide = new Set(keep.slice(0, -4));
  return t.map((c, i) => (hide.has(i) ? "*" : c)).join("");
}
export function maskRaw(ctx: Ctx, o: Cell, inherited = false): Cell {
  if (!ctx.mask) return o;
  if (isDict(o)) return new Map([...o].map(([k, v]) => [k, maskRaw(ctx, v, inherited || piiKey(k))]));
  if (Array.isArray(o)) return o.map((v) => maskRaw(ctx, v, inherited));
  return inherited ? maskValue(o) : o;
}
export function maskRows(ctx: Ctx, rows: Row[]): Row[] {
  if (!ctx.mask || !rows.length) return rows;
  return rows.map((r) => new Map([...r].map(([k, v]) => [k, piiKey(k) && !isDict(v) && !Array.isArray(v) ? maskValue(v) : v])));
}

// ---- links to record pages (weblinks.ts): a column named <type>_link whose cells are whole addresses, never cut
export const WEB_URL = /^https:\/\/[a-z0-9-]+\.rmx\.rentmanager\.com\/#\/[a-z]+\/\d+\/details$/;
export const linkColumn = (cols: string[]) => cols.find((c) => /^[a-z_]+_link$/.test(c));
const cellText = (c: string, v: Cell | undefined) => (typeof v === "string" && c.endsWith("_link") && WEB_URL.test(v) ? v : fmt(v));

/** The inline table: '|'-separated, columns that are empty in every shown row dropped, an optional TOTAL line. */
export function table(ctx: Ctx, rows0: Row[], limit = SHOW_ROWS, total0: Row | null = null): string {
  if (!rows0.length) return "(no rows)";
  const rows = maskRows(ctx, rows0), total = total0 && total0.size ? maskRows(ctx, [total0])[0] : total0;
  const shown = rows.slice(0, limit), seen = new Set<string>();
  let cols: string[] = [];
  for (const r of shown) for (const k of r.keys()) if (!seen.has(k)) { seen.add(k); cols.push(k); }
  const kept = cols.filter((c) => shown.some((r) => { const v = r.get(c); return !(v === null || v === undefined || v === "" || v === "[]"); }));
  if (kept.length) cols = kept;
  const lines = [cols.join("|"), ...shown.map((r) => cols.map((c) => cellText(c, r.get(c))).join("|"))];
  if (total && total.size) lines.push(cols.map((c, i) => fmt(total.has(c) ? total.get(c) : i === 0 ? "TOTAL" : "")).join("|"));
  return lines.join("\n");
}

// ---- CSV, as Python's csv module writes and reads it
const csvCell = (v: Cell | undefined) => (v === null || v === undefined ? "" : pyStr(v));
const csvQuote = (s: string) => (/[,"\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s);
const csvLine = (cells: string[], eol: string) => (cells.length === 1 && cells[0] === "" ? '""' : cells.map(csvQuote).join(",")) + eol;
export function writeCsv(ctx: Ctx, file: string, rows0: Row[]) {
  const rows = maskRows(ctx, rows0), cols: string[] = [], seen = new Set<string>();
  for (const r of rows) for (const k of r.keys()) if (!seen.has(k)) { seen.add(k); cols.push(k); }
  writeFileSync(file, "﻿" + csvLine(cols, "\r\n") + rows.map((r) => csvLine(cols.map((c) => csvCell(r.get(c))), "\r\n")).join(""));
}
/** csv.DictReader: rows as Maps of strings; a short row gets null for the missing columns; blank lines are skipped. */
export function readCsv(text: string): { cols: string[]; rows: Row[] } {
  const recs: string[][] = [];
  let rec: string[] = [], f = "", q = false, any = false, i = 0;
  const endField = () => { rec.push(f); f = ""; }, endRec = () => { endField(); if (!(rec.length === 1 && rec[0] === "" && !any)) recs.push(rec); rec = []; any = false; };
  text = text.replace(/^﻿/, "");
  for (; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; continue; }
    if (c === '"') { q = true; any = true; } else if (c === ",") { endField(); any = true; }
    else if (c === "\r") { if (text[i + 1] === "\n") i++; endRec(); } else if (c === "\n") endRec(); else f += c;
  }
  if (f || rec.length || any) endRec();
  const cols = recs.shift() ?? [];
  return { cols, rows: recs.map((r) => new Map(cols.map((c, j): [string, Cell] => [c, j < r.length ? r[j] : null]))) };
}

const pad = (n: number) => String(n).padStart(2, "0");
const stamp = (d: Date) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

/** Raw rows as compact JSON (+ the flat rows as CSV next to it). Returns [json path, csv path or null]. */
export function save(ctx: Ctx, label: string, raw: Cell, flat: Row[] | null): [string, string | null] {
  mkdirSync(ctx.outDir, { recursive: true });
  const base = label.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60) || "result", st = stamp(ctx.now());
  let jp = "", fd = -1;
  for (let n = 0; fd < 0; n++) {   // exclusive create; a suffix on a same-second collision
    jp = path.join(ctx.outDir, `${base}_${st}${n === 0 ? "" : `-${n + 1}`}.json`);
    try { fd = openSync(jp, "wx"); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
  }
  try { writeSync(fd, dumps(maskRaw(ctx, raw), true)); } finally { closeSync(fd); }
  let cp: string | null = null;
  if (flat?.length) { cp = jp.slice(0, -5) + ".csv"; writeCsv(ctx, cp, flat); }
  return [jp, cp];
}

const FILE_HINT = "Show this file to the user in the chat if you can: use your file-sharing or attach tool (for example SendUserFile in Claude Code, " +
  "copy it to the outputs folder in Cowork, or use a file panel/link in ChatGPT desktop or Codex) with the path above, " +
  "then tell the user they can save it from there. If you cannot attach files, give the full path and say it is on their computer. " +
  "Only say it is attached or uploaded after that action succeeds.";
const HOSTED_FILE_HINT = "Give the user the download link above (it is their file, valid for up to 4 hours while they stay connected; ask again for a fresh link). " +
  "Do not say it is attached or uploaded. If the user wants you to read or work on the file's contents, call the same " +
  "tool again with embed=true: the file is then included for you (it uses a lot of context).";
/** The reminder under saved files: hosted users get a download link, local users a path on their own computer. */
export const fileHint = (ctx: Ctx) => (ctx.hosted ? HOSTED_FILE_HINT : FILE_HINT);
/** 'File: <absolute path>' per saved file, then one reminder line (hosted: the server turns each path into a download link). */
export function fileLines(ctx: Ctx, paths: (string | null | undefined)[], hint = true): string {
  const lines = paths.filter((p): p is string => Boolean(p)).map((p) => `File: ${path.resolve(p)}`);
  if (lines.length && hint) lines.push(ctx.hosted ? HOSTED_FILE_HINT : FILE_HINT);
  return lines.join("\n");
}

const NOTICE = /^MORE: \d+ of \d+ rows shown/, isLead = (l: string) => l.startsWith("CAPPED") || l.startsWith("PARTIAL");
/** Moves every 'MORE: K of N rows shown' line to the top, after any leading CAPPED/PARTIAL lines. */
export function liftNotice(text: string): string {
  if (!text.includes("MORE: ")) return text;
  const lines = text.split("\n"), notes = lines.filter((l) => NOTICE.test(l));
  if (!notes.length) return text;
  const rest = lines.filter((l) => !NOTICE.test(l));
  let i = 0;
  while (i < rest.length && isLead(rest[i])) i++;
  return [...rest.slice(0, i), ...notes, ...rest.slice(i)].join("\n");
}

/** The reply size cap: cut at a line, say how much was cut, keep the CAPPED/MORE lines on top and the closing File/pointer lines.
 *  shortcut: lengths count UTF-16 units (an emoji counts 2, Python counts 1), so a reply full of emoji is cut slightly earlier. */
export function clip(text0: string): string {
  const text = liftNotice(text0);
  if (text.length <= MAX_TEXT) return text;
  let k = text.lastIndexOf("\nSee MORE above");
  if (k < 0) k = text.indexOf("\nFile: ");
  const tail = k >= 0 && text.length - k <= 2500 ? text.slice(k) : "";
  let head = text.slice(0, Math.max(0, MAX_TEXT - tail.length - 80));
  let top = 0;
  for (const l of text.split("\n")) { if (!(isLead(l) || NOTICE.test(l))) break; top += l.length + 1; }
  if (head.length < top) head = text.slice(0, top - 1);
  else if (head.includes("\n") && head.slice(top).includes("\n")) head = head.slice(0, head.lastIndexOf("\n"));
  return `${head}\n...[${text.length - head.length - tail.length} characters of this reply cut here]${tail}`;
}

/** table() of at most `limit` rows that also fits `budget` characters (whole rows only): [text, rows shown]. */
export function fitTable(ctx: Ctx, rows: Row[], limit: number, total: Row | null = null, budget = MAX_TEXT - INLINE_RESERVE): [string, number] {
  budget = Math.max(Math.trunc(budget), 1500);
  let n = Math.max(0, Math.min(Math.trunc(limit), rows.length)), text = table(ctx, rows, n, total);
  while (n > 1 && text.length > budget) { n = Math.max(1, Math.min(n - 1, Math.trunc((n * budget) / text.length))); text = table(ctx, rows, n, total); }
  return [text, rows.length ? n : 0];
}

export const resultId = (p: string | null) => (p ? path.basename(p).replace(/\.[^.]*$/, "") : "");

/** The table as shown, saved next to the raw result so read_result pages exactly that table. */
export function saveView(ctx: Ctx, jp: string, rows: Row[]): string {
  const stem = resultId(jp), vstem = stem.replace(/(_\d{8}-\d{6}(?:-\d+)?)$/, "_view$1");
  const vp = path.join(path.dirname(jp), (vstem !== stem ? vstem : stem + "_view") + ".csv");
  writeCsv(ctx, vp, rows);
  return vp;
}

/** [rows to show inline, large?]: an explicit `show` wins; over bigRows rows only sampleRows are shown. */
export function showPlan(ctx: Ctx, show: unknown, n: number): [number, boolean] {
  if (!(show === null || show === undefined || show === "" || show === 0)) return [Math.trunc(Number(show)), false];
  return n > ctx.bigRows ? [ctx.sampleRows, true] : [SHOW_ROWS, false];
}

/** The lines after an inline table: the saved files, or the MORE notice with read_result (and the local file when allowed). */
export function deliver(ctx: Ctx, shown: Row[], nshown: number, jp: string, cp: string | null, savedRows: Row[] | null = null, large = false): string {
  const mode = ctx.delivery;
  if (nshown >= shown.length) return mode !== "mcp" ? fileLines(ctx, [jp, cp], false) : "";
  const src = cp && savedRows !== null && pyEq(shown, savedRows) ? cp : saveView(ctx, jp, shown);   // Python ==, not identity
  const rid = resultId(src), file = path.resolve(src), rr = `read_result(result_id='${rid}', offset=${nshown})`;
  let note = `MORE: ${nshown} of ${shown.length} rows shown${large ? ` (LARGE RESULT: ${shown.length} rows)` : ""}; the rest is NOT in this reply. `;
  if (mode === "mcp") note += `${rr} pages it (any client)`;
  else if (mode === "file") note += `File: ${file} has all rows (if your file tools run on this computer)`;
  else note += `${rr} pages it (any client); or File: ${file} if your file tools run on this computer. Use read_result unless you have confirmed a shared filesystem`;
  note += "; or narrow the request (date range, property) or use a built-in report.";
  return `${note}\nSee MORE above: ${mode === "file" ? "File: " + file : rr}`;
}

const RID = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,159}$/;
/** Rows + columns of a saved result (CSV preferred, else the raw JSON flattened). */
export function loadResult(ctx: Ctx, rid: string): [string, Row[], string[]] {
  for (const ext of [".csv", ".json"]) {
    const p = path.join(ctx.outDir, rid + ext);
    let st; try { st = statSync(p); } catch { continue; }
    if (!st.isFile()) continue;
    const text = readFileSync(p, "utf8");
    if (ext === ".csv") { const { cols, rows } = readCsv(text); return [p, maskRows(ctx, rows), cols]; }
    const d = parseJson(text.replace(/^﻿/, "")), rows = flattenRows(Array.isArray(d) ? d : [d]), cols: string[] = [], seen = new Set<string>();
    for (const r of rows) for (const k of r.keys()) if (!seen.has(k)) { seen.add(k); cols.push(k); }
    return [p, maskRows(ctx, rows), cols];
  }
  throw new ToolError(`No saved result '${rid}' on this server (results are deleted after RM_OUT_KEEP_DAYS days). Re-run the query.`);
}

const pageVal = (v: Cell | undefined) => { if (v === null || v === undefined) return ""; const m = typeof v === "string" ? /^(\d{4}-\d{2}-\d{2})T00:00:00$/.exec(v) : null; return m ? m[1] : pyStr(v); };
const fmtTime = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;

/** read_result: one page of a saved result as CSV, whole rows up to the character budget, with the call for the next page. */
export function readResult(ctx: Ctx, resultIdArg: unknown, offset: unknown = 0, limit: unknown = 0, columns: unknown = "", maxChars: unknown = PAGE_CHARS): string {
  const rid = path.posix.basename(String(resultIdArg ?? "").trim().replaceAll("\\", "/")).replace(/\.(csv|json)$/i, "");
  if (!RID.test(rid)) throw new ToolError("result_id must be the id from a MORE line, e.g. Leases_20261018-161931");
  const [p, rows, cols0] = loadResult(ctx, rid);
  let cols = cols0;
  if (columns) {
    const want = String(columns).split(",").map((c) => c.trim()).filter(Boolean), bad = want.filter((c) => !cols.includes(c));
    if (bad.length) throw new ToolError(`Unknown column(s) ${bad.join(", ")}. Columns: ${cols.join(", ")}`);
    cols = want;
  }
  const n = rows.length;
  if (!n) return `Result ${rid} has no rows.`;
  const start = Math.max(0, Math.trunc(Number(offset || 0)));
  if (start >= n) throw new ToolError(`offset ${start} is past the end: result ${rid} has ${n} rows (offsets 0-${n - 1}).`);
  const stop = !limit ? n : Math.min(n, start + Math.max(1, Math.trunc(Number(limit))));
  const budget = Math.max(1000, Math.min(Math.trunc(Number(maxChars || PAGE_CHARS)), PAGE_CHARS_MAX));
  const page = (cs: string[]): [string, number] => {
    let buf = csvLine(cs, "\n"), i = start;
    while (i < stop) {   // whole rows until the page budget is used (at least one row)
      const line = csvLine(cs.map((c) => pageVal(rows[i].get(c))), "\n");
      if (buf.length + line.length > budget && i > start) break;
      buf += line; i++;
    }
    return [buf, i];
  };
  // links to the records' pages come along by themselves, but never at the cost of rows; naming the column always gives them
  const lc = linkColumn(cols0), asked = lc !== undefined && Boolean(columns) && cols.includes(lc), has = lc !== undefined && rows.some((r) => WEB_URL.test(pyStr(r.get(lc) ?? "")));
  let [buf, i] = page(cols), linkNote = "";
  if (has && !asked) {
    const plain = cols.filter((c) => c !== lc), [b1, i1] = page(plain), [b2, i2] = page([...plain, lc!]);
    if (i2 >= i1) [buf, i] = [b2, i2];
    else { [buf, i] = [b1, i1]; linkNote = ` Add ${lc} to columns= for each row's page in Rent Manager.`; }
  }
  const next = i < n ? `Next: read_result(result_id='${rid}', offset=${i}${columns ? `, columns='${pyStr(columns as Cell)}'` : ""})` : `All ${n} rows delivered.`;
  return `Result ${rid}: rows ${start + 1}-${i} of ${n} as CSV (saved ${fmtTime(statSync(p).mtime)}; the saved result, not re-queried):\n${buf.replace(/\n+$/, "")}\nEND OF PAGE rows ${start + 1}-${i} of ${n}. ${next}${linkNote}`;
}
