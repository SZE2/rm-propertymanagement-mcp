# Hosted web MCP: design notes

Status: beta (0.20.0-beta). How to run your own server: [HOSTING.md](HOSTING.md). This page is the design and the security
checklist. The stdio server (`server.py`, standard library only) is unchanged for local users.

## Goal
A hosted MCP server, built on the TypeScript MCP SDK v2 (`@modelcontextprotocol/server`), where every user signs in with their
own Rent Manager login, so Rent Manager's per-user property access and privileges decide what each user sees. Read-only, always.

## Layout
- `web/`: Node + TypeScript server (npm packages allowed here). `/mcp` (MCP, both the 2026-07-28 stateless protocol and older
  `initialize` clients, one `createMcpHandler(factory)`), `/health`, and later the OAuth endpoints and the sign-in page.
- Python files at the root: the existing engine. On the web path they are a TEMPORARY bridge and a parity oracle for tests.

## End state: TypeScript everywhere on the web path
Protocol, sign-in, the Rent Manager HTTP client, query engine, recipes, skills, reports, PDFs and cards in TypeScript. The port goes
tool by tool; each ported tool is checked against the Python oracle on the same read (fake server fixtures plus one real read).
The bridge is removed from the web path and the image at the end. A port table lives in the working notes.

## The temporary bridge: one Python worker process per signed-in user
The TS server spawns, per signed-in user, one long-lived `python3 server.py` speaking MCP JSON-RPC over stdio, and forwards
`tools/call` to it. Why a process per user instead of a shared pool with per-call context:
- The engine keeps state in module globals (property and alias caches, saved result ids, report parameter memory, location
  caches) and fans out work through thread pools. A context variable does not follow work into a pool thread unless every
  submit is wrapped; one missed wrap would leak one user's data to another. A separate process per user cannot leak by design.
- The stdio protocol already exists and is tested; no new Python protocol code is needed.

Hosted mode for the worker (`RM_HOSTED=1`, set only by the TS server):
- Does NOT read `.env` or `.token_cache.json` at all (normally `.env` wins over the environment; in hosted mode it is never
  read), and has no password path: it never logs in.
