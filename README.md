# RM PropertyManagement MCP (unofficial)

Ask your AI assistant questions about your **Rent Manager** data and get live answers:

> "Who is behind on rent at Oak Court?" - "Which units are vacant?" - "Make a PDF rent roll for these three properties." - "Find the lease PDF for unit 204 and check the rent."

It runs in one of two ways, and it can only **read**, never change anything:
- **On your own computer** (this guide): Claude Desktop, Cowork, Claude Code, ChatGPT desktop, Codex, Hermes. Needs Node.js.
- **As a hosted web server** (new in 0.20.0-beta): claude.ai, the Claude phone app, ChatGPT and Claude Code connect by URL, and every person signs in with their own Rent Manager login. Someone runs the server once: [docs/HOSTING.md](docs/HOSTING.md).

> **Want it to change data too? There is a separate write beta (testing only).** It lives on the [`write-beta` branch](https://github.com/SZE2/rm-propertymanagement-mcp/tree/write-beta) and as a [pre-release](https://github.com/SZE2/rm-propertymanagement-mcp/releases/tag/v0.23.0-write-beta.1). It is off unless you switch it on, limited to the properties you list, and a person confirms every change in a form. This `main` version stays read-only. To get it: `git clone --branch write-beta https://github.com/SZE2/rm-propertymanagement-mcp.git`, then read `docs/WRITE-TEST.md`.

> **Beta, unofficial.** Not made, endorsed or supported by Rent Manager. Answers can be wrong: check important numbers in Rent Manager. Known limits: [KNOWN-ISSUES.md](KNOWN-ISSUES.md).

## 1. Pick your AI

| You use | Works? | Start with |
|---|---|---|
| **Claude** Desktop chat, **Cowork** (also from the Claude phone app while your computer is on), **Claude Code** | Yes | [Path A: Claude](#path-a-claude-anthropic) |
| **ChatGPT** desktop app, **Codex** | Yes | [Path B: ChatGPT and Codex](#path-b-chatgpt-and-codex-openai) |
| **ChatGPT web** | Advanced, through OpenAI's tunnel | [docs/CHATGPT.md](docs/CHATGPT.md#chatgpt-web-through-secure-mcp-tunnel) |
| claude.ai in a browser, the Claude phone app, ChatGPT web | Yes, through a hosted server (beta) | [docs/HOSTING.md](docs/HOSTING.md) |
| Gemini, Grok, others | Not set up | |

More detail on what works and what is untested: [docs/WHERE-IT-WORKS.md](docs/WHERE-IT-WORKS.md).

## 2. What you need first
- **Rent Manager API access.** It is not on by default and may cost extra. Ask Rent Manager support (apisupport@rentmanager.com).
- **A separate Rent Manager user** with API access and **View-only** privileges (Properties, Units, Customers, Leases, Charges, Payments, Owners, Reports, accounting reads). Never use an admin or your own login. Rent Manager's guide: "API Enabled User Account Setup".
- Your **company code**: the `<company>` in `https://<company>.api.rentmanager.com`.
- **Node 26 or newer** on your computer ([nodejs.org](https://nodejs.org); Windows `winget install --id OpenJS.NodeJS.LTS`, macOS `brew install node`). `git` is optional: you can download a ZIP instead.
- Looking for the older Python version? It is release `v0.11.0-beta` (no longer updated).

## 3. Get the code
Either let your AI do it (see the prompts below) or do it yourself:

```
git clone https://github.com/SZE2/rm-propertymanagement-mcp.git
```

No git? On this page click **Code > Download ZIP** and unzip it. A ZIP has no updates: to update, download it again and copy your `.env` and `local/` folders over.

## 4. Run the setup (you type the password, nobody else)
Open PowerShell (Windows) or Terminal (macOS) **in the folder** and run:

```
npm ci --omit=dev --prefix web     # once, and again after each update
node web/src/setup.ts
```

It asks for your company code, username and password (hidden), tests the login, downloads the structure of the Rent Manager API (about 10 minutes the first time; if it stops, run it again and it continues), builds a search index and a list of your properties, then runs a health check. **Never type your password into a chat.** Setup registers nothing in your AI apps by itself.

## 5. Connect your AI

### Path A: Claude (Anthropic)
Open this folder in Claude (Claude Desktop: the **Cowork** or **Code** tab, choose the folder; or run `claude` in a terminal inside it) and say:

> **Follow CLAUDE.md to set this up for me.**

Claude checks your setup, runs the health check, and walks you through connecting. Or do it yourself:
- **Claude Desktop / Cowork:** `node web/src/setup.ts --merge-desktop-config` (shows the change, asks y/n, backs up your config), then fully quit and reopen the app.
- **Claude Code:** `claude mcp add rentmanager -- "<node>" "<folder>/web/src/stdio.ts"` (`node web/src/setup.ts --print-config` prints the exact command).

### Path B: ChatGPT and Codex (OpenAI)
Open this folder in Codex (or tell your assistant) and say:

> **Read AGENTS.md and docs/CHATGPT.md, and set this up for me.**

Or do it yourself: `node web/src/setup.ts --print-chatgpt-config` prints the exact settings for your computer. Then follow [docs/CHATGPT.md](docs/CHATGPT.md): ChatGPT desktop (Settings > MCP servers), the Codex command, or the web tunnel.

## 6. Try it
Start a **new chat** with the connection on and ask, using a property from your own list (`local/aliases.json`):
1. "Which units are vacant at {property}?"
2. "Who is behind on rent at {property}? Show balance and days late."
3. "Make a PDF rent roll for {property}."

If a tool does not appear, the app was not fully restarted. In manual permission mode the app asks before every tool call; switch to Auto, or allow the `rentmanager` tools.

## Upgrading from the Python version
If this folder used to run `server.py`: `git pull`, then `npm ci --omit=dev --prefix web` and `node web/src/setup.ts --skip-creds` (keeps your login, property list and downloaded structure). Then connect your AI again (section 5): the old entry that runs `python ... server.py` no longer works. `--merge-desktop-config` replaces it for Claude Desktop; for Codex and Hermes, re-add it with the command setup prints.

## Safe by design
- **Read-only.** Only GET requests to Rent Manager (plus the login). No tool changes anything.
- **Live data.** Business data is never cached; only the API structure is stored.
- **Stays on your computer.** Your login lives in `.env`; saved results and files go in `out/` and are deleted after 14 days. Nothing is uploaded by this project.
- **Your AI provider sees what the tools return** (tenant and owner names, amounts), as part of the chat. Follow your company's data policy. Optional masking of phone, email and SSN fields: set `RM_MASK_PII=1`.
- **Every answer states its scope** (one property or all).

## Problems or ideas
Use **GitHub issues only** (no email). Ask your AI to file one: it writes a scrubbed draft (no names or amounts), shows it to you, and files it only after you say yes.

## More
[Reference: tools, files, maintenance](docs/REFERENCE.md) - [Changelog](CHANGELOG.md) - [Known issues](KNOWN-ISSUES.md) - [Where it works](docs/WHERE-IT-WORKS.md) - [Hosting the web server](docs/HOSTING.md) - [For maintainers](docs/MAINTAINING.md)

License: MIT (see LICENSE). Rent Manager is a trademark of its owner; this project is not affiliated with it.
