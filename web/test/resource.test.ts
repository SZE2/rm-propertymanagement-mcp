// Resource paths and request validation against the real API structure (skipped without spec/): answers recorded from the
// original engine (today pinned to 2026-03-31 for date words in filters).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { WEB } from "./helpers.ts";
import { parseJson, dumps, type Cell } from "../src/engine/py.ts";
import { makeCtx } from "../src/engine/context.ts";
import { findResource, normalizeIn, validate } from "../src/engine/resource.ts";
import { ToolError } from "../src/engine/errors.ts";

const ROOT = path.join(WEB, "..");
const ctx = makeCtx({ root: ROOT, hosted: true, now: () => new Date(2026, 2, 31, 12) });
const golden = (f: string) => parseJson(readFileSync(path.join(WEB, "test/golden", f), "utf8")) as [Cell[], Cell][];
const errT = (f: () => unknown): unknown => { try { return f(); } catch (e) { if (e instanceof ToolError) return ["ERR", e.name === "NotRun" ? "NotRun" : "ToolError", e.message]; throw e; } };

test("findResource, normalizeIn and validate match the recorded answers", { skip: !existsSync(path.join(ROOT, "spec/index.json")) && "no spec/" }, () => {
  for (const [c, want] of golden("find_resource.json")) {
    const got = errT(() => { const r = findResource(ctx.specDir, c[0] as string, (c[1] as boolean | undefined) ?? true);
      const m = new Map<string, Cell>([["ctrl", r.ctrl], ["id", r.id], ["sub", r.sub], ["model", r.model ?? null], ["list", r.list ?? null], ["status", r.status == null ? null : BigInt(r.status)]]);
      if (r.sub !== null) m.set("sub_all", r.sub_all!); if (r.id_hint) m.set("id_hint", r.id_hint); m.set("path", r.path); return m; });
    assert.equal(dumps(got as Cell), dumps(want), dumps(c));
  }
  for (const [c, want] of golden("normalize_in.json")) assert.equal(dumps(errT(() => normalizeIn(c[0] as string)) as Cell), dumps(want), dumps(c));
  for (const [c, want] of golden("validate.json")) assert.equal(dumps(errT(() => validate(ctx, ...(c as [string, string, string, string, string]))) as Cell), dumps(want), dumps(c));
});
