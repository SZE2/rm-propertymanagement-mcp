// Temporary bridge (docs/WEB.md): one long-lived Python `server.py` per signed-in user, MCP JSON-RPC over stdio.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";

export type Json = Record<string, unknown>;
export interface WorkerOptions {
  root: string;          // repo folder holding server.py
  python: string;
  dataDir: string;       // per-user RM_DATA_DIR (token.json, out/, local/)
  company: string;
  location?: string;
  baseUrl?: string;      // fake Rent Manager server in tests only
  allowFile: string;     // GET allowlist (regex) the worker's rm.py enforces, same rule as web/src/rm.ts
  timeoutMs: number;
}

export class PyWorker {
  private proc: ChildProcess;
  private pending = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private nextId = 1;
  private buf = "";
  private ready: Promise<Json>;
  dead = false;
  lastUsed = Date.now();
  /** Requests still waiting for an answer: a busy worker is never evicted. */
  get busy() { return this.pending.size > 0; }
  private o: WorkerOptions;

  constructor(o: WorkerOptions) {
    this.o = o;
    mkdirSync(o.dataDir, { recursive: true, mode: 0o700 });
    // Minimal env: never inherit this process's env (it holds deployment secrets).
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8", PYTHONIOENCODING: "utf-8",
      RM_HOSTED: "1", RM_DATA_DIR: o.dataDir, RM_COMPANY: o.company, RM_GET_ALLOW: o.allowFile,
    };
    if (o.location) env.RM_LOCATION = o.location;
    if (o.baseUrl) env.RM_BASE_URL = o.baseUrl;
    // stderr ignored: tracebacks can hold tenant data and must never reach logs raw.
    this.proc = spawn(o.python, ["-B", path.join(o.root, "server.py")], { cwd: o.root, env, stdio: ["pipe", "pipe", "ignore"] });
    this.proc.stdout!.setEncoding("utf8");
    this.proc.stdout!.on("data", (d: string) => this.onData(d));
    this.proc.on("exit", () => this.fail(new Error("worker exited")));
    this.proc.on("error", (e) => this.fail(e));
    this.proc.stdin!.on("error", () => {});
    this.ready = this.send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "rm-mcp-web", version: "0" } })
      .then((r) => { this.write({ jsonrpc: "2.0", method: "notifications/initialized" }); return r; });
  }

  /** The worker's initialize result (instructions, capabilities). */
  init(): Promise<Json> { return this.ready; }

  async request(method: string, params: Json = {}): Promise<Json> {
    await this.ready;
    return this.send(method, params);
  }

  private send(method: string, params: Json): Promise<Json> {
    if (this.dead) return Promise.reject(new Error("worker is not running"));
    this.lastUsed = Date.now();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.kill(); reject(new Error(`timed out after ${this.o.timeoutMs} ms`)); }, this.o.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private write(msg: Json) { this.proc.stdin!.write(JSON.stringify(msg) + "\n"); }

  private onData(d: string) {
    this.buf += d;
    let i: number;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg: Json;
      try { msg = JSON.parse(line); } catch { continue; }
      const p = this.pending.get(msg.id as number);
      if (!p) continue;
      this.pending.delete(msg.id as number);
      clearTimeout(p.timer);
      if (msg.error) p.reject(Object.assign(new Error(String((msg.error as Json).message)), { rpc: msg.error }));
      else p.resolve(msg.result as Json);
    }
  }

  private fail(e: Error) {
    this.dead = true;
    for (const p of this.pending.values()) { clearTimeout(p.timer); p.reject(e); }
    this.pending.clear();
  }

  kill() { if (!this.dead) { this.dead = true; this.proc.kill("SIGKILL"); } this.fail(new Error("worker stopped")); }
}

export class PoolBusy extends Error { constructor() { super("every worker is answering a request"); } }

/** One worker per user key, capped, idle ones evicted. */
export class WorkerPool {
  private workers = new Map<string, PyWorker>();
  private sweeper: NodeJS.Timeout;
  private make: (key: string) => PyWorker;
  private max: number;
  private idleMs: number;
  constructor(make: (key: string) => PyWorker, max: number, idleMs: number) {
    this.make = make; this.max = max; this.idleMs = idleMs;
    this.sweeper = setInterval(() => this.sweep(), Math.min(idleMs, 60_000));
    this.sweeper.unref();
  }
  get(key: string): PyWorker {
    let w = this.workers.get(key);
    if (w && !w.dead) return w;
    for (const [k, x] of this.workers) if (x.dead) this.workers.delete(k);   // dead workers never cost a live user its place
    if (this.workers.size >= this.max) this.evictOldest();
    w = this.make(key);
    this.workers.set(key, w);
    return w;
  }
  drop(key: string) { this.workers.get(key)?.kill(); this.workers.delete(key); }
  size() { return this.workers.size; }
  private sweep() {
    const now = Date.now();
    for (const [k, w] of this.workers) if (w.dead || now - w.lastUsed > this.idleMs) this.drop(k);
  }
  /** Makes room by stopping the least recently used IDLE worker; never cuts a request in progress. */
  private evictOldest() {
    let old: [string, PyWorker] | undefined;
    for (const e of this.workers) if (!e[1].busy && (!old || e[1].lastUsed < old[1].lastUsed)) old = e;
    if (!old) throw new PoolBusy();
    this.drop(old[0]);
  }
  close() { clearInterval(this.sweeper); for (const k of [...this.workers.keys()]) this.drop(k); }
}
