// Worker pool: the cap counts live workers only; idle eviction picks the least recently used.
import { test } from "node:test";
import assert from "node:assert/strict";
import { WorkerPool, PoolBusy, type PyWorker } from "../src/worker.ts";

const fake = () => ({ dead: false, busy: false, lastUsed: Date.now(), killed: false, kill() { this.dead = true; this.killed = true; } });

test("a dead worker does not cost a live user its place", () => {
  const made = new Map<string, ReturnType<typeof fake>>();
  const pool = new WorkerPool((k) => { const w = fake(); made.set(k, w); return w as unknown as PyWorker; }, 2, 60_000);
  pool.get("a"); pool.get("b");
  Object.assign(made.get("a")!, { dead: true, lastUsed: Date.now() + 1000 });   // exited after its last use: the old code evicted live b
  pool.get("c");
  assert.equal(made.get("b")!.killed, false, "live b kept");
  assert.equal(pool.size(), 2);
  pool.close();
});

test("at the cap, the least recently used live worker is evicted", () => {
  const made = new Map<string, ReturnType<typeof fake>>();
  const pool = new WorkerPool((k) => { const w = fake(); made.set(k, w); return w as unknown as PyWorker; }, 2, 60_000);
  pool.get("a"); pool.get("b");
  made.get("a")!.lastUsed = 0;
  pool.get("c");
  assert.equal(made.get("a")!.killed, true); assert.equal(made.get("b")!.killed, false);
  pool.close();
});

test("a worker in the middle of a request is never evicted; when all are busy the new user is told to retry", () => {
  const made = new Map<string, ReturnType<typeof fake>>();
  const pool = new WorkerPool((k) => { const w = fake(); made.set(k, w); return w as unknown as PyWorker; }, 2, 60_000);
  pool.get("a"); pool.get("b");
  Object.assign(made.get("a")!, { busy: true, lastUsed: 0 });   // oldest, but answering
  pool.get("c");
  assert.equal(made.get("a")!.killed, false, "busy a kept"); assert.equal(made.get("b")!.killed, true, "idle b made room");
  made.get("c")!.busy = true;
  assert.throws(() => pool.get("d"), PoolBusy);
  pool.close();
});
