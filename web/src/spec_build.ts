// The API structure (not business data): download it from /APIInformation and the report metadata into spec/, then build
// spec/index.json, the search map the engine reads. Ported from spec_pull.py and spec_index.py. Read-only GETs; resumable
// (files already there are skipped unless refresh). Same index.json bytes as spec_index.py, apart from the build time.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Ctx } from "./engine/context.ts";
import { modelInfo } from "./engine/spec.ts";
import { dumps, parseJson, pyStr, truthy, type Cell, type Dict } from "./engine/py.ts";
import { cmpStr } from "./engine/rows.ts";
import { tokens } from "./tools/search.ts";

type Get = NonNullable<Ctx["rmGet"]>;
/** The only reads the download needs (spec/methods, the usual allowlist, does not exist yet on a first run). */
export const PULL_ALLOW = /^\/(?:APIInformation\/[A-Za-z]+|Reports|Reports\/\d{1,9})$/;
const SKIP_SUBS = new Set(["Get", "GetByPost", "Post", "Delete", "CreateUser", "UpdateUser"]);   // not useful reads (or POST-only helpers)
const NOT_PARAMS = new Set(["id", "filters", "embeds", "fields", "orderingOptions", "getOptions", "pageSize", "pageNumber", "filterExpression", "filterFields"]);

const D = (o: Cell | undefined) => (o instanceof Map ? o : new Map()) as Dict;
const load = (p: string): Cell | undefined => { try { return parseJson(readFileSync(p, "utf8").replace(/^﻿/, "")); } catch { return undefined; } };
/** n workers over the items (the client throttles every request; 6 like before). */
async function pool<T>(items: T[], fn: (x: T) => Promise<unknown>, n = 6) { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); })); }

export async function pullSpec(specDir: string, get: Get, o: { mode?: string; refresh?: boolean; skipEnums?: boolean; skipReports?: boolean } = {}, log = console.log): Promise<void> {
  const t0 = Date.now(), secs = () => ((Date.now() - t0) / 1000).toFixed(0);
  for (const d of ["models", "enums", "reports", "methods"]) mkdirSync(path.join(specDir, d), { recursive: true });
  const api = async (p: string, params: Record<string, string> = {}): Promise<Cell | null> => {
    try { const r = await get(p, params, {}); return r.status === 200 ? parseJson(r.text.replace(/^﻿/, "")) : null; }
    catch (e) { log("ERR", p, (e as Error).name); return null; }   // a network hiccup: skipped, a re-run resumes
  };
  const info = (ep: string, name: string) => api(`/APIInformation/${ep}`, { name });
  const file = (sub: string, name: string) => path.join(specDir, sub, `${name}.json`);
  const have = (sub: string, name: string) => !o.refresh && existsSync(file(sub, name));
  const save = (sub: string, name: string, v: Cell) => writeFileSync(file(sub, name), dumps(v, true));
  const models = await api("/APIInformation/Models"), enums = await api("/APIInformation/Enumerations"), ctrls = await api("/APIInformation/Controllers");
  if (!truthy(models) || !truthy(ctrls)) throw new Error("Could not read /APIInformation (check .env / run doctor)");
  for (const [n, v] of [["models", models], ["enums", enums], ["controllers", ctrls]] as const) writeFileSync(path.join(specDir, `${n}.json`), dumps(v, true));
  const M = models as string[], E = Array.isArray(enums) ? (enums as string[]) : [];
  log(`${(ctrls as Cell[]).length} controllers, ${M.length} models, ${E.length} enums`);
  await pool(ctrls as string[], async (c) => { if (!have("methods", c)) { const d = await info("Methods", c); if (truthy(d)) save("methods", c, d!); } });
  log(`methods done ${secs()}s`);
  const mode = o.mode ?? "controllers";
  let todo: string[];
  if (mode === "all") todo = M;
  else if (mode === "controllers") {   // models returned by any GET method of any controller (main + sub-resources)
    const names = new Set(M), out = new Set<string>();
    for (const fn of readdirSync(path.join(specDir, "methods"))) for (const m of (load(path.join(specDir, "methods", fn)) ?? []) as Dict[]) {
      const rm = pyStr((m.get("GetReturnModel") || "") as Cell) + "Model";
      if (truthy(m.get("HasGet")) && names.has(rm)) out.add(rm);
    }
    todo = [...out].sort(cmpStr);
  } else todo = mode.split(",");
  log(`models to pull: ${todo.length}`);
  await pool(todo, async (m) => {
    if (have("models", m)) return;
    const b = m.endsWith("Model") ? m.slice(0, -5) : m, f = await info("Filters", `${b}FilterFields`);
    save("models", m, new Map<string, Cell>([["model", m], ["fields", await info("ModelInformation", m)], ["embeds", await info("Embeds", `${b}EmbedOptions`)],
      ["filters", truthy(f) ? (f as Dict[]).map((x) => x.get("FilterName")!) : null]]));
  });
  log(`models done ${secs()}s`);
  if (!o.skipEnums) {
    await pool(E, async (e) => { if (!have("enums", e)) { const d = await info("EnumerationInformation", e); if (d !== null) save("enums", e, d); } });
    log(`enums done ${secs()}s`);
  }
  if (!o.skipReports) {
    const reps = ((await api("/Reports", { fields: "ReportID,Name" })) ?? []) as Dict[];
    writeFileSync(path.join(specDir, "reports.json"), dumps(reps, true));
    await pool(reps, async (r) => {
      const id = pyStr(r.get("ReportID"));
      if (have("reports", id)) return;
      const d = await api(`/Reports/${id}`, { embeds: "ReportParameters.ReportParameterValueSource" });
      if (d !== null) save("reports", id, d);
    });
    log(`reports done ${reps.length} ${secs()}s`);
  }
  log("DONE");
}

