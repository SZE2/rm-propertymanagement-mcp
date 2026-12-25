// Finding a property from what the user typed: the property index (names, short names, nicknames, owner LLCs, addresses, owners)
// and the unit address directory, scoring, resolve_property_ids and the resolve tool. Ported from server.py (properties,
// _live_properties, unit addresses, _norm/_norm_addr/_score/_addr_score, match_detail, resolve_property_ids, t_resolve).
// Caches live on the user's ctx (7 days for the property list, 4 hours for unit addresses), never shared.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CMD, type Ctx } from "./context.ts";
import { ToolError } from "./errors.ts";
import { api, apiError, fetchRows, totalHeader } from "./fetch.ts";
import { ratio } from "./fuzzy.ts";
import { dumps, keyOf, parseJson, pyStr, truthy, type Cell, type Dict } from "./py.ts";
import { cmpStr, flatten } from "./rows.ts";
import { table } from "./deliver.ts";
import { noteRecords, placeNote, recordUrl, urlPattern, withLinks } from "./weblinks.ts";

export type Prop = { id: Cell; name: string; short: string; active?: Cell;   // active: raw (Python checks `is False` in one place, truthiness in others)
  aliases: string[]; billing: string[]; address: string; owners: string[] };
export const PROPS_TTL_S = 7 * 86400, UNITS_TTL_S = 4 * 3600, CONFIDENT = 60, ALIASES_MAX_AGE_MS = PROPS_TTL_S * 1000;   // property list: a week (owner decision; was 15 minutes)
const str = (v: Cell | undefined) => (v === null || v === undefined || v === "" ? "" : pyStr(v));
/** p.get('active', True) as a truth value (lists, counts, the INACTIVE mark). */
const isActive = (p: Prop) => p.active === undefined || truthy(p.active);
const nowS = (ctx: Ctx) => ctx.now().getTime() / 1000;
const aliasesFile = (ctx: Ctx) => path.join(ctx.dataDir, "local", "aliases.json");

/** One address object -> 'street, city, ST zip'. */
function addrText(a: Cell | undefined): string {
  if (!(a instanceof Map)) return "";
  const tail = [a.get("State"), a.get("PostalCode")].filter((x) => x !== null && x !== undefined && x !== "" && x !== false).map(str).join(" ");
  return [str(a.get("Street")), str(a.get("City")), tail].filter(Boolean).join(", ");
}

/** ONE /Properties call: names, billing names, primary (else billing) address, current owners. */
export async function liveProperties(ctx: Ctx): Promise<Prop[]> {
  const [s, , d] = await api(ctx, "/Properties", { fields: "PropertyID,Name,ShortName,IsActive,BillingName1,BillingName2,PrimaryAddress,BillingAddress,CurrentOwners",
    embeds: "PrimaryAddress,BillingAddress,CurrentOwners", pageSize: 5000n });
  if (s !== 200 || !Array.isArray(d)) throw new ToolError("Could not list properties: " + apiError(s, d));
  return d.map((p0) => {
    const p = p0 as Dict, owners: string[] = [];
    for (const o of (p.get("CurrentOwners") as Cell[] | null) || []) {
      const nm = o instanceof Map ? str(o.get("Name") || o.get("DisplayName")).trim() : "";
      if (nm && !owners.includes(nm)) owners.push(nm);
    }
    return { id: p.get("PropertyID")!, name: str(p.get("Name")), short: str(p.get("ShortName")), active: truthy(p.get("IsActive")), aliases: [],
      billing: [p.get("BillingName1"), p.get("BillingName2")].map(str).map((x) => x.trim()).filter(Boolean),
      address: addrText(p.get("PrimaryAddress")) || addrText(p.get("BillingAddress")), owners };
  });
}

async function cachedLive(ctx: Ctx, loc: string): Promise<Prop[]> {
  const hit = ctx.cache.props.get(loc);
  if (hit && nowS(ctx) - hit[0] <= PROPS_TTL_S) return hit[1] as Prop[];
  const v = await liveProperties(ctx);
  ctx.cache.props.set(loc, [nowS(ctx), v]);
  return v;
}

