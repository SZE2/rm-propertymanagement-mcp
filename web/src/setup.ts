#!/usr/bin/env node
// Guided setup for the local read-only server (ported from setup.py). Credentials go to .env (owner-only) and are never printed.
// Use a READ-ONLY Rent Manager user with API access. `node web/src/setup.ts --help` lists every option and starts nothing.
import { chmodSync, copyFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { CMD, loadEnv, localClient, localCtx, rootFromArgs } from "./local.ts";
import { LoginRejected, RmError } from "./rm.ts";
import { buildIndex, PULL_ALLOW, pullSpec } from "./spec_build.ts";
import { writeAliasesStub } from "./engine/props.ts";
import { writeChargeTypes } from "./engine/charges.ts";
import { CERT_HINT, doctor, isCert, why } from "./doctor.ts";

const KEYS = ["RM_COMPANY", "RM_USERNAME", "RM_PASSWORD", "RM_LOCATION"] as const;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const fail = (msg: string): never => { console.error(msg); process.exit(1); };

/** Inverse of parseEnvValue: quoted only when needed (quotes or spaces at the ends, #, $, backslash; newlines become spaces). */
export function quoteEnvValue(v0: string): string {
  const v = String(v0).replace(/[\r\n]/g, " ");
  if (v && !(v !== v.trim() || `"'`.includes(v[0]) || `"'`.includes(v[v.length - 1]) || /[#$\\]/.test(v))) return v;
  return `"${v.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}
/** Writes the four RM_ lines (owner-only, atomically); every other line of an existing .env (RM_MASK_PII, RM_OUT...) is kept. */
export function writeEnv(file: string, v: Record<string, string>) {
  const keep = existsSync(file) ? readFileSync(file, "utf8").split(/\r?\n/).filter((l) => l.trim() && !l.startsWith("# Rent Manager read-only API user") &&
    !KEYS.some((k) => l.trim().split("=")[0].trim() === k)) : [];
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, ["# Rent Manager read-only API user. Never commit or paste these.", ...KEYS.map((k) => `${k}=${quoteEnvValue(v[k] ?? "")}`), ...keep, ""].join("\n"), { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* not POSIX */ }
    renameSync(tmp, file);
  } finally { if (existsSync(tmp)) rmSync(tmp, { force: true }); }
}

async function ask(q: string, def = ""): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try { return (await rl.question(`${q}${def ? ` [${def}]` : ""}: `)).trim() || def; } finally { rl.close(); }
}
/** A typed answer that is never shown (raw mode, no echo); the terminal is restored on Enter, Ctrl-C and errors. */
export function askHidden(q: string, input = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<string> {
  output.write(q);
  return new Promise((resolve, reject) => {
    let v = "";
    const done = (err?: Error) => { input.off("data", on); try { input.setRawMode(false); } catch { /* closed */ } input.pause(); output.write("\n"); if (err) reject(err); else resolve(v); };
    const on = (b: Buffer | string) => {
      for (const ch of String(b)) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") return done();
        if (ch === "\u0003") return done(new Error("cancelled"));
        if (ch === "\u007f" || ch === "\b") v = v.slice(0, -1);
        else if (ch >= " ") v += ch;
      }
    };
    try { input.setRawMode(true); } catch (e) { output.write("\n"); return reject(e as Error); }
    input.setEncoding("utf8"); input.on("data", on); input.resume();
  });
}

async function writeCreds(root: string) {
  const old = loadEnv(root, {});
  console.log("\nStep 1/5  Rent Manager credentials (stored only in .env in this folder).");
  console.log("  Use a separate Rent Manager user with View privileges only, never an admin or your own login.");
  console.log("  Company code = the first part of https://<company>.api.rentmanager.com");
  const company = await ask("  Company code", old.RM_COMPANY ?? ""), user = await ask("  API username", old.RM_USERNAME ?? "");
  let pw: string;
  try { pw = (await askHidden(`  API password (hidden${old.RM_PASSWORD ? ", Enter = keep current" : ""}): `)) || (old.RM_PASSWORD ?? ""); }
  catch (e) { return fail((e as Error).message === "cancelled" ? "Cancelled. Nothing was saved." : `The hidden prompt does not work here (${(e as Error).message}). Copy .env.example to .env, fill it in yourself, then run: ${CMD.setup} --non-interactive`); }
  const loc = await ask("  LocationID (Enter = user's default location)", old.RM_LOCATION ?? "");
  if (!(company && user && pw)) fail("Company code, username and password are required.");
  writeEnv(path.join(root, ".env"), { RM_COMPANY: company, RM_USERNAME: user, RM_PASSWORD: pw, RM_LOCATION: loc });
  const tok = path.join(root, ".token_cache.json");
  if (existsSync(tok)) writeFileSync(tok, "{}");   // the cached token belonged to the old user
  console.log("  saved .env");
}

async function authTest(root: string) {
  console.log("\nStep 2/5  Testing login ...");
  const env = loadEnv(root), { rm, session } = localClient(root, env, /^\/Current\/Locations$/);   // works before (or with half of) the API structure
  let r;
  try { r = await rm.get("/Current/Locations", await session.token(true), { text: true }); }
  catch (e) {
    const w = why(e);
    if (isCert(w)) fail(`  Login could not connect: ${w}\n ${CERT_HINT}`);
    if (!(e instanceof RmError) || e instanceof LoginRejected) fail(`  Login could not connect: ${w}`);
    fail(`  Login failed: ${w}\n  Check .env (company code, username, password) and that the user has API Access enabled.\n  Then re-run: ${CMD.setup}`);
  }
  if (r!.status !== 200) fail(`  Login worked but /Current/Locations returned HTTP ${r!.status}.`);
  let d: { Name?: string; LocationID?: number }[] = [];
  try { d = JSON.parse(r!.body as string) ?? []; } catch { /* none listed */ }
  console.log("  Login OK. (The next line has your business/location names. It is for you: do not paste it into bug reports.)");
  console.log(`  Locations this user can access: ${d.map((l) => `${l.Name} (ID ${l.LocationID})`).join(", ")}`);
  if (d.length > 1 && !env.RM_LOCATION) console.log("  NOTE: several locations. Set RM_LOCATION in .env to pick one (default: the user's default location).");
}

function desktopConfigCandidates(): string[] {
  const c: string[] = [], name = "claude_desktop_config.json", e = process.env;
  if (process.platform === "win32") {
    if (e.LOCALAPPDATA) { const pk = path.join(e.LOCALAPPDATA, "Packages"); try { for (const d of readdirSync(pk).filter((d) => d.startsWith("Claude_")).sort()) c.push(path.join(pk, d, "LocalCache", "Roaming", "Claude", name)); } catch { /* no Store app */ } }
    if (e.APPDATA) c.push(path.join(e.APPDATA, "Claude", name));
  } else if (process.platform === "darwin") c.push(path.join(homedir(), "Library", "Application Support", "Claude", name));
  else c.push(path.join(e.XDG_CONFIG_HOME || path.join(homedir(), ".config"), "Claude", name));
  return c.sort((a, b) => Number(!existsSync(a)) - Number(!existsSync(b)));
}

/** What a client starts: this Node and the stdio entry by absolute path (apps started from the desktop do not have your PATH). */
function serverEntry(root: string) {
  const args = [path.join(HERE, "stdio.ts")];
  if (root !== rootFromArgs([])) args.push("--root", root);
  return { command: process.execPath, args };
}
const shellArg = (v: string) => (process.platform === "win32" ? `'${v.replaceAll("'", "''")}'` : /^[\w@%+=:,./-]+$/.test(v) ? v : `'${v.replaceAll("'", "'\"'\"'")}'`);

function printChatgptConfig(root: string) {
  const e = { ...serverEntry(root), cwd: root, startup_timeout_sec: 20, tool_timeout_sec: 180 }, j = (v: unknown) => JSON.stringify(v);
  console.log(`\nChatGPT desktop / Codex: local MCP registration (nothing was registered automatically).
  In ChatGPT desktop: Settings > MCP servers > Add server. Choose STDIO.
  Name: rentmanager
  Command: ${e.command}
  Arguments: ${j(e.args)}
  Working directory: ${e.cwd}
  Startup timeout: 20 seconds; tool timeout: 180 seconds (large reports can take longer than the default).
  Keep your Rent Manager password in .env; do not put credentials into app settings or chat.

  Alternative with the Codex CLI (PowerShell on Windows; a shell on macOS/Linux):
    codex mcp add rentmanager -- ${[e.command, ...e.args].map(shellArg).join(" ")}
  The CLI shares its MCP configuration with the desktop app. It uses the default tool timeout;
  for longer reports, set tool_timeout_sec = 180 in the rentmanager table as shown below.

  TOML alternative (~/.codex/config.toml, or .codex/config.toml in a trusted project):
  Back up an existing file first. Merge this table; keep other settings and servers.
  If [mcp_servers.rentmanager] already exists (an older one runs python ... server.py), replace it.
[mcp_servers.rentmanager]
${Object.entries(e).map(([k, v]) => `${k} = ${j(v)}`).join("\n")}

  Save, restart the MCP connection in the app, and start a new local chat/task.
  Check /mcp, then ask: 'Using rentmanager, find a recipe for vacant units. Do not run it yet.'
  This local connection does not enable ChatGPT web, mobile, or cloud execution.
  Full setup and verification: docs/CHATGPT.md`);
}

function printHermesConfig(root: string) {
  const e = serverEntry(root), j = (v: unknown) => JSON.stringify(v);   // JSON strings are valid YAML double-quoted scalars
  console.log(`\nHermes Agent: local MCP registration (nothing was registered automatically).
  Option 1, CLI (add -p <profile> before 'mcp' to target a non-default profile):
    hermes mcp add rentmanager --command ${shellArg(e.command)} --connect-timeout 60 --args ${e.args.map(shellArg).join(" ")}
  Option 2, config.yaml (back it up; merge under mcp_servers; keep other servers; an older entry runs python ... server.py: replace it):
mcp_servers:
  rentmanager:
    command: ${j(e.command)}
    args: [${e.args.map(j).join(", ")}]
    timeout: 180
    connect_timeout: 60
    sampling:
      enabled: false

  Then restart Hermes (or the gateway) and run:  hermes mcp test rentmanager
  Tools appear as mcp_rentmanager_<tool> (e.g. mcp_rentmanager_find_recipe).
  Keep your Rent Manager password in .env; do not put credentials into Hermes config or chat.
  Full setup and verification: docs/HERMES.md`);
}

function printConfig(root: string) {
  const e = serverEntry(root);
  console.log("\nRegister the MCP server (choose your client; nothing was registered automatically):");
  console.log(`\n  A) Claude Code (run in a terminal):\n    claude mcp add rentmanager -- ${[e.command, ...e.args].map((a) => `"${a}"`).join(" ")}`);
  console.log(`\n  B) Claude Desktop chat and Cowork, the easy way. Run this yourself in your own terminal:\n    ${CMD.setup} --merge-desktop-config`);
  console.log("     (it finds the config file, asks y/n, backs it up, adds or updates only the rentmanager entry, refuses on invalid JSON)");
  console.log("\n  C) Claude Desktop by hand: open claude_desktop_config.json (Claude Desktop > Settings > Developer > Edit Config).");
  console.log("     Config file candidates on this computer (use the first one that exists):");
  for (const c of desktopConfigCandidates()) console.log(`       ${c}${existsSync(c) ? "" : "   (not found)"}`);
  console.log('     Add this "rentmanager" entry INSIDE the existing "mcpServers": { ... } object as one more item (replace an older one that runs python ... server.py).');
  console.log('     Keep your other servers, separate items with commas, and create "mcpServers": { } at the top level if it is missing:');
  console.log(`       "rentmanager": ${JSON.stringify(e, null, 2).replaceAll("\n", "\n       ")}`);
  console.log('     Result shape: { "mcpServers": { "existing-server": {...}, "rentmanager": {...} } }');
  console.log("     Then fully quit Claude Desktop (Windows: also the tray icon; macOS: Cmd+Q) and reopen it.");
  console.log("\n  Then ask Claude e.g.: 'Using rentmanager, which units are vacant at <property>?'");
  printChatgptConfig(root);
  printHermesConfig(root);
}

/** Adds or updates ONLY the rentmanager entry in claude_desktop_config.json: backs up first, keeps every other server, refuses
 *  on invalid JSON, and needs an explicit y from the person running it. 0 = done or nothing to do. */
export async function mergeDesktopConfig(root: string, file?: string, confirm: (q: string) => Promise<string> = (q) => ask(q)): Promise<number> {
  if (!file) {
    const ex = desktopConfigCandidates().filter((c) => existsSync(c));
    if (!ex.length) {
      console.log(`No claude_desktop_config.json found. Candidates:\n  ${desktopConfigCandidates().join("\n  ")}`);
      console.log("Open Claude Desktop > Settings > Developer > Edit Config once (it creates the file), then re-run, or use --config-path FILE.");
      return 1;
    }
    file = ex[0];
    if (ex.length > 1) console.log(`Several config files exist; using the first: ${file}`);
  }
  let cfg: Record<string, unknown>;
  try {
    const raw = readFileSync(file, "utf8");
    cfg = raw.trim() ? JSON.parse(raw) : {};
    if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new Error("top level is not a JSON object");
    const s = cfg.mcpServers ?? {};
    if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error("mcpServers is not a JSON object");
  } catch (e) {
    console.log(`Refusing: ${file} is not usable (${(e as Error).message}). Nothing was changed. Fix the file or add the entry by hand (${CMD.setup} --print-config).`);
    return 1;
  }
  const servers = (cfg.mcpServers ?? {}) as Record<string, unknown>, entry = serverEntry(root), cur = servers.rentmanager;
  if (isDeepStrictEqual(cur, entry)) { console.log(`rentmanager is already registered in ${file} with these paths. Nothing to do.`); return 0; }
  console.log(`Config file: ${file}`);
  console.log(`It already has ${Object.keys(servers).filter((k) => k !== "rentmanager").length} other server(s); they are kept as they are.`);
  console.log(`Will ${cur ? "REPLACE" : "ADD"} the rentmanager entry:\n${JSON.stringify({ rentmanager: entry }, null, 2)}`);
  if ((await confirm("Back up the file and write this change? [y/N] ")).trim().toLowerCase() !== "y") { console.log("Cancelled. Nothing was changed."); return 1; }
  let bak = `${file}.bak`;
  if (existsSync(bak)) { const d = new Date(), p = (n: number) => String(n).padStart(2, "0"); bak = `${file}.${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.bak`; }
  copyFileSync(file, bak);
  cfg.mcpServers = { ...servers, rentmanager: entry };
  writeFileSync(`${file}.tmp`, JSON.stringify(cfg, null, 2));
  renameSync(`${file}.tmp`, file);
  console.log(`Done. Backup: ${bak}\nNow fully quit Claude Desktop (Windows: also the tray icon; macOS: Cmd+Q) and reopen it.`);
  return 0;
}

const HELP = `Usage: ${CMD.setup} [options]
Guided setup for the read-only Rent Manager MCP server. With no options it runs the full setup: credentials -> login test ->
API structure download (about 10 min the first time; resumable, re-run to continue) -> search index -> local/aliases.json ->
local/charge_types.json -> doctor -> registration help. Credentials go only to .env and are never printed.
  --non-interactive        never prompt; read RM_COMPANY, RM_USERNAME, RM_PASSWORD, RM_LOCATION from .env (or the environment).
                           Chosen automatically without a terminal (e.g. when an AI agent runs setup): then .env must exist
  --skip-creds             keep the existing .env instead of asking again
  --refresh                download the whole API structure again (after a Rent Manager update)
  --aliases                only refresh local/aliases.json from live /Properties (keeps your nicknames)
  --index                  only rebuild spec/index.json (+ live access check)
  --charge-types [--force] only write local/charge_types.json (rent/subsidy charge types); kept if it exists unless --force
  --print-config           only print registration help for Claude, ChatGPT desktop / Codex and Hermes; edits nothing
  --print-chatgpt-config   only print the ChatGPT desktop / Codex settings; edits nothing, needs no credentials
  --print-hermes-config    only print the Hermes Agent settings; edits nothing, needs no credentials
  --merge-desktop-config   add or update the rentmanager entry in claude_desktop_config.json (run it yourself in a terminal;
                           asks y/n, backs up, keeps other servers). --config-path FILE uses that file
  --root FOLDER            the project folder (default: the one this code is in)`;

async function main() {
  const options: Record<string, { type: "boolean" | "string" }> = { "config-path": { type: "string" }, root: { type: "string" } };
  for (const k of ["help", "non-interactive", "skip-creds", "refresh", "aliases", "index", "charge-types", "force", "print-config", "print-chatgpt-config",
    "print-hermes-config", "merge-desktop-config"]) options[k] = { type: "boolean" };
  const a = parseArgs({ options }).values as Record<string, string | boolean | undefined>;
  const root = rootFromArgs(), env0 = () => loadEnv(root);
  if (a.help) return console.log(HELP);
  if (a["print-chatgpt-config"]) return printChatgptConfig(root);
  if (a["print-hermes-config"]) return printHermesConfig(root);
  if (a["print-config"]) return printConfig(root);
  if (a["merge-desktop-config"]) {
    if (!process.stdin.isTTY && !a["config-path"]) fail("Run this yourself in your own terminal (it asks you to confirm with y).");
    process.exitCode = await mergeDesktopConfig(root, a["config-path"] as string | undefined); return;
  }
  const specDir = path.join(root, "spec");
  if (a.aliases) return console.log(`aliases: ${await writeAliasesStub(localCtx(root))} properties -> local/aliases.json`);
  if (a["charge-types"]) { const n = await writeChargeTypes(localCtx(root), !!a.force); return console.log(n < 0 ? "charge types: kept existing local/charge_types.json (add --force to regenerate)" : `charge types: ${n} -> local/charge_types.json`); }
  if (a.index) return buildIndex(specDir, localClient(root).get);
  console.log(`Rent Manager read-only MCP server setup (Node ${process.versions.node})`);
  if (Number(process.versions.node.split(".")[0]) < 26) fail("Node 26 or newer is required.");
  const noni = !!a["non-interactive"] || !process.stdin.isTTY;
  if (noni && !a["non-interactive"]) console.log("No terminal (TTY) detected: using non-interactive mode. It needs .env (copy .env.example to .env and fill it in yourself).");
  if (noni) {
    const fromFile = loadEnv(root, {}), e = env0();
    if (!(e.RM_COMPANY && e.RM_USERNAME && e.RM_PASSWORD))
      fail("No usable credentials. Copy .env.example to .env and fill it in yourself (never paste the password into chat), or set RM_COMPANY, RM_USERNAME and RM_PASSWORD in the environment, then re-run.");
    if (KEYS.some((k) => (fromFile[k] ?? "") !== (e[k] ?? ""))) {   // the environment supplied (part of) the values: saved so the server finds them
      writeEnv(path.join(root, ".env"), Object.fromEntries(KEYS.map((k) => [k, e[k] ?? ""])));
      console.log("Wrote .env from the environment (owner-only permissions where supported).");
    } else try { chmodSync(path.join(root, ".env"), 0o600); } catch { /* not POSIX */ }
  } else if (!a["skip-creds"] || !existsSync(path.join(root, ".env"))) await writeCreds(root);
  await authTest(root);
  console.log("\nStep 3/5  Downloading the API structure into spec/ (not business data; ~10 min first time; files already there are skipped, so a re-run resumes) ...");
  const again = `Re-run: ${CMD.setup} (finished parts are kept; the download resumes where it stopped).`;
  try { await pullSpec(specDir, localClient(root, env0(), PULL_ALLOW).get, { refresh: !!a.refresh }, (...m) => console.log(" ", ...m)); }
  catch (e) { fail(`  step failed: ${why(e)}. ${again}`); }
  console.log("\nStep 4/5  Building the search index + checking which resources this user can read ...");
  try { await buildIndex(specDir, localClient(root, env0()).get, (...m) => console.log(" ", ...m)); } catch (e) { fail(`  step failed: ${why(e)}. ${again}`); }
  console.log("\nStep 5/5  Writing local/aliases.json (property list; add your own nicknames there) ...");
  const ctx = localCtx(root, env0());
  console.log(`  ${await writeAliasesStub(ctx)} properties`);
  try {   // charge-type families (rent / subsidy) for rent summaries; user-editable, kept if it exists
    const n = await writeChargeTypes(ctx);
    console.log(`  charge types: ${n < 0 ? "kept existing local/charge_types.json" : `${n} rent/subsidy types -> local/charge_types.json (edit if your names differ)`}`);
  } catch (e) { console.log(`  charge types skipped (${(e as Error).message}); rerun: ${CMD.setup} --charge-types`); }
  console.log("\nChecking everything with doctor ...");
  await doctor(root);
  printConfig(root);
}

if (import.meta.main) await main();
