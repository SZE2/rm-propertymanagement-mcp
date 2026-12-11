// Permanent logs of the hosted server (docs/HOSTING.md "Usage logs"), kept on the volume until the operator deletes them:
//   usage-YYYY-MM.jsonl  one line per tool call: who, which connection and app, the tool, its arguments (masked), the outcome and
//                        the shape of the answer (never the answer itself), and the Rent Manager calls it made.
//   audit-YYYY-MM.jsonl  sign-in and access events (codes requested, sign-ins, refusals, revocations).
// Writing never throws: a full disk must not stop an answer.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export type LogKind = "usage" | "audit";
export const LOG_KINDS: LogKind[] = ["usage", "audit"];
export const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

export class Logs {
  readonly dir: string;
  readonly off: boolean;
  private maxBytes: number;
  private bytes = 0;
  /** maxMb: the usage log stops growing there (the volume also holds the sign-in database); the small audit log never stops. */
  constructor(dir: string, maxMb = 3072) {
    this.dir = dir; this.off = ["off", "0", "false"].includes(dir.trim().toLowerCase());   // RM_WEB_LOGS=off
    this.maxBytes = maxMb * 2 ** 20;
    this.recount();
  }
  /** Bytes in all log files now (also after the operator deleted old months). */
  recount(): number {
    let n = 0;
    try { for (const f of readdirSync(this.dir)) if (f.endsWith(".jsonl")) n += statSync(path.join(this.dir, f)).size; } catch { /* no folder yet */ }
    return (this.bytes = n);
  }
  get full() { return this.bytes >= this.maxBytes; }
  private file(kind: LogKind, month: string) { return path.join(this.dir, `${kind}-${month}.jsonl`); }

  write(kind: LogKind, rec: Record<string, unknown>) {
    if (this.off || (kind === "usage" && this.full)) return;
    try {
      const ts = new Date().toISOString(), line = JSON.stringify({ ts, ...rec }) + "\n";
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      appendFileSync(this.file(kind, ts.slice(0, 7)), line, { mode: 0o600 });
      this.bytes += Buffer.byteLength(line);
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

/** Tells the operator once when the logs pass alertMb (a marker file remembers it across restarts; it is removed again when old
 *  months are deleted, so the next crossing is told too). Returns the message when it was sent now. */
export function checkLogSize(logs: Logs, alertMb: number, maxMb: number, notify: (message: string) => void): string | null {
  if (logs.off) return null;
  const mb = logs.recount() / 2 ** 20, marker = path.join(logs.dir, ".size-alert-sent");
  if (mb < alertMb) { try { unlinkSync(marker); } catch { /* none */ } return null; }
  if (existsSync(marker)) return null;
  const message = `The usage logs hold ${Math.round(mb)} MB (alert at ${alertMb} MB). At ${maxMb} MB the usage log stops growing, to keep room ` +
    `for the sign-in database on the same volume; the sign-in log continues. Download old months from /admin/logs and delete them from ${logs.dir}.`;
  try { mkdirSync(logs.dir, { recursive: true, mode: 0o700 }); writeFileSync(marker, new Date().toISOString(), { mode: 0o600 }); } catch { /* still tell */ }
  notify(message);
  return message;
}