function parseMethods(methods: Dict[]): [Dict | null, Dict] {
  let main: Dict | null = null; const subs: Dict = new Map();
  for (const m of methods) {
    if (!truthy(m.get("HasGet"))) continue;
    const s = (k: string) => pyStr(m.get(k) ?? ""), name = pyStr(m.get("Name"));
    if (name === "Get") {
      main = new Map<string, Cell>([["model", m.get("GetReturnModel") ?? null], ["list", truthy(m.get("HasMultiGet")) || truthy(m.get("HasGetAll"))], ["by_id", truthy(m.get("HasSingleGet"))]]);
      continue;
    }
    if (SKIP_SUBS.has(name)) continue;
    const params = [s("SingleGetParameters"), s("MultiGetParameters"), s("GetAllParameters")].join(" ");
    const extra = [...new Set(params.split(",").filter((p) => p.includes(":")).map((p) => p.split(":")[0]))].filter((p) => !NOT_PARAMS.has(p)).sort(cmpStr);
    const sub = new Map<string, Cell>([["model", m.get("GetReturnModel") ?? null], ["by_id", (s("SingleGetParameters") + s("MultiGetParameters")).includes("id:")],
      ["all", truthy(m.get("HasGetAll"))], ["multi", truthy(m.get("HasMultiGet")) || truthy(m.get("HasGetAll"))]]);
    if (extra.length) sub.set("params", extra);
    subs.set(name, sub);
  }
  return [main, subs];
}

function reportParams(rep: Dict): Cell[] {
  return ((rep.get("ReportParameters") || []) as Dict[]).map((p) => {
    const src = D(p.get("ReportParameterValueSource"));
    const hidden = pyStr(p.has("IsHidden") ? p.get("IsHidden")! : (D(p.get("ReportParameter")).get("IsHidden") ?? "")).toLowerCase() === "true";
    const e = new Map<string, Cell>([["key", p.get("ReportParameterID") ?? null], ["label", p.get("DisplayName") || ""],
      ["type", src.get("DataType") || (p.get("DataType") ?? null)], ["default", src.has("DefaultValue") ? src.get("DefaultValue")! : (p.get("DefaultValue") ?? null)]]);
    if (hidden) e.set("hidden", true);
    if (truthy(src.get("StaticValues"))) e.set("values", (src.get("StaticValues") as Dict[]).map((v) => v.get("Value") ?? null));
    const es0 = truthy(src.get("EnumSources")) ? (src.get("EnumSources") as Dict[])[0] : null;
    if (es0) e.set("enum", es0.get("EnumSource") ?? null);
    if (es0 && truthy(es0.get("ValuesToExclude"))) e.set("exclude", es0.get("ValuesToExclude")!);
    if (truthy(src.get("EntitySources"))) e.set("ids_of", (src.get("EntitySources") as Dict[])[0].get("ModelSource") ?? null);
    if (truthy(src.get("AllowsMultipleValues"))) e.set("multi", true);
    if (truthy(src.get("IsRequired"))) e.set("required", true);
    return e;
  });
}

