// report_pdf: Rent Manager renders the PDF itself (getOptions=ReturnPDFStream, or ReturnPDFUrl + a download from the same host);
// one PDF per property when properties= is given. Ported from server.py api_bytes / save_bytes / fetch_report_pdf / t_report_pdf.
import { mkdirSync, openSync, writeSync, closeSync } from "node:fs";
import path from "node:path";
import type { Ctx } from "./context.ts";
import { fileHint, fileLines } from "./deliver.ts";
import { ToolError } from "./errors.ts";
import { DEFAULT_TIMEOUT_S } from "./fetch.ts";
import { allScopeLabel, resolvePropertyIds } from "./props.ts";
import { fixed, parseJson, pyStr, type Cell } from "./py.ts";
import { scopeFromFilters } from "./query.ts";
import { buildReportParams, paramBlock, paramsDue, paramsUsed, propParam, reportBy, reportReminder, withParams } from "./reports.ts";
import type { Report } from "./spec.ts";

type Bin = [number, Uint8Array];
async function apiBytes(ctx: Ctx, p: string, params: Record<string, string>, rawQuery?: string): Promise<Bin> {
  if (!ctx.rmGet) throw new ToolError("No Rent Manager connection for this call");
  try { const r = await ctx.rmGet(p, params, { bytes: true, rawQuery, location: ctx.location }); return [r.status, r.bytes ?? new Uint8Array()]; }
  catch (e) {
    const err = e as Error;
    if (e instanceof ToolError) throw e;
    if (err.name === "TimeoutError") throw new ToolError(`Rent Manager did not answer within ${DEFAULT_TIMEOUT_S}s; give a property and retry.`);
    if (err.constructor?.name === "RmError" || err.constructor?.name === "SessionExpired") throw new ToolError(err.message);
    throw new ToolError(`Network error talking to Rent Manager: ${err.message}`);
  }
}

