#!/usr/bin/env node
// Prints a DRAFT GitHub issue body (scrubbed). It never files and never sends anything. Ported from tools/make_issue.py.
//   node web/src/make_issue.ts [--last N] [--no-doctor] [--kind bug|feature] [--note "what happened"]
// Reads the last N calls (default 8) from local/mcp_calls.jsonl and the doctor's check lines, then scrubs emails, phone numbers,
// digit runs of 3+, dollar amounts, quoted strings, home paths, capitalised name pairs, the values of RM_USERNAME / RM_COMPANY,
// property names from local/aliases.json and every term in local/blocklist.txt. Tool argument VALUES become placeholders.
// ALWAYS read the draft yourself before it is filed anywhere.
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { doctor } from "./doctor.ts";
import { loadEnv, rootFromArgs } from "./local.ts";
import { dumps, parseJson, pyStr, truthy, type Cell, type Dict } from "./engine/py.ts";

const KEEP_ARGS = new Set(["name", "resource", "report", "fields", "group_by", "sum", "orderby", "sort", "summary", "kind", "top",
  "columns", "most_recent_first", "first_per", "allow_fanout", "max_records", "embeds"]);
const SAFE_PHRASES = ["Rent Manager", "Rent Roll", "Claude Desktop", "Claude Code"];
const W = "[\\p{L}\\p{N}_]";   // Python's \w (Unicode)
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const PHONE = new RegExp(`(?<!${W.slice(0, -1)}.])\\+?\\p{Nd}?[\\s.-]?\\(?\\p{Nd}{3}\\)?[\\s.-]\\p{Nd}{3}[\\s.-]\\p{Nd}{4}(?!\\p{Nd})`, "gu");
const MONEY = /[-($]*\$\s?\p{Nd}[\p{Nd},]*(?:\.\p{Nd}+)?[kKM]?\)?/gu;
const DIGITS = /\p{Nd}{3,}/gu;
const HOME = /(?:[A-Za-z]:[\\/]+Users[\\/]+|\/Users\/|\/home\/)[^\s"'`<>|]*/gu;
const HOST = /[A-Za-z0-9-]+\.(api|rmx)\.rentmanager\.com/giu;
const QUOTED = /"[^"\n]{2,}"|'[^'\n]{2,}'/gu;
const NAMEPAIR = new RegExp(`(?<!${W})[A-Z][a-z]{1,}(?:[ ]+[A-Z][a-z]{1,}){1,3}(?!${W})`, "gu");

/** Strings that must never appear in a draft: .env values, local/blocklist.txt, local/aliases.json names (longest first). */
export function collectTerms(root: string): string[] {
  const t = new Set<string>(), env = loadEnv(root);
  for (const k of ["RM_USERNAME", "RM_COMPANY"]) if ((env[k] ?? "").length >= 2) t.add(env[k]!);
  try { for (const l of readFileSync(path.join(root, "local", "blocklist.txt"), "utf8").split("\n")) { const x = l.trim(); if (x && !x.startsWith("#")) t.add(x); } } catch { /* none */ }
  try {
    for (const p of JSON.parse(readFileSync(path.join(root, "local", "aliases.json"), "utf8")).properties ?? [])
      for (const n of [p.name, p.short, ...(p.aliases ?? [])]) if (n && [...String(n).trim()].length >= 3) t.add(String(n).trim());
  } catch { /* none */ }
  return [...t].sort((a, b) => [...b].length - [...a].length);
}

export function scrubText(s0: unknown, terms: string[] = []): string {
  let s = s0 === null || s0 === undefined ? "" : typeof s0 === "string" ? s0 : pyStr(s0 as Cell);
  for (const t of terms) s = s.replace(new RegExp(`(?<![A-Za-z0-9])${RegExp.escape(t)}(?![A-Za-z0-9])`, "giu"), "<redacted>");
  s = s.replace(EMAIL, "<email>").replace(HOME, "<path>").replace(HOST, "<company>.$1.rentmanager.com").replace(QUOTED, "<str>")
    .replace(PHONE, "<phone>").replace(MONEY, "<amount>").replace(DIGITS, "<n>");
  SAFE_PHRASES.forEach((ph, i) => { s = s.replaceAll(ph, `\0${i}\0`); });
  s = s.replace(NAMEPAIR, (m) => (m.startsWith("ERROR") ? m : "<name>"));
  SAFE_PHRASES.forEach((ph, i) => { s = s.replaceAll(`\0${i}\0`, ph); });
  return s;
}
const typeName = (v: Cell) => (v === null ? "NoneType" : typeof v === "string" ? "str" : typeof v === "bigint" ? "int" : typeof v === "number" ? "float"
  : typeof v === "boolean" ? "bool" : Array.isArray(v) ? "list" : "dict");
