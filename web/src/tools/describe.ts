// `describe_model`, ported from the Python engine (server.py t_describe_model + find_resource, spec_index.model_info,
// model_notes, bad_filter): same text. Inputs the engine answers with an error or difflib suggestions return null, so the
// Python worker answers those exactly as before.
import { index, concepts as loadConcepts, modelInfo, modelNotes } from "../engine/spec.ts";
import { findResource } from "../engine/resource.ts";
import { ToolError } from "../engine/errors.ts";

/** find_resource with need_id=False; null where it raises. */
function findRes(specDir: string, p: string) {
  try { const r = findResource(specDir, p, false); return { ...r, idHint: r.id_hint }; }
  catch (e) { if (e instanceof ToolError) return null; throw e; }
}
const byDotsThenName = (a: string, b: string) => (a.split(".").length - b.split(".").length) || (a < b ? -1 : a > b ? 1 : 0);
const ellipsis = (n: number, cap: number) => (n > cap ? " ..." : "");

/** The bridge-era wrapper: null (left to the engine) for extra arguments and every error. */
export function describeModelText(specDir: string, args: Record<string, unknown>): string | null {
  if (Object.keys(args).some((k) => !["model", "section", "contains"].includes(k))) return null;
  if (typeof args.model !== "string" || !args.model.trim()) return null;
  try { return describeModel(specDir, args.model, args.section, args.contains); } catch (e) { if (e instanceof ToolError) return null; throw e; }
}

/** The describe_model tool (errors as the engine reports them). */
export function describeModel(specDir: string, model: string, section: unknown = "summary", contains: unknown = "", limit = 150): string {
  const idx = index(specDir), concepts = loadConcepts(specDir);
  let r: ReturnType<typeof findRes> = null, err: unknown = null;
  try { const x = findResource(specDir, model, false); r = { ...x, idHint: x.id_hint }; } catch (e) { if (!(e instanceof ToolError)) throw e; err = e; }
  let mname: string, p: string | null;
  if (r) { mname = r.model ?? "None"; p = r.path; }
  else { mname = model.endsWith("Model") ? model.slice(0, -5) : model; p = null; if (!modelInfo(specDir, mname)) throw err; }
  const mi = modelInfo(specDir, mname);
  if (!mi) throw new ToolError(`No spec for model '${mname}'.`);
  const args = { section, contains };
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