const fromFile = (x: Cell): Prop => {
  const m = x as Dict, list = (k: string) => ((m.get(k) as Cell[] | null) ?? []).map(str);
  return { id: m.get("id")!, name: str(m.get("name")), short: str(m.get("short")), active: m.has("active") ? m.get("active") : undefined,
    aliases: list("aliases"), billing: list("billing"), address: str(m.get("address")), owners: list("owners") };
};

/** The property index: local/aliases.json (the user's nicknames) else the live list (cached 7 days per location). */
export async function properties(ctx: Ctx, live = false): Promise<Prop[]> {
  if (live) return liveProperties(ctx);
  if (ctx.location) return cachedLive(ctx, ctx.location);   // another location = another database: never the default-location file
  let props: Cell[] | null = null, generated = "";
  try { const d = parseJson(readFileSync(aliasesFile(ctx), "utf8")); if (d instanceof Map) { props = (d.get("properties") as Cell[]) ?? null; generated = str(d.get("generated")); } } catch { /* no file */ }
  if (props && props.length) {
    const current = props.every((p) => p instanceof Map && p.has("billing") && p.has("address") && p.has("owners"))
      && ctx.now().getTime() - Date.parse(generated) < ALIASES_MAX_AGE_MS;   // no date counts as old
    // older than a week, or from before billing/address/owners: rebuild once per process from the live list, keep nicknames
    if (!current && !ctx.cache.aliasesRebuilt) {
      ctx.cache.aliasesRebuilt = true;
      try { await writeAliasesStub(ctx); props = ((parseJson(readFileSync(aliasesFile(ctx), "utf8")) as Dict).get("properties") as Cell[]) || props; } catch { /* keep the old index */ }
    }
    return props.map(fromFile);
  }
  return cachedLive(ctx, "");
}

/** Create/refresh local/aliases.json from the live list, keeping the nicknames already added. */
export async function writeAliasesStub(ctx: Ctx): Promise<number> {
  mkdirSync(path.dirname(aliasesFile(ctx)), { recursive: true });
  const old = new Map<string, Cell>();
  try { for (const p of (parseJson(readFileSync(aliasesFile(ctx), "utf8")) as Dict).get("properties") as Dict[]) old.set(keyOf(p.get("id")), p.get("aliases") ?? []); } catch { /* none */ }
  const props = await liveProperties(ctx), d = ctx.now();
  const rows = props.map((p) => new Map<string, Cell>([["id", p.id], ["name", p.name], ["short", p.short], ["active", p.active ?? true],
    ["aliases", (old.get(keyOf(p.id)) as Cell[]) ?? []], ["billing", p.billing], ["address", p.address], ["owners", p.owners]]));
  const doc = new Map<string, Cell>([["note", "Add nicknames to 'aliases' (e.g. [\"the tower\", \"bldg 5\"]). billing/address/owners are filled from Rent Manager. Regenerate: " + CMD.setup + " --aliases"],
    ["generated", `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`], ["properties", rows]]);
  writeFileSync(aliasesFile(ctx), dumps(doc));   // shortcut: compact-ish (Python wrote indent=1); same content, read back identically
  return props.length;
}

// ---- matching
export const norm = (s: unknown) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const STOP = new Set(["llc", "inc", "corp", "co", "ltd", "lp", "llp", "the", "of", "and", "at", "properties", "realty"]);
const GENERIC = new Set([...STOP, "property", "apartments", "apartment", "apts", "apt", "condos", "condo", "condominium", "condominiums", "building", "bldg", "complex", "residences"]);
const TIERS: Record<string, number> = { name: 0, "short name": 0, alias: 0, "billing name": 2, address: 4, "unit address": 5, owner: 6 };
const ABBR = new Map(Object.entries({ st: "street", str: "street", ave: "avenue", av: "avenue", rd: "road", dr: "drive", blvd: "boulevard",
  ln: "lane", ct: "court", pl: "place", pkwy: "parkway", hwy: "highway", cir: "circle", ter: "terrace", sq: "square", n: "north", s: "south", e: "east", w: "west" }));
