// Property lookup (resolve_property_ids, the resolve tool) against a fake Rent Manager: answers recorded from the original
// engine on the same fake. Plus isolation: two users in ONE process never see each other's cached property list.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WEB } from "./helpers.ts";
import { startFakeRm } from "./fake_rm.ts";
import { parseJson, dumps, type Cell } from "../src/engine/py.ts";
import { makeCtx, type Ctx } from "../src/engine/context.ts";
import { properties, resolvePropertyIds, tResolve } from "../src/engine/props.ts";
import { ToolError } from "../src/engine/errors.ts";
import { RmClient } from "../src/rm.ts";

const newCtx = (rmGet: Ctx["rmGet"]) => makeCtx({ root: path.join(WEB, ".."), dataDir: mkdtempSync(path.join(tmpdir(), "rmp-")), hosted: true, rmGet });
const errOr = async (f: () => Promise<Cell>) => { try { return await f(); } catch (e) { if (e instanceof ToolError) return ["ERR", e.message]; throw e; } };

test("resolvePropertyIds and the resolve tool match the recorded answers", async () => {
  const { server, url } = await startFakeRm();
  try {
    const rm = new RmClient({ baseUrl: url, allow: /^\/.*$/, ratePerSec: 1000 });
    const ctx = () => newCtx(async (p, q, o) => { const r = await rm.get(p, "t", { params: q, timeoutMs: o.timeoutMs, text: true }); return { status: r.status, headers: r.headers, text: r.body as string }; });
    for (const [c, want] of parseJson(readFileSync(path.join(WEB, "test/golden/resolve_ids.json"), "utf8")) as [Cell[], Cell][])
      assert.equal(dumps(await errOr(async () => [...(await resolvePropertyIds(ctx(), c[0]))] as Cell)), dumps(want), dumps(c));
    for (const [c, want] of parseJson(readFileSync(path.join(WEB, "test/golden/t_resolve.json"), "utf8")) as [Cell[], Cell][])
      assert.equal(dumps(await errOr(() => tResolve(ctx(), ...(c as [Cell, Cell, Cell])))), dumps(want), dumps(c));
  } finally { server.close(); }
});

test("two users in one process: each gets their own property list; the cache is per user", async () => {
  const calls = { a: 0, b: 0 };
  const props = (who: "a" | "b", name: string) => newCtx(async (p) => { calls[who]++;
    return { status: 200, headers: new Headers(), text: p === "/Properties" ? `[{"PropertyID":1,"Name":"${name}","IsActive":true}]` : "[]" }; });
  const a = props("a", "Alpha Court"), b = props("b", "Beta Court");
  assert.deepEqual(await resolvePropertyIds(a, "1"), [[1n], "Property: Alpha Court (ID 1)"]);
  assert.deepEqual(await resolvePropertyIds(b, "1"), [[1n], "Property: Beta Court (ID 1)"]);
  await resolvePropertyIds(a, "Alpha Court");
  assert.equal(calls.a, 1);   // the second lookup used A's own cache
  await assert.rejects(resolvePropertyIds(b, "Alpha Court"), ToolError);   // B never sees A's property
});

test("local/aliases.json older than a week is rebuilt once from the live list; nicknames are kept; a fresh one is not", async () => {
  let calls = 0;
  const ctx = newCtx(async () => { calls++; return { status: 200, headers: new Headers(), text: `[{"PropertyID":1,"Name":"Alpha Court","IsActive":true},{"PropertyID":2,"Name":"New Place","IsActive":true}]` }; });
  ctx.now = () => new Date("2026-03-31T12:00:00");
  const file = path.join(ctx.dataDir, "local", "aliases.json"), write = (generated: string) => { mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ generated, properties: [{ id: 1, name: "Alpha Court", short: "", aliases: ["the court"], billing: [], address: "", owners: [] }] })); };
  write("2026-03-28");
  assert.equal((await properties(ctx)).length, 1); assert.equal(calls, 0);   // 3 days old: used as is
  write("2026-03-20");
  assert.deepEqual((await properties(ctx)).map((p) => [p.name, p.aliases]), [["Alpha Court", ["the court"]], ["New Place", []]]);
  assert.equal(calls, 1);
  assert.match(readFileSync(file, "utf8"), /"generated": ?"2026-03-31"/);
});
