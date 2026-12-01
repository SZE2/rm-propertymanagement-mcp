// Rent Manager's API structure (spec/: index, models, enums) and concepts.json: loaded once per folder and shared by every
// user (read-only data, the same for everyone). Ported from server.py idx/concepts/concept_hits/suggestion_hits/model_notes.
import { readFileSync } from "node:fs";
import path from "node:path";
import { CMD } from "./context.ts";
import { ToolError } from "./errors.ts";

export type Sub = { model?: string; by_id?: boolean; all?: boolean; multi?: boolean; params?: string[] };
export type Res = { model?: string; list?: boolean; status?: number | null; subs?: Record<string, Sub> };
export type Index = { built?: unknown; resources: Record<string, Res>; by_model: Record<string, string[]>; docs: Record<string, Record<string, number>>;
  reports: Report[]; enums?: string[] };
export type ReportParam = { key: string; default?: string; enum?: string; exclude?: string[]; hidden?: boolean; ids_of?: string; label?: string; multi?: boolean; required?: boolean; type?: string; values?: string[] };
export type Report = { id: string; name: string; terms: string[]; category?: string; params?: ReportParam[] };
export type Model = { model: string; fields: Record<string, string>; filters: string[]; embeds: string[] };
export type Concept = { id: string; pointer?: string; text?: string; short?: string; words?: string[]; recipes?: string[]; on_models?: string[]; resources?: string[] };
export type Concepts = { concepts?: Concept[]; report_suggestions?: Concept[]; filter_quirks?: Record<string, string>;
  bad_filters?: Record<string, string[]>; bad_filter_notes?: Record<string, string>; field_aliases?: Record<string, string> };

/** JSON file, tolerating a byte-order mark (some API structure files have one). */
export const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, ""));

type Loaded = { idx?: Index; concepts?: Concepts; models: Map<string, Model | null> };
const loaded = new Map<string, Loaded>();
const at = (specDir: string) => { let l = loaded.get(specDir); if (!l) loaded.set(specDir, (l = { models: new Map() })); return l; };

export function index(specDir: string): Index {
  const l = at(specDir);
  if (!l.idx) {
    try { l.idx = readJson(path.join(specDir, "index.json")); }
    catch { throw new ToolError(`spec/index.json missing. Run: ${CMD.setup} (in the project folder)`); }
  }
  return l.idx!;
}

/** concepts.json next to spec/ ({} when missing or broken, as before). */
export function concepts(specDir: string): Concepts {
  const l = at(specDir);
  if (!l.concepts) { try { l.concepts = readJson(path.join(specDir, "..", "concepts.json")) ?? {}; } catch { l.concepts = {}; } }
  return l.concepts!;
}

export function modelInfo(specDir: string, model: string): Model | null {
  const m = model.endsWith("Model") ? model : `${model}Model`, l = at(specDir);
  if (!/^[A-Za-z0-9_]{1,120}$/.test(m)) return null;
  if (!l.models.has(m)) {
    let d: { fields?: Record<string, string>; filters?: string[]; embeds?: { Name: string }[] } | null = null;
    try { d = readJson(path.join(specDir, "models", `${m}.json`)); } catch { d = null; }
    l.models.set(m, d ? { model: m.slice(0, -5), fields: d.fields ?? {}, filters: d.filters ?? [], embeds: (d.embeds ?? []).map((e) => e.Name) } : null);
  }
  return l.models.get(m)!;
}

const qwords = (s: unknown) => " " + String(s).toLowerCase().replace(/[^a-z0-9&]+/g, " ").trim() + " ";
const wordCount = (s: string) => s.split(/\s+/).filter(Boolean).length;
function hits(list: Concept[] | undefined, query: unknown, limit: number): Concept[] {
  const q = qwords(query), found: [number, Concept][] = [];
  for (const c of list ?? []) {
    const n = Math.max(0, ...(c.words ?? []).filter((w) => q.includes(qwords(w))).map(wordCount));
    if (n) found.push([n, c]);
  }
  return found.sort((a, b) => b[0] - a[0]).slice(0, limit).map(([, c]) => c);   // longest trigger phrase first; stable
}

/** "Where is the data" pointers whose trigger words appear in the query. */
export const conceptLines = (specDir: string, query: unknown) => hits(concepts(specDir).concepts, query, 3)
  .map((c) => `Where is the data (${c.id}): ${c.pointer}${c.recipes?.length ? " Recipes: " + c.recipes.join(", ") : ""}`);
/** Built-in report suggestions whose trigger words appear in the query. */
export const suggestionLines = (specDir: string, query: unknown) => hits(concepts(specDir).report_suggestions, query, 2)
  .map((c) => `Built-in report suggestion (${c.id}): ${c.text}`);

/** The report suggestion for an API path or resource name ('/Tenants/5/Transactions', 'Charges'). */
export function suggestionForPath(specDir: string, p: string): Concept | null {
  const segs = new Set(String(p).split(/[/?]/).filter((x) => x && !/^\d+$/.test(x)).map((x) => x.toLowerCase()));
  return (concepts(specDir).report_suggestions ?? []).find((c) => (c.resources ?? []).some((r) => segs.has(r.toLowerCase()))) ?? null;
}
export const reportHint = (specDir: string, p: string) => suggestionForPath(specDir, p)?.short ?? "";

/** Pointers and filter quirks for describe_model (names: resource or model names, any case). */
export function modelNotes(specDir: string, names: unknown[]): string[] {
  const low = new Set(names.filter(Boolean).map((n) => String(n).toLowerCase())), c = concepts(specDir), out: string[] = [];
  for (const cc of c.concepts ?? []) if ((cc.on_models ?? []).some((m) => low.has(m.toLowerCase()))) out.push(`Pointer (${cc.id}): ${cc.pointer}`);
  for (const [k, v] of Object.entries(c.filter_quirks ?? {})) if (low.has(k.toLowerCase())) out.push(`Filter note (${k}): ${v}`);
  return out;
}
