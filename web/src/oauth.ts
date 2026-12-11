// OAuth 2.1 authorization server for the MCP endpoint (LESSONS 8, docs/WEB.md). Codes and tokens are random and opaque;
// only their SHA-256 hashes are stored. node:sqlite is synchronous, so every check-then-write below runs without an await
// in between (claiming a code, rotating a refresh token). Nothing here logs or returns a secret except the token response.
import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";

export const CODE_TTL_MS = 5 * 60_000;
export const ACCESS_TTL_MS = 60 * 60_000;
export const REFRESH_TTL_MS = 90 * 24 * 3600_000;
export const MAX_CLIENTS = 500;   // every user's connector registers one; never-connected ones are pruned first

export const hash = (v: string) => createHash("sha256").update(v).digest("hex");
export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url");
const eq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const pkceChallenge = (verifier: string) => createHash("sha256").update(verifier).digest("base64url");

// Where connectors send codes (the chat apps' published callback addresses). Fixed addresses, or loopback http.
const FIXED_REDIRECTS = new Set([
  "https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback",
  "https://chatgpt.com/connector_platform_oauth_redirect", "https://platform.openai.com/apps-manage/oauth",
]);
const CHATGPT_CONNECTOR = /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,100}$/;
export function redirectUriAllowed(v: unknown): v is string {
  if (typeof v !== "string" || v.length > 500) return false;
  if (FIXED_REDIRECTS.has(v) || CHATGPT_CONNECTOR.test(v)) return true;
  let u: URL;
  try { u = new URL(v); } catch { return false; }
  return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1") && !u.username && !u.password && !u.hash;
}

export interface Client { id: string; name: string; redirectUris: string[]; secretHash: string | null }
export type Fail = { ok: false; status: number; error: string; description: string };
export type TokenBody = { access_token: string; token_type: "Bearer"; expires_in: number; refresh_token: string; scope: string };
const fail = (status: number, error: string, description: string): Fail => ({ ok: false, status, error, description });

export class OAuthStore {
  db: DatabaseSync;
  /** Called with the user ids that just lost their last live grant (delete stored login, worker, folder). */
  onUserGone: (userIds: string[]) => void = () => {};