function scrubFilters(f: Cell, terms: string[]): string {
  return pyStr(f).split(";").map((c) => { const p = c.split(","); return p.length >= 3 ? `${scrubText(p[0], terms)},${scrubText(p[1], terms)},<v>` : scrubText(c, terms); }).join(";");
}
function scrubValue(k: string, v: Cell, terms: string[]): Cell {
  if (["filters", "filter", "parameters"].includes(k)) return scrubFilters(v, terms);
  if (k === "params" && v instanceof Map) return new Map([...v].map(([pk, pv]) => [pk, `<${typeName(pv)}>`]));
  if (KEEP_ARGS.has(k) && ["str", "int", "float", "bool"].includes(typeName(v))) return typeof v === "string" ? scrubText(v, terms) : v;
  return `<${typeName(v)}>`;
}
export function scrubCall(rec: Dict, terms: string[] = []): Dict {
  const args = rec.get("args") instanceof Map ? (rec.get("args") as Dict) : new Map<string, Cell>();
  const out = new Map<string, Cell>([["tool", scrubText(rec.get("tool") ?? "?", terms)], ["secs", rec.get("secs") ?? null], ["isError", rec.get("isError") ?? null],
    ["args", new Map([...args].map(([k, v]) => [k, scrubValue(k, v, terms)]))]]);
  if (truthy(rec.get("notRun"))) out.set("notRun", true);
  const e = rec.get("error");
  if (truthy(e)) out.set("error", scrubText([...pyStr(e)].slice(0, 300).join(""), terms));
  return out;
}
function lastCalls(n: number, file: string): Dict[] {
  let text: string;
  try { text = readFileSync(file, "utf8"); } catch { return []; }
  const rows: Dict[] = [];
  for (const l of text.split("\n")) { if (!l.trim()) continue; try { const r = parseJson(l); if (r instanceof Map) rows.push(r); } catch { /* skip */ } }
  return n > 0 ? rows.slice(-n) : rows;
}

export async function buildDraft(o: { root: string; n?: number; withDoctor?: boolean; kind?: string; note?: string; log?: string; terms?: string[] }): Promise<string> {
  const n = o.n ?? 8, terms = o.terms ?? collectTerms(o.root), log = o.log ?? path.join(o.root, "local", "mcp_calls.jsonl");
  const calls = lastCalls(n, log).map((c) => scrubCall(c, terms));
  const body = ["<!-- DRAFT. Review every line. Remove anything that identifies a person, tenant, property or company. -->",
    "Beta, unofficial (not affiliated with Rent Manager).", "", `## ${o.kind === "feature" ? "What I want" : "What went wrong"}`,
    scrubText(o.note ?? "", terms) || "(describe in general terms)", "", "## Environment", `- Node ${process.versions.node} on ${process.platform}`, ""];
  if (o.withDoctor !== false) {
    const lines: string[] = [];
    try { await doctor(o.root, (s) => { if (/^\[(OK |WARN|FAIL)\]/.test(s)) lines.push(scrubText(s, terms)); }); } catch (e) { lines.push(`(doctor could not run: ${scrubText((e as Error).name, terms)})`); }
    body.push("## doctor summary (scrubbed)", "```", lines.join("\n") || "(no doctor output)", "```", "");
  }
  body.push(`## Last ${n} tool calls (scrubbed: argument values removed)`, "```", ...(calls.length ? calls.map((c) => dumps(c)) : ["(no call log found)"]), "```");
  return body.join("\n");
}

if (import.meta.main) {
  const { values: a } = parseArgs({ options: { last: { type: "string" }, kind: { type: "string" }, note: { type: "string" }, "no-doctor": { type: "boolean" }, root: { type: "string" } } });
  console.log(await buildDraft({ root: rootFromArgs(), n: Number(a.last ?? 8), withDoctor: !a["no-doctor"], kind: a.kind ?? "bug", note: a.note ?? "" }));
}
