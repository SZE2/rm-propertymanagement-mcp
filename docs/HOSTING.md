# Hosting the web server (beta)

**BETA. UNOFFICIAL. Read-only.** The hosted server lets claude.ai, the Claude phone app, ChatGPT and Claude Code use the
Rent Manager tools by URL. Every person signs in with their **own** Rent Manager login on the server's own page; the chat app
never sees the password. Rent Manager decides what each person sees. Design and security checklist: [WEB.md](WEB.md).

Someone technical runs this once. Users only need the URL (step 6).

## What it is
- `web/`: a Node.js server on the official TypeScript MCP SDK. It handles sign-in (OAuth), table cards, PDF download links and
  feedback, serves the MCP endpoint at `/mcp`, and answers the Rent Manager questions with the same TypeScript engine the local
  server uses: one process, one engine context per signed-in user.
- One Docker image (`Dockerfile`, Node only). It needs one small persistent volume at `/data` for the sign-in database, and
  enough memory: the image lets Node use 6 GB (written for an 8 GB container; lower `--max-old-space-size` and
  `RM_WEB_MAX_CALLS` for a smaller one).

## 1. Requirements
- A host that runs a Docker image with a persistent volume and HTTPS (tested on Railway; any similar host works).
- Rent Manager API access for your company, as for the local setup ([CLAUDE.md](../CLAUDE.md#setup), Step 2).
- Locally: Node 26 or newer (`npm ci --prefix web` for the checks), Docker optional.

## 2. Get the API structure (`spec/`)
The image includes `spec/`, Rent Manager's API structure (no company data). Downloading it needs a login, so build it once on your
own computer: `node web/src/setup.ts` (about 10 minutes; see CLAUDE.md Step 3). `spec/` is git-ignored and never committed.

## 3. Check before you deploy
`bash web/gate.sh` runs the type check, the card build, the web tests and the privacy scan. With Docker,
`bash web/gate.sh <image>` also lists the image and fails if `.env`, `.token_cache.json`, `local/` or `out/` got in.
The `.dockerignore` is an allowlist, so only `web/src`, recipes, skills, `concepts.json`, `report_keywords.json` and `spec/` enter the image.

## 4. Settings (environment variables)
Set these as **secrets** in your host. Never put them in the repo or the image.

| Variable | Required | What it is |
|---|---|---|
| `RM_WEB_PUBLIC_URL` | yes | The server's https address, for example `https://rm.example.com`. Never taken from request headers. |
| `RM_WEB_KEY` | yes | 32 random bytes, base64 (`openssl rand -base64 32`). Encrypts the stored logins. The server refuses to start without it. Changing it signs everyone out. |
| `RM_WEB_ALLOWED_USERS` | yes, for invite-only | Who may sign in: `company/username` pairs, comma-separated, case-insensitive. Empty means nobody. |
| `RM_WEB_OPEN_SIGNUP` | no | `1` lets anyone with a valid Rent Manager login sign in (instead of the list above). |
| `RM_SHARED_<NAME>` | no | A saved Rent Manager login for sign-in by emailed code (below): `company/username/password` (the password may contain any character). |
| `RM_SHARED_<NAME>_EMAILS` | with the above | Who may use that login: email addresses, comma-separated. No list set means this route is off. |
| `RESEND_API_KEY`, `MAIL_FROM` | with the above | A sending-only Resend API key, and the sender (`Name <address>` on a domain verified in Resend). |
| `RM_COMPANY` | no | Pre-fills the company code on the sign-in page. |
| `RM_WEB_ADMIN_TOKEN` | no | 32+ random characters. Turns on `/admin/feedback`, `/admin/users` and `/admin/logs` (send `Authorization: Bearer <token>`). Without it those pages do not exist. |
| `RM_WEB_ADMIN_EMAIL` | no | Where the server writes to you when the logs need attention (needs `RESEND_API_KEY` and `MAIL_FROM`). |
| `RM_WEB_LOG_ALERT_MB`, `RM_WEB_LOG_MAX_MB` | no | Log size alert (default 1024) and the size where the usage log stops growing (default 3072). |
| `RM_WEB_GUIDES` | no | Folder of company guides (default `/data/guides`). See WEB.md, "Company guides". |
| `RM_WEB_MAX_CALLS` | no | Tool calls running at once (default 6; each user's calls run one at a time). Lower it on a small container. |
| `RM_WEB_CALL_TIMEOUT_MS` | no | After this many milliseconds a call answers "did not answer" (default 300000). |

The image already sets `PORT=8080`, `RM_WEB_STATE=/data/state` and `RM_WEB_TRUST_PROXY=1` (behind the host's HTTPS proxy).
Health check: `GET /health`.

## 5. Deploy
1. Build from a folder that holds only the allowlisted files plus `spec/` (the `.dockerignore` enforces this for a plain
   `docker build`).
2. Mount the volume at `/data`.
3. After the deploy: `/health` answers 200, and `/mcp` without a sign-in answers 401 with a `WWW-Authenticate` header.

### Sign-in by email (people without their own Rent Manager login)
Set an email list and the sign-in page also offers "Sign in with your email". A listed person types their address, gets a
6-digit code by email (valid 10 minutes, 5 tries, single use) and is connected with the saved login whose list holds their address.
Any number of saved logins, each with its own list (`NAME`: capital letters, digits, `_`; an address may be in one list only):
```
RM_SHARED_VIEWERS         = company/username/password
RM_SHARED_VIEWERS_EMAILS  = sam@example.com, lee@example.com
RM_SHARED_MANAGERS        = company/username/password
RM_SHARED_MANAGERS_EMAILS = pat@example.com
```
- Mail (Resend, one free account): add a sending domain and add the DNS records Resend shows until it says "Verified" (a
  subdomain such as `auth.example.com` keeps it apart from your normal mail). Create an API key with **Sending access** for that
  domain only and set it as `RESEND_API_KEY` (one key per service; do not reuse another app's). `MAIL_FROM` is a sender on that
  domain, for example `Rent Manager MCP <login@auth.example.com>`. The free plan sends 100 emails a day per account, shared by
  every service using it.
- Nobody types or sees the shared password, and it is never stored in the database: only in these variables. A new password
  takes effect on the next deploy.
- Each email is its own user (own session, folder and connections), so `/admin/users` shows who is connected and from which app.
  Rent Manager itself sees only the shared login.
- Adding someone: add their address to a list and deploy. Removing someone, or moving them to another list: change the lists and
  deploy; their connections end at start-up. A list naming a login that is not set stops the start (the log names the variable).
- The page answers the same for listed and unlisted addresses; only listed ones get mail. At most 3 codes per address per 15
  minutes and 20 a day in all (the mail account's daily quota may be shared with other services).
- If Rent Manager refuses a shared login, the server stops using it until the next deploy (one failed login, not one per person,
  so the account is not locked) and the log says which `RM_SHARED_<NAME>` to fix.
- **Keep the shared login out of `RM_WEB_ALLOWED_USERS`** (and `RM_WEB_OPEN_SIGNUP` off). Otherwise anyone who knows its password
  can skip the email list through the Rent Manager route.

### Usage logs (kept)
The server keeps two logs on the volume, one file per month, until you delete them (`/data/logs/usage-YYYY-MM.jsonl`,
`audit-YYYY-MM.jsonl`; `RM_WEB_LOGS` moves them, `RM_WEB_LOGS=off` turns them off). A line is about 0.5 KB: a few people asking a few hundred questions a day make
well under 100 MB a year.
- **usage**: one line per tool call: who (email or Rent Manager username), how they signed in and with which saved login, the
  connection (`conn`: one app connection, so a sequence of calls can be followed), the app and its version, the server version,
  the tool, its arguments, an optional `purpose` (the AI's few words on what the user asked), the outcome (`ok`, `empty`,
  `error`, `not_run`, `input_required`), the time in total and in the engine (`secs`, `runSecs`), the answer's size and rows shown of how many, and the Rent Manager calls it made (count, time, errors,
  rate limits). The answer itself is never kept. Emails, phone numbers and long digit runs in arguments are masked; property
  and tenant names are not, so the log falls under your data policy.
- **audit**: sign-in events: codes requested (listed or not, sent or not), wrong codes, sign-ins, refused logins, revocations,
  with the address. Never a code or a password.
- Size: checked at start and every 10 minutes. Past `RM_WEB_LOG_ALERT_MB` (1 GB) you are told once: by email to
  `RM_WEB_ADMIN_EMAIL`, and always in the server log and the audit log (again only after old months were deleted and the logs grew
  back). At `RM_WEB_LOG_MAX_MB` (3 GB) the usage log stops growing, so the volume keeps room for the sign-in database; the audit log
  continues. Chat users are never told.
- Read them: `curl -H "Authorization: Bearer <RM_WEB_ADMIN_TOKEN>" "https://<server>/admin/logs?kind=usage&month=2026-12&who=<email>"`
  (`kind=audit` for the sign-in log; `who` is optional). Feedback sent from a chat is logged as a `send_feedback` call with its
  `feedbackId`, so each report leads to the calls of its connection.

### Hosted write beta (a second address on the same server)
The write test ([WRITE-TEST.md](WRITE-TEST.md)) runs on the same server as a second address ("door"):

| Address | Who | What |
|---|---|---|
| `<RM_WEB_PUBLIC_URL>/mcp` | everyone, always | Exactly the read-only server: same tools, instructions, guides, name and version as a server without `RM_WRITE`, even for people who may write. A write tool name there is an unknown tool. |
| `<RM_WEB_PUBLIC_URL>/mcp-write` | only with `RM_WRITE=1` | People who may write get the read tools plus the write tools and write guides; apps show it as "Rent Manager (write beta)", version `<version>-write-beta`. Anyone else signed in gets HTTP 403 with a one-line reason and no sign-in challenge, because signing in again cannot give a permission. Without `RM_WRITE=1` the address does not exist (404, like any unknown path). |

| Variable | What it is |
|---|---|
| `RM_WRITE` | `1` opens `/mcp-write`. |
| `RM_WRITE_PROPERTIES` | PropertyIDs that may be changed, comma-separated. Empty: every write is refused. Keep it to a test property. |
| `RM_WRITE_EMAILS` | Optional: only people signed in by email with one of these addresses may use `/mcp-write`; everyone else is refused there (and keeps `/mcp`). Unset: every signed-in user. |
| `RM_WRITE_LOCATION` | Optional: the Rent Manager location (id) that write users without their own location (email sign-in) read and write in on `/mcp-write`. Set it when the PropertyIDs above belong to a location other than the login's default. `/mcp` never uses it. |
| `RM_WRITE_LOGIN` | Optional: the name of a saved login, `RM_WRITE_LOGIN=WRITER` for `RM_SHARED_WRITER="company/username/password"`. `/mcp-write` then reads AND writes as that login, with its own Rent Manager session; `/mcp` keeps each person's own login. The saved login needs no `RM_SHARED_WRITER_EMAILS` list: without one it is never offered on the sign-in page and nobody signs in as it. Only people signed in by email may use it (a password sign-in is refused on `/mcp-write`), and only when their own login is for the same company. Unset: `/mcp-write` uses the person's own login. |

With `RM_WRITE_LOGIN`, `/mcp-write` shows only what the write login can see (for example only the test properties), while the
same person's `/mcp` keeps their everyday view. Rent Manager's own history shows the write login for every change; the write log
below is the record of who asked. A mistake in the write settings (no such saved login, a malformed one, a non-numeric
`RM_WRITE_LOCATION`) never stops the server: `/mcp` keeps working, the server log says `write beta: /mcp-write is closed ...`
(also `write_setup_error` in the sign-in log), and `/mcp-write` answers 403 with a plain message. If Rent Manager refuses the
write login, `/mcp-write` says so and does not try again until the next deploy (no lockout); `/mcp` is not affected.

- One sign-in serves both addresses: the same saved login (unless `RM_WRITE_LOGIN` is set), Rent Manager session, folder and call queue. An OAuth token is issued
  for the server (stored for `/mcp`), whichever address the app connected to, and works on both; `/mcp-write` checks the user's
  write permission on every request. `/mcp-write` has its own metadata, `/.well-known/oauth-protected-resource/mcp-write` (apps
  require a resource that matches the address), and its 401 points there; `/mcp`'s metadata and 401 are unchanged.
- The usage log records the address of every call (`endpoint`); the sign-in log marks sign-ins made for `/mcp-write`
  (`door: "write"`), and their emailed code says "write beta". The admin users page does not show the address.
- Each change is confirmed by the person in a form (MCP elicitation, revision 2026-07-28). An app that cannot show the form gets
  "NOT WRITTEN" and nothing is sent.
- The write log (undo, "never send the same charge twice") is kept per user on the volume, `/data/write/u/<id>/write_log.jsonl`,
  each line with the signed-in email or username (`RM_WEB_WRITE_LOGS` moves it).
- Leave `RM_WRITE_MONEY`, `RM_WRITE_UNPROVEN`, `RM_WRITE_CHARGE_TYPES` and `RM_WRITE_MAX_*` unset on a hosted service: money and
  actions not yet proven live stay off. The write log is per user, so on a shared login one person's sent charge does not block
  another's.
- Not yet tried: whether claude.ai and Claude Desktop accept a second connector on the same server with another path. Test that
  with one account before telling people.

**Moving it onto an existing read-only service (checklist)**
1. Existing `/mcp` users: nothing changes (same tools, text, name, metadata and tokens; tests compare it with a server without
   `RM_WRITE`). Their emailed sign-in code still says "read-only".
2. Add the variables: `RM_WRITE=1`, `RM_WRITE_PROPERTIES=<test PropertyIDs>`, `RM_WRITE_EMAILS=<the testers>` (set it: unset means
   every signed-in user may write), `RM_WRITE_LOGIN=<NAME>` with `RM_SHARED_<NAME>="company/username/password"` (a write-capable
   Rent Manager user that sees the test properties; give it NO `_EMAILS` list, and do not move anyone off their read-only list),
   and `RM_WRITE_LOCATION` if needed. Redeploy, then check the server log has no `write beta: /mcp-write is closed` line.
3. Testers add a second connector with the address ending in `/mcp-write`.
4. Roll back: unset `RM_WRITE` and redeploy. `/mcp-write` disappears, write tools are gone everywhere, `/mcp` is unchanged, and
   tokens obtained through `/mcp-write` keep working on `/mcp`. The write logs stay on the volume.

## 6. Connect a chat app
Give users the URL `<RM_WEB_PUBLIC_URL>/mcp`.
- **claude.ai** (also the Claude phone app): Settings > Connectors > Add custom connector > paste the URL > Connect, then sign in
  on the server's page with company code, Rent Manager username and password.
- **ChatGPT**: Settings > Apps & Connectors > Advanced settings > Developer mode on. Create a connector with the URL and OAuth;
  leave client ID and secret empty (the server registers ChatGPT itself). Turn it on per chat (+ > More > Developer mode).
- **Claude Code**: `claude mcp add --transport http rentmanager <URL>`, then `/mcp` to sign in.

## Privacy
- Tool results (including tenant names and amounts) go to the chat app's AI provider, as with the local server.
- The server stores, per user: the Rent Manager login encrypted with `RM_WEB_KEY`, and hashes of OAuth tokens. Results and PDFs
  sit in a per-user folder on temporary disk; a PDF link works until the user disconnects or for 4 hours, whichever is first.
- A user who disconnects the app is signed out: the stored login is deleted and their folder removed.
- The usage and sign-in logs (above) are permanent and survive a disconnect: they hold emails, IP addresses, tool arguments
  (property and tenant names; emails, phone numbers and long digit runs masked) and the optional purpose. Delete files in
  `/data/logs` when your policy says so, or set `RM_WEB_LOGS=off` to keep no logs at all.
