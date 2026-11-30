// `describe_model`, ported from the Python engine (server.py t_describe_model + find_resource, spec_index.model_info,
// model_notes, bad_filter): same text. Inputs the engine answers with an error or difflib suggestions return null, so the
// Python worker answers those exactly as before.
import { index, concepts as loadConcepts, modelInfo, modelNotes, type Index } from "../engine/spec.ts";

/** The engine's find_resource happy path (need_id=False); null wherever the engine would raise. */
function findResource(idx: Index, specDir: string, p: string) {
  const parts = p.trim().replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  if (!parts.length) return null;
  const lower = (o: Record<string, unknown>) => Object.fromEntries(Object.keys(o).map((k) => [k.toLowerCase(), k]));
  let ctrl: string | undefined = lower(idx.resources)[parts[0].toLowerCase()];
  if (!ctrl) {
    const byModel = Object.fromEntries(Object.entries(idx.by_model).map(([k, v]) => [k.toLowerCase(), v[0]]));
    ctrl = byModel[parts[0].toLowerCase()] ?? byModel[parts[0].toLowerCase().replace(/s+$/, "")];
  }
  if (!ctrl) return null;
  const r = idx.resources[ctrl];
  const out: { ctrl: string; id: string | null; sub: string | null; model?: string; path: string; idHint?: string } = { ctrl, id: null, sub: null, model: r.model, path: "" };
  let rest = parts.slice(1);
  if (rest.length && /^\d+$/.test(rest[0])) { out.id = rest[0]; rest = rest.slice(1); }
  if (rest.length) {
    const subs = lower(r.subs ?? {});
    const w = rest[0].toLowerCase();
    let sub: string | undefined = subs[w];
    if (!sub) {
      const forms = [w + "s", w + "es", ...(w.endsWith("y") ? [w.slice(0, -1) + "ies"] : []), ...(w.endsWith("s") ? [w.slice(0, -1)] : []),
        ...(w.endsWith("es") ? [w.slice(0, -2)] : []), ...(w.endsWith("ies") ? [w.slice(0, -3) + "y"] : [])];
      const near = new Set(forms.filter((k) => k in subs).map((k) => subs[k]));
      sub = near.size === 1 ? [...near][0] : undefined;
    }
    if (!sub) return null;
    const sd = r.subs![sub];
    out.sub = sub; out.model = sd.model;
    if (out.id === null && !sd.all) {
      let msg = `${ctrl}/${sub} needs an ID: use ${ctrl}/{id}/${sub}`;
      const pmi = r.model ? modelInfo(specDir, r.model) : null;
      if (pmi && pmi.embeds.includes(sub)) {
        const idf = Object.keys(pmi.fields)[0] || "<ID field>";
        msg += `. For several ${ctrl} at once, embed it on the list instead: resource='${ctrl}', fields='${idf},${sub}.<field>' with your filters (one request, no ID loop)`;
      }
      out.idHint = msg;
    }
    if (out.id !== null && !sd.by_id) return null;
  }
  const oid = out.id ?? (out.idHint ? "{id}" : null);
  out.path = "/" + [ctrl, ...(oid ? [oid] : []), ...(out.sub ? [out.sub] : [])].join("/");
  return out;
}

const byDotsThenName = (a: string, b: string) => (a.split(".").length - b.split(".").length) || (a < b ? -1 : a > b ? 1 : 0);
const ellipsis = (n: number, cap: number) => (n > cap ? " ..." : "");

