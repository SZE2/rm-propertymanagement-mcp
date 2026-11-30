// Attachments: find_attachments lists files on history notes, lease renewals, property files and custom fields; download_file fetches
// one or more by file_ref (a fresh signed link from Rent Manager) as text, a saved file, or the link only. Ported from server.py
// parse_ids ... t_download_file. PDF text is not extracted (embed=true lets the assistant read the PDF itself).
import { closeSync, existsSync, mkdirSync, openSync, readSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import type { Ctx } from "./context.ts";
import { parseDate } from "./dates.ts";
import { fileLines, save } from "./deliver.ts";
import { ToolError } from "./errors.ts";
import { api, apiError, fetchRows } from "./fetch.ts";
import { fixed, pyStr, type Cell, type Dict } from "./py.ts";
import { today } from "./resource.ts";
import { cmpStr, type Row } from "./rows.ts";
import { fetchFile, RmError, checkFileUrl } from "../rm.ts";

const HIST_SOURCES: Record<string, string> = { tenant_history: "Tenants", unit_history: "Units", owner_history: "Owners", vendor_history: "Vendors", service_issue: "ServiceManagerIssues", property_history: "Properties" };
const UDF_PARENTS: Record<string, string> = { tenant: "Tenants", property: "Properties", unit: "Units", owner: "Owners", vendor: "Vendors", service_issue: "ServiceManagerIssues" };
const SOURCES = [...Object.keys(HIST_SOURCES), "lease", "property_files", "custom_field"];
const ATT_COLS = ["file_ref", "source", "parent_id", "item_id", "name", "ext", "description", "created", "item_date", "category", "size", "note"];
const TEXT_EXT = new Set(["txt", "csv", "tsv", "json", "xml", "html", "htm", "md", "eml", "log"]);
const INLINE_CAP = 20000;
const PDF_NOTE = "PDF text is not extracted here: open the file, or (hosted server) call again with embed=true so you can read the PDF itself";
const s = (v: Cell | undefined) => (v === null || v === undefined || v === "" || v === false || v === 0 || v === 0n ? "" : pyStr(v));
const d = (v: Cell | undefined) => (v instanceof Map ? v : new Map<string, Cell>());
const n0 = (v: Cell | undefined) => (typeof v === "bigint" ? Number(v) : typeof v === "number" ? v : 0);
const secs = (ctx: Ctx, t: number) => fixed((ctx.now().getTime() - t) / 1000, 1);
const asRows = (r: { rows: Cell[]; single?: Dict }) => (r.single ? [] : r.rows) as Dict[];   // Python: only lists are read

/** ids -> unique ints (a number, a list, or text with numbers); capped by the fan-out budget. */
export function parseIds(ctx: Ctx, ids: unknown, what = "ids", cap?: number): bigint[] {
  const c = cap ?? ctx.fanoutBudget;
  if (typeof ids === "boolean") throw new ToolError(`${what} must be numbers`);
  const list: unknown[] = typeof ids === "number" || typeof ids === "bigint" ? [ids] : typeof ids === "string" ? ids.match(/-?\d+/g) ?? [] : Array.isArray(ids) ? ids : ids ? [ids] : [];
  let out: bigint[];
  try { out = list.map((x) => (typeof x === "bigint" ? x : typeof x === "number" ? BigInt(Math.trunc(x)) : typeof x === "string" && /^\s*-?\d+\s*$/.test(x) ? BigInt(x.trim()) : (() => { throw new TypeError(); })())); }
  catch { throw new ToolError(`${what} must be numbers (e.g. [123, 456])`); }
  out = [...new Map(out.map((x) => [x.toString(), x])).values()];
  if (!out.length) throw new ToolError(`${what} is required: one or more parent ids`);
  if (out.length > c) throw new ToolError(`At most ${c} ${what} per call (fan-out budget); split the list.`);
  return out;
}

async function histCategories(ctx: Ctx): Promise<Map<string, string>> {
  const key = "histcats:" + (ctx.location ?? ""), hit = ctx.cache.props.get(key);
  if (hit) return hit[1] as Map<string, string>;
  const [r] = await fetchRows(ctx, "/HistoryCategories", { fields: "HistoryCategoryID,Name" }, { maxRecords: 2000 });
  const m = new Map(asRows(r).map((x): [string, string] => [pyStr(x.get("HistoryCategoryID")!), s(x.get("Name"))]));
  ctx.cache.props.set(key, [0, m]);   // cached for the session, like the engine's per-process cache
  return m;
}
async function categoryIds(ctx: Ctx, cat: unknown): Promise<bigint[]> {
  const cats = await histCategories(ctx), out: bigint[] = [];
  for (const it of String(cat).split(",").map((x) => x.trim()).filter(Boolean)) {
    if (/^\d+$/.test(it)) { out.push(BigInt(it)); continue; }
    const ex = [...cats].filter(([, n]) => n.toLowerCase() === it.toLowerCase()).map(([i]) => BigInt(i));
    const part = ex.length ? ex : [...cats].filter(([, n]) => n.toLowerCase().includes(it.toLowerCase())).map(([i]) => BigInt(i));
    if (!part.length) throw new ToolError(`Unknown history category '${it}'. Names: ${[...cats.values()].sort(cmpStr).slice(0, 80).join(", ")}`);
    out.push(...part);
  }
  return [...new Map(out.map((x) => [x.toString(), x])).values()];
}

const ext = (e: unknown) => String(e === null || e === undefined || e === "" ? "" : typeof e === "string" ? e : pyStr(e as Cell)).trim().replace(/^\.+/, "").toLowerCase();
function attRow(ref: string, source: string, parent: Cell, item: Cell | undefined, f0: Cell | undefined, o: { created?: Cell; itemDate?: Cell; category?: string; size?: Cell; note?: Cell; desc?: string } = {}): Row {
  const f = d(f0), size = o.size;
  return new Map<string, Cell>([["file_ref", ref], ["source", source], ["parent_id", parent], ["item_id", item ?? null], ["name", s(f.get("Name"))], ["ext", ext(f.get("Extension"))],
    ["description", o.desc || s(f.get("Description"))], ["created", Array.from(s(o.created) || s(f.get("CreateDate"))).slice(0, 19).join("").replace("T", " ")],
    ["item_date", Array.from(s(o.itemDate)).slice(0, 10).join("")], ["category", o.category || ""],
    ["size", size === null || size === undefined || size === 0n || size === 0 || size === -1n || size === -1 || size === false ? "" : size],
    ["note", Array.from(s(o.note).replace(/\s+/g, " ").trim()).slice(0, 100).join("")]]);
}

const HIST_FIELDS = "HistoryID,HistoryDate,Note,FileID,HistoryCategoryID,HistoryCategory.Name,Attachment.FileID,Attachment.Name,Attachment.Extension," +
  "Attachment.Description,Attachment.CreateDate,HistoryAttachments.FileID,HistoryAttachments.File.FileID,HistoryAttachments.File.Name," +
  "HistoryAttachments.File.Extension,HistoryAttachments.File.Description,HistoryAttachments.File.CreateDate";
async function histRows(ctx: Ctx, source: string, pid: bigint, flt: string[]): Promise<Row[]> {
  const [r] = await fetchRows(ctx, `/${HIST_SOURCES[source]}/${pid}/HistoryNotes`, { filters: ["FileID,gt,0", ...flt].join(";"), embeds: "Attachment,HistoryAttachments.File,HistoryCategory", fields: HIST_FIELDS }, { maxRecords: 3000 });
  const out: Row[] = [];
  for (const n of asRows(r)) {
    const cat = s(d(n.get("HistoryCategory")).get("Name")), files: Dict[] = [], seen = new Set<string>(), a = d(n.get("Attachment"));
    if (n0(a.get("FileID")) > 0) files.push(a);
    for (const h of (n.get("HistoryAttachments") as Cell[] | null) || []) { const f = d(d(h).get("File")); if (n0(f.get("FileID")) > 0) files.push(f); }
    for (const f of files) {
      const fid = pyStr(f.get("FileID")!);
      if (seen.has(fid)) continue;
      seen.add(fid);
      out.push(attRow(`history:${pyStr(n.get("HistoryID") ?? null)}:${fid}`, source, pid, n.get("HistoryID"), f, { itemDate: n.get("HistoryDate"), category: cat, note: n.get("Note") }));
    }
  }
  return out;
}
async function leaseRows(ctx: Ctx, ids: bigint[], by: string): Promise<[Row[], number, number]> {
  const key = by === "unit" ? "UnitID" : "ParentLeaseID", chunks: bigint[][] = [];
  for (let i = 0; i < ids.length; i += 40) chunks.push(ids.slice(i, i + 40));
  const parts = await Promise.all(chunks.map(async (c) => (await fetchRows(ctx, "/LeaseRenewals", { filters: `${key},in,(${c.join(",")})`, embeds: "LeaseRenewalAttachments",
    fields: "LeaseRenewalID,ParentLeaseID,UnitID,StartDate,EndDate,LeaseRenewalAttachments" }, { maxRecords: 5000 }))[0]));   // shortcut: all chunks at once (Python: 4 at a time); at most 10 chunks
  const out: Row[] = [];
  let nren = 0, noatt = 0;
  for (const part of parts) for (const lr of asRows(part)) {
    nren++;
    const atts = (lr.get("LeaseRenewalAttachments") as Cell[] | null) || [];
    if (!atts.length) noatt++;
    const term = `term ${Array.from(s(lr.get("StartDate")) || "?").slice(0, 10).join("")} to ${Array.from(s(lr.get("EndDate")) || "?").slice(0, 10).join("")}`;
    for (const a0 of atts) {
      const a = d(a0), f = d(a.get("File")), fid = f.get("FileID") || a.get("FileID");
      if (!s(fid)) continue;
      out.push(attRow(`leaserenewal:${pyStr(lr.get("LeaseRenewalID") ?? null)}:${pyStr(fid!)}`, "lease", lr.get("ParentLeaseID") ?? null, lr.get("LeaseRenewalID"), f,
        { category: pyStr(a.get("LeaseAttachmentType") || ""), note: `${term}; unit ${pyStr(lr.get("UnitID") ?? null)}` }));
    }
  }
  return [out, nren, noatt];
}
async function pfileRows(ctx: Ctx, pid: bigint): Promise<Row[]> {
  const [r] = await fetchRows(ctx, `/Properties/${pid}/PropertyFiles`, { embeds: "File,PropertyFolder", fields: "PropertyFileID,PropertyID,FileID,Title,Description,FileSize,CreateDate,PropertyFolder.Name," +
    "File.FileID,File.Name,File.Extension,File.Description,File.CreateDate" }, { maxRecords: 3000 });
  const out: Row[] = [];
  for (const p of asRows(r)) {
    const f = new Map(d(p.get("File"))), fid = f.get("FileID") || p.get("FileID");
    if (!s(fid) || n0(fid) < 0) continue;
    if (!f.has("Name")) f.set("Name", p.get("Title") || "");
    out.push(attRow(`propertyfile:${pid}:${pyStr(fid!)}`, "property_files", pid, p.get("PropertyFileID"), f, { created: p.get("CreateDate") || f.get("CreateDate"),
      category: s(d(p.get("PropertyFolder")).get("Name")), size: p.get("FileSize"), desc: s(p.get("Description")) || s(p.get("Title")) || s(f.get("Description")) }));
  }
  return out;
}
async function udfRows(ctx: Ctx, parent: string, pid: bigint): Promise<Row[]> {
  const [r] = await fetchRows(ctx, `/${UDF_PARENTS[parent]}/${pid}/UserDefinedValues`, { filters: "Attachment.FileID,gt,0", embeds: "Attachment", fields: "UserDefinedValueID,UserDefinedFieldID,ParentID,Name,CreateDate," +
    "Attachment.FileID,Attachment.Name,Attachment.Extension,Attachment.Description,Attachment.CreateDate" }, { maxRecords: 3000 });
  return asRows(r).filter((v) => n0(d(v.get("Attachment")).get("FileID")) > 0).map((v) => {
    const f = d(v.get("Attachment"));
    return attRow(`udf_${parent}:${pid}:${pyStr(f.get("FileID")!)}`, "custom_field", pid, v.get("UserDefinedValueID"), f, { category: s(v.get("Name")), created: f.get("CreateDate") || v.get("CreateDate") });
  });
}
const attCell = (v: Cell | undefined) => (v === null || v === undefined ? "" : pyStr(v)).replace(/\r/g, " ").replace(/\n/g, " ").replace(/\|/g, "/");

/** The find_attachments tool. */
export async function tFindAttachments(ctx: Ctx, source: unknown, ids: unknown, a: { parent?: string; category?: string; name_contains?: string; extension?: string; start?: string; end?: string; limit?: unknown } = {}): Promise<string> {
  const t0 = ctx.now().getTime(), src = String(source || "").trim().toLowerCase().replaceAll("-", "_").replaceAll(" ", "_");
  if (!SOURCES.includes(src)) throw new ToolError(`source must be one of: ${SOURCES.join(", ")}`);
  let parent = String(a.parent || "").trim().toLowerCase();
  const { category = "", name_contains = "", extension = "", start = "", end = "" } = a;
  if (src === "custom_field") { parent = parent || "tenant"; if (!Object.hasOwn(UDF_PARENTS, parent)) throw new ToolError(`For custom_field give parent=${Object.keys(UDF_PARENTS).join("|")}`); }
  else if (src === "lease") { parent = parent || "lease"; if (!["lease", "unit"].includes(parent)) throw new ToolError("For lease, ids are LeaseIDs (parent='lease', default) or UnitIDs (parent='unit')."); }
  const idl = parseIds(ctx, ids, "ids", src === "lease" ? 400 : undefined), flt: string[] = [], td = today(ctx);
  if (Object.hasOwn(HIST_SOURCES, src)) {
    if (category) flt.push(`HistoryCategoryID,in,(${(await categoryIds(ctx, category)).join(",")})`);
    if (start) flt.push(`HistoryDate,ge,${parseDate(start, td)}`);
    if (end) flt.push(`HistoryDate,le,${parseDate(end, td, true)}`);
  }
  const notes: string[] = [], errors: string[] = [];
  let rows: Row[] = [];
  if (src === "lease") {
    const [r, nren, noatt] = await leaseRows(ctx, idl, parent);
    rows = r;
    notes.push(`${nren} lease renewal row(s) found, ${noatt} without any attachment (the file may sit on an earlier renewal; check every row)`);
  } else {
    const one = async (i: bigint): Promise<[bigint, Row[], string | null]> => {
      try { return [i, Object.hasOwn(HIST_SOURCES, src) ? await histRows(ctx, src, i, flt) : src === "property_files" ? await pfileRows(ctx, i) : await udfRows(ctx, parent, i), null]; }
      catch (e) { if (e instanceof ToolError) return [i, [], e.message]; throw e; }
    };
    const res: [bigint, Row[], string | null][] = new Array(idl.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, idl.length) }, async () => { while (next < idl.length) { const k = next++; res[k] = await one(idl[k]); } }));
    for (const [i, rr, err] of res) { rows.push(...rr); if (err) errors.push(`id ${i}: ${Array.from(err).slice(0, 160).join("")}`); }
    if (errors.length && errors.length === idl.length) throw new ToolError(`All ${idl.length} id(s) failed. First: ${errors[0]}`);
  }
  const get = (r: Row, k: string) => pyStr(r.get(k) ?? "");
  if (category && !Object.hasOwn(HIST_SOURCES, src)) { const cl = category.split(",").map((c) => c.trim().toLowerCase()).filter(Boolean); rows = rows.filter((r) => cl.some((c) => get(r, "category").toLowerCase().includes(c))); }
  if (name_contains) { const nc = String(name_contains).toLowerCase(); rows = rows.filter((r) => `${get(r, "name")} ${get(r, "description")} ${get(r, "note")}`.toLowerCase().includes(nc)); }
  if (extension) { const ex = new Set(String(extension).split(",").filter((e) => e.trim()).map(ext)); rows = rows.filter((r) => ex.has(get(r, "ext"))); }
  if (!Object.hasOwn(HIST_SOURCES, src) && (start || end)) {
    const a1 = start ? parseDate(start, td) : "", b1 = end ? parseDate(end, td, true) : "9999";
    rows = rows.filter((r) => { const x = (get(r, "created") || get(r, "item_date")).slice(0, 10); return a1 <= x && x <= b1; });
  }
  rows.sort((x, y) => cmpStr(get(y, "created") || get(y, "item_date"), get(x, "created") || get(x, "item_date")));   // newest first; ties keep order
  const nLim = Math.max(1, Math.trunc(Number(a.limit || 100))), shown = rows.slice(0, nLim), parents = new Set(rows.map((r) => pyStr(r.get("parent_id") ?? null))).size;
  const filt = [category ? `category=${category}` : "", name_contains ? `name~${name_contains}` : "", extension ? `ext=${extension}` : "", start ? `from ${start}` : "", end ? `to ${end}` : ""].filter(Boolean);
  const scope = `${src}${parent ? ` (by ${parent})` : ""} ids ${idl.slice(0, 10).join(",")}${idl.length > 10 ? `,... (${idl.length} ids)` : ""}${filt.length ? "; filters: " + filt.join(", ") : ""}`;
  let head = `find_attachments: ${rows.length} file(s) for ${parents} of ${idl.length} id(s)${notes.length ? "; " + notes.join("; ") : ""}. file_ref goes to download_file; rows newest first; the signed download links are not shown.`;
  if (errors.length) head += "\nERRORS (those ids were skipped): " + errors.slice(0, 5).join(" | ");
  if (rows.length > nLim) head += `\nShowing ${nLim} of ${rows.length} (raise limit, or filter by category/name_contains/extension/start/end).`;
  const body = shown.length ? [ATT_COLS.join("|"), ...shown.map((r) => ATT_COLS.map((c) => attCell(r.get(c))).join("|"))].join("\n") : "(no files found)";
  let extra = "";
  if (rows.length > nLim) { const [jp, cp] = save(ctx, "find_attachments", rows, rows); extra = "\nAll rows saved (CSV):\n" + fileLines(ctx, [cp || jp]); }
  return `${head}\n${body}${extra}\nScope: ${scope} (live; each location is a separate database)\n(${secs(ctx, t0)}s, ${idl.length} call(s) max)`;
}

