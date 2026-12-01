#!/usr/bin/env node
// Privacy scan (the publish gate) and the public-tree builder; ported from tests/test_hygiene.py and tools/make_public_tree.py.
//   node web/src/hygiene.ts [--root DIR]                 scan: exit 1 when a public file holds private data
//   node web/src/hygiene.ts --public-tree [--out DIR]    copy exactly the manifest's files into an empty folder, then scan it
// Public files: git-tracked AND in tools/publish_manifest.txt (a git checkout), or every file (a folder without git). The
// deny-lists (.env RM_COMPANY, local/aliases.json, local/blocklist.txt) always come from this working repo and are never printed:
// a finding names the file, the line and the rule, never the private term.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnvValue } from "./local.ts";

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const COMMON = new Set(["between", "court", "place", "plaza", "tower", "towers", "apartments", "apartment", "village", "terrace", "gardens",
  "garden", "park", "house", "street", "avenue", "main", "north", "south", "east", "west", "center", "square"]);
const HOLDER = "full" + "hand";   // license holder name: the one blocklist term allowed in LICENSE
const SKIP_DIRS = new Set([".git", "__pycache__", "local", "out", "spec", ".claude", "dev-notes", "public-tree", "node_modules"]);
const NEVER = new Set(["CLAUDE.local.md", ".env", ".token_cache.json"]);
const SELF = new Set(["tests/test_hygiene.py", "web/src/hygiene.ts"]);   // they hold the money pattern itself

