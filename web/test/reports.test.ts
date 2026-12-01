// Built-in reports (list, info, parameters, run against a fake Rent Manager): answers recorded from the original engine
// (today pinned to 2026-03-31; one user context for the whole run, as one engine process). Skipped without spec/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WEB } from "./helpers.ts";
import { startFakeRm } from "./fake_rm.ts";
import { parseJson, dumps, type Cell, type Dict } from "../src/engine/py.ts";
import { makeCtx } from "../src/engine/context.ts";
import { buildReportParams, reportBy, tListReports, tReportInfo, tRunReport } from "../src/engine/reports.ts";
import { tReportPdf } from "../src/engine/pdf.ts";
import { ToolError } from "../src/engine/errors.ts";
import { RmClient } from "../src/rm.ts";

const ROOT = path.join(WEB, ".."), NOW = () => new Date("2026-03-31T12:00:00");
const golden = (f: string) => parseJson(readFileSync(path.join(WEB, "test/golden", f), "utf8")) as [Cell[] | Dict, Cell][];
const errT = async (f: () => unknown): Promise<Cell> => { try { return (await f()) as Cell; } catch (e) { if (e instanceof ToolError) return ["ERR", e.name === "NotRun" ? "NotRun" : "ToolError", e.message]; throw e; } };

test("reports match the recorded answers", { skip: !existsSync(path.join(ROOT, "spec/index.json")) && "no spec/" }, async () => {
  const offline = () => makeCtx({ root: ROOT, dataDir: mkdtempSync(path.join(tmpdir(), "rmr-")), hosted: true, now: NOW });
  for (const [c, want] of golden("t_list_reports.json")) { const a = c as Cell[]; assert.equal(dumps(await errT(() => tListReports(offline(), (a[0] as string) ?? "", a[1] === undefined ? 20 : Number(a[1])))), dumps(want)); }
  for (const [c, want] of golden("t_report_info.json")) assert.equal(dumps(await errT(() => tReportInfo(offline(), (c as Cell[])[0]))), dumps(want), dumps(c));
  for (const [c, want] of golden("build_report_params.json")) {
    const [rid, prm] = c as [string, Cell];
    assert.equal(dumps(await errT(() => { const x = offline(); return new Map(Object.entries(buildReportParams(x, reportBy(x, rid), prm))); })), dumps(want), dumps(c));
  }
  const { server, url } = await startFakeRm();
  try {
    const rm = new RmClient({ baseUrl: url, allow: /^\/.*$/, ratePerSec: 1000 });
    const ctx = makeCtx({ root: ROOT, dataDir: mkdtempSync(path.join(tmpdir(), "rmr-")), hosted: true, now: NOW,
      rmGet: async (p, q, o) => { const r = await rm.get(p, "t", { params: q, timeoutMs: o.timeoutMs, text: true }); return { status: r.status, headers: r.headers, text: r.body as string }; } });
    for (const [c, want] of golden("t_run_report.json")) {
      const [rid, kw] = (c as Dict).get("args") as [string, Dict];
      const o: Record<string, unknown> = Object.fromEntries([...kw].map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : k === "rename" && v instanceof Map ? Object.fromEntries(v) : v]));
      const got = await errT(async () => (await tRunReport(ctx, rid, o)).replace(/\(\d+\.\ds,/g, "(<T>s,").replaceAll(ctx.outDir, "<OUT>").replace(/\d{8}-\d{6}(-\d+)?/g, "<STAMP>"));
      assert.equal(dumps(got), dumps(want), dumps(c));
    }
    const pctx = makeCtx({ root: ROOT, dataDir: mkdtempSync(path.join(tmpdir(), "rmr-")), hosted: true, now: NOW, rmBase: url,
      rmGet: async (p, q, o) => { const r = await rm.get(p, "t", { params: q, timeoutMs: o.timeoutMs, text: !o.bytes, bytes: o.bytes, rawQuery: o.rawQuery });
        return o.bytes ? { status: r.status, headers: r.headers, text: "", bytes: r.body as Uint8Array } : { status: r.status, headers: r.headers, text: r.body as string }; } });
    for (const [c, want] of golden("t_report_pdf.json")) {
      const a = c as Cell[];
      const got = await errT(async () => (await tReportPdf(pctx, a[0], a[1] ?? "", a[2] ?? "", (a[3] as string) ?? "")).replace(/\d+\.\ds\b/g, "<T>s").replaceAll(pctx.outDir, "<OUT>").replace(/\d{8}-\d{6}(-\d+)?/g, "<STAMP>"));
      assert.equal(dumps(got), dumps(want), dumps(c));
    }
  } finally { server.close(); }
});
