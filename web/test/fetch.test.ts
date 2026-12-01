// Paged reads (pages, newest slice, out-of-memory ladder, partial results, errors) against a fake Rent Manager: answers recorded
// from the original engine on the same fake (row count, first and last row, total, pages, status, flags).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { WEB } from "./helpers.ts";
import { startFakeRm } from "./fake_rm.ts";
import { parseJson, dumps, type Cell, type Dict } from "../src/engine/py.ts";
import { makeCtx } from "../src/engine/context.ts";
import { fetchRows, fetchOrdered, RMOutOfMemory } from "../src/engine/fetch.ts";
import { ToolError } from "../src/engine/errors.ts";
import { RmClient } from "../src/rm.ts";

test("fetch and fetchOrdered match the recorded answers", async () => {
  const { server, url } = await startFakeRm();
  try {
    const rm = new RmClient({ baseUrl: url, allow: /^\/.*$/, ratePerSec: 1000 });
    for (const [c, want] of parseJson(readFileSync(path.join(WEB, "test/golden/fetch.json"), "utf8")) as [Dict, Cell][]) {
      const [p, params, kw] = c.get("args") as [string, Dict, Dict], o = Object.fromEntries([...kw].map(([k, v]) => [k, typeof v === "bigint" ? Number(v) : v])) as Record<string, any>;
      const ctx = makeCtx({ root: path.join(WEB, ".."), hosted: true, rmGet: async (pp, q, x) => { const r = await rm.get(pp, "t", { params: q, timeoutMs: x.timeoutMs, text: true }); return { status: r.status, headers: r.headers, text: r.body as string }; } });
      const pages: bigint[] = [], ps = Object.fromEntries(params);
      let got: Cell;
      try {
        const [rows, total, n, st] = await (o.ordered ? fetchOrdered : fetchRows)(ctx, p, ps, { maxRecords: o.max_records, pageSize: o.page_size, newestCol: o.newest_col, partialOk: o.partial_ok, onPages: o.track ? (x) => pages.push(BigInt(x)) : undefined });
        got = rows.single ? ["single", rows.single, BigInt(total), BigInt(n), BigInt(st)]
          : [BigInt(rows.rows.length), rows.rows.slice(0, 1), rows.rows.slice(-1), BigInt(total), BigInt(n), BigInt(st), rows.partial, rows.newest, rows.orderDropped, rows.chrono, pages, new Map(Object.entries(ps)) as Dict];
      } catch (e) {
        if (e instanceof RMOutOfMemory) got = ["OOM", e.message, BigInt(e.rows.length), pages];
        else if (e instanceof ToolError) got = ["ERR", e.message, pages];
        else throw e;
      }
      assert.equal(dumps(got), dumps(want), dumps(c));
    }
  } finally { server.close(); }
});
