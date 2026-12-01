# Developing this repo

Everything is TypeScript on Node 26 or newer (Node runs the `.ts` files directly; nothing is compiled). Once:
`npm ci --prefix web` (with the dev packages: TypeScript, the MCP client for tests, Playwright for the browser test).

## Checks
- The gate, before every commit and deploy: `bash web/gate.sh` (add an image tag to also list a built image). It runs the type
  check, the table-card build, two greps (the engine never reads `process.env`; no retired Python command is named), every web
  test and the privacy scan of every tracked file.
- Tests only: `cd web && node --test test/*.test.ts`. They use a fake Rent Manager (`web/test/fake_rm.ts`, invented data) and
  answers recorded from the old Python engine (`web/test/golden/`); they never touch the real API. The recorded-answer tests read the API
  structure in `spec/`, which `node web/src/setup.ts` downloads (about 10 minutes, needs a login); without it they are skipped.
- Privacy scan: `node web/src/hygiene.ts` (add `--root DIR` to scan another folder, e.g. a public tree). It fails on company
  codes, real API hosts, home-directory paths, money figures, property names from `local/aliases.json` and strings from the
  untracked `local/blocklist.txt`, and names the file, line and rule, never the private term. In a git checkout only files that
  are tracked AND listed in `tools/publish_manifest.txt` are scanned.

## Rules
- Read-only: GET only (plus the single login POST), all through `web/src/rm.ts`. Do not add tools that change Rent Manager.
- No company, property, tenant or personal data in tracked files. `spec/`, `.env`, `.token_cache.json`, `local/`, `out/` are
  gitignored.
- Per-user isolation: engine code keeps every cache, file, token and setting on the per-user context (`Ctx`), never in module
  state; `isolation.test` proves it with two users in one process.
- Exact versions in `web/package.json`; add a dependency only when the platform cannot do the job.
- Credentials: `.env` values may be double-quoted (setup quotes values with quotes, spaces, `#`, `$` or backslash and reads
  them back exactly), and `.env` wins over RM_* variables in the OS environment.

## Publishing
`node web/src/hygiene.ts --public-tree --out DIR` copies exactly the files in `tools/publish_manifest.txt` into an empty folder
and scans it. A private `CLAUDE.local.md` (untracked) may hold personal rules.
