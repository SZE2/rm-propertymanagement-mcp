// HTTP face of the OAuth server (web-standard Request -> Response). The public origin comes from configuration only.
import { verifyBearerToken, bearerAuthChallengeResponse, OAuthError, type AuthInfo } from "@modelcontextprotocol/server";
import { OAuthStore, type Client } from "./oauth.ts";

const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };
const CORS = { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type, authorization, mcp-protocol-version" };
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...CORS, ...headers } });

export interface OAuthHttpOptions { origin: string; store: OAuthStore; registerPerHour?: number; write?: boolean }

export class OAuthHttp {
  readonly origin: string;
  readonly resource: string;            // the MCP URL tokens are issued for (RFC 8707)
  readonly resourceMetadataUrl: string;
  // Write door (RM_WRITE=1 only): /mcp-write has its own metadata (clients require a resource that prefixes their URL). Its tokens are
  // stored for this.resource like every other: one audience per origin; the write door checks the user's permission on every request.
  readonly write: boolean;
  readonly writeResource: string;
  readonly writeMetadataUrl: string;
  private store: OAuthStore;
  private regHits = new Map<string, number[]>();
  private regLimit: number;

  constructor(o: OAuthHttpOptions) {
    this.origin = o.origin.replace(/\/$/, "");
    this.resource = `${this.origin}/mcp`;
    this.resourceMetadataUrl = `${this.origin}/.well-known/oauth-protected-resource`;
    this.write = !!o.write;
    this.writeResource = `${this.origin}/mcp-write`;
    this.writeMetadataUrl = `${this.origin}/.well-known/oauth-protected-resource/mcp-write`;
    this.store = o.store;
    this.regLimit = o.registerPerHour ?? 20;
  }

