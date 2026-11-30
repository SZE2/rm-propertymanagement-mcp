// Result delivery (table, CSV pages, save, MORE notice, clip, masking): answers recorded from the original engine. Paths and
// timestamps are normalised to <OUT> and <STAMP> on both sides.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WEB, outcome } from "./helpers.ts";
import { parseJson, dumps, type Cell, type Dict } from "../src/engine/py.ts";
import { makeCtx } from "../src/engine/context.ts";
import * as D from "../src/engine/deliver.ts";

const cases = (f: string) => parseJson(readFileSync(path.join(WEB, "test", "golden", f), "utf8")) as [Dict, Cell][];
const ctx = (env: Record<string, string> = {}, hosted = true) => makeCtx({ root: path.join(WEB, ".."), dataDir: mkdtempSync(path.join(tmpdir(), "rmd-")), hosted, env });
const norm = (c: ReturnType<typeof ctx>, t: string) => t.replaceAll(c.outDir, "<OUT>").replace(/\d{8}-\d{6}(-\d+)?/g, "<STAMP>").replace(/saved \d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g, "saved <TIME>");
const kw = (c: Dict) => Object.fromEntries([...((c.get("kwargs") as Dict) ?? [])].map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : v])) as Record<string, any>;
const args = (c: Dict) => c.get("args") as any[];
const check = (f: string, fn: (c: Dict) => unknown) => { for (const [c, want] of cases(f)) assert.equal(dumps(outcome(() => fn(c)) as Cell), dumps(want), `${f} ${dumps(c).slice(0, 200)}`); };

test("table, read_result pages, save, deliver and clip match the recorded answers", () => {
  check("d_table.json", (c) => D.table(ctx(), args(c)[0], kw(c).limit, kw(c).total));
  check("d_table_masked.json", (c) => D.table(ctx({ RM_MASK_PII: "1" }), args(c)[0], kw(c).limit, kw(c).total));
  check("d_pages.json", (c) => {
    const x = ctx(), o = Object.fromEntries([...(args(c)[1] as Dict)].map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : v])) as Record<string, any>;
    mkdirSync(x.outDir, { recursive: true }); D.writeCsv(x, path.join(x.outDir, "R_20260101-000000.csv"), args(c)[0]);
    return norm(x, D.readResult(x, "R_20260101-000000", o.offset, o.limit, o.columns, o.max_chars));
  });
  for (const [f, hosted] of [["d_deliver.json", true], ["d_deliver_local.json", false]] as const)
    check(f, (c) => { const x = ctx({}, hosted), [rows, n, label, useSaved] = args(c), [jp, cp] = D.save(x, label, rows, rows);
      return norm(x, D.deliver(x, rows, Number(n), jp, cp, useSaved ? rows : null, rows.length > 3)); });
  check("d_save_masked.json", (c) => { const x = ctx({ RM_MASK_PII: "1" }), [jp, cp] = D.save(x, args(c)[0], args(c)[1], args(c)[2]);
    return [norm(x, path.basename(jp)), readFileSync(jp, "utf8"), cp ? norm(x, path.basename(cp)) : null]; });
  check("d_clip.json", (c) => D.clip((c as unknown as string[])[0]));
});
