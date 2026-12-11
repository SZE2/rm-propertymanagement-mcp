// Keeps each user's Rent Manager session alive with their stored (encrypted) login (docs/WEB.md "Sign-in").
// Rent Manager ends a session after ~15 minutes idle: renew before a call when it may have lapsed, and once more when a call
// still reports RM_SESSION_EXPIRED. A login that no longer works deletes the stored login; the caller then offers a
// user-bound re-login link (URL-mode elicitation) or ends the grant so the next request gets 401 and the app signs in again.
import type { OAuthStore } from "./oauth.ts";
import { LoginRejected, type RmFor } from "./rm.ts";
import type { Sealer } from "./seal.ts";
import { writeSessionToken, type SignInOptions } from "./signin.ts";
import { parseEmailIdentity, type SharedLogin } from "./email_login.ts";

const WRITE_KEY = "\0write-login";   // never a user id (those are u_<random> or the dev user's name)
export const IDLE_RENEW_MS = 13 * 60_000;   // Rent Manager's idle limit is ~15 min
// refused: the shared login of an email user was refused by Rent Manager (the operator must fix it); ended: that user was removed;
// write_refused: Rent Manager refused the /mcp-write door's own login (RM_WRITE_LOGIN)
export type Renewal = "ok" | "invalid" | "unavailable" | "refused" | "ended" | "write_refused";

export class Sessions {
  private lastOk = new Map<string, number>();
  private inflight = new Map<string, Promise<Renewal>>();
  private store: OAuthStore; private sealer: Sealer; private rmFor: RmFor; private dataRoot: string;
  private emailLogin?: Pick<NonNullable<SignInOptions["emailLogin"]>, "loginFor" | "rejected">;
  // RM_WRITE_LOGIN: the /mcp-write door's own Rent Manager session, ONE for every write user, kept in memory (after a restart it is
  // unknown, so the first call logs in, as for a user). It never touches a user's stored login, token file or grant.
  private writeLogin?: SharedLogin; private writeRefused = false;
  writeToken = "";
  logins = 0;   // for tests and the status page: how often we had to log in again

  private audit?: SignInOptions["audit"];
  constructor(o: { store: OAuthStore; sealer: Sealer; rmFor: RmFor; dataRoot: string; emailLogin?: Sessions["emailLogin"]; audit?: SignInOptions["audit"]; writeLogin?: SharedLogin }) {
    this.store = o.store; this.sealer = o.sealer; this.rmFor = o.rmFor; this.dataRoot = o.dataRoot; this.emailLogin = o.emailLogin; this.audit = o.audit; this.writeLogin = o.writeLogin;
  }
  /** The key ensure/renew/touch use for a call: the write door's own session when RM_WRITE_LOGIN is set, else the user's. */
  key(userId: string, write: boolean) { return write && this.writeLogin ? WRITE_KEY : userId; }

  /** The session token was just written (sign-in) or a call just succeeded with it. */
  touch(userId: string) { this.lastOk.set(userId, Date.now()); }
  forget(userId: string) { this.lastOk.delete(userId); }

  /** Before a call: renew when the session may have lapsed (idle too long, or unknown after a restart). */
  async ensure(userId: string): Promise<Renewal> {
    const t = this.lastOk.get(userId);
    return t !== undefined && Date.now() - t < IDLE_RENEW_MS ? "ok" : this.renew(userId);
  }

  /** Log in again with the stored login; one login at a time per user. */
  renew(userId: string): Promise<Renewal> {
    let p = this.inflight.get(userId);
    if (!p) {
      p = this.doRenew(userId).finally(() => this.inflight.delete(userId));
      this.inflight.set(userId, p);
    }
    return p;
  }

  private async doRenew(userId: string): Promise<Renewal> {
    if (userId === WRITE_KEY) return this.renewWrite();
    const u = this.store.getUser(userId);
    // An email user renews with the shared login the deployment assigns them now (a new password takes effect on redeploy).
    // Never "invalid" for them: that path offers a Rent Manager password page they have no password for.
    const id = u ? parseEmailIdentity(u.rmUserId) : null, shared = id ? this.emailLogin?.loginFor(id.email) : undefined;
    if (id && (!u!.cred || shared?.name !== id.name || shared.company !== u!.company)) {   // removed or reassigned
      this.audit?.("revoked", { who: id.email, reason: "no longer on its list" });
      this.endGrant(userId); return "ended";
    }
    if (!u?.cred) return this.invalid(userId);
    if (shared && this.emailLogin!.rejected.has(shared.name)) return "refused";
    let login: { username: string; password: string };
    if (shared) login = shared;
    else try { login = this.sealer.open(userId, u.cred); } catch { return this.invalid(userId); }   // key changed or record damaged
    try {
      const token = await this.rmFor(u.company).login(login.username, login.password);
      this.logins++;
      writeSessionToken(this.dataRoot, userId, token);
      this.touch(userId);
      return "ok";
    } catch (e) {
      if (!(e instanceof LoginRejected)) return "unavailable";
      if (!shared) return this.invalid(userId);
      this.emailLogin!.rejected.add(shared.name);   // until restart: one failed login, not one per person (Rent Manager lockout)
      this.audit?.("shared_login_refused", { who: id!.email, login: shared.name });
      console.error(`session: Rent Manager refused shared login ${shared.name}; fix RM_SHARED_${shared.name} and redeploy`);
      return "refused";
    }
  }

  /** The write door's login: "ok", "unavailable" or "write_refused", never "invalid" (that would end the person's own grant). */
  private async renewWrite(): Promise<Renewal> {
    const l = this.writeLogin!;
    if (this.writeRefused) return "write_refused";   // until restart: one failed login, not one per call (Rent Manager lockout)
    try {
      this.writeToken = await this.rmFor(l.company).login(l.username, l.password);
      this.logins++;
      this.touch(WRITE_KEY);
      return "ok";
    } catch (e) {
      if (!(e instanceof LoginRejected)) return "unavailable";
      this.writeRefused = true;
      this.audit?.("write_login_refused", { login: l.name });
      console.error(`session: Rent Manager refused the write login ${l.name}; fix RM_SHARED_${l.name} and redeploy`);
      return "write_refused";
    }
  }

  /** The stored login no longer works: delete it. The caller then offers a re-login link (URL mode) or ends the grant. */
  private invalid(userId: string): Renewal {
    this.forget(userId);
    this.store.setCred(userId, null);
    return "invalid";
  }

  /** No re-login link possible: end every grant (next request 401, the app runs the sign-in again) and clean up. */
  endGrant(userId: string) { this.forget(userId); this.store.revokeUser(userId); }
}