export function describeModelText(specDir: string, args: Record<string, unknown>): string | null {
  // only the public arguments; anything else (unknown names, a location to check) is the engine's to answer or refuse
  if (Object.keys(args).some((k) => !["model", "section", "contains"].includes(k))) return null;
  if (typeof args.model !== "string" || !args.model.trim()) return null;
  const limit = 150;   // the engine's default (limit is not a public argument)
  const idx = index(specDir), concepts = loadConcepts(specDir);
  const model = args.model;
  const r = findResource(idx, specDir, model);
  let mname: string, p: string | null;
  if (r) { if (!r.model) return null; mname = r.model; p = r.path; }
  else { mname = model.endsWith("Model") ? model.slice(0, -5) : model; p = null; if (!modelInfo(specDir, mname)) return null; }
  const mi = modelInfo(specDir, mname);
  if (!mi) return null;
  const c = String(args.contains ?? "").toLowerCase();
  const cs = c.split(/[|,]/).map((x) => x.trim()).filter(Boolean);
  const terms = cs.length ? cs : [""];
  const has = (name: string) => terms.some((x) => name.toLowerCase().includes(x));
  const sec = String(args.section || "summary").toLowerCase();
  const eset = new Set(mi.embeds), fsetF = new Set(mi.filters);
  const bad = (f: string) => (concepts.bad_filters?.[mname] ?? []).some((b) => f === b || f.startsWith(b + "."));
  const take = <T,>(a: T[]) => a.slice(0, limit);
  const fieldNames = Object.keys(mi.fields);
  if (sec === "fields") {
    const items = fieldNames.filter(has).map((k) => `${k}${fsetF.has(k) ? "*" : ""}:${mi.fields[k]}`);
    return `${mname} fields (${items.length})${c ? ` containing '${c}'` : ""} (* = filterable):\n` +
      (take(items).join(", ") || `(no field name contains that text; omit contains= to list all ${fieldNames.length})`);
  }
  if (sec === "filters") {
    const allf = mi.filters.filter((f) => has(f) && !bad(f));
    const items = (c ? allf : allf.filter((f) => !f.includes("."))).slice().sort(byDotsThenName);
    const hidden = allf.length - items.length;
    return `${mname} filters (${items.length}${c ? ` containing '${c}'` : ", top-level"}${c ? "; nested ones use dots" : ""}):\n` + take(items).join(", ") +
      (items.length > limit ? "\n...more, pass contains=" : "") +
      (hidden ? `\n(${hidden} nested filters such as Property.Name hidden: pass contains='Property.' (a prefix or any text) to list them)` : "");
  }
  if (sec === "embeds") {
    const items = mi.embeds.filter(has).slice().sort(byDotsThenName);
    return `${mname} embeds (${items.length}):\n${take(items).join(", ")}`;
  }
  const ctrl = p ? p.replace(/^\/+|\/+$/g, "").split("/")[0] : null;
  if (["subs", "subresources", "sub-resources"].includes(sec)) {
    const subs = (ctrl && idx.resources[ctrl]?.subs) || {};
    const lines = [`${ctrl ?? "None"} sub-resources (GET):`];
    for (const [k, v] of Object.entries(subs)) {
      if (!has(k)) continue;
      const ps: string[] = [];
      if (v.by_id) ps.push(`${ctrl}/{id}/${k}`);
      if (v.all) ps.push(`${ctrl}/${k}`);
      lines.push(`- ${ps.join(" | ")} -> ${v.model ?? "None"}${v.params?.length ? " params:" + v.params.join(",") : ""}`);
    }
    return lines.join("\n");
  }
  // summary
  const scalar = fieldNames.filter((k) => !eset.has(k));
  const enums = fieldNames.filter((k) => /^e[A-Z]/.test(String(mi.fields[k]))).map((k) => `${k}:${mi.fields[k]}`);
  const topF = mi.filters.filter((f) => !f.includes(".") && !bad(f));
  const topE = mi.embeds.filter((e) => !e.includes("."));
  const subs = ctrl && !p!.replace(/^\/+|\/+$/g, "").includes("/") ? Object.keys(idx.resources[ctrl]?.subs ?? {}) : [];
  const st = ctrl ? idx.resources[ctrl]?.status : undefined;
  const out = [`${p ?? "(no direct endpoint)"} -> model ${mname}${st === undefined || st === null || st === 200 ? "" : `  [live check: HTTP ${st}${st === 204 ? " = no rows or no privilege" : ""}]`}`,
    `fields (${scalar.length}; * = filterable, the rest only via fields= or local where=): ${scalar.slice(0, 80).map((k) => k + (fsetF.has(k) ? "*" : "")).join(", ")}${ellipsis(scalar.length, 80)}`,
    `filters (top-level ${topF.length} of ${mi.filters.length}): ${topF.slice(0, 70).join(", ")}${ellipsis(topF.length, 70)}`,
    `embeds (${topE.length}): ${topE.slice(0, 60).join(", ")}${ellipsis(topE.length, 60)}`];
  if (enums.length) out.push("enum fields (see enum_values): " + enums.slice(0, 20).join(", "));
  if (subs.length) out.push(`sub-resources: ${subs.slice(0, 50).join(", ")} (section=subs for paths)`);
  const known = new Set([...fieldNames, ...eset, ...fsetF]);
  const wrong = Object.entries(concepts.field_aliases ?? {}).filter(([k, v]) => !(k in mi.fields) && !eset.has(k) && !fsetF.has(k) && known.has(v.split(" ")[0].split(".")[0]));
  if (wrong.length) out.push("Common wrong names -> use: " + wrong.map(([k, v]) => `${k} -> ${v}`).join("; "));
  out.push(...modelNotes(specDir, [mname, ctrl, r?.sub]));
  if (r?.idHint) out.push("Query note: " + r.idHint);
  out.push("Batch with in(): filters 'UnitID,in,(1,2,3)' (comma list in parentheses; ';' separates clauses) instead of one call per unit/tenant.");
  out.push(`Next: query(resource='${p ? p.replace(/^\/+|\/+$/g, "") : mname}', fields='...', filters='Field,op,value')`);
  return out.join("\n");
}