  constructor(file: string) {
    if (file !== ":memory:") { mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); closeSync(openSync(file, "a", 0o600)); }
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, company TEXT NOT NULL, rm_user_id TEXT NOT NULL, location TEXT NOT NULL,
        username TEXT NOT NULL, cred BLOB, created_at INTEGER NOT NULL, UNIQUE (company, rm_user_id, location));
      CREATE TABLE IF NOT EXISTS clients (id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, secret_hash TEXT, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS codes (code_hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL, challenge TEXT NOT NULL,
        resource TEXT NOT NULL, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER);
      CREATE TABLE IF NOT EXISTS tokens (id TEXT PRIMARY KEY, family_id TEXT NOT NULL, client_id TEXT NOT NULL, user_id TEXT NOT NULL, resource TEXT NOT NULL,
        access_hash TEXT NOT NULL UNIQUE, refresh_hash TEXT NOT NULL UNIQUE, access_exp INTEGER NOT NULL, refresh_exp INTEGER NOT NULL,
        rotated_at INTEGER, revoked_at INTEGER, created_at INTEGER NOT NULL, last_used_at INTEGER);
      CREATE TABLE IF NOT EXISTS relogin (link_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER);
      CREATE TABLE IF NOT EXISTS feedback (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, kind TEXT NOT NULL, tool TEXT,
        summary TEXT NOT NULL, details TEXT, created_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'new');
      CREATE INDEX IF NOT EXISTS tokens_family ON tokens (family_id); CREATE INDEX IF NOT EXISTS tokens_user ON tokens (user_id);`);
  }

  private tx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try { const r = fn(); this.db.exec("COMMIT"); return r; } catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }

  // ---- users (the Rent Manager identity behind every grant)
  /** Rent Manager's own user id + location identify a user; the username is kept only for display. Returns our user id. */
  upsertUser(u: { company: string; rmUserId: string; location: string; username: string }): string {
    const row = this.db.prepare("SELECT id FROM users WHERE company = ? AND rm_user_id = ? AND location = ?").get(u.company, u.rmUserId, u.location) as { id: string } | undefined;
    if (row) { this.db.prepare("UPDATE users SET username = ? WHERE id = ?").run(u.username, row.id); return row.id; }
    const id = `u_${randomToken(16)}`;
    this.db.prepare("INSERT INTO users (id, company, rm_user_id, location, username, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, u.company, u.rmUserId, u.location, u.username, Date.now());
    return id;
  }
  getUser(id: string) {
    return this.db.prepare("SELECT id, company, rm_user_id AS rmUserId, location, username, cred FROM users WHERE id = ?").get(id) as
      { id: string; company: string; rmUserId: string; location: string; username: string; cred: Uint8Array | null } | undefined;
  }
  setCred(id: string, cred: Uint8Array | null) { this.db.prepare("UPDATE users SET cred = ? WHERE id = ?").run(cred, id); }
  /** Users who signed in by emailed code (their identity starts with "email:"; Rent Manager's own ids are digits). */
  emailUsers() {
    return this.db.prepare("SELECT id, company, rm_user_id AS rmUserId FROM users WHERE rm_user_id LIKE 'email:%'").all() as { id: string; company: string; rmUserId: string }[];
  }
  /** For the operator (/admin/users): each user and app with a connection that is not revoked, and when it was last used. */
  listConnections() {
    return this.db.prepare(`SELECT u.username AS who, u.company, u.rm_user_id AS rmUserId, c.name AS app, max(t.last_used_at) AS lastUsedAt
      FROM tokens t JOIN users u ON u.id = t.user_id LEFT JOIN clients c ON c.id = t.client_id
      WHERE t.revoked_at IS NULL AND t.refresh_exp > ? GROUP BY u.id, t.client_id ORDER BY lastUsedAt DESC`).all(Date.now()) as
      { who: string; company: string; rmUserId: string; app: string | null; lastUsedAt: number | null }[];
  }

  // ---- clients (RFC 7591)
  registerClient(input: unknown): { ok: true; body: Record<string, unknown> } | Fail {
    const b = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
    const uris = b.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 5 || !uris.every(redirectUriAllowed))
      return fail(400, "invalid_redirect_uri", "redirect_uris must be a Claude or ChatGPT connector callback, or an http://localhost or http://127.0.0.1 URL.");
    const method = b.token_endpoint_auth_method ?? "none";
    if (method !== "none" && method !== "client_secret_post") return fail(400, "invalid_client_metadata", "token_endpoint_auth_method must be none or client_secret_post.");
    const name = (typeof b.client_name === "string" ? b.client_name : "").replace(/[\u0000-\u001f<>]/g, " ").trim().slice(0, 100) || "An application";
    const count = () => (this.db.prepare("SELECT count(*) AS n FROM clients").get() as { n: number }).n;
    if (count() >= MAX_CLIENTS) {
      this.db.prepare(`DELETE FROM clients WHERE created_at < ? AND NOT EXISTS (SELECT 1 FROM tokens t WHERE t.client_id = clients.id
        AND t.revoked_at IS NULL AND t.rotated_at IS NULL AND t.refresh_exp > ?)`).run(Date.now() - 24 * 3600_000, Date.now());
      if (count() >= MAX_CLIENTS) return fail(429, "temporarily_unavailable", "Too many registered applications.");
    }
    const id = `oc_${randomToken(16)}`;
    const secret = method === "client_secret_post" ? randomToken(32) : null;
    this.db.prepare("INSERT INTO clients (id, name, redirect_uris, secret_hash, created_at) VALUES (?, ?, ?, ?, ?)").run(id, name, JSON.stringify(uris), secret ? hash(secret) : null, Date.now());
    return { ok: true, body: { client_id: id, client_name: name, redirect_uris: uris, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
      token_endpoint_auth_method: method, client_id_issued_at: Math.floor(Date.now() / 1000), ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}) } };
  }
  getClient(id: unknown): Client | null {
    if (typeof id !== "string" || id.length > 100) return null;
    const r = this.db.prepare("SELECT id, name, redirect_uris, secret_hash FROM clients WHERE id = ?").get(id) as { id: string; name: string; redirect_uris: string; secret_hash: string | null } | undefined;
    return r ? { id: r.id, name: r.name, redirectUris: JSON.parse(r.redirect_uris), secretHash: r.secret_hash } : null;
  }
  private authClient(id: unknown, secret: unknown): Client | null {
    const c = this.getClient(id);
    if (!c) return null;
    if (c.secretHash && !(typeof secret === "string" && eq(hash(secret), c.secretHash))) return null;
    return c;
  }

  // ---- codes and tokens
  /** Only the sign-in handler (after a successful Rent Manager login) may call this. */
  createCode(i: { clientId: string; redirectUri: string; challenge: string; resource: string; userId: string }): string {
    const code = randomToken(32);
    this.db.prepare("INSERT INTO codes (code_hash, client_id, redirect_uri, challenge, resource, user_id, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(hash(code), i.clientId, i.redirectUri, i.challenge, i.resource, i.userId, Date.now() + CODE_TTL_MS);
    return code;
  }

  private issue(i: { familyId: string; clientId: string; userId: string; resource: string }): TokenBody {
    const access = randomToken(32), refresh = randomToken(32), now = Date.now();
    this.db.prepare(`INSERT INTO tokens (id, family_id, client_id, user_id, resource, access_hash, refresh_hash, access_exp, refresh_exp, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), i.familyId, i.clientId, i.userId, i.resource, hash(access), hash(refresh), now + ACCESS_TTL_MS, now + REFRESH_TTL_MS, now);
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_MS / 1000, refresh_token: refresh, scope: "rentmanager" };
  }

  exchangeCode(i: { clientId: unknown; clientSecret: unknown; code: unknown; redirectUri: unknown; verifier: unknown; resource: unknown }, expectedResource: string): { ok: true; body: TokenBody } | Fail {
    const c = this.authClient(i.clientId, i.clientSecret);
    if (!c) return fail(401, "invalid_client", "Unknown client or wrong client secret.");
    if (typeof i.code !== "string" || typeof i.verifier !== "string" || typeof i.redirectUri !== "string") return fail(400, "invalid_request", "code, redirect_uri and code_verifier are required.");
    if (typeof i.resource === "string" && i.resource !== "" && i.resource.replace(/\/$/, "") !== expectedResource) return fail(400, "invalid_target", "Unknown resource.");
    return this.tx(() => {
      // burned first, so a wrong verifier or a replay cannot be retried
      const r = this.db.prepare("UPDATE codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING client_id, redirect_uri, challenge, resource, user_id")
        .get(Date.now(), hash(i.code as string), Date.now()) as { client_id: string; redirect_uri: string; challenge: string; resource: string; user_id: string } | undefined;
      if (!r || r.client_id !== c.id || r.redirect_uri !== i.redirectUri || r.resource !== expectedResource) return fail(400, "invalid_grant", "The code is invalid, expired or already used.");
      const v = i.verifier as string;
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(v) || !eq(pkceChallenge(v), r.challenge)) return fail(400, "invalid_grant", "PKCE verification failed.");
      return { ok: true as const, body: this.issue({ familyId: randomUUID(), clientId: c.id, userId: r.user_id, resource: r.resource }) };
    });
  }

  refresh(i: { clientId: unknown; clientSecret: unknown; refreshToken: unknown }): { ok: true; body: TokenBody } | Fail {
    const c = this.authClient(i.clientId, i.clientSecret);
    if (!c) return fail(401, "invalid_client", "Unknown client or wrong client secret.");
    if (typeof i.refreshToken !== "string") return fail(400, "invalid_request", "refresh_token is required.");
    let gone: string[] = [];
    const out = this.tx(() => {
      const r = this.db.prepare("SELECT id, family_id, client_id, user_id, resource, rotated_at, revoked_at, refresh_exp FROM tokens WHERE refresh_hash = ?")
        .get(hash(i.refreshToken as string)) as { id: string; family_id: string; client_id: string; user_id: string; resource: string; rotated_at: number | null; revoked_at: number | null; refresh_exp: number } | undefined;
      if (!r || r.client_id !== c.id || r.revoked_at) return fail(400, "invalid_grant", "The refresh token is invalid.");
      if (r.rotated_at) {   // an old refresh token came back: assume it leaked and end the whole family
        this.db.prepare("UPDATE tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL").run(Date.now(), r.family_id);
        gone = this.usersWithoutLiveGrant([r.user_id]);
        return fail(400, "invalid_grant", "The refresh token is invalid.");
      }
      if (r.refresh_exp <= Date.now()) return fail(400, "invalid_grant", "The refresh token expired.");
      this.db.prepare("UPDATE tokens SET rotated_at = ? WHERE id = ?").run(Date.now(), r.id);
      return { ok: true as const, body: this.issue({ familyId: r.family_id, clientId: c.id, userId: r.user_id, resource: r.resource }) };
    });
    if (gone.length) this.onUserGone(gone);
    return out;
  }

  /** A live access token for this resource -> its user. */
  authenticate(token: string, resource: string): { userId: string; clientId: string; expiresAt: number; familyId: string } | null {
    const now = Date.now();
    const r = this.db.prepare(`UPDATE tokens SET last_used_at = ? WHERE access_hash = ? AND revoked_at IS NULL AND rotated_at IS NULL AND access_exp > ? AND resource = ?
      RETURNING user_id, client_id, access_exp, family_id`).get(now, hash(token), now, resource) as { user_id: string; client_id: string; access_exp: number; family_id: string } | undefined;
    return r ? { userId: r.user_id, clientId: r.client_id, expiresAt: r.access_exp, familyId: r.family_id } : null;
  }

  /** RFC 7009: revoke the token's whole family; unknown tokens are not an error. */
  revoke(token: string, clientId: string | null) {
    const h = hash(token);
    const fam = this.db.prepare("SELECT family_id, user_id, client_id FROM tokens WHERE access_hash = ? OR refresh_hash = ?").get(h, h) as { family_id: string; user_id: string; client_id: string } | undefined;
    if (!fam || (clientId && fam.client_id !== clientId)) return;
    this.db.prepare("UPDATE tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL").run(Date.now(), fam.family_id);
    const gone = this.usersWithoutLiveGrant([fam.user_id]);
    if (gone.length) this.onUserGone(gone);
  }

  /** The user's Rent Manager login stopped working: end every grant, delete the stored login, clean up (onUserGone). */
  revokeUser(userId: string) {
    this.db.prepare("UPDATE tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL").run(Date.now(), userId);
    this.setCred(userId, null);
    this.onUserGone([userId]);
  }

  // ---- re-login links (URL-mode elicitation): random, single use, short-lived, for one user
  createRelogin(userId: string, ttlMs = 10 * 60_000): string {
    const t = randomToken(32);
    this.db.prepare("INSERT INTO relogin (link_hash, user_id, expires_at) VALUES (?, ?, ?)").run(hash(t), userId, Date.now() + ttlMs);
    return t;
  }
  /** The user a live, unused link belongs to (does not use it up). */
  peekRelogin(t: string): string | null {
    if (typeof t !== "string" || t.length > 100) return null;
    const r = this.db.prepare("SELECT user_id FROM relogin WHERE link_hash = ? AND used_at IS NULL AND expires_at > ?").get(hash(t), Date.now()) as { user_id: string } | undefined;
    return r?.user_id ?? null;
  }
  /** Uses the link up; false when it was already used or expired (a second tab). */
  useRelogin(t: string): boolean {
    return this.db.prepare("UPDATE relogin SET used_at = ? WHERE link_hash = ? AND used_at IS NULL AND expires_at > ?").run(Date.now(), hash(t), Date.now()).changes === 1;
  }

  // ---- feedback (send_feedback tool): bug reports and feature requests for the maintainer
  addFeedback(userId: string, f: { kind: string; tool: string; summary: string; details: string }): number {
    return Number(this.db.prepare("INSERT INTO feedback (user_id, kind, tool, summary, details, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(userId, f.kind, f.tool, f.summary, f.details, Date.now()).lastInsertRowid);
  }
  feedbackToday(userId: string): number {
    return (this.db.prepare("SELECT count(*) AS n FROM feedback WHERE user_id = ? AND created_at > ?").get(userId, Date.now() - 24 * 3600_000) as { n: number }).n;
  }
  /** For the maintainer: newest first, with the reporter's company (not their username). */
  listFeedback(sinceId = 0) {
    return this.db.prepare(`SELECT f.id, f.kind, f.tool, f.summary, f.details, f.created_at AS createdAt, f.status, u.company
      FROM feedback f LEFT JOIN users u ON u.id = f.user_id WHERE f.id > ? ORDER BY f.id DESC LIMIT 200`).all(sinceId);
  }

  /** Housekeeping: drop dead codes/tokens; users whose every grant has ended lose their stored login (onUserGone). */
  sweep() {
    const now = Date.now();
    this.db.prepare("DELETE FROM codes WHERE expires_at < ?").run(now - 3600_000);
    this.db.prepare("DELETE FROM relogin WHERE expires_at < ?").run(now - 3600_000);
    // every stored login (also sign-ins whose code was never exchanged)
    const users = (this.db.prepare("SELECT id FROM users WHERE cred IS NOT NULL").all() as { id: string }[]).map((r) => r.id);
    const gone = this.usersWithoutLiveGrant(users);
    this.db.prepare("DELETE FROM tokens WHERE refresh_exp < ? OR revoked_at < ?").run(now, now - 7 * 24 * 3600_000);
    if (gone.length) this.onUserGone(gone);
  }

  /** True while the user has a connection that can still be used or renewed (a download link dies with the last one). */
  hasLiveGrant(userId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM tokens WHERE user_id = ? AND revoked_at IS NULL AND rotated_at IS NULL AND refresh_exp > ? LIMIT 1").get(userId, Date.now());
  }

  private usersWithoutLiveGrant(userIds: string[]): string[] {
    const live = this.db.prepare("SELECT 1 FROM tokens WHERE user_id = ? AND revoked_at IS NULL AND rotated_at IS NULL AND refresh_exp > ? LIMIT 1");
    const pending = this.db.prepare("SELECT 1 FROM codes WHERE user_id = ? AND used_at IS NULL AND expires_at > ? LIMIT 1");
    const out: string[] = [];
    for (const u of new Set(userIds)) {
      if (live.get(u, Date.now()) || pending.get(u, Date.now())) continue;
      const had = this.db.prepare("SELECT cred FROM users WHERE id = ?").get(u) as { cred: Uint8Array | null } | undefined;
      if (had?.cred) { this.setCred(u, null); out.push(u); }
    }
    return out;
  }
}
