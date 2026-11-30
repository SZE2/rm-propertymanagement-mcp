// `search_models`, ported from the Python engine (server.py t_search_models, concept_lines, suggestion_lines, recipe_search;
// spec_index.py search, query_terms, tokens, _idf): same text. Offline: spec/index.json, concepts.json, recipes/, report_keywords.json.
// Anything odd (no index, a non-integer limit) returns null so the Python worker answers exactly as before.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const SYNONYMS: Record<string, string> = {
  vacant: "vacancy unit availability", vacancy: "vacancy unit availability", empty: "vacancy unit",
  available: "availability vacancy unit", occupancy: "occupancy unit vacancy", occupied: "occupancy unit",
  delinquent: "delinquency receivable balance", delinquency: "delinquency receivable",
  arrears: "delinquency receivable", owe: "delinquency balance receivable", owes: "delinquency balance receivable",
  owing: "delinquency balance", late: "delinquency latefee", past: "delinquency", due: "delinquency balance",
  ar: "receivable delinquency aged", aging: "aged receivable", receivables: "receivable",
  ledger: "transaction charge payment generalledger", statement: "statement transaction",
  rentroll: "rentroll rent roll", roll: "rentroll",
  expiring: "expiration lease", expire: "expiration lease", expiration: "expiration lease",
  renewal: "renewal lease", renew: "renewal lease",
  workorder: "servicemanagerissue issue", maintenance: "servicemanagerissue issue",
  repair: "servicemanagerissue issue", ticket: "servicemanagerissue issue", work: "servicemanagerissue issue",
  gl: "glaccount generalledger journal", general: "generalledger", chart: "glaccount chart",
  journal: "journal", trial: "trialbalance", noi: "profitloss income",
  income: "profitloss income", profit: "profitloss", loss: "profitloss", pnl: "profitloss",
  expense: "expense bill profitloss", expenses: "expense bill profitloss",
  investor: "owner", owners: "owner", landlord: "owner",
  contractor: "vendor", supplier: "vendor", payable: "bill payable vendor", payables: "bill payable vendor",
  deposit: "deposit securitydeposit", security: "securitydeposit deposit",
  movein: "moveinmoveout move", moveout: "moveinmoveout move", move: "moveinmoveout move",
  lead: "prospect", leads: "prospect", applicant: "prospect application", application: "application prospect",
  paid: "payment receipt", receipt: "payment receipt", collections: "payment receipt delinquency",
  billed: "charge", charges: "charge", fee: "charge chargetype", fees: "charge chargetype",
  apartment: "unit", apt: "unit", door: "unit", doors: "unit",
  building: "property", buildings: "property", site: "property", portfolio: "property",
  resident: "tenant", residents: "tenant", renter: "tenant", renters: "tenant", customer: "tenant",
  rent: "rent charge recurringcharge", market: "marketrent", evict: "eviction", evictions: "eviction",
  note: "history note", notes: "history note", contact: "contact phone", phone: "phonenumber contact",
  email: "contact email", budget: "budget", cash: "cashflow bank", bank: "bank",
};
const STOP = new Set(["the", "a", "an", "of", "for", "in", "on", "by", "to", "and", "or", "with", "all", "list", "show",
  "me", "get", "what", "who", "which", "is", "are", "how", "many", "much", "per", "each", "my", "our",
  "in", "at", "from", "last", "this", "next", "do", "does", "did", "we", "have", "has", "there", "be", "was", "give", "tell", "month", "week", "year", "day", "days"]);
const syn = (k: string) => (Object.hasOwn(SYNONYMS, k) ? SYNONYMS[k] : "");

const stem = (t: string) => (t.length > 4 && t.endsWith("ies") ? t.slice(0, -3) + "y" : t.length > 4 && t.endsWith("ses") ? t.slice(0, -2)
  : t.length > 3 && t.endsWith("s") && !t.endsWith("ss") ? t.slice(0, -1) : t);
