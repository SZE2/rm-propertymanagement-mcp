# Hermes Agent setup (beta)

The same local, read-only STDIO server used by Claude and ChatGPT; [Hermes Agent](https://hermes-agent.nousresearch.com/docs/) launches it as a child process.
Tenant and financial data returned by the tools goes to your Hermes model provider as part of the chat; follow your company's data policy.

1. Do the Rent Manager setup first (Node 26 or newer, then `npm ci --omit=dev --prefix web`, `node web/src/setup.ts`, `node web/src/doctor.ts`; see [CLAUDE.md](../CLAUDE.md#setup)). The user types the password, never the agent.
2. `node web/src/setup.ts --print-hermes-config` prints the exact command and YAML for this computer (no credentials, writes nothing).
3. Register with the printed `hermes mcp add rentmanager --command "<node>" --connect-timeout 60 --args "<folder>/web/src/stdio.ts"`, or merge the YAML (`command: "<node>"`, `args: ["<folder>/web/src/stdio.ts"]`) into the profile's `config.yaml`. Use `hermes -p <profile> mcp add ...` for a non-default profile. An old entry that runs `python ... server.py` (the Python version) no longer works: replace it with the printed command or YAML.
4. `hermes mcp test rentmanager` should connect and list the tools, including `find_recipe`. Start a new session; tools register at startup and appear as `mcp_rentmanager_<tool>`.
5. Ask: "Using rentmanager, find a recipe for vacant units. Do not run it yet." Expect a `find_recipe` call naming `vacant_units`.

## Notes
- Large reports can take 20-40 s; the server throttles itself at 7 requests/s. The printed YAML sets `timeout: 180` per tool call, `connect_timeout: 60` and `sampling: enabled: false`; the CLI command keeps Hermes's default call timeout, which is longer. `hermes mcp add` starts the server once to discover its tools.
- Hermes gives MCP child processes a filtered environment; the server reads `.env` from its project folder, so credentials never go into Hermes config.
- PDFs from `report_pdf` are saved to `out/`; deliver them from a messaging chat with `MEDIA:<absolute path>`.
- If the agent's file tools run in a Docker sandbox, mount `out/` read-only into the container so the agent can post-process saved results.
- All callers share one Rent Manager identity. For a team gateway, restrict who can reach the agent (allowlist or pairing) and keep it read-only.
- Node 26 or newer is needed. If you also edit the registration by hand, use the exact `node` path setup prints (on Windows a background app may not see your terminal's PATH).
