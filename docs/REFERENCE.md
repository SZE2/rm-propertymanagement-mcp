# Reference: tools, files, maintenance

Details for people who want to know how it works. Setup is in the [README](../README.md); the setup guide Claude follows is [CLAUDE.md](../CLAUDE.md).

## Use
Just ask. The server tells Claude its fast path:
1. `find_recipe` -> `run_recipe` (tested shortcuts: delinquency, aged receivables, vacant units, occupancy, lease expirations, rent roll, tenant ledger/open charges, P&L / NOI, trial balance, GL activity, move-ins/outs, charges, payments, owners, and bundles `property_snapshot`, `lender_package`).
2. Built-in reports: `list_reports` -> `report_info` -> `run_report` (one call covers all properties).
3. Anything else in the API: `search_models` -> `describe_model` -> `count` -> `query` (validated, paged in parallel, can group/sum).

`resolve` turns property nicknames into IDs (`resolve('')` lists them) and finds tenants/units/owners/vendors by name.
Every answer states its **Scope** (one property or all). Replies are size-capped (about 9,000 characters). A long result shows its first rows (only 10 when it has over 1,000 rows; set `show` to see more) and starts with a `MORE:` line with two ways to get the rest: `read_result(result_id, offset)` pages the full table as CSV through the MCP connection (works in every client, including ones that cannot see this computer's disk), or the saved file in `out/` (JSON + CSV) for agents whose file tools run on this computer. `RM_DELIVERY=mcp` hides the local paths (only `read_result` is offered), `RM_DELIVERY=file` offers only the path.

## Links to Rent Manager
Rows that name a record end with a link to its page in the Rent Manager web app: `https://<company>.rmx.rentmanager.com/#/<page>/<ID>/details`. The table of record types is `PAGES` in `web/src/engine/weblinks.ts`.

| Record | Page | ID used | Status |
| --- | --- | --- | --- |
| Property, unit, tenant, prospect, owner, vendor | `properties`, `units`, `tenants`, `prospects`, `owners`, `vendors` | `PropertyID`, `UnitID`, ... | confirmed |
| Journal | `journals` | `JournalID` (not the J number) | confirmed |
| Bill | `bills` | `ID` | confirmed |
| Check, bank deposit | `checks`, `deposits` | `ID`, `DepositID` | best guess |
| Service issue, loan payable, invoice, purchase order | `servicemanagerissues`, `loanspayable`, `invoices`, `purchaseorders` | their own ID | best guess |
| Lease, charge, credit, payment | none; the tenant's page when the row names the tenant | | |
| Credit card charge | none | | |

"Confirmed" means the page was opened and showed the record with that ID. "Best guess" means the page exists but its content was not checked; answers say so. In report rows the `Hyperlink` column names the record: `2` tenant, `8` prospect, `9` owner, `10` bill, `11` check, `12` journal (`12:<JournalID>|<J number>`), `13` bank deposit, `15` credit card charge (no link).

Good to know: Rent Manager asks you to sign in first if needed, then opens the record. Your own Rent Manager rights apply. The web address cannot name a location, so a link opens in the location you are using in Rent Manager; results from a location other than the default have no links. A long table may give one line about links instead of a link in every row; `read_result` with the link column in `columns` always gives them.

## Date filters and missing dates
`query` and `count` validate literal `null` values against the downloaded field types, including nested model paths. A `DateTime?` field can be absent in a returned row, but this does not make `EndDate,eq,null` a supported date filter: Rent Manager tries to parse the value as a date. These comparisons are rejected locally, including `ne` and null members of `in`, `ni` or `bt`. Use a real date such as `EndDate,ge,2026-01-01` instead.

To inspect missing dates, keep other supported server filters to narrow the scope, include the date in `fields`, and use `query(..., fields='EndDate', where='EndDate,eq,')` (empty value) locally. Use `where='EndDate,ne,'` for present dates. Local checks cover **only fetched rows**: a `CAPPED` or `PARTIAL` result cannot establish a complete missing-date count. Do not silently drop the date condition or substitute a sentinel date. Non-date filters and fields without type metadata retain their existing behavior; the server does not guess a type from the field name.

## PDF reports
`report_pdf(report, properties, parameters)` saves the built-in report as a PDF in `out/`, one file per property (all properties = one portfolio PDF), in parallel. Try: "PDF rent roll for Oak Court, Elm Park and Birch Lane". Read-only; if a report cannot render a PDF the reply says so and `run_report` gives the data instead.

## Files, locations
- `find_attachments(source, ids, ...)` lists files stored in Rent Manager (lease and lease-renewal PDFs, tenant/unit/owner/vendor/service-issue history files, property files, custom-field attachments), one row per file with a `file_ref`; `download_file(file_ref, mode)` gets one (text-like files come back as text, PDFs and other files are saved to `out/files/` for you to open, `embed=true` hands a PDF to the assistant, which reads it itself, or `mode='link'` returns the signed link). Files contain tenant data. Downloaded files and old results in `out/` are deleted after 14 days (`RM_OUT_KEEP_DAYS` in `.env`, 0 = never).
- `locations()` lists the locations (separate databases; IDs repeat). Every tool accepts `location='<name or id>'`.

## Skills (guides served over MCP)
The server also serves step-by-step guides for common Rent Manager workflows as Agent Skills (extension `io.modelcontextprotocol/skills`). A skill is a folder with a `SKILL.md` plus optional text files (`.md`, `.txt`, `.json`, `.csv`).
- Clients that support the extension call `skills/list` and `skills/get`. Every client can read a file with `resources/read` on `skill://<name>/<file>`, for example `skill://report-parameters-and-basis/SKILL.md`. Clients such as Hermes expose this as a `read_resource` tool.
- The guide URIs are listed at the end of the server instructions and appear in tool replies (concept pointers, `list_reports`). `resources/list` stays empty.
- Generic skills ship in `skills/`. Skills for your own installation go in `local/skills/` (never published); a public skill wins a name clash.
- Add a private skill: create `local/skills/<name>/SKILL.md` that starts with flat frontmatter, then the guide:
  ```
  ---
  name: <name>
  description: "Use when <trigger>. <one-line behaviour>."
  ---
  ```
  `<name>` is lowercase letters, digits and single hyphens (at most 64) and equals the folder name; the description is 1-1024 characters. Changes show on the next request; invalid skills are skipped with a note on stderr.
- `RM_MCP_SKILLS=0` (a line in `.env`) turns skills off (no `resources` capability, no extension, no guide list in the instructions).

## MCP protocol versions
The server speaks both kinds of MCP clients over stdio:
- Clients that start with `initialize` (protocol 2024-11-05, 2025-03-26 or 2025-06-18) work as before. An unknown version in `initialize` gets 2025-06-18, including `2026-07-28`: that version does not use `initialize`, so a client that sends it there is answered as a 2025-06-18 client.
- Clients on protocol 2026-07-28 skip `initialize` and put `io.modelcontextprotocol/protocolVersion` and `io.modelcontextprotocol/clientCapabilities` in every request's `_meta`. They can call `server/discover` first to get the supported versions, capabilities and instructions. Each result carries `resultType` and the server name and version in `_meta`; list, read and discover results also carry `ttlMs` (60000) and `cacheScope` (`private`).
- A request whose `_meta` names another version gets error `-32022` (Unsupported protocol version) with `data.supported` listing only `2026-07-28`, the one version served without `initialize`. Older versions are reached through `initialize`. A missing or invalid `clientCapabilities` gets `-32602`. `ping` and `logging/setLevel` do not exist in 2026-07-28 and get `-32601`.
- A request takes the new path when its `_meta` has `io.modelcontextprotocol/protocolVersion` set to anything other than 2024-11-05, 2025-03-26 or 2025-06-18. `initialize`, requests without that `_meta` key, and requests naming one of those three versions are answered as before.

## The property list (how names are found)
How `resolve` and the `property` argument of every tool turn what you typed ("Oak Court", "the tower", an owner LLC, a street address) into a Rent Manager PropertyID.
- **On your own computer.** Setup reads every property once (`GET /Properties`: name, short name, active, billing names, address, current owners) and writes `local/aliases.json`. Add your own nicknames to each property's `aliases` list. The file is used from then on, so a lookup costs no Rent Manager call.
- **It updates itself weekly.** When the file is more than 7 days old, the first lookup reads `/Properties` again and rewrites it, keeping your nicknames (at most once per server start; if Rent Manager cannot be reached the old list is used). A property added or renamed today: `node web/src/setup.ts --aliases`. Delete the file to always use the live list instead.
- **Another location** (`location=`) is another database: its list is read live and kept 7 days.
- **Hosted server.** There is no file: the list is read from Rent Manager only when a tool needs to look up a property, and kept for 7 days per signed-in user (until they sign out or the server restarts). Nothing polls in the background. A property added or renamed in Rent Manager can take up to that long to be found by name; its ID always works.
- **Unit addresses** (a unit's own street address, tried when no property name matches well) are read live when needed and kept 4 hours.
- **Not updated by themselves:** `local/charge_types.json` (which charge types count as rent or subsidy; written once by setup or the doctor, yours to edit; `--charge-types --force` rewrites it) and the downloaded API structure (`spec/`; `--refresh` after a Rent Manager upgrade).

## Maintenance
| Command | When |
|---|---|
| `node web/src/doctor.ts` | something seems wrong: checks login, privileges (X-Checked-Privileges), rate limit, index age, recipes |
| `node web/src/setup.ts --refresh` | after a Rent Manager upgrade (downloads the API structure again) |
| `node web/src/setup.ts --index` | after a privilege change (rebuilds the index + access check) |
| `node web/src/setup.ts --aliases` | a property added or renamed today (it refreshes by itself weekly; keeps your nicknames) |
| `node web/src/setup.ts --charge-types --force` | charge types added/renamed (rewrites `local/charge_types.json`) |
| `npm ci --omit=dev --prefix web` | after each update (server packages) |
| `web/gate.sh` | developer checks: type check, offline tests against a fake Rent Manager, privacy scan (needs `npm ci --prefix web`) |

## Files
`web/src/stdio.ts` the local MCP server - `web/src/engine/` tools, recipes and the skills extension (`server.ts`) + `skills/` guides served as skills - `concepts.json` 'where is the data' pointers (rent, deposit, vacancy...) + `local/charge_types.json` rent/subsidy charge types (written by setup/doctor, editable) - `web/src/rm.ts` GET-only API client + throttle - `web/src/spec_build.ts` API structure + search index - `recipes/*.json` shortcuts - `web/src/setup.ts`, `web/src/doctor.ts` - `web/src/main.ts` the hosted web server - `web/test/` tests - `web/src/make_issue.ts` issue drafting - `web/src/hygiene.ts` privacy scan + public-tree builder.
Recipe format: `name, description, keywords, heavy, params{name: {type: date|int|number|bool|str|property|tenant, default, description}}, request: {report, parameters} | {query: {resource, filters[], fields, embeds, orderby}} | {bundle: [{recipe, params}]}, post: {where, rename, group_by, sum, sort, top, columns, running}`. Placeholders `{param}`; a filter/parameter whose placeholder is empty is dropped.

## Limits
500 API requests/minute (the server throttles at 7/s). Reports across a large portfolio can take 20-40 s; give a property for speed. Report IDs in recipes are standard Rent Manager IDs; `node web/src/doctor.ts` flags any recipe that does not match your install.
