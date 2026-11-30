// Row flattening and table operations: answers recorded from the original engine (Python-typed: 1200.0 and 1200 differ).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { WEB, outcome } from "./helpers.ts";
import { parseJson, dumps, type Cell, type Dict } from "../src/engine/py.ts";
import { flattenRows, fmt, postProcess, type PostOpts } from "../src/engine/rows.ts";

const cases = (f: string) => parseJson(readFileSync(path.join(WEB, "test", "golden", f), "utf8")) as [Dict, Cell][];
const opts = (kw: Cell | undefined): PostOpts => Object.fromEntries([...((kw as Dict) ?? [])].map(([k, v]) =>
  [k, v instanceof Map ? Object.fromEntries(v) : typeof v === "bigint" ? Number(v) : v]));
const same = (got: unknown, want: Cell, c: Dict) => assert.equal(dumps(got as Cell), dumps(want), dumps(c).slice(0, 300));

test("flattenRows, fmt and postProcess match the recorded answers", () => {
  for (const [c, want] of cases("flatten_rows.json")) same(flattenRows((c.get("args") as Cell[])[0] as Cell[]), want, c);
  for (const [c, want] of cases("fmt_cell.json")) same(fmt((c.get("args") as Cell[])[0], Number((c.get("kwargs") as Dict).get("width"))), want, c);
  for (const [c, want] of cases("post_process.json"))
    same(outcome(() => postProcess(((c.get("args") as Cell[])[0] as Dict[]), opts(c.get("kwargs")))), want, c);
});
