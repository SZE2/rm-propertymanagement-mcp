// The OAuth authorization page IS a Rent Manager sign-in form on this server (docs/WEB.md "Sign-in"). The chat app only ever
// receives an OAuth code; the password goes from the browser to this server, is checked against Rent Manager, then stored
// encrypted. It is never logged, echoed, put in a token or returned.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { OAuthHttp } from "./oauth_http.ts";
import type { OAuthStore } from "./oauth.ts";
import { LoginRejected, COMPANY_RE, type RmFor } from "./rm.ts";
import type { Sealer } from "./seal.ts";
import { userDir } from "./app.ts";
import { CodeBook, emailIdentity, normEmail, type SharedLogin } from "./email_login.ts";

export interface SignInOptions {
  oauth: OAuthHttp; store: OAuthStore; rmFor: RmFor; sealer: Sealer; dataRoot: string; secureCookies: boolean;
  defaultCompany?: string;      // pre-fills the company field (RM_COMPANY); each user types their own company code
  onSignedIn?: (userId: string) => void;
  allowedUsers?: Set<string>;   // lower-cased "company/username" pairs that may sign in; absent = open sign-up (RM_WEB_OPEN_SIGNUP=1)
  // Sign-in by emailed code (RM_SHARED_<NAME>_EMAILS): the shared login assigned to each listed address, and the code sender.
  // `rejected` holds shared logins Rent Manager refused; shared with Sessions and kept until restart, so a wrong password in the
  // deployment's variables costs one failed Rent Manager login, not one per person (Rent Manager locks a user out after a few).
  audit?: (event: string, f: Record<string, unknown>) => void;   // the permanent sign-in log (usage.ts); never a password or code
  emailLogin?: { loginFor: (email: string) => SharedLogin | undefined; send: (to: string, code: string, write: boolean) => void; rejected: Set<string> };
}

type Authorized = Extract<ReturnType<OAuthHttp["checkAuthorize"]>, { kind: "ok" }>;
const OAUTH_FIELDS = ["client_id", "redirect_uri", "response_type", "state", "code_challenge", "code_challenge_method", "resource"];
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const eq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };

