// Permanent logs of the hosted server (docs/HOSTING.md "Usage logs"), kept on the volume until the operator deletes them:
//   usage-YYYY-MM.jsonl  one line per tool call: who, which connection and app, the tool, its arguments (masked), the outcome and
//                        the shape of the answer (never the answer itself), and the Rent Manager calls it made.
//   audit-YYYY-MM.jsonl  sign-in and access events (codes requested, sign-ins, refusals, revocations).
// Writing never throws: a full disk must not stop an answer.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";

export type LogKind = "usage" | "audit";
export const LOG_KINDS: LogKind[] = ["usage", "audit"];
export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export class Logs {
  private dir: string;
  readonly off: boolean;
  constructor(dir: string) { this.dir = dir; this.off = ["off", "0", "false"].includes(dir.trim().toLowerCase()); }   // RM_WEB_LOGS=off
  private file(kind: LogKind, month: string) { return path.join(this.dir, `${kind}-${month}.jsonl`); }

  write(kind: LogKind, rec: Record<string, unknown>) {
    if (this.off) return;
    try {
      const ts = new Date().toISOString();
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      appendFileSync(this.file(kind, ts.slice(0, 7)), JSON.stringify({ ts, ...rec }) + "\n", { mode: 0o600 });
    } catch { /* never raises */ }
  }

  /** One month's lines, optionally only one person's (the `who` field: an email, or a Rent Manager username). */
  read(kind: LogKind, month: string, who?: string): string {
    if (this.off) return "";
    let t = "";
    try { t = readFileSync(this.file(kind, month), "utf8"); } catch { return ""; }
    if (!who) return t;
    const w = who.trim().toLowerCase();
    return t.split("\n").filter((l) => { try { return String(JSON.parse(l).who ?? "").toLowerCase() === w; } catch { return false; } }).map((l) => l + "\n").join("");
  }
}

/** The shape of an answer, read from the engine's own markers: outcome, size, rows shown of how many, capped or partial. */
export function resultShape(text: string, isError: boolean) {
  const more = /^MORE: (\d+) of (\d+) rows shown/m.exec(text);
  const outcome = text.startsWith("NOT RUN") ? "not_run" : isError ? "error" : /^\(no rows\)$|^No [a-z ]{3,40}(match|found)/m.test(text) ? "empty" : "ok";
  const feedback = /feedback #(\d+)/.exec(text);
  return {
    outcome, chars: text.length,
    ...(more ? { shown: Number(more[1]), total: Number(more[2]) } : {}),
    ...(/^CAPPED/m.test(text) ? { capped: true } : {}), ...(/^PARTIAL/m.test(text) ? { partial: true } : {}),
    ...(feedback && !isError ? { feedbackId: Number(feedback[1]) } : {}),
    ...(outcome === "error" || outcome === "not_run" ? { error: text.slice(0, 300) } : {}),
  };
}

/** Rent Manager calls per user since the last take (each user's calls run one at a time, so this is the current call's). */
export class RmUse {
  private m = new Map<string, { calls: number; ms: number; errors: number; rateLimited: number }>();
  add(user: string, status: number, ms: number) {
    const s = this.m.get(user) ?? { calls: 0, ms: 0, errors: 0, rateLimited: 0 };
    s.calls++; s.ms += Math.round(ms);
    if (status >= 400 || status === 0) s.errors++;
    if (status === 429) s.rateLimited++;
    this.m.set(user, s);
  }
  take(user: string) { const s = this.m.get(user) ?? { calls: 0, ms: 0, errors: 0, rateLimited: 0 }; this.m.delete(user); return s; }
}
