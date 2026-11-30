// Port check: TypeScript search_models == the Python engine (skipped without spec/). A sample per run; the full sweep
// over every resource and section is local/loop/describe_parity.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import path from "node:path";
import { WEB } from "./helpers.ts";
import { searchModelsText, round1 } from "../src/tools/search.ts";

const SPEC = path.join(WEB, "..", "spec");

test("search_models: same text as the engine for resource, report, concept and recipe words; odd arguments are left to the engine", { skip: !existsSync(path.join(SPEC, "index.json")) && "no spec/" }, async () => {
  const idx = JSON.parse(readFileSync(path.join(SPEC, "index.json"), "utf8"));
  const words = [...Object.keys(idx.resources).filter((_, i) => i % 4 === 0), ...idx.reports.map((r: { name: string }) => r.name).filter((_: string, i: number) => i % 4 === 0),
    "who owes rent", "vacant units", "work orders last month", "tenant payments", "rent roll", "move in move out", "security deposit", "profit and loss",
    "trial balance", "lease expirations", "owner statement", "1099 vendors", "", "xyzzy", "A&B fees", "NOI"];
  const cases: Record<string, unknown>[] = words.map((query) => ({ query }));
  for (const limit of [0, 1, 20]) cases.push({ query: "charges", limit });
  const code = 'import json,sys,server\nout=[]\nfor a in json.load(sys.stdin):\n  try: out.append(server.call_tool("search_models", a))\n  except Exception: out.append(None)\nprint(json.dumps(out))';
  // the baseline is the engine as the hosted worker runs it (no network: nothing here needs Rent Manager)
  const dir = mkdtempSync(path.join(tmpdir(), "rmsearch-")); writeFileSync(path.join(dir, "allow.txt"), "");
  const run = promisify(execFile)("python3", ["-c", code], { cwd: path.join(WEB, ".."), maxBuffer: 1 << 28, env: { ...process.env, RM_MCP_LOG: "off",
    RM_HOSTED: "1", RM_DATA_DIR: dir, RM_GET_ALLOW: path.join(dir, "allow.txt"), RM_COMPANY: "examplecompany", RM_BASE_URL: "http://127.0.0.1:9" } });
  run.child.stdin!.end(JSON.stringify(cases));
  const py = JSON.parse((await run).stdout);
  let answered = 0;
  cases.forEach((a, i) => { const t = searchModelsText(SPEC, a); if (t !== null) { answered++; assert.equal(t, py[i], JSON.stringify(a)); } });
  assert.ok(answered > cases.length * 0.9, `TS answers most (${answered}/${cases.length})`);
  assert.equal(searchModelsText(SPEC, { query: "rent", location: "1" }), null, "a location goes to the engine");
  assert.equal(searchModelsText(SPEC, { query: "rent", limit: -2 }), null, "Python slices negatives differently: engine");
  assert.equal(searchModelsText(SPEC, { query: "rent", limit: "5" }), null, "the engine coerces strings");
  assert.deepEqual([0.25, 0.75, 1.25, 2.35, 0.05, 3.14159].map(round1), [0.2, 0.8, 1.2, 2.4, 0.1, 3.1], "Python round(x, 1): exact ties to even");
});