/** Python fnmatch: * and ? cross '/', [seq] and [!seq] classes. */
export function fnmatch(name: string, pat: string): boolean {
  let rx = "";
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === "*") rx += "[\\s\\S]*";
    else if (c === "?") rx += "[\\s\\S]";
    else if (c === "[" && pat.indexOf("]", i + 2) > 0) { const j = pat.indexOf("]", i + 2); let body = pat.slice(i + 1, j); if (body[0] === "!") body = "^" + body.slice(1); rx += `[${body.replaceAll("\\", "\\\\")}]`; i = j; }
    else rx += RegExp.escape(c);
  }
  return new RegExp(`^(?:${rx})$`, "u").test(name);
}
const manifest = (root: string): string[] | null => {
  try { return readFileSync(path.join(root, "tools", "publish_manifest.txt"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")); } catch { return null; }
};
function walk(root: string, skipExt = false): string[] {
  const out: string[] = [];
  const go = (d: string) => { for (const e of readdirSync(path.join(root, d), { withFileTypes: true })) {
    const rel = d ? `${d}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) go(rel); } else if (!(skipExt && /\.(pyc|log)$/.test(e.name))) out.push(rel);
  } };
  go("");
  return out.sort();
}
/** git ls-files when root is a checkout (a linked worktree has a .git FILE); a git failure never falls back to reading the folder. */
export function gitTracked(root: string): string[] | null {
  if (!existsSync(path.join(root, ".git"))) return null;
  try { return execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 26 }).split("\n").filter(Boolean); }
  catch { throw new Error("git ls-files failed in this checkout; run the hygiene check as the checkout owner"); }
}
/** The files that would be public, as text (binary / non-UTF-8 files are skipped, like before). */
export function publicFiles(root: string): Map<string, string> {
  const listed = gitTracked(root), pats = manifest(root);
  const rels = listed === null ? walk(root) : listed.filter((r) => pats === null || pats.some((p) => fnmatch(r, p)));
  const files = new Map<string, string>(), dec = new TextDecoder("utf-8", { fatal: true });
  for (const rel of rels) { try { files.set(rel, dec.decode(readFileSync(path.join(root, rel))).replaceAll("\r\n", "\n")); } catch { /* binary or gone */ } }
  return files;
}

const word = (t: string) => new RegExp(`(?<![A-Za-z0-9])${RegExp.escape(t)}(?![A-Za-z0-9])`, "iu");
const lineOf = (txt: string, i: number) => txt.slice(0, i).split("\n").length;
function envCompany(): string { try { const l = readFileSync(path.join(HERE, ".env"), "utf8").split(/\r?\n/).find((x) => x.trim().startsWith("RM_COMPANY=")); return l ? parseEnvValue(l.split("=").slice(1).join("=")).replace(/^["']+|["']+$/g, "") : ""; } catch { return ""; } }
export function propertyTerms(): string[] {
  let props: Record<string, unknown>[];
  try { props = JSON.parse(readFileSync(path.join(HERE, "local", "aliases.json"), "utf8")).properties; if (!Array.isArray(props)) return []; } catch { return []; }
  const t = new Set<string>();
  for (const p of props) for (const n0 of [p.name, p.short, ...((p.aliases as unknown[]) ?? [])]) { const n = String(n0 ?? "").trim(); if ([...n].length >= 5 && !COMMON.has(n.toLowerCase())) t.add(n); }
  return [...t].sort();
}
export function blocklistTerms(): string[] {
  try { return readFileSync(path.join(HERE, "local", "blocklist.txt"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")); } catch { return []; }
}
// Home-directory paths; placeholders (<name>, %VAR%, $VAR, ~) are fine. Built from pieces so this file does not match itself.
const U = "Users", H = "home";
export const HOME_RX = new RegExp(`(?<![A-Za-z])[A-Za-z]:[\\\\/]+${U}[\\\\/]+(?![<%$\\{])[A-Za-z0-9_.-]+|(?<![A-Za-z0-9~.])/${U}/(?![<%$\\{])[A-Za-z0-9_.-]+|(?<![A-Za-z0-9~.])/${H}/(?![<%$\\{])[A-Za-z0-9_.-]+`);
const MONEY_RX = /\$\s?(?:[0-9]{2,3}(?:,[0-9]{3})+(?:\.[0-9]{2})|[0-9]{5,}\.[0-9]{2}|[0-9]{2,}(?:\.[0-9]+)?[kKM])/;
const HOST_RX = /(?<![%A-Za-z0-9-])[A-Za-z0-9-]+\.api\.rentmanager\.com/;

export type Finding = { file: string; line: number; rule: string };
/** Every rule over the given files; terms are passed in (tests plant their own). */
export function scan(files: Map<string, string>, t: { company?: string; properties?: string[]; blocklist?: string[] } = {}): Finding[] {
  const out: Finding[] = [], first = (rule: string, rx: RegExp, ok?: (m: string) => boolean) => {
    for (const [file, txt] of files) { const m = rx.exec(txt); if (m && !(ok && ok(m[0]))) out.push({ file, line: lineOf(txt, m.index), rule }); }
  };
  if (t.company) first("company code", word(t.company));
  for (const [file, txt] of files) for (const m of txt.matchAll(new RegExp(HOST_RX, "g")))   // every host, not just the first one in a file
    if (!/(example|your-company|company)\.api/i.test(m[0])) { out.push({ file, line: lineOf(txt, m.index), rule: "API host" }); break; }
  (t.properties ?? []).forEach((p, i) => first(`property name #${i + 1}`, word(p)));
  for (const [file, txt] of files) {
    if (SELF.has(file)) continue;
    txt.split("\n").forEach((l, i) => { if (!l.includes("hygiene: synthetic") && MONEY_RX.test(l)) out.push({ file, line: i + 1, rule: "money figure" }); });
  }
  first("home path", HOME_RX);
  (t.blocklist ?? []).forEach((term, i) => { const rx = word(term); for (const [file, txt] of files) {
    if (term.toLowerCase() === HOLDER && file === "LICENSE") continue;
    const m = rx.exec(txt); if (m) out.push({ file, line: lineOf(txt, m.index), rule: `blocklist term #${i + 1}` });
  } });
  return out;
}

/** The checks on the docs and the checkout itself (not private data): problems as text. */
function repoChecks(root: string, listed: string[] | null): string[] {
  const bad: string[] = [], read = (f: string) => { try { return readFileSync(path.join(root, f), "utf8"); } catch { return ""; } };
  if (listed) {
    for (const f of [".env", ".token_cache.json", "CLAUDE.local.md"]) if (listed.includes(f)) bad.push(`${f} is tracked by git`);
    for (const f of listed) if (/^(spec|local|out|\.claude|dev-notes)\//.test(f)) bad.push(`${f} is tracked by git`);
    if (!listed.includes("CLAUDE.md")) bad.push("CLAUDE.md (the setup guide) is not tracked");
  }
  const guide = read("CLAUDE.md");
  if (!guide) bad.push("CLAUDE.md missing");
  for (const n of ["BETA", "UNOFFICIAL", "Never ask for", "git clone", "apisupport@rentmanager.com", "View privileges only", "mcp_calls.jsonl",
    "GitHub issues", "Merge, never overwrite", "WHERE-IT-WORKS"]) if (guide && !guide.toLowerCase().includes(n.toLowerCase())) bad.push(`CLAUDE.md lacks "${n}"`);
  const heads = [...guide.matchAll(/^#+\s+(.+)$/gm)].map((m) => m[1].toLowerCase().replace(/[^a-z0-9 -]/g, "").trim().replaceAll(" ", "-"));
  const anchors = [...read("docs/WHERE-IT-WORKS.md").matchAll(/\]\(\.\.\/CLAUDE\.md#([a-z0-9-]+)\)/g)].map((m) => m[1]);
  if (!anchors.length) bad.push("docs/WHERE-IT-WORKS.md has no link to a CLAUDE.md section");
  for (const a of anchors) if (!heads.includes(a)) bad.push(`docs/WHERE-IT-WORKS.md links CLAUDE.md#${a}, which does not exist`);
  const floors = new Set<string>();   // the Node version floor is the same everywhere it is stated
  for (const m of read("README.md").matchAll(/Node(?:\.js)? (\d+)(?: or newer|\+)/g)) floors.add(m[1]);
  for (const m of read("web/package.json").matchAll(/"node": ">=(\d+)"/g)) floors.add(m[1]);
  for (const f of ["web/src/setup.ts", "web/src/doctor.ts"]) for (const m of read(f).matchAll(/split\("\."\)\[0\]\) [<>]=? (\d+)/g)) floors.add(m[1]);
  if (floors.size !== 1) bad.push(`the Node version floor differs: ${[...floors].join(", ") || "not stated"}`);
  return bad;
}

/** The whole check on one folder: [problems, rules skipped]. */
export function hygiene(root: string): [string[], string[]] {
  const listed = gitTracked(root), files = publicFiles(root), skipped: string[] = [];
  const company = envCompany(), properties = propertyTerms(), blocklist = blocklistTerms();
  if (!company) skipped.push("company code (no RM_COMPANY in .env)");
  if (!properties.length) skipped.push("property names (no local/aliases.json)");
  if (!blocklist.length) skipped.push("blocklist (no local/blocklist.txt)");
  const found = files.size ? scan(files, { company, properties, blocklist }).map((f) => `${f.file}:${f.line}: ${f.rule}`) : [];
  return [[...found, ...repoChecks(root, listed)], skipped];
}

/** Copies exactly the manifest's files into an EMPTY folder; secrets are never copied even when listed. */
export function buildPublicTree(out: string, root = HERE): { files: string[]; unmatched: string[] } {
  if (existsSync(out) && readdirSync(out).length) throw new Error(`output folder is not empty: ${out}`);
  mkdirSync(out, { recursive: true });
  const all = walk(root, true), files: string[] = [], unmatched: string[] = [];
  for (const p of manifest(root) ?? []) {
    const m = all.filter((f) => fnmatch(f, p) && !NEVER.has(path.basename(f)));
    if (!m.length) unmatched.push(p);
    for (const f of m) if (!files.includes(f)) files.push(f);
  }
  for (const rel of files.sort()) { mkdirSync(path.dirname(path.join(out, rel)), { recursive: true }); copyFileSync(path.join(root, rel), path.join(out, rel)); }
  return { files, unmatched };
}

if (import.meta.main) {
  const argv = process.argv, at = (k: string) => { const i = argv.indexOf(k); return i > 0 ? path.resolve(argv[i + 1]) : undefined; };
  let root = at("--root") ?? HERE, fail = false;
  if (argv.includes("--public-tree")) {
    const out = at("--out") ?? path.join(mkdtempSync(path.join(tmpdir(), "rm-public-tree-")), "tree"), r = buildPublicTree(out);
    console.log(`Public tree: ${out}\n${r.files.length} files copied:\n${r.files.map((f) => `  ${f}`).join("\n")}`);
    if (r.unmatched.length) { console.log(`MANIFEST ENTRIES THAT MATCHED NOTHING: ${r.unmatched.join(", ")}`); fail = true; }
    root = out;
    console.log("\nHygiene scan on the public tree:");
  }
  const [bad, skipped] = hygiene(root);
  for (const b of bad) console.log(`[FAIL] ${b}`);
  console.log(bad.length ? `FAILED (${bad.length} problem(s))` : `OK${skipped.length ? ` (skipped: ${skipped.join("; ")})` : ""}`);
  if (argv.includes("--public-tree")) console.log("\nNothing was committed, pushed or registered. Publishing needs the owner's go-ahead.");
  process.exitCode = bad.length || fail ? 1 : 0;
}
