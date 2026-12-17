# Hermes Agent setup (beta)

The same local, read-only STDIO server used by Claude and ChatGPT; [Hermes Agent](https://hermes-agent.nousresearch.com/docs/) launches it as a child process.
Tenant and financial data returned by the tools goes to your Hermes model provider as part of the chat; follow your company's data policy.

1. Do the Rent Manager setup first (Node 26 or newer, then `npm ci --omit=dev --prefix web`, `node web/src/setup.ts`, `node web/src/doctor.ts`; see [CLAUDE.md](../CLAUDE.md#setup)). The user types the password, never the agent.
2. `node web/src/setup.ts --print-hermes-config` prints the exact command and YAML for this computer (no credentials, writes nothing).
3. Register with the printed `hermes mcp add rentmanager --command "<node>" --connect-timeout 60 --args "<folder>/web/src/stdio.ts"`, or merge the YAML (`command: "<node>"`, `args: ["<folder>/web/src/stdio.ts"]`) into the profile's `config.yaml`. Use `hermes -p <profile> mcp add ...` for a non-default profile. An old entry that runs `python ... server.py` (the Python version) no longer works: replace it with the printed command or YAML.
4. `hermes mcp test rentmanager` should connect and list the tools, including `find_recipe`. Start a new session; tools register at startup and appear as `mcp_rentmanager_<tool>`.
5. Ask: "Using rentmanager, find a recipe for vacant units. Do not run it yet." Expect a `find_recipe` call naming `vacant_units`.

## Upgrading an existing install (from the Python server, or to a newer version)
For a folder that Hermes already runs, for example one that still starts `python ... server.py`. Your `.env`, `local/` (property list, nicknames, your own skills) and `spec/` stay as they are; the Node server reads them unchanged.

1. Pick the exact commit to run (a release tag or a commit on `main`) and note its id: `git fetch origin && git rev-parse <tag-or-commit>`.
2. Back up the product files, not only your private files: copy the folder (or at least everything git tracks) somewhere outside it. A git checkout also lets you return with `git checkout <previous-commit>`.
3. Get that exact commit into the folder: `git checkout <commit>` in a git clone, or copy the files of a fresh copy of that commit over the folder. Never delete `.env`, `.token_cache.json`, `local/`, `spec/` or `out/`. Coming from the Python server, `git checkout` removes the old Python files at once, so a profile that still starts `server.py` fails on its next start until step 5; copying the new files next to the old ones avoids that gap.
4. Install the pinned packages from the committed lockfile: `npm ci --omit=dev --prefix web` (Node 26 or newer; run it again after every update). This step is required.
   Optional: `node web/src/setup.ts --skip-creds` keeps `.env`, signs in once, finishes `spec/`, rebuilds `spec/index.json` and refreshes `local/aliases.json` (your nicknames are kept); `node web/src/doctor.ts` checks the result.
5. Switch the command: `node web/src/setup.ts --print-hermes-config` prints the new entry. Replace the `rentmanager` entry of every profile that uses it (`hermes -p <profile> mcp add ...`, or edit `command`/`args` in its `config.yaml`); keep your own `timeout`, `connect_timeout`, `sampling` and idle settings. Until a profile is switched it keeps starting the old server.
6. Verify: `hermes -p <profile> mcp test rentmanager` lists the tools, including `find_recipe`. A server process Hermes already started keeps the old code: reload the MCP servers (`/reload-mcp` in a chat) or start a new session, then ask the vacant-units test question from the setup steps above.
7. Only after every profile starts `node`, delete the old Python files (`server.py`, `rm.py` and the other `*.py`) if you no longer need them.

Roll back: restore the backed-up product files (or `git checkout <previous-commit>`), put back the old `command`/`args` entry, and reload the MCP servers. Your private files were never touched, so nothing else needs restoring.

## Notes
- Large reports can take 20-40 s; the server throttles itself at 7 requests/s. The printed YAML sets `timeout: 180` per tool call, `connect_timeout: 60` and `sampling: enabled: false`; the CLI command keeps Hermes's default call timeout, which is longer. `hermes mcp add` starts the server once to discover its tools.
- Hermes gives MCP child processes a filtered environment; the server reads `.env` from its project folder, so credentials never go into Hermes config.
- PDFs from `report_pdf` are saved to `out/`; deliver them from a messaging chat with `MEDIA:<absolute path>`.
- If the agent's file tools run in a Docker sandbox, mount `out/` read-only into the container so the agent can post-process saved results.
- All callers share one Rent Manager identity. For a team gateway, restrict who can reach the agent (allowlist or pairing) and keep it read-only.
- Node 26 or newer is needed. If you also edit the registration by hand, use the exact `node` path setup prints (on Windows a background app may not see your terminal's PATH).