export function tokens(text: string): string[] {
  const t = (text || "").replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  return t.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map(stem);
}
/** {token: weight} in Python insertion order (a Map: plain objects would move number-like keys first and change float sums). */
function queryTerms(q: string): Map<string, number> {
  const raw = (q || "").toLowerCase().split(/[^a-z0-9&]+/).filter(Boolean);
  const out = new Map<string, number>();
  const put = (k: string, w: number) => out.set(k, Math.max(out.get(k) ?? 0, w));
  const joined = raw.join("");
  if (joined) out.set(stem(joined), 1.0);
  raw.forEach((t, i) => {
    if (STOP.has(t)) return;
    put(stem(t), 1.0);
    if (i + 1 < raw.length) for (const s of syn(t + raw[i + 1]).split(/\s+/).filter(Boolean)) put(stem(s), 0.8);
    for (const s of syn(t).split(/\s+/).filter(Boolean)) put(stem(s), 0.7);
  });
  return out;
}
/** Python round(x, 1) for x >= 0: nearest on the exact binary value, exact ties to even (toFixed breaks ties upward). */
export function round1(x: number): number {
  if (Number.isInteger(x * 4) && !Number.isInteger(x * 2)) { const n = Math.floor(x * 10); return (n % 2 === 0 ? n : n + 1) / 10; }
  return Number(x.toFixed(1));
}

type Res = { model?: string; list?: boolean; status?: number | null; subs?: Record<string, unknown> };
type Index = { built: unknown; resources: Record<string, Res>; docs: Record<string, Record<string, number>>; reports: { id: string; name: string; terms: string[] }[] };
type Concept = { id: string; pointer?: string; text?: string; words?: string[]; recipes?: string[] };
type Recipe = { name: string; description?: string; keywords?: string[] };

const cache: { dir?: string; idx?: Index; idf: Map<string, Map<string, number>>; fields: Map<string, number | null> } = { idf: new Map(), fields: new Map() };
const readJson = (p: string) => JSON.parse(readFileSync(p, "utf8").replace(/^﻿/, ""));

function idf(idx: Index, kind: string): Map<string, number> {
  if (!cache.idf.has(kind)) {
    const docs = kind === "resources" ? Object.values(idx.docs).map((d) => Object.keys(d)) : idx.reports.map((r) => [...new Set(r.terms)]);
    const df = new Map<string, number>();
    for (const d of docs) for (const t of d) df.set(t, (df.get(t) ?? 0) + 1);
    const n = docs.length || 1;
    cache.idf.set(kind, new Map([...df].map(([t, c]) => [t, 1 + Math.log(n / (1 + c))])));
  }
  return cache.idf.get(kind)!;
}

function search(idx: Index, root: string, query: string, kind: "resources" | "reports", limit: number): [number, string][] {
  const qt = queryTerms(query), w = idf(idx, kind);
  let items: [string, Map<string, number>, Set<string>][];
  if (kind === "resources") items = Object.entries(idx.docs).map(([n, t]) => [n, new Map(Object.entries(t)), new Set(tokens(n))]);
  else {
    let kw: Record<string, string> = {};
    try { kw = readJson(path.join(root, "report_keywords.json")) ?? {}; } catch { kw = {}; }
    items = idx.reports.map((r) => {
      const terms = new Map<string, number>(r.terms.map((t) => [t, 5]));
      for (const t of tokens(typeof kw[r.name] === "string" && Object.hasOwn(kw, r.name) ? kw[r.name] : "")) terms.set(t, 5);
      return [r.id, terms, new Set(tokens(r.name))];
    });
  }
  const out: [number, string][] = [];
  for (const [name, terms, nameToks] of items) {
    let sc = 0;
    for (const [t, q] of qt) sc += q * (terms.get(t) ?? 0) * (w.get(t) ?? 1);
    if (sc <= 0) continue;
    if (nameToks.size) {
      let cov = 0;
      for (const nt of nameToks) cov += qt.get(nt) ?? 0;
      sc += 10 * (cov / nameToks.size);
    }
    if (kind === "resources") {
      const r = idx.resources[name];
      if (!r.list) sc *= 0.6;
      if (![undefined, null, 200, 204].includes(r.status as number)) sc *= 0.5;
    }
    out.push([round1(sc), name]);
  }
  out.sort((a, b) => (b[0] - a[0]) || (a[1].length - b[1].length));   // stable, like Python's sort
  return out.slice(0, limit);
}

