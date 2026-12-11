// Calls in one process: one at a time per user (as each user's own engine process did), at most `max` at once, "busy" beyond
// that, and a slow call answered "timeout" keeps its slot until it really ends.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { CallLimiter } from "../src/app.ts";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
test("per-user order, global cap, timeout keeps the slot", async () => {
  const l = new CallLimiter(2, 80), log: string[] = [];
  const job = (id: string, ms: number) => async () => { log.push(`start ${id}`); await wait(ms); log.push(`end ${id}`); return id; };
  const a = await Promise.all([l.run("u1", job("a1", 30)), l.run("u1", job("a2", 10))]);
  assert.deepEqual(a, ["a1", "a2"]);
  assert.deepEqual(log, ["start a1", "end a1", "start a2", "end a2"]);   // the same user's calls never overlap
  const slow = l.run("u1", job("slow", 200));
  assert.equal(await slow, "timeout");
  const b = l.run("u2", job("b", 60)), c = l.run("u3", job("c", 10));   // u1's slow call still holds a slot: 2 in use
  assert.equal(await c, "busy");
  assert.equal(await b, "b");
  assert.equal(await l.run("u3", job("c2", 5)), "c2");   // slots are free again
});

test("a call that never ends does not lock its user out: one queued behind it answers timeout and never runs; later ones run", async (t) => {
  mock.timers.enable({ apis: ["Date"] });   // frozen clock: both calls get the same deadline (a 1 ms gap between them made the second one run)
  t.after(() => mock.timers.reset());
  const l = new CallLimiter(4, 50);
  let ran = false;
  const [a, b] = await Promise.all([l.run("u", () => new Promise(() => {})), l.run("u", async () => { ran = true; return "x"; })]);
  assert.deepEqual([a, b], ["timeout", "timeout"]);
  assert.equal(ran, false);
  assert.equal(await l.run("u", async () => "z"), "z");   // after the stuck call's deadline the user's turn is free again
  assert.equal(await l.run("other", async () => "y"), "y");   // other users are not affected
});