- Reads the Rent Manager session token from `RM_DATA_DIR/token.json`, written only by the TS server. On HTTP 401
  it does not log in: it fails the call with a fixed "session expired" marker. The TS server then logs in again (it alone holds
  the user's encrypted login), rewrites the token file and retries the call once.
- Contract (checked against a fake server answering 401 to everything): every Rent Manager tool, recipes and bundles included,
  then returns an `isError` tool result whose text starts with `ERROR: RM_SESSION_EXPIRED`, never a JSON-RPC error. A session
  that ends halfway through a long multi-page read could still yield a partial answer without the marker; the TS server renews
  the token before the ~15-minute idle limit so this stays rare.
- Per-user data folder (`RM_DATA_DIR`, mode 0700): `out/`, `local/` (property aliases built from THIS user's view, call log),
  token file. Deleted when the user revokes or disconnects. On ephemeral disk.
- `RM_BASE_URL` overrides the Rent Manager host, for the fake Rent Manager server in tests only (never set in production; the
  company code comes from the user's own sign-in and is validated).
- Worker stderr is never logged raw (it can hold tenant data from tracebacks).

Limits: a hard cap on live workers, idle eviction (minutes), a per-call timeout that kills a stuck worker. Measured (SDK 2.4,
Python 3.14): a worker starts in about 0.13 s and holds about 45 MB; it runs up to 4 tool calls at once and answers by request id,
so the TS side matches replies by id.

SDK wiring (proved in a throwaway spike): the low-level `Server` with `setRequestHandler("tools/list" | "tools/call", ...)` behind
`createMcpHandler(factory)` passes the Python tool definitions through byte for byte, for both 2026-07-28 and `initialize` clients,
and leaves argument checking to the Python engine (whose errors carry hints). `McpServer.registerTool` + `fromJsonSchema` was
rejected for the bridge: it drops `title`, rewrites the schemas and answers bad arguments with its own generic validation error
before the engine sees them. Custom methods (`skills/list`, `skills/get`) and the skills extension capability work through the
same `Server`.

The tool list is generated ONCE at start from a worker with no login (`tools/list` needs no Rent Manager access), so tool
names, descriptions and schemas come from the Python registry and never drift. The TS server also serves the skills surface
(`skills/list`, `skills/get`, `resources/read`, the skills extension capability) and the server instructions.

## Parity with the stdio server (checked against a dump of the stdio server)
- `tools/list`: the Python tools pass through unchanged (names, order, descriptions, schemas, annotations) for 2026-07-28 and
  `initialize` clients, with two additions on the web server: the table tools (`run_recipe`, `run_report`, `query`) carry
  `_meta.ui.resourceUri` for the table card, and `send_feedback` is appended.
- Capabilities: identical (`tools`, `resources`, skills extension). No `prompts` capability, as in stdio.
- Instructions: identical except the guide list names only the shipped `skills/`, not a local installation's private guides.
- Tool results: same text as the stdio server on the same real read, except result ids, timings and the saved-file path.

## Port plan (Python engine -> TypeScript, then remove the bridge)
Order: the pieces sign-in needs first, then tools from small and self-contained to large. Sign-in and the first deploy run on the
bridge; porting continues one tool per step after that. Each ported tool is checked against the Python engine on the same request
(fake server fixtures, plus one real read) and switched over in `web/src/app.ts` only when its text matches.

| # | Piece (server.py lines, approx.) | Plan | Why |
|---|---|---|---|
| 1 | Rent Manager HTTP client (`rm.py`) | port first | sign-in needs it; the one module that may talk to Rent Manager: GET + login POST only, GET allowlist from the API structure, throttle, 429/5xx retry, 401 = session ended |
| 2 | API structure index (`spec_index.py`, `spec/`) | port, read the same `spec/index.json` | every query tool validates against it |
| 3 | result delivery, PII masking, scope lines (535-786) | port | shared by every tool's text |
| 4 | `locations`, `resolve` (3160-3264, 786-966) | port; `locations` DONE (web/src/tools/locations.ts, same text as the engine on a fake and on real data); `resolve` STAYS in the engine (decision 2026-11-30): its scores come from Python difflib (a one-point drift flips 'confident match' into 'do not guess') and it reads the worker's per-user property list and unit address directory; a TypeScript copy would duplicate both caches and their Rent Manager reads for about 0.2 s of gain | small; resolve is used by most tools |
| 5 | `search_models`, `describe_model`, `enum_values` (1442-1549) | port; `enum_values` DONE (identical for 404/418 enums; value-less and unknown names stay with the engine); `describe_model` DONE (identical on 2,469 of 2,513 sweep cases, 0 different; errors, close-name suggestions and `location` stay with the engine); `search_models` DONE (identical on all 1,038 sweep queries: resource, report, concept and recipe words, odd limits; Python's round-half-even reproduced). Baseline for every port: the engine with RM_HOSTED=1 | offline, spec only: easy to compare |
| 6 | `count`, `query` (1549-1841, validation 966-1441) | port | the free-query engine, biggest single risk |
| 7 | `list_reports`, `report_info`, `run_report` (1841-2244) | port | reports and parameter wording |
| 8 | `read_result` (755) | port, redo storage | per-user, expiring result store instead of files |
| 9 | `find_recipe`, `run_recipe` + recipe engine (2349-3159) | port, recipes stay JSON | largest piece; recipe files are shared data, unchanged |
| 10 | `report_pdf` (2244-2349) | port | PDFs come from Rent Manager; hosted users get a per-user expiring download link |
| 11 | `find_attachments`, `download_file` (3264-3697) | port, redo delivery | per-user expiring links instead of server paths |
| 12 | skills (`mcp_skills.py`) | port | shipped files only |
| 13 | bridge | remove from the web path and the image | after 1-12 |

Not ported: `setup.py`, `doctor.py`, `spec_pull.py` (local setup tools; pulling the API structure needs a login, so the hosted
server reads a copy shipped in the image, checked for tenant data before it ships, see P3.1).

## Known gaps during the bridge (each closed before the first deploy unless noted)
- Two modules talk to Rent Manager: the TS client (sign-in, token refresh) and `rm.py` in the workers. Both refuse every method
  except GET and the login POST, refuse method-override headers, and allow only GET paths on the same allowlist: the TS server
  builds it from the API structure and writes it to a file every worker loads (`RM_GET_ALLOW`; a hosted worker will not start
  without it). The live tool and recipe suites pass with the allowlist enforced.
- `spec/index.json` holds the access status of each resource as measured with the login that built it. In hosted mode that is
  only a hint: a different user may see more or less. Answers must come from the user's own reads.
- Big results: hosted workers always page them through `read_result` and never show a server path (closed).
- Files a tool saves (`report_pdf`, `download_file`): every path inside the user's own `out/` folder in a reply becomes a download
  link `/files/<token>` (closed). The token is HMAC-signed (key derived from `RM_WEB_KEY`), names the user and the file, and
  expires after 4 hours or as soon as the user's sign-in ends (no live grant left: disconnect, revoke, expiry), whichever is first
  (owner decision; it was 15 minutes); the route resolves it with real paths strictly inside that user's `out/` folder and serves it as an
  attachment. A browser download cannot carry the OAuth token, so the short-lived, unguessable link is the permission.
  Owner decision: a link is the default. When the user wants the assistant to read or work on the file, the assistant calls
  `report_pdf` / `download_file` again with `embed=true`; the web server then also attaches the file itself as an embedded
  resource (base64, with its MIME type; at most 3 files, 8 MB each, 10 MB in total), at the cost of the assistant's context.

## Local development
`cd web && RM_COMPANY=<code> RM_WEB_DEV_USER=<name> RM_WEB_DEV_TOKEN=<24+ random chars> node src/main.ts` serves one dev user on
127.0.0.1 only. Every request must carry `Authorization: Bearer <dev token>` and a loopback `Host` (no other local page or DNS
rebinding can reach the data). Without these variables every `/mcp` request gets 401. Tests: `node --test test/*.test.ts`.

## Sign-in (phase 2, summary)
OAuth 2.1 for Claude.ai, ChatGPT and Claude Code: protected-resource and authorization-server metadata, dynamic client
registration with a redirect allowlist, PKCE S256, resource indicator, `iss` on every redirect, rotating refresh tokens, only hashes
of codes and tokens stored. The authorization page is the server's own Rent Manager login form (username, password, location);
the chat app only ever gets an OAuth code. The login is stored encrypted at rest (AES-256-GCM, fresh nonce per record, key from a
deployment secret) so the server can renew the ~15-minute Rent Manager session by itself. A login that stops working asks the user
to sign in again: URL-mode elicitation to a user-bound, single-use re-login link where the client supports it, otherwise 401 so the
client re-runs OAuth, otherwise a plain "sign in again at <link>" result. Passwords are never asked for in a form or in the chat.

Storage decision: one SQLite file (`node:sqlite`, built into Node; no extra dependency) on one small Railway volume, mode 0600.
It holds registered clients, hashed codes and tokens, and the user table (company, Rent Manager user id, location, username, the
encrypted login). Rejected: stateless sealed tokens (cannot be revoked, and the login would have to travel inside the token);
Postgres (a second paid resource for a few small tables). The per-user worker folders stay on ephemeral disk. A user is identified
by Rent Manager's own user id (`/Current/User`) plus the location, never by a lower-cased username. When a user's last grant ends
(revoked, refresh reuse, expiry found by the sweep), the stored login is deleted, the worker stopped and the folder removed.
Configuration: `RM_WEB_PUBLIC_URL` (the https origin; never taken from request headers), `RM_WEB_STATE` (the volume), `RM_WEB_DATA`,
`RM_WEB_KEY` (32 random bytes, base64: the encryption key for stored logins; a deployment secret, the server refuses to start
without it), `RM_COMPANY` (optional: pre-fills the company field; the dev user's company).
Companies and sign-up: each user types their own Rent Manager company code on the sign-in page, so one server serves several
companies. The code becomes part of a hostname (`<code>.api.rentmanager.com`), so only letters, digits and dashes are accepted,
and a user's identity is company + Rent Manager user id + location: the same user id in two companies is two users with their own
stored login, folder and worker. Sign-in is invite-only: `RM_WEB_ALLOWED_USERS` lists `company/username` pairs (case-insensitive;
empty = nobody), everyone else is told to contact the administrator before Rent Manager is asked. `RM_WEB_OPEN_SIGNUP=1` lets
anyone with a valid Rent Manager login sign in.

Session renewal (built): before a tool call, a session idle for 13 minutes or more (or of unknown age after a restart) is renewed
with the stored login; a call that still reports `RM_SESSION_EXPIRED` renews once and is retried once. Parallel calls of one user
share one login. When to sign in again: only when the Rent Manager password changes or access is removed (the stored login is then
deleted and the grant ended, so the app asks for sign-in), when the app is not used for 90 days (refresh token expiry), or when the
operator replaces `RM_WEB_KEY`. Rent Manager being unreachable keeps the stored login and answers "try again".

When a stored login stops working mid-use (built): on a 2026-07-28 request from a client that declares `elicitation.url`, the
tool call answers `input_required` with one URL-mode elicitation to `/relogin?t=<link>`. The link is random, single use, valid
10 minutes and stored only as a hash; the page names this server, and the login typed there must be the same Rent Manager user
(same Rent Manager user id) as the grant, so a link opened by anyone else restores nothing. After signing in the client retries
and the call continues. Declining ends the grant; accepting without finishing answers "not signed in yet" once (no loop). All
other clients (older protocol, or no `elicitation.url`) get a plain "sign in again" result and the grant ends, so their next
request gets 401 and the app runs the OAuth sign-in again. Passwords are never asked for in a form-mode elicitation or in the
chat. Client support for URL mode (not verified here): Claude Code declares it; claude.ai and ChatGPT unknown, they take the
401 path.

Feedback from the chat (built): the tool `send_feedback` (kind bug / feature / question, a one-line summary, details, the tool
involved) lets the assistant file a bug report or feature request for the maintainer, for example when a tool failed or the
user asks for something missing. It writes only to this server's own feedback list (never Rent Manager), so it is the one tool
not marked read-only (not destructive either). Emails and long digit runs are masked before storing; 20 reports per user per day.
The maintainer reads them at `GET /admin/feedback` with `Authorization: Bearer <RM_WEB_ADMIN_TOKEN>` (a deployment secret of 32+
characters; without it the page does not exist). The list shows the reporter's company, not who reported.

Ready-made questions (MCP prompts, built): `vacant_units`, `delinquency`, `rent_roll_pdf`, `lease_expirations`,
`profit_and_loss`, `property_snapshot`. Hosts show them as one-click commands; each returns a short instruction naming the recipe
to run, with the user's property placed inside quotes (quotes and newlines removed from the value). Their `property` argument auto-completes
(`completion/complete`): after two characters the user's own worker resolves the partial name against that user's property list,
so suggestions only ever come from what Rent Manager lets that user see; anything else returns no suggestions.

Table card (MCP Apps, built): hosts that render MCP Apps (Claude.ai, ChatGPT) show the answers of `run_recipe`, `run_report`
and `query` as a card, `ui://rentmanager/table-v3.html` (MIME `text/html;profile=mcp-app`). The text answer is unchanged; the
card parses it (prose, then `|` tables; bundle answers become one table each), lets the user sort and filter the rows shown,
says "showing K of N rows" when the answer holds only part of the data, and computes nothing itself. Every value goes in through
`textContent`. `web/src/cards/build.mjs` (esbuild) makes one self-contained HTML file with the ext-apps View library inline (the
chat sandbox runs inline scripts only); the gate and the Docker build run it. Without the built file the tools carry no `_meta`.
Hosts cache cards by URI: a breaking change needs a new name (`table-v3`). Checked with a harness (AppBridge, sandboxed iframe,
default CSP; light/dark at 720 and 400 px, sort, filter, error, a hostile cell): `web/test/harness/shoot.mjs`.
v2 (after the owner's first look in Claude.ai: too much assistant-facing text, several tables, raw values): the card shows a title,
scope and period, a report's summary grid as figures, ONE main table with readable headers and formatted money, dates, yes/no and
IDs (empty columns hidden), and keeps the other tables and the assistant's notes behind toggles. When the answer holds only a sample
(MORE line), the card pages the saved result itself with `read_result` through the host (rows reach the card, not the assistant's
context; at most 5,000 rows), and falls back to the sample with a note if the host refuses.

## Read-only, whatever the user's own rights
Users may have write rights in Rent Manager. Read-only is enforced by this server: one HTTP module per language refuses every
method except GET and the single login POST, rejects method-override headers, and allows only GET paths documented as reads in
the API structure. Tests use a fake Rent Manager server that records every request and fails on anything else. Every tool has
`readOnlyHint: true`. Companies are still advised to give MCP users View-only API accounts.

## Security checklist (deploy gate)
`web/gate.sh` runs every local check below and must pass before each deploy; the live probes run after each deploy. Each item
names the test or probe that proves it.

| Item | Proof |
|---|---|
| No data without sign-in: `/mcp` answers 401 before the SDK sees the request | `server.test` "no sign-in", `oauth.test` "no or bad token"; live probe |
| 401 carries `WWW-Authenticate: Bearer ... resource_metadata=` | same tests; live probe |
| Redirect allowlist on client registration | `oauth.test` "registration" |
| PKCE S256 only; a code works once; a wrong verifier burns it | `oauth.test` "code flow" |
| `iss` on every authorization redirect, success and error | `oauth.test` "authorize", `signin.test` "success", `browser.test` |
| Only hashes of codes and tokens stored; database file private | `oauth.test` "only hashes stored" |
| Refresh rotation; reuse ends the family; revoke works | `oauth.test` "refresh", "revoke" |
| Public origin from configuration only; https required outside local testing | `main.ts` refuses to start; live probe of metadata |
| Sign-in page: same origin + CSRF, no framing, password never echoed, rate limits, daily cap, optional allowlist | `signin.test`, `limits.test`, `browser.test` (real browser) |
| Stored logins encrypted (AES-256-GCM, bound to the user), unreadable without the key; key never in the database or image | `signin.test` "success"; image check |
| No password or token in logs or server output | `signin.test` "never appears in the server's output"; worker stderr discarded; live log grep after deploy |
| Per-user scoping: results, files, sessions, workers | `isolation.test` (two users) |
| Read-only: one allowlist (GET documented reads + the login POST), no override headers, in TS and in the Python workers | `rm.test`, `tests/test_unit_hosted.py`, live suites with the allowlist enforced |
| Every tool `readOnlyHint: true` | `server.test` |
| Company code typed by the user, letters/digits/dashes only (part of a hostname), part of the identity; invite-only allowlist | `signin.test` "company code", "two companies"; `limits.test` "invite-only" |
| Login only through the OAuth page or a user-bound single-use URL-mode link; never a form elicitation or the chat | `relogin.test` |
| A stored login that stopped working asks for sign-in again (link or 401), never crashes | `session.test`, `relogin.test` |
| Download links: signed, expiring, one user's own folder only (no `..`, absolute paths or symlinks out) | `links.test`, `server.test` "download link" |
| Feedback: masked, rate-limited, admin page only with the exact token (404 otherwise); the only non-read-only tool, and it never touches Rent Manager | `feedback.test`, `server.test` |
| No forbidden files in the image (`.env`, `.token_cache.json`, `local/`, `out/`) | image check in `web/gate.sh` (with Docker) |

## Isolation
Every cache, result id, file, PDF, token and rate limit is keyed by the signed-in user (company, username, location). A test with
two users (fake server) proves user B never reads user A's results, files, caches or session.

## Hosting
Image (`Dockerfile`, built and run locally first): `node:26-slim` + Debian's `python3`; `.dockerignore` is an allowlist of the
files the server reads (engine, recipes, skills, `spec/`, `web/src`, production npm packages), so `.env`, `.token_cache.json`,
`local/` and `out/` cannot enter it; `web/gate.sh <image>` lists the image and fails if any of them is there. The server runs as
a non-root user; the entrypoint only hands the volume (`/data`) to that user. Variables: `RM_WEB_STATE=/data/state` (volume),
`RM_WEB_DATA=/tmp/rmweb` (ephemeral), `RM_WEB_TRUST_PROXY=1`. `.railwayignore` keeps the private files out of an upload. Deploys upload a staging folder built from the same allowlist
(`railway up <folder> --path-as-root`), so nothing else can reach Railway. Build and health check live in the service's own
settings (Dockerfile path, `/health`, 60 s, restart on failure), set for this service only; there is no `railway.json` (Railway
retired Config as Code on 2026-12-01).
`spec/` ships because pulling it needs a login: it holds the API structure only (controllers, models, enums, report definitions
and the access status measured by the login that built it); before shipping it was scanned for the company code, the API host
and every property name, with no hit.
One Docker image (Node + Python during the bridge), one service on Railway, `/health` check. The image never contains `.env`,
`.token_cache.json`, `local/` or `out/`; a gate step lists the image files and fails if any are there.

## Company guides (`company_guide`)
A company's own house rules for finding the right property from a vague reference (shorthand, nicknames, cross-streets, one building
split across several PropertyIDs, owner LLCs). The guide text lives only on the private volume, never in the repo or the image:
`/data/guides/<company code>/<location id or "default">/<topic>.md` (override with `RM_WEB_GUIDES`). PropertyIDs repeat across Rent
Manager locations, so a guide is served only to users of that company AND location; every other user gets a generic stub that says
how to resolve properties from Rent Manager alone and that the administrator can add a guide. The maintainer places guide files over
`railway ssh` (owner-approved content only).

Property directory (built): `resolve` and every `property=` argument match a user's words against property name, short name,
nickname, owner LLC (billing name), property address and, when no name is a clear match, every unit's street address. Unit
addresses come from one paged `GET /Units` (primary address only), kept in the user's own worker memory for 4 hours, never on disk
and never shared; if Units cannot be read, matching falls back to the property list. Address matching ignores St/Street,
Ave/Avenue, directions, apartment/unit/suite numbers and filler words; a different house number is never a confident match, and a
street shared by several properties is reported as ambiguous with the candidates. Measured on one real company (a few hundred
properties, several thousand units): building takes about 3.5 s once, then a lookup about 0.2 s.