const pad = (n: number) => String(n).padStart(2, "0");
/** Collision-safe exclusive create in the user's out folder (same naming as save()). */
export function saveBytes(ctx: Ctx, label: string, data: Uint8Array, ext = "pdf"): string {
  mkdirSync(ctx.outDir, { recursive: true });
  const base = label.replace(/[^A-Za-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80) || "result", d = ctx.now();
  const st = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  for (let n = 0; ; n++) {
    const fp = path.join(ctx.outDir, `${base}_${st}${n === 0 ? "" : `-${n + 1}`}.${ext}`);
    let fd: number;
    try { fd = openSync(fp, "wx"); } catch (e) { if ((e as NodeJS.ErrnoException).code === "EEXIST") continue; throw e; }
    try { writeSync(fd, data); } finally { closeSync(fd); }
    return fp;
  }
}

const bodyNote = (b: Uint8Array) => new TextDecoder("utf-8").decode(b.subarray(0, 300)).replace(/\s+/g, " ").trim();   // shortcut: decoder fatal=false replaces bad bytes like Python's "replace"
const isPdf = (b: Uint8Array) => b.length >= 4 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46;

/** One report -> PDF bytes: the stream, else the URL Rent Manager returns (fetched only from the Rent Manager host). */
async function fetchReportPdf(ctx: Ctx, rep: Report, params: Record<string, string>): Promise<Uint8Array> {
  const q = Object.entries(params).filter(([, v]) => v !== "" && v !== null && v !== undefined).map(([k, v]) => `${k},${v}`).join(";");
  const p = `/Reports/${rep.id}/RunReport`, base: Record<string, string> = q ? { parameters: q } : {};
  const [s, b] = await apiBytes(ctx, p, { ...base, getOptions: "ReturnPDFStream" });
  if (s === 200 && isPdf(b)) return b;
  if (s === 204) throw new ToolError("no data for these parameters (HTTP 204)");
  let why = `stream HTTP ${s}: ${bodyNote(b)}`;
  const [s2, b2] = await apiBytes(ctx, p, { ...base, getOptions: "ReturnPDFUrl" });
  let url: Cell = null;
  if (s2 === 200) { try { url = parseJson(new TextDecoder().decode(b2).replace(/^﻿/, "")); } catch { url = null; } }
  if (typeof url === "string" && url.startsWith("http")) {
    const u = new URL(url), rb = ctx.rmBase ? new URL(ctx.rmBase) : null;
    if (rb && u.host.toLowerCase() === rb.host.toLowerCase()) {
      const [s3, b3] = await apiBytes(ctx, u.pathname, {}, u.search.slice(1) || undefined);
      if (s3 === 200 && isPdf(b3)) return b3;
      why += `; url download HTTP ${s3}: ${bodyNote(b3)}`;
    } else why += "; url host is not the Rent Manager host, not fetched";
  } else why += `; url HTTP ${s2}: ${bodyNote(b2)}`;
  throw new ToolError(`this report may not support PDF (${why})`);
}

/** The report_pdf tool. */
export async function tReportPdf(ctx: Ctx, report: unknown, properties: Cell = "", parameters: Cell = "", saveAs = ""): Promise<string> {
  const rep = reportBy(ctx, report);
  return withParams(ctx, rep, () => reportPdf(ctx, rep, properties, parameters, saveAs));
}

async function reportPdf(ctx: Ctx, rep: Report, properties0: Cell, parameters: Cell, saveAs: string): Promise<string> {
  const t0 = ctx.now().getTime(), secs = (t: number) => fixed((ctx.now().getTime() - t) / 1000, 1);
  const first = paramsDue(ctx, rep), base = buildReportParams(ctx, rep, parameters), pk = propParam(rep);
  let props: Cell[] = [];
  if (typeof properties0 === "bigint" || typeof properties0 === "number") props = [String(Math.trunc(Number(properties0)))];   // a bare PropertyID such as 256
  else if (typeof properties0 === "string") props = properties0.replace(/^[() ]+|[() ]+$/g, "").split(/[,;]/).filter((x) => x.trim());
  else if (Array.isArray(properties0)) props = properties0;
  const items = props.map((x) => pyStr(x).trim()).filter((x) => x && !["all", "*"].includes(x.toLowerCase()));
  if (items.length && !pk) throw new ToolError(`${rep.name} has no property parameter; call report_pdf without properties for one PDF.`);
  const jobs: [string, string, Record<string, string>][] = [];   // [file label, display label, params]
  for (const it of items) {
    const [ids, lab0] = await resolvePropertyIds(ctx, it), lab = (lab0 ?? "").replace("Property: ", "").replace(/\s+/g, " ");
    jobs.push([lab.replace(/\s*\(ID \d+\)/g, "").replaceAll(", ", "_"), lab, { ...base, [pk!]: "(" + ids.map((i) => pyStr(i)).join(",") + ")" }]);
  }
  let scope: string | null;
  if (jobs.length) scope = "Property: " + jobs.map((j) => j[1]).join("; ");
  else {
    jobs.push(["all", "all properties", { ...base }]);
    if (pk && base[pk] && base[pk].toLowerCase() !== "all") scope = await scopeFromFilters(ctx, `PropertyID,in,(${(base[pk].match(/\d+/g) ?? []).join(",")})`);
    else scope = pk ? await allScopeLabel(ctx) : "n/a";
  }
  const one = async ([short, label, p]: [string, string, Record<string, string>]): Promise<[string, boolean]> => {
    const t1 = ctx.now().getTime();
    let data: Uint8Array;
    try { data = await fetchReportPdf(ctx, rep, p); }
    catch (e) {   // an ended session is the whole call's error, so the hosted server renews it and retries (server.py made it a FAILED line)
      if (e instanceof ToolError && !e.message.includes("RM_SESSION_EXPIRED")) return [`${label}: FAILED - ${e.message} (${secs(t1)}s)`, false];
      throw e;
    }
    const fp = saveBytes(ctx, `${saveAs || rep.name}_${short}`, data);
    return [`${label}: saved (${fixed(data.length / 1024, 0)} KB, ${secs(t1)}s)\n${fileLines(ctx, [fp], false)}`, true];
  };
  const res: [string, boolean][] = new Array(jobs.length);   // at most 4 at a time, results in job order
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, jobs.length) }, async () => { while (next < jobs.length) { const i = next++; res[i] = await one(jobs[i]); } }));
  const ok = res.filter((r) => r[1]).length, head = `Report ${rep.name} (id ${rep.id}) as PDF: ${ok} of ${res.length} saved.`;
  const sent = { ...base, ...(items.length && pk ? { [pk]: "one PDF per property (see Scope)" } : {}) };   // with properties= each PDF has its own IDs
  let tail = `Scope: ${scope}\n(${secs(t0)}s, live)`;
  if (ok) tail += "\n" + fileHint(ctx);
  else tail += "\nNo PDF was produced; use run_report for this report's data instead.";
  if (first) tail += "\n" + paramBlock(ctx, rep);   // first use of this report: its whole parameter list
  return `${paramsUsed(ctx, rep, sent)}\n${reportReminder(rep)}\n${head}\n${res.map((r) => r[0]).join("\n")}\n${tail}`;
}