// ---- download
/** A file name from untrusted text: last path part only, letters/digits/._- , no leading dots, no Windows device names, max 80. */
export function safeName(name: unknown, fallback = "file"): string {
  let base = String(name ?? "").split(/[\\/]/).pop()!.replace(/[^A-Za-z0-9._ -]+/g, "_").replace(/^[ ._]+|[ ._]+$/g, "").slice(0, 80);
  const head = base.toUpperCase().split(".")[0];
  if (!base || ["CON", "PRN", "AUX", "NUL"].includes(head) || /^(COM|LPT)\d$/.test(head)) base = base ? "_" + base : fallback;
  return base;
}
function reserveFile(dir: string, label: string, e: string): string {
  mkdirSync(dir, { recursive: true });
  const x = String(e).toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 8) || "bin";
  let base = safeName(label);
  if (base.toLowerCase().endsWith("." + x)) base = base.slice(0, -(x.length + 1));
  for (let n = 0; ; n++) {
    const fp = path.join(dir, `${base}${n === 0 ? "" : `-${n + 1}`}.${x}`);
    try { closeSync(openSync(fp, "wx")); return fp; } catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
  }
}
const rmEmpty = (fp: string) => { try { if (existsSync(fp) && statSync(fp).size === 0) rmSync(fp); } catch { /* gone */ } };

