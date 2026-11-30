// Port check: TypeScript describe_model == the Python engine (skipped without spec/). A sample per run; the full sweep
// over every resource and section is local/loop/describe_parity.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import path from "node:path";
import { WEB } from "./helpers.ts";
import { describeModelText } from "../src/tools/describe.ts";

const SPEC = path.join(WEB, "..", "spec");

test("describe_model: same text as the engine; errors, suggestions and extra arguments are left to the engine", { skip: !existsSync(path.join(SPEC, "index.json")) && "no spec/" }, async () => {
  const names = Object.keys(JSON.parse(readFileSync(path.join(SPEC, "index.json"), "utf8")).resources);
  const cases: Record<string, unknown>[] = names.map((model) => ({ model }));
  for (const model of names.filter((_, i) => i % 15 === 0))
    for (const section of ["fields", "filters", "embeds", "subs"]) cases.push({ model, section }, { model, section, contains: "name|date" });
  cases.push({ model: "Tenants/1/Leases" }, { model: "Tenants/Leases" }, { model: "Tenant" }, { model: "UnitModel" }, { model: "tenants" });
  const code = 'import json,sys,server\nout=[]\nfor a in json.load(sys.stdin):\n  try: out.append(server.call_tool("describe_model", a))\n  except Exception: out.append(None)\nprint(json.dumps(out))';
  // the baseline is the engine as the hosted worker runs it (no network: nothing here needs Rent Manager)
  const dir = mkdtempSync(path.join(tmpdir(), "rmdesc-")); writeFileSync(path.join(dir, "allow.txt"), "");
  const run = promisify(execFile)("python3", ["-c", code], { cwd: path.join(WEB, ".."), maxBuffer: 1 << 28, env: { ...process.env, RM_MCP_LOG: "off",
    RM_HOSTED: "1", RM_DATA_DIR: dir, RM_GET_ALLOW: path.join(dir, "allow.txt"), RM_COMPANY: "examplecompany", RM_BASE_URL: "http://127.0.0.1:9" } });
  run.child.stdin!.end(JSON.stringify(cases));
  const py = JSON.parse((await run).stdout);
  let answered = 0;
  cases.forEach((a, i) => { const t = describeModelText(SPEC, a); if (t !== null) { answered++; assert.equal(t, py[i], JSON.stringify(a)); } });
  assert.ok(answered > cases.length * 0.9, `TS answers most (${answered}/${cases.length})`);
  assert.equal(describeModelText(SPEC, { model: "Units", limit: 5 }), null, "not a public argument: the engine refuses it");
  assert.equal(describeModelText(SPEC, { model: "Units", location: "1" }), null, "a location goes to the engine");
  assert.equal(describeModelText(SPEC, { model: "../index" }), null, "no path tricks");
  assert.equal(describeModelText(SPEC, { model: "NoSuchThingAtAll" }), null, "unknown -> the engine suggests close names");
});
