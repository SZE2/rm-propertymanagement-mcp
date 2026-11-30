// Port check: TypeScript enum_values == the Python engine for every enum in the API structure (skipped without spec/).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import path from "node:path";
import { WEB } from "./helpers.ts";
import { enumValuesText } from "../src/tools/enums.ts";

const SPEC = path.join(WEB, "..", "spec");

test("enum_values: same text as the engine; unknown or value-less enums are left to the engine", { skip: !existsSync(path.join(SPEC, "index.json")) && "no spec/" }, async () => {
  const names: string[] = JSON.parse(readFileSync(path.join(SPEC, "index.json"), "utf8")).enums;
  const code = 'import json,server\nout={}\nfor n in json.load(open("spec/index.json"))["enums"]:\n  try: out[n]=server.call_tool("enum_values",{"name":n})\n  except Exception as e: out[n]=None\nprint(json.dumps(out))';
  const py = JSON.parse((await promisify(execFile)("python3", ["-c", code], { cwd: path.join(WEB, ".."), maxBuffer: 1 << 28, env: { ...process.env, RM_MCP_LOG: "off" } })).stdout);
  let answered = 0;
  for (const n of names) {
    const t = enumValuesText(SPEC, n);
    if (t === null) continue;
    answered++;
    assert.equal(t, py[n], n);
  }
  assert.ok(answered > names.length * 0.9, `TS answers most enums (${answered}/${names.length})`);
  assert.equal(enumValuesText(SPEC, "../index"), null, "no path tricks");
  assert.equal(enumValuesText(SPEC, "NoSuchEnumAtAll"), null, "unknown -> the engine suggests close names");
});