type Ref = [string, bigint, bigint, string, Record<string, string>];
/** 'history:<HistoryID>:<FileID>' | 'leaserenewal:..' | 'propertyfile:..' | 'udf_<parent>:..' -> where to read it. Never calls the API. */
export function parseRef(ref: unknown): Ref {
  const m = /^([a-z_]+):(\d+):(\d+)$/.exec(String(ref ?? "").trim().toLowerCase());
  if (!m) throw new ToolError(`Bad file_ref '${Array.from(String(ref)).slice(0, 60).join("")}'. Use a file_ref from find_attachments (e.g. history:123:456).`);
  const [kind, cid, fid] = [m[1], BigInt(m[2]), BigInt(m[3])];
  if (kind === "history") return [kind, cid, fid, `/History/${cid}/Attachments`, {}];
  if (kind === "leaserenewal") return [kind, cid, fid, "/LeaseRenewals", { filters: `LeaseRenewalID,eq,${cid}`, embeds: "LeaseRenewalAttachments" }];
  if (kind === "propertyfile") return [kind, cid, fid, `/Properties/${cid}/PropertyFiles`, { embeds: "File" }];
  if (kind.startsWith("udf_") && Object.hasOwn(UDF_PARENTS, kind.slice(4))) return [kind, cid, fid, `/${UDF_PARENTS[kind.slice(4)]}/${cid}/UserDefinedValues`, { embeds: "Attachment", filters: `Attachment.FileID,eq,${fid}` }];
  throw new ToolError(`Unknown file_ref kind '${kind}'.`);
}
function findFile(o: Cell | undefined, fid: bigint): Dict | null {
  if (o instanceof Map) {
    const f = o.get("FileID");   // Python ==: 456 == 456.0
    if (((typeof f === "bigint" && f === fid) || (typeof f === "number" && f === Number(fid))) && s(o.get("DownloadURL"))) return o;
    for (const v of o.values()) { const r = findFile(v, fid); if (r) return r; }
  } else if (Array.isArray(o)) for (const v of o) { const r = findFile(v, fid); if (r) return r; }
  return null;
}
async function resolveRef(ctx: Ctx, ref: string): Promise<Dict> {
  const [, , fid, p, params] = parseRef(ref), [st, , body] = await api(ctx, p, params);
  const empty = body === null || body === "" || (Array.isArray(body) && !body.length) || (body instanceof Map && !body.size) || body === false || body === 0n;
  if (st === 204 || (st === 200 && empty)) throw new ToolError(`file_ref ${ref}: the item has no files now (HTTP ${st}). Run find_attachments again; check location=.`);
  if (st !== 200) throw new ToolError(`file_ref ${ref}: ${apiError(st, body)}`);
  const f = findFile(body, fid);
  if (!f) throw new ToolError(`file_ref ${ref}: file ${fid} not found under that item any more, or it has no download link.`);
  return f;
}

