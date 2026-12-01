// Attachments (find_attachments, download_file) against a fake Rent Manager that also serves the files: answers recorded from the
// original engine (one user context for the run; PDF-text notes, timings and paths normalised). Signed links are only fetched from
// the fake host here; in production checkFileUrl allows https *.rentmanager.com only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WEB } from "./helpers.ts";
import { startFakeRm } from "./fake_rm.ts";
import { parseJson, dumps, type Cell, type Dict } from "../src/engine/py.ts";
import { makeCtx } from "../src/engine/context.ts";
import { tDownloadFile, tFindAttachments } from "../src/engine/files.ts";
import { ToolError } from "../src/engine/errors.ts";
import { RmClient, RmError, checkFileUrl } from "../src/rm.ts";

test("checkFileUrl: https rentmanager.com hosts only", () => {
  assert.ok(checkFileUrl("https://files.rentmanager.com/x?sig=1"));
  for (const bad of ["http://files.rentmanager.com/x", "https://evil.example.com/x", "https://rentmanager.com.evil.com/x", "https://u:p@files.rentmanager.com/x", "https://files.rentmanager.com:8443/x"])
    assert.throws(() => checkFileUrl(bad), RmError, bad);
});

test("find_attachments and download_file match the recorded answers", async () => {
  const { server, url } = await startFakeRm();
  try {
    const rm = new RmClient({ baseUrl: url, allow: /^\/.*$/, ratePerSec: 1000 });
    const c = makeCtx({ root: path.join(WEB, ".."), dataDir: mkdtempSync(path.join(tmpdir(), "rmf-")), hosted: true, now: () => new Date("2026-03-31T12:00:00"),
      rmGet: async (p, q, o) => { const r = await rm.get(p, "t", { params: q, timeoutMs: o.timeoutMs, text: true }); return { status: r.status, headers: r.headers, text: r.body as string }; } });
    c.fileCheck = (u) => { const x = new URL(u); if (x.hostname !== "127.0.0.1") throw new RmError("file URL host is not a rentmanager.com host; refusing to fetch it"); return x; };
    const norm = (t: string) => t.replaceAll(url, "http://127.0.0.1:8799").replace(/\d+\.\ds\b/g, "<T>s").replaceAll(c.outDir, "<OUT>").replace(/\d{8}-\d{6}(-\d+)?/g, "<STAMP>")
      .replace(/PDF text is not extracted here: open the file, or \(hosted server\) call again with embed=true so you can read the PDF itself/g, "<PDFNOTE>");
    const run = async (f: () => Promise<string>): Promise<Cell> => { try { return norm(await f()); } catch (e) { if (e instanceof ToolError) return ["ERR", e.name === "NotRun" ? "NotRun" : "ToolError", e.message]; throw e; } };
    const golden = (f: string) => parseJson(readFileSync(path.join(WEB, "test/golden", f), "utf8")) as [Dict, Cell][];
    const plain = (v: Cell): any => (typeof v === "bigint" ? Number(v) : Array.isArray(v) ? v.map(plain) : v);
    for (const [cs, want] of golden("f_find.json")) {
      const [src, ids, kw] = cs.get("args") as [Cell, Cell, Dict | undefined];
      assert.equal(dumps(await run(() => tFindAttachments(c, src, ids, Object.fromEntries([...(kw ?? [])].map(([k, v]) => [k, plain(v)])) as never))), dumps(want), dumps(cs));
    }
    for (const [cs, want] of golden("f_download.json")) {
      const [ref, u, mode, saveAs, rt] = cs.get("args") as [Cell, string, string, string, boolean];
      assert.equal(dumps(await run(() => tDownloadFile(c, ref ?? null, u ?? "", mode ?? "auto", saveAs ?? "", rt ?? true))), dumps(want), dumps(cs));
    }
  } finally { server.close(); }
});
