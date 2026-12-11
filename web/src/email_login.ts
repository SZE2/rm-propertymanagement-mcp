// Sign-in by emailed code (docs/HOSTING.md "Sign-in by email"). People listed in RM_SHARED_<NAME>_EMAILS prove they own their address
// with a one-time code and then use the shared Rent Manager login of that list (RM_SHARED_<NAME>). That login's
// password lives only in the deployment's variables: nobody types it, it is never stored in the database, never shown to the AI.
import { createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";
import { COMPANY_RE } from "./rm.ts";

export interface SharedLogin { name: string; company: string; username: string; password: string }

const EMAIL_RE = /^[^\s@<>",;=/]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,}$/;
export const normEmail = (v: unknown) => { const e = typeof v === "string" ? v.trim().toLowerCase() : ""; return e.length <= 254 && EMAIL_RE.test(e) ? e : ""; };

/** Our user record's identity for an email user. Rent Manager user ids are digits only, so this never collides with one. */
export const emailIdentity = (email: string, name: string) => `email:${email}|${name}`;
export const parseEmailIdentity = (rmUserId: string) => {
  const m = /^email:(.+)\|([A-Z0-9_]+)$/.exec(rmUserId);
  return m ? { email: m[1], name: m[2] } : null;
};

/** One saved login per name, each with its own list of who may use it:
 *    RM_SHARED_<NAME>="company/username/password"   RM_SHARED_<NAME>_EMAILS="a@example.com, b@example.com"
 *  Returns email -> login, or undefined when no list is set (the route is off). Throws on any mistake (never naming an email or
 *  a password), so a typo is found at deploy, not by a user. */
export function parseEmailLogins(env: Record<string, string | undefined>): Map<string, SharedLogin> | undefined {
  const lists = Object.keys(env).map((k) => /^RM_SHARED_([A-Z0-9_]{1,40})_EMAILS$/.exec(k)).filter((m) => m && (env[m[0]] ?? "").trim()).map((m) => m![1]).sort();
  if (!lists.length) return undefined;
  if (!env.RESEND_API_KEY || !env.MAIL_FROM) throw new Error("RM_SHARED_<NAME>_EMAILS needs RESEND_API_KEY and MAIL_FROM (the codes are sent by email)");
  const out = new Map<string, SharedLogin>();
  for (const name of lists) {
    const login = parseSharedLogin(env, name, " (it has an email list)");
    (env[`RM_SHARED_${name}_EMAILS`] ?? "").split(",").map((s) => s.trim()).filter(Boolean).forEach((item, n) => {
      const email = normEmail(item);
      if (!email) throw new Error(`RM_SHARED_${name}_EMAILS entry ${n + 1} is not an email address`);
      if (out.has(email)) throw new Error(`RM_SHARED_${name}_EMAILS entry ${n + 1} is also in RM_SHARED_${out.get(email)!.name}_EMAILS: one login per email`);
      out.set(email, login);
    });
  }
  return out;
}

/** One saved login RM_SHARED_<NAME>="company/username/password" (also one without an email list: RM_WRITE_LOGIN). Throws on a
 *  mistake, never naming the password. */
export function parseSharedLogin(env: Record<string, string | undefined>, name: string, why = ""): SharedLogin {
  // split on the first two slashes only, the password may hold any character
  const raw = env[`RM_SHARED_${name}`] ?? "", a = raw.indexOf("/"), b = a < 0 ? -1 : raw.indexOf("/", a + 1);
  const company = raw.slice(0, a).trim().toLowerCase(), username = raw.slice(a + 1, b).trim(), password = raw.slice(b + 1);
  if (!/^[A-Z0-9_]{1,40}$/.test(name) || b < 0 || !COMPANY_RE.test(company) || !username || !password) throw new Error(`RM_SHARED_${name} must be set to company/username/password${why}`);
  return { name, company, username, password };
}

/** Sends through Resend's REST API (no SDK). Retries network errors, 429 and 5xx; logs only the status, never the address. */
export function resendMailer(apiKey: string, from: string, url = "https://api.resend.com/emails") {
  return async (to: string, subject: string, text: string): Promise<boolean> => {
    const key = randomUUID();   // one per message: a retry is never sent twice
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const r = await fetch(url, { method: "POST", signal: AbortSignal.timeout(15_000),
          headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json", "idempotency-key": key },
          body: JSON.stringify({ from, to: [to], subject, text }) });
        if (r.ok) return true;
        console.error(`mail: Resend returned ${r.status}`);
        if (r.status !== 429 && r.status < 500) return false;
      } catch (e) { console.error(`mail: send failed (${(e as Error).name})`); }
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
    return false;
  };
}

/** One-time codes, in memory (a restart only means asking for a new code): 6 digits, 10 minutes, 5 tries, single use.
 *  Only an HMAC of each code is kept, under a key made at start. */
export class CodeBook {
  private codes = new Map<string, { mac: Buffer; exp: number; tries: number }>();
  private key = randomBytes(32);
  private ttlMs: number;
  constructor(ttlMs = 10 * 60_000) { this.ttlMs = ttlMs; }
  private mac(email: string, code: string) { return createHmac("sha256", this.key).update(`${email}\n${code}`).digest(); }

  issue(email: string): string {
    const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
    this.codes.set(email, { mac: this.mac(email, code), exp: Date.now() + this.ttlMs, tries: 0 });   // replaces an older code
    return code;
  }
  check(email: string, code: string): boolean {
    const e = this.codes.get(email);
    if (!e || e.exp < Date.now()) { this.codes.delete(email); return false; }
    if (/^\d{6}$/.test(code) && timingSafeEqual(this.mac(email, code), e.mac)) { this.codes.delete(email); return true; }
    if (++e.tries >= 5) this.codes.delete(email);
    return false;
  }
}