const HOSTED_FILE_HINT = "Give the user the download link above (it is their file, valid for up to 4 hours while they stay connected; ask again for a fresh link). " +
  "Do not say it is attached or uploaded. If the user wants you to read or work on the file's contents, call the same " +
  "tool again with embed=true: the file is then included for you (it uses a lot of context).";
const isPdf = (b: Uint8Array | null) => !!b && b.length >= 4 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46;

async function downloadOne(ctx: Ctx, ref = "", url0 = "", mode0 = "auto", saveAs = "", returnText = true, cap = INLINE_CAP): Promise<string> {
  let mode = (mode0 || "auto").toLowerCase();
  if (!["auto", "text", "link", "save"].includes(mode)) throw new ToolError("mode must be auto, text, link or save");
  const check = ctx.fileCheck ?? checkFileUrl;
  let meta: Dict = new Map(), url = url0;
  if (ref) { meta = await resolveRef(ctx, ref); url = s(meta.get("DownloadURL")); }
  else if (url) { try { check(url); } catch (e) { if (e instanceof RmError) throw new ToolError(e.message); throw e; } }
  else throw new ToolError("give file_ref (from find_attachments) or download_url");
  const name = s(meta.get("Name")), e = ext(meta.get("Extension")) || (name ? path.extname(name).replace(/^\./, "").toLowerCase() : "");
  if (mode === "auto") mode = TEXT_EXT.has(e) ? "text" : "save";
  const info = `${name || "(unnamed)"}${e ? ` (.${e})` : ""} | FileID ${meta.has("FileID") ? pyStr(meta.get("FileID")!) : "?"}`;
  if (mode === "link")
    return `${info}\nDownloadURL: ${url}\nThis link is a signed capability URL: anyone holding it can download the file. Treat it like a password: do not paste it into issues, chats or logs. Nothing was downloaded or saved.`;
  if (mode === "text") {
    let r;
    try { r = await fetchFile(url, { check }); } catch (err) { if (err instanceof RmError) throw new ToolError(`${info}: ${err.message}${err.message.includes("limit") ? " (use mode='save' for big files)" : ""}`); throw err; }
    if (r.status !== 200) throw new ToolError(`${info}: download failed (HTTP ${r.status})`);
    const ctype = r.headers.get("content-type") ?? "", line = `${info} | ${r.size} bytes | ${ctype || "?"} | sha256 ${r.sha} | saved: nothing (mode=text)`;
    if (isPdf(r.data)) return returnText ? `${line}\n${PDF_NOTE}\nNot saved. Use mode='save' to keep the PDF for the user to open.` : line;
    if (TEXT_EXT.has(e) || ctype.startsWith("text/")) {
      if (!returnText) return line;
      const txt = new TextDecoder().decode(r.data!), cps = Array.from(txt);
      return `${line}\n--- text${cps.length > cap ? ` (first ${cap} of ${cps.length} characters)` : ""} ---\n${cps.slice(0, cap).join("")}`;
    }
    return `${line}\nBinary file (not text): nothing returned. Use mode='save' to save it to out/files/ for the user to open.`;
  }
  const fid = meta.get("FileID");
  const label = saveAs || (name ? path.parse(safeName(name)).name + (s(fid) ? `_${pyStr(fid!)}` : "") : `attachment${s(fid) ? `_${pyStr(fid!)}` : ""}`);
  const fp = reserveFile(path.join(ctx.outDir, "files"), label, e || "bin");
  let r;
  try {
    r = await fetchFile(url, { dest: fp, check });
    if (r.status !== 200 || r.sha === null) throw new ToolError(`${info}: download failed (HTTP ${r.status})`);
  } catch (err) { rmEmpty(fp); if (err instanceof RmError) throw new ToolError(`${info}: ${err.message}`); throw err; }
  const out = [`${info} | ${r.size} bytes | ${r.headers.get("content-type") || "?"} | sha256 ${r.sha}`, fileLines(ctx, [fp]),
    // as before: hosted gets the link hint only; local gets where the file is and how long it is kept
    ctx.hosted ? HOSTED_FILE_HINT + " " : `Cowork/Claude Code models can read it from this path; Desktop chat models cannot. It contains tenant data. Files in out/files/ are deleted after ${process.env.RM_OUT_KEEP_DAYS || "14"} days.`];
  const fd = openSync(fp, "r"), head = Buffer.alloc(4); try { readSync(fd, head, 0, 4, 0); } finally { closeSync(fd); }
  if (isPdf(head) && returnText) out.push(PDF_NOTE);
  return out.join("\n");
}

