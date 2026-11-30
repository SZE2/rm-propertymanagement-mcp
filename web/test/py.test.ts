// Python value semantics (float(), %.2f, round(), str(), repr(), json.dumps, json.loads): answers recorded from Python itself.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { WEB } from "./helpers.ts";
import { parseJson, dumps, num, fixed, round, pyStr, repr, type Cell } from "../src/engine/py.ts";

const cases = (f: string) => parseJson(readFileSync(path.join(WEB, "test", "golden", f), "utf8")) as [Cell[], Cell][];
const check = (f: string, fn: (a: Cell) => Cell) => { for (const [[a], want] of cases(f)) assert.equal(dumps(fn(a)), dumps(want), `${f} ${dumps(a)}`); };

test("py helpers match Python", () => {
  check("py_fmt2.json", (s) => fixed(Number(s)));
  check("py_round2.json", (s) => round(Number(s)));
  check("py_num.json", (v) => num(v));
  check("py_pystr.json", (t) => pyStr(parseJson(t as string)));
  check("py_pyrepr.json", (t) => repr(parseJson(t as string)));
  check("py_dumps.json", (t) => dumps(parseJson(t as string)));
  assert.equal(typeof parseJson("1200"), "bigint");
  assert.equal(dumps(parseJson('{"2": 1, "1": 2, "a": 1200.0}')), '{"2": 1, "1": 2, "a": 1200.0}');   // key order and 1200.0 kept
});