/** Writes the user's Rent Manager session token for their worker: atomic (temp + rename), mode 0600. */
export function writeSessionToken(dataRoot: string, userId: string, token: string) {
  const dir = userDir(dataRoot, userId);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.token.${process.pid}.${randomBytes(4).toString("hex")}`);
  writeFileSync(tmp, JSON.stringify({ token, ts: Date.now() / 1000 }), { mode: 0o600 });
  renameSync(tmp, path.join(dir, "token.json"));
}

class Limiter {
  private hits = new Map<string, number[]>();
  private max: number;
  private windowMs: number;
  constructor(max: number, windowMs: number) { this.max = max; this.windowMs = windowMs; }
  over(key: string) { const now = Date.now(); const h = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs); this.hits.set(key, h); return h.length >= this.max; }
  add(key: string) { (this.hits.get(key) ?? this.hits.set(key, []).get(key)!).push(Date.now()); }
}

export class SignIn {
  private o: SignInOptions;
  private perIp = new Limiter(20, 15 * 60_000);       // attempts per address
  private perUser = new Limiter(5, 15 * 60_000);      // failed attempts per username: well under any Rent Manager lockout
  private perUserDay = new Limiter(10, 24 * 3600_000); // and at most 10 a day, so nobody can keep a real account near its lockout
  private codes = new CodeBook();
  private sendsPerEmail = new Limiter(3, 15 * 60_000); // codes sent to one address
  private sendsPerDay = new Limiter(20, 24 * 3600_000); // all codes: the mail account's daily quota is shared with other services
  constructor(o: SignInOptions) { this.o = o; }

  private headers(csrf?: string, cookiePath = "/oauth/authorize"): Record<string, string> {
    const h: Record<string, string> = {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "same-origin",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      "x-content-type-options": "nosniff",
    };
    if (csrf) h["set-cookie"] = `rm_csrf=${csrf}; Path=${cookiePath}; HttpOnly; SameSite=Strict${this.o.secureCookies ? "; Secure" : ""}`;
    return h;
  }

  private page(status: number, title: string, body: string, csrf?: string, cookiePath?: string) {
    return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
body{font-family:system-ui,sans-serif;max-width:28rem;margin:2.5rem auto;padding:0 1rem;line-height:1.5;color:#1a1a1a;background:#fff}
@media (prefers-color-scheme:dark){body{color:#eee;background:#161616}input{background:#222;color:#eee;border-color:#555}}
label{display:block;margin-top:1rem;font-weight:600}input{width:100%;box-sizing:border-box;padding:.6rem;font-size:1rem;border:1px solid #888;border-radius:6px}
button{margin-top:1.5rem;padding:.7rem 1.2rem;font-size:1rem;border-radius:6px;border:0;background:#1f5fbf;color:#fff;cursor:pointer}
button:focus-visible,input:focus-visible{outline:3px solid #f5a623;outline-offset:2px}.note{font-size:.9rem;opacity:.85}.tip{font-size:.9rem;border-left:3px solid #f5a623;padding:.4rem .7rem}.err{color:#b00020;font-weight:600}
@media (prefers-color-scheme:dark){.err{color:#ff8a8a}}
</style></head><body><main>${body}</main></body></html>`, { status, headers: this.headers(csrf, cookiePath) });
  }

  /** The OAuth request carried through every step as hidden fields, plus a fresh CSRF token (also set as the cookie). */
  private carried(fields: Record<string, string>) {
    const csrf = randomBytes(24).toString("base64url");
    const hidden = OAUTH_FIELDS.filter((k) => fields[k]).map((k) => `<input type="hidden" name="${k}" value="${esc(fields[k])}">`).join("")
      + `<input type="hidden" name="csrf" value="${csrf}">`;
    return { csrf, hidden };
  }

  private form(fields: Record<string, string>, clientName: string, error = "", username = "", location = "", company = this.o.defaultCompany ?? "", emailError = "") {
    let returnHost = "";
    try { returnHost = new URL(fields.redirect_uri).host; } catch { /* checked before */ }
    const { csrf, hidden } = this.carried(fields);
    const byEmail = this.o.emailLogin ? `<h2>Sign in with your email</h2>
<p class="note">If your administrator added your email address, you get a one-time code by email. No Rent Manager password needed.</p>
${emailError ? `<p class="err" role="alert">${esc(emailError)}</p>` : ""}
<form method="post" action="/oauth/authorize">${hidden}<input type="hidden" name="step" value="email">
<label for="e">Email address</label><input id="e" name="email" type="email" required autocomplete="email" maxlength="254">
<button type="submit">Send me a code</button></form>
<h2>Or sign in with a Rent Manager login</h2>` : "";
    return this.page(error || emailError ? 401 : 200, "Sign in to Rent Manager", `<h1>Sign in to Rent Manager</h1>
<p><strong>${esc(clientName)}</strong> wants to read Rent Manager data for you.
You will be sent back to <strong>${esc(returnHost)}</strong>.</p>
${byEmail}
<p class="note">This server is <strong>read-only</strong>: it can look at data, never change it. You will see only what your Rent Manager login may see.
Your password is stored encrypted on this server so it can renew your Rent Manager session; it is never shown to the AI.
Disconnecting the app deletes it.</p>
<p class="tip"><strong>Safer:</strong> sign in with a separate Rent Manager user that has <strong>View-only</strong> rights and API access, not your everyday or admin login.
Your Rent Manager administrator can create one (Rent Manager's guide: "API Enabled User Account Setup").</p>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
<form method="post" action="/oauth/authorize" autocomplete="on">${hidden}
<label for="c">Company code <span class="note">(the <em>company</em> in company.api.rentmanager.com)</span></label><input id="c" name="company" required autocomplete="organization" maxlength="63" pattern="[A-Za-z0-9-]+" value="${esc(company)}">
<label for="u">Rent Manager username</label><input id="u" name="username" required autocomplete="username" maxlength="100" value="${esc(username)}">
<label for="p">Password</label><input id="p" name="password" type="password" required autocomplete="current-password" maxlength="200">
<label for="l">Location ID <span class="note">(optional; blank = your default location)</span></label><input id="l" name="location" inputmode="numeric" pattern="[0-9]*" maxlength="9" value="${esc(location)}">
<button type="submit">Sign in and connect</button></form>`, csrf);
  }

  /** Allowlist and attempt limits, checked before Rent Manager is asked. Returns an error message or null. */
  private gate(company: string, username: string, ip: string): string | null {
    const key = `${company}/${username}`.toLowerCase();
    if (this.o.allowedUsers && !this.o.allowedUsers.has(key)) return "This Rent Manager user is not allowed to use this server yet. Contact the administrator to be added.";
    if (this.perIp.over(ip) || this.perUser.over(key) || this.perUserDay.over(key)) return "Too many attempts. Wait and try again later.";
    this.perIp.add(ip);
    return null;
  }
  private failed(company: string, username: string) { const k = `${company}/${username}`.toLowerCase(); this.perUser.add(k); this.perUserDay.add(k); }

  /** Same-origin + CSRF cookie check shared by both forms. */
  private formOk(req: Request, form: FormData | null): boolean {
    const originHdr = req.headers.get("origin"), referer = req.headers.get("referer") ?? "";
    const sameOrigin = originHdr ? originHdr === this.o.oauth.origin : referer.startsWith(this.o.oauth.origin + "/");
    const v = form?.get("csrf");
    const cookie = /(?:^|;\s*)rm_csrf=([A-Za-z0-9_-]+)/.exec(req.headers.get("cookie") ?? "")?.[1] ?? "";
    return sameOrigin && !!cookie && typeof v === "string" && eq(cookie, v);
  }

  // ---- re-login page (URL-mode elicitation): the link is single use, short-lived and for one user; the login typed here must be
  // that same Rent Manager user (same user id and location), so a link opened by anyone else restores nothing.
  private reloginForm(t: string, company: string, error = "", username = "") {
    const csrf = randomBytes(24).toString("base64url");
    return this.page(error ? 401 : 200, "Sign in to Rent Manager again", `<h1>Sign in to Rent Manager again</h1>
<p>The <strong>Rent Manager (read-only)</strong> server at <strong>${esc(new URL(this.o.oauth.origin).host)}</strong> needs your current Rent Manager
password for company <strong>${esc(company)}</strong>. Your app asked for this because your saved sign-in stopped working.</p>
<p class="note">Sign in as the same Rent Manager user as before. The server is read-only and never shows your password to the AI.</p>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
<form method="post" action="/relogin" autocomplete="on"><input type="hidden" name="t" value="${esc(t)}"><input type="hidden" name="csrf" value="${csrf}">
<label for="c">Company code <span class="note">(the <em>company</em> in company.api.rentmanager.com)</span></label><input id="c" name="company" required autocomplete="organization" maxlength="63" pattern="[A-Za-z0-9-]+" value="${esc(company)}">
<label for="u">Rent Manager username</label><input id="u" name="username" required autocomplete="username" maxlength="100" value="${esc(username)}">
<label for="p">Password</label><input id="p" name="password" type="password" required autocomplete="current-password" maxlength="200">
<button type="submit">Sign in again</button></form>`, csrf, "/relogin");
  }
  private reloginGone() {
    return this.page(410, "Link no longer valid", "<h1>Link no longer valid</h1><p>This sign-in link was already used or has expired. Go back to your app and try the request again.</p>");
  }

  /** GET /relogin?t= */
  showRelogin(url: URL): Response {
    const t = url.searchParams.get("t") ?? "";
    const u = this.o.store.getUser(this.o.store.peekRelogin(t) ?? "");
    return u ? this.reloginForm(t, u.company) : this.reloginGone();
  }

  /** POST /relogin */
  async submitRelogin(req: Request, ip: string): Promise<Response> {
    const form = await req.formData().catch(() => null);
    if (!this.formOk(req, form)) return this.page(403, "Cannot sign in", "<h1>Cannot sign in</h1><p>The page expired. Open the link from your app again.</p>");
    const f = (k: string) => { const v = form?.get(k); return typeof v === "string" ? v : ""; };
    const t = f("t"), userId = this.o.store.peekRelogin(t);
    if (!userId) return this.reloginGone();
    const u = this.o.store.getUser(userId);
    if (!u) return this.reloginGone();
    const username = f("username").trim(), password = f("password");
    const again = (msg: string) => this.reloginForm(t, u.company, msg, username);
    if (!username || !password) return again("Enter your Rent Manager username and password.");
    const blocked = this.gate(u.company, username, ip);
    if (blocked) return again(blocked);
    const rm = this.o.rmFor(u.company);   // the company the grant belongs to; never taken from this form
    let token: string;
    try { token = await rm.login(username, password); } catch (e) {
      if (e instanceof LoginRejected) { this.failed(u.company, username); return again("Rent Manager did not accept this username and password."); }
      return again("Rent Manager could not be reached. Try again in a minute.");
    }
    try {
      const me = await rm.get("/Current/User", token, { params: { fields: "UserID" } });
      if (String((me.body as { UserID?: number } | null)?.UserID ?? "") !== u.rmUserId)
        return again("That is a different Rent Manager user. Sign in as the user who connected this app.");
      if (!this.o.store.useRelogin(t)) return this.reloginGone();   // a second tab already used it
      this.o.store.setCred(userId, this.o.sealer.seal(userId, { username, password }));
      writeSessionToken(this.o.dataRoot, userId, token);
      this.o.onSignedIn?.(userId);
      return this.page(200, "Signed in again", "<h1>Signed in again</h1><p>You can close this page and go back to your app; your request continues.</p>");
    } catch {
      return again("Rent Manager could not be reached. Try again in a minute.");
    }
  }

  /** GET /oauth/authorize */
  show(url: URL): Response {
    const raw = (k: string) => url.searchParams.get(k);
    const c = this.o.oauth.checkAuthorize(raw);
    if (c.kind === "page_error") return this.page(400, "Cannot connect", `<h1>Cannot connect</h1><p>${esc(c.message)}</p>`);
    if (c.kind === "redirect_error") return new Response(null, { status: 303, headers: { location: c.location, "cache-control": "no-store" } });
    return this.form(Object.fromEntries(OAUTH_FIELDS.map((k) => [k, raw(k) ?? ""])), c.client.name);
  }

  /** POST /oauth/authorize */
  async submit(req: Request, ip: string): Promise<Response> {
    const form = await req.formData().catch(() => null);
    const f = (k: string) => { const v = form?.get(k); return typeof v === "string" ? v : ""; };
    if (!this.formOk(req, form)) return this.page(403, "Cannot connect", "<h1>Cannot connect</h1><p>This form must be sent from this server's own page; if it expired, go back to the app and connect again.</p>");
    const c = this.o.oauth.checkAuthorize((k) => f(k) || null);
    if (c.kind === "page_error") return this.page(400, "Cannot connect", `<h1>Cannot connect</h1><p>${esc(c.message)}</p>`);
    if (c.kind === "redirect_error") return new Response(null, { status: 303, headers: { location: c.location, "cache-control": "no-store" } });
    const fields = Object.fromEntries(OAUTH_FIELDS.map((k) => [k, f(k)]));
    const step = f("step");
    if (this.o.emailLogin && (step === "email" || step === "code")) return this.submitEmail(step, f, fields, c, ip);
    const username = f("username").trim(), password = f("password"), location = f("location").trim(), company = f("company").trim().toLowerCase();
    const again = (msg: string) => this.form(fields, c.client.name, msg, username, location, company);
    if (!COMPANY_RE.test(company)) return again("Enter your company code: letters, digits and dashes only (the company in company.api.rentmanager.com).");
    if (!username || !password) return again("Enter your Rent Manager username and password.");
    if (location && !/^\d{1,9}$/.test(location)) return again("The location ID is a number (or leave it blank).");
    const blocked = this.gate(company, username, ip);   // company/username is a rate-limit key only; identity uses Rent Manager's own user id
    if (blocked) { this.o.audit?.("signin_refused", { via: "rentmanager", who: username, company, ip, reason: blocked }); return again(blocked); }

    const rm = this.o.rmFor(company);
    let token: string;
    try {
      token = await rm.login(username, password);
    } catch (e) {
      if (e instanceof LoginRejected) { this.failed(company, username); this.o.audit?.("signin_failed", { via: "rentmanager", who: username, company, ip }); return again("Rent Manager did not accept this username and password."); }
      return again("Rent Manager could not be reached. Try again in a minute.");
    }
    try {
      const me = await rm.get("/Current/User", token, { params: { fields: "UserID" } });
      const rmUserId = String((me.body as { UserID?: number } | null)?.UserID ?? "");
      if (me.status !== 200 || !/^\d+$/.test(rmUserId)) return again("Rent Manager signed you in but did not say who you are. Ask your administrator to check API access for this user.");
      if (location) {
        const locs = await rm.get("/Current/Locations", token, { params: { fields: "LocationID" } });
        const ids = Array.isArray(locs.body) ? (locs.body as { LocationID?: number }[]).map((l) => String(l.LocationID)) : [];
        if (!ids.includes(location)) return again("This login cannot use that location ID.");
      }
      const userId = this.o.store.upsertUser({ company, rmUserId, location, username });   // identity: company + Rent Manager user id + location
      this.o.audit?.("signin", { via: "rentmanager", who: username, company, app: c.client.name, ip, ...(this.o.oauth.forWrite(fields.resource) ? { door: "write" } : {}) });
      this.o.store.setCred(userId, this.o.sealer.seal(userId, { username, password }));
      writeSessionToken(this.o.dataRoot, userId, token);
      this.o.onSignedIn?.(userId);
      const code = this.o.store.createCode({ clientId: c.client.id, redirectUri: c.redirectUri, challenge: c.challenge, resource: this.o.oauth.resource, userId });
      return new Response(null, { status: 303, headers: { location: this.o.oauth.redirect(c.redirectUri, { code, state: c.state }), "cache-control": "no-store" } });
    } catch {
      return again("Rent Manager could not be reached. Try again in a minute.");
    }
  }

  // ---- sign-in by emailed code: step "email" sends a code, step "code" checks it, then the assigned shared login is used
  private codeForm(fields: Record<string, string>, email: string, error = "") {
    const { csrf, hidden } = this.carried(fields);
    return this.page(error ? 401 : 200, "Enter your sign-in code", `<h1>Enter your sign-in code</h1>
<p>If <strong>${esc(email)}</strong> may use this server, a 6-digit code is on its way to it. The code works for 10 minutes.</p>
${error ? `<p class="err" role="alert">${esc(error)}</p>` : ""}
<form method="post" action="/oauth/authorize">${hidden}<input type="hidden" name="step" value="code"><input type="hidden" name="email" value="${esc(email)}">
<label for="k">Code</label><input id="k" name="code" required inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6">
<button type="submit">Sign in and connect</button></form>
<form method="post" action="/oauth/authorize">${hidden}<input type="hidden" name="step" value="email"><input type="hidden" name="email" value="${esc(email)}">
<button type="submit">Send a new code</button></form>`, csrf);
  }

  private async submitEmail(step: string, f: (k: string) => string, fields: Record<string, string>, c: Authorized, ip: string): Promise<Response> {
    const el = this.o.emailLogin!;
    const email = normEmail(f("email"));
    const again = (msg: string) => this.form(fields, c.client.name, "", "", "", undefined, msg);
    if (!email) return again("Enter a valid email address.");
    if (this.perIp.over(ip)) return step === "code" ? this.codeForm(fields, email, "Too many attempts. Wait and try again later.") : again("Too many attempts. Wait and try again later.");
    this.perIp.add(ip);
    if (step === "email") {
      // The same answer whether or not the address is listed, and the mail is sent without waiting: nothing tells who is listed.
      // The code goes to the address as listed (same normalized form), never to anything else the form carried.
      const listed = !!el.loginFor(email), send = listed && !this.sendsPerEmail.over(email) && !this.sendsPerDay.over("all");
      if (send) {
        this.sendsPerEmail.add(email); this.sendsPerDay.add("all");
        el.send(email, this.codes.issue(email), this.o.oauth.forWrite(fields.resource));
      }
      this.o.audit?.("code_requested", { who: email, listed, sent: send, ip });
      return this.codeForm(fields, email);
    }
    const login = this.codes.check(email, f("code").trim()) ? el.loginFor(email) : undefined;
    if (!login) { this.o.audit?.("code_wrong", { who: email, ip }); return this.codeForm(fields, email, "That code is wrong or has expired. Use the newest email, or send a new code."); }
    const refused = () => this.page(503, "Cannot sign in", "<h1>Cannot sign in</h1><p>Rent Manager refused the login your administrator assigned to this email. Ask the administrator to check it.</p>");
    if (el.rejected.has(login.name)) return refused();
    let token: string;
    try { token = await this.o.rmFor(login.company).login(login.username, login.password); } catch (e) {
      if (e instanceof LoginRejected) { el.rejected.add(login.name); this.o.audit?.("shared_login_refused", { who: email, login: login.name, ip }); console.error(`email sign-in: Rent Manager refused shared login ${login.name}; fix RM_SHARED_${login.name} and redeploy`); return refused(); }
      return again("Rent Manager could not be reached. Try again in a minute.");
    }
    const userId = this.o.store.upsertUser({ company: login.company, rmUserId: emailIdentity(email, login.name), location: "", username: email });
    this.o.audit?.("signin", { via: "email", who: email, login: login.name, app: c.client.name, ip, ...(this.o.oauth.forWrite(fields.resource) ? { door: "write" } : {}) });
    // a marker only: Sessions renews with the login in the deployment's variables, so the password is never in the database
    this.o.store.setCred(userId, this.o.sealer.seal(userId, { username: `shared:${login.name}`, password: "" }));
    writeSessionToken(this.o.dataRoot, userId, token);
    this.o.onSignedIn?.(userId);
    const code = this.o.store.createCode({ clientId: c.client.id, redirectUri: c.redirectUri, challenge: c.challenge, resource: this.o.oauth.resource, userId });
    return new Response(null, { status: 303, headers: { location: this.o.oauth.redirect(c.redirectUri, { code, state: c.state }), "cache-control": "no-store" } });
  }
}
