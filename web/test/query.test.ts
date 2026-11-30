// The count and query tools against a fake Rent Manager: answers recorded from the original engine on the same fake (today pinned
// to 2026-03-31; timings and file paths normalised).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WEB } from "./helpers.ts";
import { startFakeRm } from "./fake_rm.ts";
import { parseJson, dumps, type Cell, type Dict } from "../src/engine/py.ts";
import { makeCtx } from "../src/engine/context.ts";
import { tCount, tQuery } from "../src/engine/query.ts";
import { ToolError } from "../src/engine/errors.ts";
import { RmClient } from "../src/rm.ts";

test("count and query match the recorded answers", { skip: !existsSync(path.join(WEB, "..", "spec", "index.json")) && "no spec/" }, async () => {
  const { server, url } = await startFakeRm();
  try {
    const rm = new RmClient({ baseUrl: url, allow: /^\/.*$/, ratePerSec: 1000 });
    const run = async (f: (c: ReturnType<typeof makeCtx>) => Promise<string>): Promise<Cell> => {
      const c = makeCtx({ root: path.join(WEB, ".."), dataDir: mkdtempSync(path.join(tmpdir(), "rmq-")), hosted: true, now: () => new Date(2026, 2, 31, 12),
        rmGet: async (p, q, o) => { const r = await rm.get(p, "t", { params: q, timeoutMs: o.timeoutMs, text: true }); return { status: r.status, headers: r.headers, text: r.body as string }; } });
      try { return (await f(c)).replace(/\(\d+\.\ds,/g, "(<T>s,").replaceAll(c.outDir, "<OUT>").replace(/\d{8}-\d{6}(-\d+)?/g, "<STAMP>"); }
      catch (e) { if (e instanceof ToolError) return ["ERR", e.name === "NotRun" ? "NotRun" : "ToolError", e.message]; throw e; }
    };
    const golden = (f: string) => parseJson(readFileSync(path.join(WEB, "test/golden", f), "utf8")) as [Dict, Cell][];
    for (const [c, want] of golden("t_count.json")) { const [res, flt] = c.get("args") as string[]; assert.equal(dumps(await run((x) => tCount(x, res, flt))), dumps(want), dumps(c)); }
    for (const [c, want] of golden("t_query.json")) {
      const [res, flt, kw] = c.get("args") as [string, string, Dict];
      const o = Object.fromEntries([...kw].map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : v]));
      assert.equal(dumps(await run((x) => tQuery(x, res, flt, o))), dumps(want), dumps(c));
    }
  } finally { server.close(); }
});