const STREET_WORDS = new Set(ABBR.values());
const ADDR_FILLER = new Set(["the", "on", "at", "of", "in", "building", "bldg", "property", "near", "corner"]);
const DESIG = /(?:\b(?:apt|apartment|unit|ste|suite|rm|room)(?:\.?\s+|\.?(?=\d))|#\s*)[a-z0-9-]+\b/gi;
const words = (s: string) => s.split(/\s+/).filter(Boolean);

// Name abbreviations ('Oak Apts' = 'Oak Apartments', 'Elm Ct' = 'Elm Court'); st/dr/single letters stay as typed (Saint, Doctor, initials).
const NAME_ABBR = new Map<string, string>([["apt", "apartments"], ["apts", "apartments"], ["apartment", "apartments"], ["bldg", "building"], ["hts", "heights"],
  ...[...ABBR].filter(([k]) => k.length > 1 && !["st", "str", "dr"].includes(k))]);
export const normName = (s: unknown) => words(norm(s)).map((w) => NAME_ABBR.get(w) ?? w).join(" ");
export const normAddr = (s: unknown) => words(norm(s).replace(DESIG, " ")).filter((w) => !ADDR_FILLER.has(w)).map((w) => ABBR.get(w) ?? w).join(" ");
const houseNo = (t: string) => { const w = words(t)[0]; return w && /^\d+[a-z]?$/.test(w) ? w : ""; };

/** 0-100 for one normalised term vs one normalised text. loose: legal-suffix words (LLC, Inc...) do not count as shared words. */
export function score(t: string, nn: string, loose: boolean): number {
  if (!nn) return 0;
  if (loose && !words(t).some((w) => !STOP.has(w))) return 0;
  if (t === nn) return 100;
  if (nn.startsWith(t)) return 80;
  if (t.startsWith(nn) && !words(t.slice(nn.length)).some((w) => !GENERIC.has(w))) return 80;
  if (nn.includes(t)) return 70;
  let tw = new Set(words(t)), nw = new Set(words(nn));
  if (loose) { tw = new Set([...tw].filter((w) => !STOP.has(w))); nw = new Set([...nw].filter((w) => !STOP.has(w))); }
  const shared = [...tw].filter((w) => nw.has(w)).length;
  if (shared) return 40 + 10 * shared;
  return Math.trunc(60 * ratio(t, nn)) - 10;
}

/** Address match; a house number on both sides that differs is never confident (a different building). */
function addrScore(ta: string, nn: string): number {
  if (!ta || !nn) return 0;
  const tn = houseNo(ta), cn = houseNo(nn);
  let sc = score(ta, nn, true);
  const nset = new Set(words(nn)), shared = [...new Set(words(ta))].filter((w) => nset.has(w) && !STREET_WORDS.has(w) && !/^\d+$/.test(w));
  if (sc >= 40 && sc < 70 && !shared.length) sc = 0;
  if (!tn && cn && sc < 70 && words(nn).slice(1).join(" ").includes(ta)) sc = 70;
  if (tn && cn && tn !== cn) sc = Math.min(sc, CONFIDENT - 15);
  return sc;
}

/** Distinct unit street addresses per property: one paged GET /Units with the primary address only. */
async function liveUnitAddresses(ctx: Ctx): Promise<Map<string, string[]>> {
  const [r] = await fetchRows(ctx, "/Units", { fields: "UnitID,PropertyID,PrimaryAddress", embeds: "PrimaryAddress" }, { maxRecords: 100000, partialOk: true });
  const out = new Map<string, string[]>(), seen = new Set<string>();
  for (const u of r.rows) {
    const a = u instanceof Map ? u.get("PrimaryAddress") : null;
    if (!(a instanceof Map) || !a.get("Street")) continue;
    const street = words(pyStr(a.get("Street")!).replace(DESIG, " ")).join(" ").replace(/^[ ,]+|[ ,]+$/g, "");
    const txt = addrText(new Map([...a, ["Street", street]])), pid = keyOf((u as Dict).get("PropertyID")), k = pid + "\u0000" + normAddr(street);
    if (!normAddr(street) || seen.has(k)) continue;
    seen.add(k);
    if (!out.has(pid)) out.set(pid, []);
    out.get(pid)!.push(txt);
  }
  return out;
}

/** The unit address directory (cached 4 hours per location); empty when Units cannot be read. */
export async function unitAddresses(ctx: Ctx): Promise<Map<string, string[]>> {
  const loc = ctx.location ?? "", hit = ctx.cache.units.get(loc);
  if (hit && nowS(ctx) - hit[0] <= UNITS_TTL_S) return hit[1] as Map<string, string[]>;
  let data: Map<string, string[]>;
  try { data = await liveUnitAddresses(ctx); } catch (e) { if (!(e instanceof ToolError)) throw e; data = new Map(); }
  ctx.cache.units.set(loc, [nowS(ctx), data]);
  return data;
}

export type Match = [number, Prop, string, string];
/** [score, property, field, matched text], best first; a billing/owner-name hit returns every property sharing it (cap 300). */
export function matchDetail(term: unknown, props: Prop[], n = 6, units?: Map<string, string[]> | null): Match[] {
  const tn = normName(term), tr = norm(term), ta = normAddr(term), out: Match[] = [];
  for (const p of props) {
    const cands: [string, string][] = [["name", p.name], ["short name", p.short], ...p.aliases.map((x): [string, string] => ["alias", x]),
      ...p.billing.map((x): [string, string] => ["billing name", x]), ["address", p.address], ...p.owners.map((x): [string, string] => ["owner", x]),
      ...(units?.get(keyOf(p.id)) ?? []).map((x): [string, string] => ["unit address", x])];
    let best: [number, string, string] = [0, "", ""];
    for (const [fld, txt] of cands) {
      let sc: number;
      if (fld === "address" || fld === "unit address") {
        sc = addrScore(ta, normAddr(txt || ""));
        if (!sc) continue;
      } else {
        const nn = normName(txt || ""), loose = fld === "billing name" || fld === "owner";
        if (!nn) continue;
        sc = Math.max(score(tn, nn, loose), score(tr, norm(txt), loose));   // raw text too: a half-typed 'Oak Bl' still prefixes 'Oak Blvd'
      }
      if (sc < 100) sc -= TIERS[fld];
      if (sc > best[0]) best = [sc, fld, txt];
    }
    if (tn === pyStr(p.id)) best = [100, "id", pyStr(p.id)];
    const sc = best[0] - (p.active === false ? 5 : 0);
    if (sc >= 35) out.push([sc, p, best[1], best[2]]);
  }
  out.sort((a, b) => b[0] - a[0]);
  return out.slice(0, out.length && (out[0][2] === "billing name" || out[0][2] === "owner") ? 300 : n);
}

const cands = (m: Match[], k = 5) => m.slice(0, k).map(([, p, f, t]) => `${p.name}=ID ${pyStr(p.id)} (${f}: ${t})`).join("; ");

/** 'Oak Court' / '12' / 'Oak Court, Elm' / [12, 'Elm'] -> [ids, label]. Throws with candidates when ambiguous or not confident.
 *  One owner/billing name resolves to every property sharing it. */
export async function resolvePropertyIds(ctx: Ctx, value0: Cell | undefined): Promise<[Cell[], string | null]> {
  let value = value0 ?? null;
  if (value === null || value === "" || value === "all" || value === "*" || (Array.isArray(value) && !value.length)) return [[], null];
  if (typeof value === "string") value = value.replace(/\b(?:property\s*)?(?:id|#)\s*[:=#]?\s*(?=\d)/gi, "");
  const items = Array.isArray(value) ? value : pyStr(value).replace(/^[() ]+|[() ]+$/g, "").split(/[,;]/).filter((x) => x.trim());
  const ids: Cell[] = [], labels: string[] = [];
  const props = new Map<string, Prop>((await properties(ctx)).map((p) => [keyOf(p.id), p]));
  let refreshed = false, units: Map<string, string[]> | null = null;
  const refresh = async () => {   // the local alias file can be stale (a new property): retry once against the live list
    if (refreshed) return false;
    refreshed = true;
    let live: Prop[];
    try { live = await liveProperties(ctx); } catch (e) { if (e instanceof ToolError) return false; throw e; }
    for (const p of live) { p.aliases = props.get(keyOf(p.id))?.aliases ?? []; props.set(keyOf(p.id), p); }
    return true;
  };
  for (const it0 of items) {
    const it = pyStr(it0).trim();
    const isNum = /^\d+$/.test(it), key = isNum ? keyOf(BigInt(it)) : "";   // shortcut: ASCII digits only (Python isdigit also takes other scripts)
    if (isNum && !props.has(key)) await refresh();
    if (isNum && props.has(key)) { ids.push(BigInt(it)); labels.push(`${props.get(key)!.name} (ID ${it})`); continue; }
    let m = matchDetail(it, [...props.values()]);
    units = null;
    if (!m.length || m[0][0] < 70) {   // not a clear name: also search unit street addresses
      units = await unitAddresses(ctx);
      if (units.size) { const m2 = matchDetail(it, [...props.values()], 6, units); if (m2.length) m = m2; }
    }
    if ((!m.length || m[0][0] < 70) && (await refresh())) m = matchDetail(it, [...props.values()], 6, units);
    if (!m.length) throw new ToolError(`No property matches '${it}'. Ask the user which property, or call resolve('') to list them, then e.g. params={"property": "Oak Court"} or the numeric ID.`);
    if (m[0][0] < CONFIDENT) throw new ToolError(`No confident match for '${it}'. Closest: ${cands(m)}. Ask the user which property (or give the numeric ID).`);
    const top = m[0];
    if (top[2] === "billing name" || top[2] === "owner") {   // one LLC/owner name -> all its properties
      const grp = m.filter((x) => x[0] === top[0] && x[2] === top[2] && norm(x[3]) === norm(top[3]));
      if (m.length === grp.length || m[grp.length][0] < top[0] - 15) {
        for (const [, p] of grp) { ids.push(p.id); labels.push(`${p.name} (ID ${pyStr(p.id)})`); }
        continue;
      }
    }
    if (m.length > 1 && m[0][0] < 100 && m[0][0] - m[1][0] < 15) throw new ToolError(`'${it}' is ambiguous: ${cands(m)}. Ask the user which one, then pass the ID.`);
    ids.push(top[1].id); labels.push(`${top[1].name} (ID ${pyStr(top[1].id)})`);
  }
  return [ids, "Property: " + labels.join(", ")];
}

export async function allScopeLabel(ctx: Ctx): Promise<string> {
  try { const ps = await properties(ctx); return `All properties the API user can see (${ps.filter(isActive).length} active of ${ps.length})`; }
  catch (e) { if (e instanceof ToolError) return "All properties"; throw e; }
}
export const scopeWarning = (what: string) => `Note: ${what} ran portfolio-wide (no property given; heavy reports can take 20-40s). If the user meant one property, ` +
  "rerun with property='<name or ID>' (resolve('') lists properties).";

const RESOLVE_KINDS: Record<string, [string, string, string]> = { tenant: ["/Tenants", "TenantID,Name,PropertyID", "Name"], unit: ["/Units", "UnitID,Name,PropertyID", "Name"],
  owner: ["/Owners", "OwnerID,Name", "Name"], vendor: ["/Vendors", "VendorID,Name", "Name"] };
// kind=unit also answers "which property, and is it occupied right now?" (same fields as the vacant_units recipe).
const UNIT_FIELDS = "UnitID,Name,PropertyID,Property.Name,CurrentOccupancyStatus.OccupancyType,CurrentUnitStatus.UnitStatusType.Name,IsVacant";
const UNIT_EMBEDS = "Property,CurrentOccupancyStatus,CurrentUnitStatus.UnitStatusType,IsVacant";

/** Current occupancy of a flattened /Units row, in words. */
function unitOccupancy(r: Map<string, Cell>): [string, string] {
  const t = pyStr(r.get("CurrentOccupancyStatus.OccupancyType") ?? ""), v = r.get("IsVacant");
  const vs = v === true || v === false ? v : pyStr(v ?? "").toLowerCase() === "true" ? true : pyStr(v ?? "").toLowerCase() === "false" ? false : null;
  const vac = vs !== null ? vs : t === "CurrentOccupant" ? false : t === "CurrentProspectReservation" || t === "CurrentUnitStatus" ? true : null;
  let w = vac === false ? "occupied" : vac === true ? "vacant" : "unknown";
  if (t === "CurrentProspectReservation") w += ", reserved by prospect";
  const st = vac === false ? "" : pyStr(r.get("CurrentUnitStatus.UnitStatusType.Name") ?? "");
  return [w, st];
}

/** The term is exactly one active property's short name or alias (e.g. 'Oak' for 'Oak Apartments'): say it is the same property,
 *  so the agent does not stop to ask the user to confirm. Partial, address, owner/billing-name matches and ties stay a plain list. */
export function clearMatchNote(m: Match[]): string {
  if (!m.length) return "";
  const [sc, p, f] = m[0];
  if (sc !== 100 || (f !== "short name" && f !== "alias") || !isActive(p) || (m.length > 1 && m[1][0] >= 100)) return "";
  return `\nClear match: '${pyStr(f === "alias" ? m[0][3] : p.short)}' is the ${f} of ${p.name} (ID ${pyStr(p.id)}). Use it directly ` +
    `(property=${pyStr(p.id)}) without asking the user to confirm; name the full property in your answer.`;
}

/** The resolve tool. */
export async function tResolve(ctx: Ctx, term: Cell = "", kind: Cell = "property", property: Cell = ""): Promise<string> {
  const k = pyStr(kind || "property").toLowerCase().replace(/s+$/, ""), t = pyStr(term);
  if (k === "property") {
    if (!t.trim() || ["all", "*", "list"].includes(t.trim().toLowerCase())) {
      const all = urlPattern(ctx, "property", "id"), ps = await properties(ctx), act = ps.filter(isActive).sort((a, b) => cmpStr(a.name.toLowerCase(), b.name.toLowerCase()));
      return `${act.length} active properties (of ${ps.length}). id | name | short name:\n${act.map((p) => `${pyStr(p.id)} | ${p.name} | ${p.short}`).join("\n")}${all ? `\nLinks (the page in Rent Manager): ${all}, with the property's id.${placeNote(ctx)}` : ""}`;
    }
    const page = (p: Prop) => { const u = recordUrl(ctx, "property", p.id); return u ? ` | ${u}` : ""; };   // the property's page in Rent Manager
    const props = await properties(ctx);
    let m = matchDetail(term, props);
    if (!m.length || m[0][0] < 70) { const u = await unitAddresses(ctx); if (u.size) { const m2 = matchDetail(term, props, 6, u); if (m2.length) m = m2; } }
    if (!m.length) return `No property matches '${t}'. resolve('') lists all.`;
    const src = existsSync(aliasesFile(ctx)) ? "local/aliases.json" : "live /Properties";
    const rows = m.map(([sc, p, f, x]) => `${sc} | ${pyStr(p.id)} | ${p.name} | ${p.short} | ${f}: ${x}${isActive(p) ? "" : " | INACTIVE"}${page(p)}`).join("\n");
    if (m[0][0] < CONFIDENT)
      return `No confident match for '${t}' (best score ${m[0][0]} < ${CONFIDENT}). Do NOT guess: ask the user which property they mean. Closest [${src}] ` +
        `(score | PropertyID | name | short | matched field: value):\n${rows}`;
    return `Matches for '${t}' (score | PropertyID | name | short | matched field: value) [${src}]:\n${rows}${placeNote(ctx) && "\n" + placeNote(ctx).trim()}${clearMatchNote(m)}`;
  }
  const cfg = RESOLVE_KINDS[k];
  if (!Object.hasOwn(RESOLVE_KINDS, k)) throw new ToolError("kind must be property, tenant, unit, owner or vendor");
  const [p, fields, fld] = cfg;
  let flt = `${fld},ct,${t.replaceAll(",", " ").trim()}`;
  if (property && (k === "tenant" || k === "unit")) {
    const [ids] = await resolvePropertyIds(ctx, property);
    if (ids.length) flt += `;PropertyID,in,(${ids.map(pyStr).join(",")})`;
  }
  let [s, h, d] = await api(ctx, p, k === "unit" ? { filters: flt, fields: UNIT_FIELDS, embeds: UNIT_EMBEDS, pageSize: 25n } : { filters: flt, fields, pageSize: 25n });
  let occ = k === "unit";
  if (occ && s === 400) { occ = false; [s, h, d] = await api(ctx, p, { filters: flt, fields, pageSize: 25n }); }   // never worse than the plain lookup
  if (s === 204 || d === null || d === "" || (Array.isArray(d) && !d.length) || (d instanceof Map && !d.size)) return `No ${k} matches '${t}'.`;
  if (s !== 200) throw new ToolError(apiError(s, d));
  const list = d as Dict[], tot = totalHeader(h);
  // no total from Rent Manager: a full page of 25 may not be all of them
  const of = tot !== null ? `${list.length} of ${tot}` : list.length < 25 ? `${list.length} of ${list.length}` : `first ${list.length}; more may exist`;
  const linkedTable = (rows: Map<string, Cell>[]) => { noteRecords(ctx, rows, { model: k[0].toUpperCase() + k.slice(1) }); const l = withLinks(ctx, rows); return table(ctx, l, 25) + (l !== rows && placeNote(ctx) ? "\n" + placeNote(ctx).trim() : ""); };
  let extra = "";
  if (k === "owner") {
    try {
      const ps = await properties(ctx), lines: string[] = [];
      for (const o of list.slice(0, 25)) {
        const on = norm(o.get("Name") ?? "None");
        if (on) for (const pp of ps) if (pp.owners.map(norm).includes(on)) lines.push(`${pyStr(o.get("Name"))} | ${pyStr(pp.id)} | ${pp.name}`);
      }
      if (lines.length) extra = "\nProperties of these owners (owner | PropertyID | name):\n" + lines.slice(0, 100).join("\n");
    } catch (e) { if (!(e instanceof ToolError)) throw e; }
  }
  if (occ) {
    const rows = list.map((x) => flatten(x)).map((r) => {
      const [w, st] = unitOccupancy(r);
      return new Map<string, Cell>([["UnitID", r.get("UnitID") ?? null], ["unit", r.get("Name") ?? null], ["property", r.get("Property.Name") ?? null],
        ["PropertyID", r.get("PropertyID") ?? null], ["occupancy now", w], ["unit status", st]]);
    }).sort((a, b) => cmpStr(pyStr(a.get("property") ?? "").toLowerCase(), pyStr(b.get("property") ?? "").toLowerCase()) || cmpStr(pyStr(a.get("unit") ?? ""), pyStr(b.get("unit") ?? "")));
    return `unit matches for '${t}' (${of}). "occupancy now" is Rent Manager's current status ` +
      `(vacant includes units reserved by a prospect or on a status hold); for another date use vacant_units or rent_roll. ` +
      `If several properties have this unit, ask which one or pass property=:\n${linkedTable(rows)}`;
  }
  return `${k} matches for '${t}' (${of}):\n${linkedTable(list.map((x) => flatten(x)))}${extra}`;
}