  /** Routes this module answers; null = not an OAuth path. */
  async handle(req: Request, ip: string): Promise<Response | null> {
    const p = new URL(req.url).pathname;
    if (req.method === "OPTIONS" && (p.startsWith("/.well-known/") || p.startsWith("/oauth/"))) return new Response(null, { status: 204, headers: CORS });
    if (req.method === "GET" && (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp"))
      return json({ resource: this.resource, authorization_servers: [this.origin], bearer_methods_supported: ["header"], resource_name: "Rent Manager (read-only)" }, 200, { "cache-control": "public, max-age=300" });
    if (this.write && req.method === "GET" && p === "/.well-known/oauth-protected-resource/mcp-write")
      return json({ resource: this.writeResource, authorization_servers: [this.origin], bearer_methods_supported: ["header"], resource_name: "Rent Manager (write beta)" }, 200, { "cache-control": "public, max-age=300" });
    if (req.method === "GET" && (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/oauth-authorization-server/mcp" || (this.write && p === "/.well-known/oauth-authorization-server/mcp-write")))
      return json(this.serverMetadata(), 200, { "cache-control": "public, max-age=300" });
    if (req.method === "POST" && p === "/oauth/register") return this.register(req, ip);
    if (req.method === "POST" && p === "/oauth/token") return this.token(req);
    if (req.method === "POST" && p === "/oauth/revoke") return this.revoke(req);
    return null;
  }

  serverMetadata() {
    const o = this.origin;
    return {
      issuer: o, authorization_endpoint: `${o}/oauth/authorize`, token_endpoint: `${o}/oauth/token`,
      registration_endpoint: `${o}/oauth/register`, revocation_endpoint: `${o}/oauth/revoke`,
      response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none", "client_secret_post"],
      revocation_endpoint_auth_methods_supported: ["none", "client_secret_post"], scopes_supported: ["rentmanager"],
      authorization_response_iss_parameter_supported: true,
    };
  }

  /** Checks shared by the sign-in page (GET) and its POST. page_error = never redirect (unknown client / redirect). */
  checkAuthorize(raw: (k: string) => string | null):
    | { kind: "ok"; client: Client; redirectUri: string; state: string | null; challenge: string }
    | { kind: "page_error"; message: string }
    | { kind: "redirect_error"; location: string } {
    const client = this.store.getClient(raw("client_id"));
    const redirectUri = raw("redirect_uri");
    if (!client) return { kind: "page_error", message: "This application is not registered with this server." };
    if (!redirectUri || !client.redirectUris.includes(redirectUri)) return { kind: "page_error", message: "The return address does not match the one this application registered." };
    const state = raw("state");
    const bad = (error: string, description: string) => ({ kind: "redirect_error" as const, location: this.redirect(redirectUri, { error, error_description: description, state }) });
    if (raw("response_type") !== "code") return bad("unsupported_response_type", "response_type must be code.");
    const challenge = raw("code_challenge");
    if (!challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge) || raw("code_challenge_method") !== "S256") return bad("invalid_request", "PKCE with code_challenge_method S256 is required.");
    const resource = raw("resource");
    if (resource && resource.replace(/\/$/, "") !== this.resource && !this.forWrite(resource)) return bad("invalid_target", "Unknown resource.");
    return { kind: "ok", client, redirectUri, state, challenge };
  }

  /** The write door's resource (only while the service has RM_WRITE=1). */
  forWrite(resource: unknown): boolean {
    return this.write && typeof resource === "string" && resource.replace(/\/$/, "") === this.writeResource;
  }

  /** Every authorization redirect, success or error, carries iss (RFC 9207). */
  redirect(redirectUri: string, values: Record<string, string | null>): string {
    const u = new URL(redirectUri);
    for (const [k, v] of Object.entries({ ...values, iss: this.origin })) if (v !== null && v !== undefined) u.searchParams.set(k, v);
    return u.toString();
  }

  /** Bearer check for /mcp (or /mcp-write: write = true), before the SDK sees the request (LESSONS 7). */
  async authenticate(authorization: string | null, write = false): Promise<AuthInfo | Response> {
    const resourceMetadataUrl = write ? this.writeMetadataUrl : this.resourceMetadataUrl;
    const verifier = { verifyAccessToken: async (token: string): Promise<AuthInfo> => {
      const a = this.store.authenticate(token, this.resource);
      if (!a) throw Object.assign(new Error("invalid token"), { invalid: true });
      return { token, clientId: a.clientId, scopes: ["rentmanager"], expiresAt: Math.floor(a.expiresAt / 1000), resource: new URL(this.resource), extra: { user: a.userId, conn: a.familyId } };   // conn: one connection (token family), for the usage log
    } };
    try {
      return await verifyBearerToken(authorization, { verifier, expectedResource: new URL(this.resource), resourceMetadataUrl });
    } catch (e) {
      // our verifier's own refusal becomes the standard invalid_token challenge
      const err = (e as { invalid?: boolean }).invalid ? new OAuthError("invalid_token", "The access token is invalid or expired.") : e;
      return bearerAuthChallengeResponse(err, { resourceMetadataUrl });
    }
  }

  private async register(req: Request, ip: string) {
    const now = Date.now(), hits = (this.regHits.get(ip) ?? []).filter((t) => now - t < 3600_000);
    if (hits.length >= this.regLimit) return json({ error: "temporarily_unavailable", error_description: "Too many registrations; try again later." }, 429, NO_STORE);
    hits.push(now); this.regHits.set(ip, hits);
    let body: unknown;
    try { body = await req.json(); } catch { return json({ error: "invalid_client_metadata", error_description: "A JSON body is required." }, 400, NO_STORE); }
    const r = this.store.registerClient(body);
    return r.ok ? json(r.body, 201, NO_STORE) : json({ error: r.error, error_description: r.description }, r.status, NO_STORE);
  }

  private async token(req: Request) {
    const p = await params(req);
    const r = p.grant_type === "authorization_code"
      ? this.store.exchangeCode({ clientId: p.client_id, clientSecret: p.client_secret, code: p.code, redirectUri: p.redirect_uri, verifier: p.code_verifier, resource: this.forWrite(p.resource) ? this.resource : p.resource }, this.resource)
      : p.grant_type === "refresh_token"
        ? this.store.refresh({ clientId: p.client_id, clientSecret: p.client_secret, refreshToken: p.refresh_token })
        : { ok: false as const, status: 400, error: "unsupported_grant_type", description: "Use authorization_code or refresh_token." };
    return r.ok ? json(r.body, 200, NO_STORE) : json({ error: r.error, error_description: r.description }, r.status, NO_STORE);
  }

  private async revoke(req: Request) {
    const p = await params(req);
    if (typeof p.token === "string" && p.token) this.store.revoke(p.token, typeof p.client_id === "string" ? p.client_id : null);
    return new Response(null, { status: 200, headers: { ...CORS, ...NO_STORE } });
  }
}

async function params(req: Request): Promise<Record<string, unknown>> {
  try {
    if ((req.headers.get("content-type") ?? "").includes("application/json")) { const b = await req.json(); return b && typeof b === "object" ? b : {}; }
    return Object.fromEntries(new URLSearchParams(await req.text()));
  } catch { return {}; }
}
