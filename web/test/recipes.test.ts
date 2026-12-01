// Recipes (offline parts: find_recipe, catalog, unknown names, argument flattening, templates, headline tokens, facts, tenant
// terms): answers recorded from the original engine (today pinned to 2026-03-31). Skipped without spec/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WEB } from "./helpers.ts";
import { parseJson, dumps, type Cell, type Dict } from "../src/engine/py.ts";
import { makeCtx } from "../src/engine/context.ts";
import * as RC from "../src/engine/recipes.ts";
import { ToolError } from "../src/engine/errors.ts";
import { tRunRecipe } from "../src/engine/recipe_run.ts";
import { startFakeRm } from "./fake_rm.ts";
import { RmClient } from "../src/rm.ts";

const ROOT = path.join(WEB, ".."), ctx = () => makeCtx({ root: ROOT, dataDir: mkdtempSync(path.join(tmpdir(), "rmc-")), hosted: true, now: () => new Date("2026-03-31T12:00:00") });
const golden = (f: string) => parseJson(readFileSync(path.join(WEB, "test/golden", f), "utf8")) as [Cell[], Cell][];
const errT = (f: () => unknown): Cell => { try { return f() as Cell; } catch (e) { if (e instanceof ToolError) return ["ERR", e.name === "NotRun" ? "NotRun" : "ToolError", e.message]; throw e; } };
const plain = (v: Cell): any => v instanceof Map ? Object.fromEntries([...v].map(([k, x]) => [k, plain(x)])) : Array.isArray(v) ? v.map(plain) : typeof v === "bigint" ? Number(v) : v;
const cells = (v: any): Cell => v && typeof v === "object" && !Array.isArray(v) && !(v instanceof Map) ? new Map(Object.entries(v).map(([k, x]) => [k, cells(x)])) : Array.isArray(v) ? v.map(cells) : typeof v === "number" && Number.isInteger(v) ? BigInt(v) : v;
const check = (f: string, fn: (a: Cell[]) => unknown) => { for (const [c, want] of golden(f)) assert.equal(dumps(errT(() => fn(c))), dumps(want), `${f} ${dumps(c).slice(0, 200)}`); };

test("recipe helpers match the recorded answers", { skip: !existsSync(path.join(ROOT, "spec/index.json")) && "no spec/" }, () => {
  check("r_find.json", (a) => RC.tFindRecipe(ctx(), a[0] as string, a[1] === undefined ? 3 : Number(a[1])));
  check("r_unknown.json", (a) => RC.unknownRecipeMsg(ctx(), a[0], RC.loadRecipes(ROOT).map((r) => r.name), a[1] ? plain(a[1]) : null));
  check("r_flatten_args.json", (a) => cells(RC.flattenRecipeArgs(ROOT, plain(a[0]))));
  check("r_fill.json", (a) => RC.fill(a[0], a[1] as Dict) as Cell);
  check("r_headline.json", (a) => RC.renderHeadline(a[0] as string, a[1] as Dict[], a[2] as Dict, a[3] as Dict));
  check("r_facts.json", (a) => RC.computeFacts(RC.loadRecipes(ROOT).find((r) => r.name === a[0])!, a[1] as Dict[], a[2] as Dict, (a[3] as string) ?? null));
  check("r_tenant_terms.json", (a) => RC.tenantTerms(a[0]));
  check("r_catalog.json", () => RC.recipeCatalog(ROOT));
});

test("run_recipe matches the recorded answers (fake Rent Manager, one user context for the run)", { skip: !existsSync(path.join(ROOT, "spec/index.json")) && "no spec/" }, async () => {
  const { server, url } = await startFakeRm();
  try {
    const rm = new RmClient({ baseUrl: url, allow: /^\/.*$/, ratePerSec: 1000 });
    const c = makeCtx({ root: ROOT, dataDir: mkdtempSync(path.join(tmpdir(), "rmc-")), hosted: true, now: () => new Date("2026-03-31T12:00:00"), rmBase: url,
      rmGet: async (p, q, o) => { const r = await rm.get(p, "t", { params: q, timeoutMs: o.timeoutMs, text: !o.bytes, bytes: o.bytes, rawQuery: o.rawQuery });
        return o.bytes ? { status: r.status, headers: r.headers, text: "", bytes: r.body as Uint8Array } : { status: r.status, headers: r.headers, text: r.body as string }; } });
    for (const [cs, want] of golden("r_run.json") as unknown as [Dict, Cell][]) {
      const [name, params] = cs.get("args") as [string, Cell];
      let got: Cell;
      try { got = (await tRunRecipe(c, name, params instanceof Map ? Object.fromEntries(params) : params)).replace(/\d+\.\ds\b/g, "<T>s").replaceAll(c.outDir, "<OUT>").replace(/\d{8}-\d{6}(-\d+)?/g, "<STAMP>"); }
      catch (e) { if (!(e instanceof ToolError)) throw e; got = ["ERR", e.name === "NotRun" ? "NotRun" : "ToolError", e.message]; }
      assert.equal(dumps(got), dumps(want), dumps(cs));
    }
  } finally { server.close(); }
});
