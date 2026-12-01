// Local setup: .env values survive the quote/parse round trip and other .env lines are kept; --help starts nothing; the Claude
// Desktop merge replaces only the rentmanager entry (an old python server.py one too), keeps the rest, backs up, refuses bad JSON.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadEnv } from "../src/local.ts";
import { mergeDesktopConfig, quoteEnvValue, writeEnv } from "../src/setup.ts";
import { WEB } from "./helpers.ts";

const tmp = () => mkdtempSync(path.join(tmpdir(), "rmsetup-"));
test(".env round trip and kept lines", () => {
  const d = tmp(), f = path.join(d, ".env");
  writeFileSync(f, "RM_PASSWORD=old\nRM_MASK_PII=1\n# my note\n");
  for (const pw of ['a"b', "x y ", " lead", "h#sh", "d$ll", "back\\slash", "'q'", "plain-1", ""]) {
    writeEnv(f, { RM_COMPANY: "co-de", RM_USERNAME: "us er", RM_PASSWORD: pw, RM_LOCATION: "" });
    const e = loadEnv(d, {});
    assert.deepEqual([e.RM_PASSWORD, e.RM_USERNAME, e.RM_MASK_PII], [pw, "us er", "1"], pw);
  }
  assert.equal(quoteEnvValue("simple-value_1"), "simple-value_1");
  assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.equal(readFileSync(f, "utf8").match(/RM_PASSWORD/g)?.length, 1);
});

test("--help starts nothing", () => {
  const out = execFileSync(process.execPath, [path.join(WEB, "src", "setup.ts"), "--help", "--root", tmp()], { encoding: "utf8" });
  assert.match(out, /--merge-desktop-config/); assert.doesNotMatch(out, /Step 1\/5/);
});

test("merge desktop config", async () => {
  const d = tmp(), p = path.join(d, "claude_desktop_config.json"), log = console.log;
  const orig = JSON.stringify({ theme: "dark", mcpServers: { other: { command: "x", args: ["1"] }, rentmanager: { command: "python3", args: ["/old/server.py"] } } });
  writeFileSync(p, orig);
  console.log = () => {};
  try {
    assert.equal(await mergeDesktopConfig(d, p, async () => "n"), 1);
    assert.equal(readFileSync(p, "utf8"), orig);
    assert.equal(await mergeDesktopConfig(d, p, async () => "y"), 0);
    const cfg = JSON.parse(readFileSync(p, "utf8"));
    assert.deepEqual([cfg.theme, cfg.mcpServers.other], ["dark", { command: "x", args: ["1"] }]);
    assert.equal(cfg.mcpServers.rentmanager.command, process.execPath);
    assert.match(cfg.mcpServers.rentmanager.args[0], /stdio\.ts$/);
    assert.equal(readFileSync(`${p}.bak`, "utf8"), orig);
    assert.equal(await mergeDesktopConfig(d, p, async () => "y"), 0);   // already registered: nothing to do
    writeFileSync(p, "{ not json");
    assert.equal(await mergeDesktopConfig(d, p, async () => "y"), 1);
    assert.equal(readFileSync(p, "utf8"), "{ not json");
  } finally { console.log = log; }
});