const pad = (n: number) => String(n).padStart(2, "0");
/** spec/ -> spec/index.json. verify: one GET pageSize=1 per list resource records which ones this user can read (status only). */
export async function buildIndex(specDir: string, get?: Get, log = console.log): Promise<void> {
  const t0 = Date.now(), mdir = path.join(specDir, "methods");
  const files = existsSync(mdir) ? readdirSync(mdir).map((f) => f.slice(0, -5)) : [];
  let ctrls = load(path.join(specDir, "controllers.json")) as string[] | undefined;
  if (!truthy(ctrls)) ctrls = files.sort(cmpStr);   // older spec dirs: methods file names are controller names
  const resources: Dict = new Map(), byModel: Dict = new Map(), docs: Dict = new Map();
  for (const c of ctrls!) {
    const methods = load(path.join(mdir, `${c}.json`)) as Dict[] | undefined;
    if (!truthy(methods)) continue;
    const [main, subs] = parseMethods(methods!);
    if (!main && !subs.size) continue;
    const r = new Map<string, Cell>([["model", main?.get("model") ?? null], ["list", main?.get("list") ?? false], ["by_id", main?.get("by_id") ?? false]]);
    if (subs.size) r.set("subs", subs);
    resources.set(c, r);
    const model = r.get("model");
    if (truthy(model)) { const k = pyStr(model!); byModel.set(k, [...((byModel.get(k) as Cell[]) ?? []), c]); }
    const terms = new Map<string, Cell>();   // search terms: name 5, model 4, sub-resource names 2, embeds 1.5, fields 1
    const add = (ws: string[], w: Cell) => { for (const t of ws) if (Number(terms.get(t) ?? 0n) < Number(w)) terms.set(t, w); };
    const mi = truthy(model) ? modelInfo(specDir, pyStr(model!)) : null;
    if (mi) {
      for (const f of Object.keys(mi.fields)) add(tokens(f), 1n);
      for (const e of mi.embeds) if (!e.includes(".")) add(tokens(e), 1.5);
      add(tokens(pyStr(model!)), 4n);
    }
    for (const s of subs.keys()) add(tokens(s), 2n);
    add(tokens(c), 5n); terms.set(c.toLowerCase(), 6n);
    docs.set(c, terms);
  }
  const reports: Cell[] = [];
  for (const r of ((load(path.join(specDir, "reports.json")) || []) as Dict[])) {
    const id = pyStr(r.get("ReportID")), name = pyStr(r.get("Name")), rep = D(load(path.join(specDir, "reports", `${id}.json`)));
    reports.push(new Map<string, Cell>([["id", id], ["name", name], ["category", rep.get("ReportCategoryID") ?? null], ["params", rep.size ? reportParams(rep) : null],
      ["terms", [...new Set([...tokens(name), name.toLowerCase().replaceAll(" ", "")])].sort(cmpStr)]]));
  }
  const enums = (load(path.join(specDir, "enums.json")) || []) as Cell[];
  if (get) {
    const status = await verifyResources(specDir, resources, get), n = new Map<string, number>();
    for (const [c, s] of status) { D(resources.get(c)).set("status", s); n.set(pyStr(s), (n.get(pyStr(s)) ?? 0) + 1); }
    log(`verify: ${JSON.stringify(Object.fromEntries(n))}`);
  }
  const d = new Date(), built = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const mdirs = path.join(specDir, "models");
  const idx = new Map<string, Cell>([["built", built], ["resources", resources], ["by_model", byModel], ["docs", docs], ["reports", reports], ["enums", enums],
    ["counts", new Map<string, Cell>([["resources", BigInt(resources.size)], ["reports", BigInt(reports.length)], ["enums", BigInt(enums.length)],
      ["models_on_disk", BigInt(existsSync(mdirs) ? readdirSync(mdirs).length : 0)]])]]);
  writeFileSync(path.join(specDir, "index.json"), dumps(idx, true));
  log(`index: ${resources.size} resources, ${reports.length} reports, ${enums.length} enums, ${((Date.now() - t0) / 1000).toFixed(1)}s -> ${path.join(specDir, "index.json")}`);
}

/** One GET pageSize=1 per list resource; the HTTP status (200 ok, 204 empty or no privilege, 4xx/5xx), never the data. */
async function verifyResources(specDir: string, resources: Dict, get: Get): Promise<Map<string, Cell>> {
  const out = new Map<string, Cell>(), cs = [...resources.keys()];
  await pool(cs, async (c) => {
    const r = D(resources.get(c));
    if (!truthy(r.get("list"))) { out.set(c, "no-list"); return; }
    const mi = truthy(r.get("model")) ? modelInfo(specDir, pyStr(r.get("model")!)) : null, p: Record<string, string> = { pageSize: "1" };
    const f0 = mi ? Object.keys(mi.fields)[0] : undefined;
    if (f0) p.fields = f0;
    try { out.set(c, BigInt((await get(`/${c}`, p, {})).status)); } catch (e) { out.set(c, (e as Error).constructor?.name ?? "Error"); }
  });
  return new Map(cs.map((c) => [c, out.get(c)!]));   // resource order, as before
}