const qwords = (s: string) => " " + String(s).toLowerCase().replace(/[^a-z0-9&]+/g, " ").trim() + " ";
function hits(list: Concept[] | undefined, query: string, limit: number): Concept[] {
  const q = qwords(query);
  const found: [number, Concept][] = [];
  for (const c of list ?? []) {
    const n = Math.max(0, ...(c.words ?? []).filter((x) => q.includes(qwords(x))).map((x) => x.split(/\s+/).filter(Boolean).length));
    if (n) found.push([n, c]);
  }
  found.sort((a, b) => b[0] - a[0]);
  return found.slice(0, limit).map(([, c]) => c);
}

function recipeSearch(root: string, query: string): Recipe[] {
  const qt = queryTerms(query);
  const dir = path.join(root, "recipes");
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const res: [number, Recipe][] = [];
  for (const f of files) {
    const r: Recipe = readJson(path.join(dir, f));   // a broken recipe throws: the caller hands the call to the engine
    const terms = new Set([...tokens(r.name), ...tokens(r.description ?? "")]);
    const kw = new Set([...(r.keywords ?? []).flatMap((k) => tokens(k)), ...(r.keywords ?? []).map((k) => k.toLowerCase().replaceAll(" ", ""))]);
    let sc = 0;
    for (const [t, w] of qt) sc += w * (kw.has(t) ? 3 : terms.has(t) ? 1.5 : 0);
    if (sc > 0) res.push([round1(sc), r]);
  }
  res.sort((a, b) => b[0] - a[0]);
  return res.map(([, r]) => r);
}

function fieldCount(specDir: string, model: string): number | null {
  const m = model.endsWith("Model") ? model : `${model}Model`;
  if (!cache.fields.has(m)) {
    let n: number | null = null;
    try { const d = readJson(path.join(specDir, "models", `${m}.json`)); n = d ? Object.keys(d.fields ?? {}).length : null; } catch { n = null; }
    cache.fields.set(m, n);
  }
  return cache.fields.get(m)!;
}

export function searchModelsText(specDir: string, args: Record<string, unknown>): string | null {
  if (Object.keys(args).some((k) => !["query", "limit"].includes(k))) return null;
  if (typeof args.query !== "string") return null;
  const limit = args.limit === undefined ? 8 : args.limit;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0) return null;   // Python slices differ for negatives: engine
  const root = path.join(specDir, "..");
  try {
    if (cache.dir !== specDir) { cache.dir = specDir; cache.idx = readJson(path.join(specDir, "index.json")); cache.idf.clear(); cache.fields.clear(); }
    const idx = cache.idx!, q = args.query;
    const concepts = readJson(path.join(root, "concepts.json")) as { concepts?: Concept[]; report_suggestions?: Concept[] };
    const found = search(idx, root, q, "resources", limit);
    const lines = [
      ...hits(concepts.concepts, q, 3).map((c) => `Where is the data (${c.id}): ${c.pointer}${c.recipes?.length ? " Recipes: " + c.recipes.join(", ") : ""}`),
      ...hits(concepts.report_suggestions, q, 2).map((c) => `Built-in report suggestion (${c.id}): ${c.text}`)];
    const recs = recipeSearch(root, q).slice(0, 3);
    if (recs.length) lines.push("Recipes (fastest, try first): " + recs.map((r) => r.name).join(", "));
    const reps = search(idx, root, q, "reports", 4);
    if (reps.length) {
      const names = new Map(idx.reports.map((r) => [r.id, r.name]));
      lines.push("Built-in reports (one call, all properties): " + reps.map(([, x]) => `${names.get(x)} (id ${x})`).join(", "));
    }
    lines.push(`Resources for '${q}' (for ONE filtered bulk query; describe_model next):`);
    for (const [, n] of found) {
      const r = idx.resources[n];
      const nf = r.model ? fieldCount(specDir, r.model) : null;
      const st = r.status;
      const note = st === undefined || st === null || st === 200 ? "" : st === 204 ? ` [no rows/privilege: ${st}]` : ` [NOT READABLE: HTTP ${st}]`;
      lines.push(`- ${n} (model ${r.model ?? "None"}, ${nf ?? 0} fields, ${Object.keys(r.subs ?? {}).length} sub-resources)${r.list ? "" : " [by ID only]"}${note}`);
    }
    if (!found.length) lines.push("(no matches; try other words)");
    return lines.join("\n");
  } catch { return null; }
}