/** The download_file tool: one file_ref (or a raw rentmanager.com URL), or a list of up to 20. */
export async function tDownloadFile(ctx: Ctx, fileRef: unknown = null, downloadUrl = "", mode = "auto", saveAs = "", returnText = true): Promise<string> {
  const t0 = ctx.now().getTime();
  const refs = (Array.isArray(fileRef) ? fileRef : fileRef ? [fileRef] : []).map((r) => (typeof r === "string" ? r : pyStr(r as Cell)).trim()).filter(Boolean);
  if (refs.length > 20) throw new ToolError("At most 20 files per call.");
  if (!refs.length && !downloadUrl) throw new ToolError("give file_ref (from find_attachments; a list is allowed, max 20) or download_url");
  if (refs.length <= 1) {
    const res = await downloadOne(ctx, refs[0] ?? "", refs.length ? "" : downloadUrl, mode, saveAs, returnText);
    return `${res}\nScope: file ${refs[0] ?? "raw rentmanager.com URL"} (live; mode=${mode || "auto"})\n(${secs(ctx, t0)}s)`;
  }
  const res: string[] = new Array(refs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, refs.length) }, async () => { while (next < refs.length) { const i = next++;
    try { res[i] = `${refs[i]} -> ${(await downloadOne(ctx, refs[i], "", mode, "", returnText, 1500)).replaceAll("\n", "\n    ")}`; }
    catch (e) { if (!(e instanceof ToolError)) throw e; res[i] = `${refs[i]} -> FAILED: ${e.message}`; } } }));
  return `${refs.length} file(s) requested; text-like files are shown (first 1500 characters), binaries saved to out/files/:\n${res.join("\n")}\nScope: ${refs.length} file_ref(s) (live; mode=${mode || "auto"})\n(${secs(ctx, t0)}s)`;
}
