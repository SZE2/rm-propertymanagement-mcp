// From what the assistant asked for to a valid Rent Manager request: the resource path ('Tenants/123/Transactions'), and fields,
// embeds, filters and orderby checked against the API structure. Ported from server.py find_resource / split_top / split_items /
// normalize_in / bad_filter / filterable_hint / _fetch_post_cols / validate and spec_index.field_type.
import type { Ctx } from "./context.ts";
import { expandDates } from "./dates.ts";
import { NotRun, ToolError } from "./errors.ts";
import { suggest } from "./fuzzy.ts";
import { concepts, index, modelInfo, type Model } from "./spec.ts";
import { searchSpec } from "../tools/search.ts";

export const OPS = new Set(["eq", "ne", "gt", "ge", "lt", "le", "in", "ni", "ct", "sw", "ew", "bt"]);
export const today = (ctx: Ctx) => { const d = ctx.now(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

export type Resource = { ctrl: string; id: string | null; sub: string | null; model?: string; list?: boolean; status?: number | null;
  sub_all?: boolean; id_hint?: string; path: string };

/** 'Tenants' | 'tenants/123' | 'Tenants/123/Transactions' | 'Tenants/OpenReceivables' -> the resource. needId=false (describe only):
 *  an ID-only sub-resource resolves with '{id}' in its path instead of failing. */
export function findResource(specDir: string, p: string, needId = true): Resource {
  const i = index(specDir), parts = String(p).trim().replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  if (!parts.length) throw new NotRun("resource is required, e.g. 'Units' or 'Tenants/123/Transactions'");
  const res = new Map(Object.keys(i.resources).map((k) => [k.toLowerCase(), k]));
  let ctrl = res.get(parts[0].toLowerCase());
  if (!ctrl) {
    const byModel = new Map(Object.entries(i.by_model).map(([k, v]) => [k.toLowerCase(), v[0]]));
    ctrl = byModel.get(parts[0].toLowerCase()) || byModel.get(parts[0].toLowerCase().replace(/s+$/, ""));
  }
  if (!ctrl) {
    const hits = searchSpec(specDir, parts[0], "resources", 5).map(([, n]) => n), paths: string[] = [];
    const byName = (a: [string, unknown], b: [string, unknown]) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    for (const [parent, r] of Object.entries(i.resources).sort(byName))
      for (const [name, sub] of Object.entries(r.subs ?? {}).sort(byName)) {
        if (name.toLowerCase() !== parts[0].toLowerCase()) continue;
        if (sub.all) paths.push(`${parent}/${name}`);
        if (sub.by_id) paths.push(`${parent}/{id}/${name}`);
      }
    const note = paths.length ? ` Matching sub-resource paths (replace {id} with a numeric ID; check the parent): ${paths.slice(0, 10).join(", ")}${paths.length > 10 ? " (more matches omitted)" : ""}` : "";
    throw new NotRun(`Unknown resource '${parts[0]}'. Did you mean: ${[...suggest(parts[0], Object.keys(i.resources)), ...hits].join(", ")}${note}`);
  }
  const r = i.resources[ctrl];
  const out: Resource = { ctrl, id: null, sub: null, model: r.model, list: r.list, status: r.status, path: "" };
  let rest = parts.slice(1);
  if (rest.length && /^\d+$/.test(rest[0])) { out.id = rest[0]; rest = rest.slice(1); out.list = false; }   // shortcut: ASCII digits (Python isdigit also takes other scripts)
  if (rest.length) {
    const subs = new Map(Object.keys(r.subs ?? {}).map((k) => [k.toLowerCase(), k])), w = rest[0].toLowerCase();
    let sub = subs.get(w);
    if (!sub) {   // singular/plural slip ('InterestedUnit' for InterestedUnits): the one sub-resource that fits
      const forms = [w + "s", w + "es", ...(w.endsWith("y") ? [w.slice(0, -1) + "ies"] : []), ...(w.endsWith("s") ? [w.slice(0, -1)] : []),
        ...(w.endsWith("es") ? [w.slice(0, -2)] : []), ...(w.endsWith("ies") ? [w.slice(0, -3) + "y"] : [])];
      const near = new Set(forms.filter((k) => subs.has(k)).map((k) => subs.get(k)!));
      sub = near.size === 1 ? [...near][0] : undefined;
    }
    if (!sub) {
      const s8 = suggest(rest[0], subs.values(), 8);
      throw new NotRun(`'${ctrl}' has no sub-resource '${rest[0]}'. Options: ${(s8.length ? s8 : [...subs.values()].slice(0, 30)).join(", ")}`);
    }
    const sd = r.subs![sub];
    Object.assign(out, { sub, model: sd.model, list: sd.multi ?? false, sub_all: out.id === null });
    if (out.id === null && !sd.all) {
      let msg = `${ctrl}/${sub} needs an ID: use ${ctrl}/{id}/${sub}`;
      const pmi = r.model ? modelInfo(specDir, r.model) : null;
      if (pmi && pmi.embeds.includes(sub)) {   // the same data is usually an embed on the parent: one list call covers many records
        const idf = Object.keys(pmi.fields)[0] || "<ID field>";
        msg += `. For several ${ctrl} at once, embed it on the list instead: resource='${ctrl}', fields='${idf},${sub}.<field>' with your filters (one request, no ID loop)`;
      }
      if (needId) throw new NotRun(msg);
      out.id_hint = msg;
    }
    if (out.id !== null && !sd.by_id) throw new NotRun(`${ctrl}/${sub} does not take an ID: use ${ctrl}/${sub}`);
  }
  const oid = out.id ?? (out.id_hint ? "{id}" : null);
  out.path = "/" + [ctrl, ...(oid ? [oid] : []), ...(out.sub ? [out.sub] : [])].join("/");
  return out;
}

/** Split on `sep` outside parentheses; parts trimmed, empty parts dropped. */
export function splitTop(s: string, sep = ";"): string[] {
  const parts: string[] = [];
  let depth = 0, cur = "";
  for (const ch of s) {
    if (ch === "(") depth++; else if (ch === ")") depth--;
    if (ch === sep && depth === 0) { parts.push(cur); cur = ""; } else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  return parts.map((x) => x.trim()).filter(Boolean);
}

/** Split a list on ',' / ';' outside quotes; quoted values keep their commas, spaces and quotes. */
export function splitItems(text: string): string[] {
  const items: string[] = [];
  let cur = "", q = "";
  for (const ch of text) {
    if (q) { cur += ch; if (ch === q) q = ""; }
    else if (ch === '"' || ch === "'") { q = ch; cur += ch; }
    else if (ch === "," || ch === ";") { if (cur.trim()) items.push(cur.trim()); cur = ""; }
    else cur += ch;
  }
  if (cur.trim()) items.push(cur.trim());
  return items;
}

const Q = `(?:"[^"]*"|'[^']*')`;
const IN_PAREN = new RegExp(`([A-Za-z_][\\w.]*)\\s*,\\s*(in|ni|bt)\\s*,\\s*\\(((?:${Q}|[^()"'])*)\\)`, "gi");
const IN_BARE = /([A-Za-z_][\w.]*)\s*,\s*(in|ni)\s*,\s*(\d+(?:\s*[;,]\s*\d+)*)(?![\w(.])/gi;
const BT_BARE = /([A-Za-z_][\w.]*)\s*,\s*(bt)\s*,\s*([\d][\d\-:.T]*)\s*[;,]\s*([\d][\d\-:.T]*)(?![\w(.:-])/gi;
const IN_EMPTY = /([A-Za-z_][\w.]*)\s*,\s*(in|ni|bt)\s*,\s*(?:\(\s*\))?\s*(?:;|$)/i;

/** 'F,in,1;2;3' | 'F,in,(1;2;3)' | 'F,in,("Smith, John",Doe)' -> 'F,in,(...)'; 'F,bt,a;b' -> 'F,bt,(a,b)'. An empty list is an error. */
export function normalizeIn(filters0: string | null | undefined): string {
  const filters = filters0 || "", m0 = IN_EMPTY.exec(filters);
  if (m0) throw new ToolError(`filter '${m0[1]},${m0[2].toLowerCase()},' has an empty list. Give values: ${m0[1]},${m0[2].toLowerCase()},(1,2,3) (an empty list matches nothing; skip the filter instead).`);
  const fix = (_: string, f: string, op: string, list: string) => {
    const items = splitItems(list);
    if (!items.length) throw new ToolError(`filter '${f},${op.toLowerCase()},()' has an empty list. Give values or drop the filter.`);
    if (op.toLowerCase() === "bt" && items.length !== 2) throw new ToolError(`bt needs exactly two values: ${f},bt,(from,to)`);
    return `${f},${op.toLowerCase()},(${items.join(",")})`;
  };
  return filters.replace(IN_PAREN, fix).replace(IN_BARE, fix).replace(BT_BARE, (_, f, _op, a, b) => `${f},bt,(${a},${b})`);
}

/** Known-broken filter names for a model (concepts.json bad_filters). */
export const badFilter = (ctx: Ctx, model: string, f: string) => (concepts(ctx.specDir).bad_filters?.[model] ?? []).some((b) => f === b || f.startsWith(b + "."));

const aliases = (ctx: Ctx) => new Map(Object.entries(concepts(ctx.specDir).field_aliases ?? {}).map(([k, v]) => [k.toLowerCase(), v]));

/** Closest filterable names and an alias hint for a filter field that is not filterable. */
export function filterableHint(ctx: Ctx, model: string, f: string, mi: Model, flt: string[]): string {
  const al = aliases(ctx), hint = al.has(f.toLowerCase()) ? ` Use: ${al.get(f.toLowerCase())}.` : "";
  const tops = flt.filter((x) => x.split(".").length - 1 <= 1), close = suggest(f, tops);
  const sup = f in mi.fields ? [] : tops.filter((x) => x.toLowerCase().includes(f.toLowerCase())).slice(0, 3);
  const note = f in mi.fields || mi.embeds.includes(f) ? ` Not filterable (it is a plain field/embed): filter another field, or fetch it and use where='${f},op,value'.` : "";
  return `filter field '${f}' not filterable on ${model}.${hint} Close filterable fields: ${(close.length ? close : sup).join(", ") || "(none)"}.${note} (describe_model(section=filters) lists all)`;
}

/** Nested columns used only by local steps (group_by, sum, sort, where...) must come back from the API: add them to fields, or add
 *  their embed when fields is empty. Only paths whose first part is a field/embed of the model. */
export function fetchPostCols(ctx: Ctx, model: string | undefined, fields: string, embeds: string, ...specs: unknown[]): [string, string] {
  const mi = model ? modelInfo(ctx.specDir, model) : null;
  if (!mi) return [fields, embeds];
  const roots = new Set([...Object.keys(mi.fields), ...mi.embeds].map((x) => x.toLowerCase()));
  const fl = (fields || "").split(",").map((x) => x.trim()).filter(Boolean), em = (embeds || "").split(",").map((x) => x.trim()).filter(Boolean);
  const covers = (have: string[], p: string) => have.some((h) => p.toLowerCase() === h.toLowerCase() || p.toLowerCase().startsWith(h.toLowerCase() + "."));
  for (const spec of specs)
    for (const tok of String(spec ?? "").split(/[,;]/)) {
      const c = tok.trim().replace(/^[-+]+/, "").split(/\s+/).filter(Boolean)[0] ?? "";
      if (!/^[A-Za-z_]\w*(\.[A-Za-z_]\w*)+$/.test(c) || !roots.has(c.split(".")[0].toLowerCase())) continue;
      if (fl.length) { if (!covers(fl, c)) fl.push(c); }
      else if (!covers(em, c.slice(0, c.lastIndexOf(".")))) em.push(c.slice(0, c.lastIndexOf(".")));
    }
  return [fl.join(","), em.join(",")];
}

/** Declared scalar type of a filter path, following model references (collection embeds too); null when unknown. */
export function fieldType(ctx: Ctx, model0: string, field: string): string | null {
  let model: string | undefined = model0;
  const parts = field.split(".");
  while (model && parts.length) {
    const mi = modelInfo(ctx.specDir, model);
    if (!mi) return null;
    const remaining = parts.join(".");
    if (Object.hasOwn(mi.fields, remaining)) return mi.fields[remaining];
    let typ: unknown = Object.hasOwn(mi.fields, parts[0]) ? mi.fields[parts[0]] : undefined;
    parts.shift();
    if (typeof typ !== "string") return null;
    if (typ.startsWith("List<") && typ.endsWith(">")) typ = typ.slice(5, -1);
    if (!(typ as string).endsWith("Model")) return null;
    model = typ as string;
  }
  return null;
}

/** Names checked against the API structure: [fields, embeds, filters, [local sort, orderby], problems]. */
export function validate(ctx: Ctx, model: string | undefined, fields0 = "", embeds = "", filters = "", orderby = ""):
  [string, string, string, [string | null, string], string[]] {
  const mi = model ? modelInfo(ctx.specDir, model) : null, probs: string[] = [];
  const fields = (fields0 || "").split(",").map((f) => f.trim()).filter(Boolean).join(",");
  const embedsL = (embeds || "").split(",").map((e) => e.trim()).filter(Boolean);
  if (!mi || !model) return [fields, embedsL.join(","), normalizeIn(expandDates(filters || "", today(ctx))), [null, orderby && !orderby.startsWith("-") ? orderby.replace(/^-+/, "") : ""], []];
  const fkeys = Object.keys(mi.fields), fset = new Set(fkeys), eset = new Set(mi.embeds), flt = new Set(mi.filters);
  const lowerF = new Map(fkeys.map((f) => [f.toLowerCase(), f])), lowerE = new Map(mi.embeds.map((e) => [e.toLowerCase(), e])), lowerFl = new Map(mi.filters.map((f) => [f.toLowerCase(), f]));
  const fixedFields: string[] = [];
  for (const f of fields.split(",").filter(Boolean)) {
    const root = f.split(".")[0];
    if (fset.has(root) || eset.has(root)) fixedFields.push(f);
    else if (lowerF.has(root.toLowerCase()) || lowerE.has(root.toLowerCase())) fixedFields.push((lowerF.get(root.toLowerCase()) || lowerE.get(root.toLowerCase())) + f.slice(root.length));
    else {
      const al = aliases(ctx);
      const use = al.has(root.toLowerCase()) ? ` Use: ${al.get(root.toLowerCase())}.` : root.toLowerCase() === model.toLowerCase() + "id" && fset.has("ID") ? " Use: ID (this model's own key is ID)." : "";
      probs.push(`field '${f}' not in ${model}.${use} Close: ${suggest(root, [...fkeys, ...mi.embeds.filter((e) => !fset.has(e))]).join(", ") || "(see describe_model)"} (describe_model lists fields; * marks filterable ones)${eset.size ? " Inspect describe_model(section=embeds) and the embedded model's fields to verify a nested path." : ""}`);
    }
    if (f.includes(".")) {   // a dotted field needs its (deepest) embed: CurrentUnitStatus.UnitStatusType.Name -> CurrentUnitStatus.UnitStatusType
      const segs = f.split(".");
      for (let n = segs.length - 1; n > 0; n--) {
        const pref = segs.slice(0, n).join("."), e = eset.has(pref) ? pref : lowerE.get(pref.toLowerCase());
        if (e) { if (!embedsL.includes(e) && !embedsL.some((x) => x.startsWith(e + "."))) embedsL.push(e); break; }
      }
    }
  }
  const fixedEmb: string[] = [];
  for (const e of embedsL) {
    if (eset.has(e)) fixedEmb.push(e);
    else if (lowerE.has(e.toLowerCase())) fixedEmb.push(lowerE.get(e.toLowerCase())!);
    else probs.push(`embed '${e}' not in ${model}. Close: ${suggest(e, mi.embeds).join(", ") || "(none)"}`);
  }
  const filt: string[] = [];
  for (const clause of splitTop(normalizeIn(expandDates(filters || "", today(ctx))))) {
    const parts = clause.split(",");
    if (parts.length < 3) { probs.push(`filter '${clause}' must be Field,op,value`); continue; }
    let f = parts[0].trim();
    const op = parts[1].trim().toLowerCase();
    let val = parts.slice(2).join(",").trim();
    if (flt.has(f) && badFilter(ctx, model, f)) {
      probs.push(`filter '${f}' does not work on ${model} ${concepts(ctx.specDir).bad_filter_notes?.[model] ||
        "(HTTP 404 or 0 rows). Use the sub-resource Tenants/{id}/HistoryNotes (or Units/Owners/Vendors/Properties/ServiceManagerIssues/{id}/HistoryNotes); on the HistoryNotes collection query() routes one owner id there itself."}`);
      continue;
    }
    if (!flt.has(f)) {
      if (lowerFl.has(f.toLowerCase())) f = lowerFl.get(f.toLowerCase())!;
      else { probs.push(filterableHint(ctx, model, f, mi, mi.filters)); continue; }
    }
    if (!OPS.has(op)) { probs.push(`filter op '${op}' invalid. Use one of: ${[...OPS].sort().join(" ")}`); continue; }
    if (["in", "ni", "bt"].includes(op) && !val.startsWith("(")) val = "(" + splitItems(val).join(",") + ")";
    const typ = fieldType(ctx, model, f);
    const values = ["in", "ni", "bt"].includes(op) ? splitItems(val.startsWith("(") && val.endsWith(")") ? val.slice(1, -1) : val) : [val];
    if (String(typ).replace(/\?+$/, "").toLowerCase() === "datetime" && values.some((v) => v.replace(/^["']+|["']+$/g, "").toLowerCase() === "null")) {
      probs.push(`date filter '${f}' (${typ}) cannot compare the literal null: Rent Manager parses filter values as DateTime, even for nullable fields. ` +
        `Use a real date (YYYY-MM-DD, e.g. ${f},ge,2026-01-01), or query with fields='${f}' and local where='${f},eq,' for missing dates ` +
        `(where='${f},ne,' for present dates). Keep other supported server filters to narrow the pull; local checks cover only fetched rows, ` +
        "so a CAPPED/PARTIAL result is not a complete missing-date count. Nothing was sent for this filter.");
      continue;
    }
    filt.push(`${f},${op},${val}`);
  }
  let localSort: string | null = null, order = "";
  if (orderby) {
    const o = orderby.trim();
    let name = o.replace(/^[-+]+/, "");
    if (!fset.has(name.split(".")[0]) && lowerF.has(name.toLowerCase())) name = lowerF.get(name.toLowerCase())!;
    if (!fset.has(name.split(".")[0])) probs.push(`orderby '${name}' not a field. Close: ${suggest(name, fkeys).join(", ")}`);
    if (o.startsWith("-")) localSort = "-" + name;   // the API only sorts ascending; descending is done locally
    else order = name;
  }
  return [fixedFields.join(","), fixedEmb.join(","), filt.join(";"), [localSort, order], probs];
}
