// Usage log limits: the operator alert (once per crossing, survives a restart) and the hard cap that keeps room on the volume.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Logs, checkLogSize } from "../src/usage.ts";

const KB = 1 / 1024;   // in MB
const fill = (l: Logs, kind: "usage" | "audit", n: number) => { for (let i = 0; i < n; i++) l.write(kind, { who: "a@example.com", pad: "x".repeat(200) }); };

test("alert once when the logs pass the threshold; again only after they shrank and grew back", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "rmlogs-")), sent: string[] = [];
  const l = new Logs(dir, 1000);
  assert.equal(checkLogSize(l, 2 * KB, 1000, (m) => sent.push(m)), null, "under the threshold");
  fill(l, "usage", 20);   // ~5 KB
  assert.match(checkLogSize(l, 2 * KB, 1000, (m) => sent.push(m)) ?? "", /usage logs hold/);
  assert.equal(checkLogSize(l, 2 * KB, 1000, (m) => sent.push(m)), null, "not twice");
  assert.equal(checkLogSize(new Logs(dir, 1000), 2 * KB, 1000, (m) => sent.push(m)), null, "not again after a restart");
  for (const f of readdirSync(dir)) if (f.endsWith(".jsonl")) rmSync(path.join(dir, f));   // the operator deleted old months
  assert.equal(checkLogSize(l, 2 * KB, 1000, (m) => sent.push(m)), null);
  fill(l, "usage", 20);
  assert.ok(checkLogSize(l, 2 * KB, 1000, (m) => sent.push(m)), "told again on the next crossing");
  assert.equal(sent.length, 2);
});

test("at the cap the usage log stops growing; the sign-in log continues", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "rmlogs-")), l = new Logs(dir, 3 * KB);
  fill(l, "usage", 50);
  const month = new Date().toISOString().slice(0, 7), size = () => readFileSync(path.join(dir, `usage-${month}.jsonl`)).length;
  assert.ok(size() <= 3 * 1024 + 300, `stopped near the cap (${size()} bytes)`);
  const before = size(); fill(l, "usage", 5); assert.equal(size(), before);
  fill(l, "audit", 2);
  assert.equal(readFileSync(path.join(dir, `audit-${month}.jsonl`), "utf8").split("\n").filter(Boolean).length, 2);
  assert.equal(new Logs("off").read("usage", month), "", "RM_WEB_LOGS=off keeps nothing");
});
