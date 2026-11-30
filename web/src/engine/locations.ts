// Rent Manager locations (each one a separate database): the list (cached per user), a location argument -> location, the
// locations tool and the Scope tag for a non-default location. Ported from server.py load_locations / resolve_location /
// t_locations / tag_location.
import type { Ctx } from "./context.ts";
import { ToolError } from "./errors.ts";
import { api, apiError } from "./fetch.ts";
import { fixed, pyStr, type Dict } from "./py.ts";

export type Loc = { id: string; name: string; friendly: string; default: boolean };
const KEY = "\u0000locations";

/** [{id, name, friendly, default}] from /Current/Locations, asked WITHOUT a location header (Rent Manager's docs). */
export async function loadLocations(ctx: Ctx, force = false): Promise<Loc[]> {
  const hit = ctx.cache.props.get(KEY);
  if (hit && !force) return hit[1] as Loc[];
  const [s, , d] = await api({ ...ctx, location: undefined }, "/Current/Locations", { fields: "LocationID,Name,FriendlyName,IsMainLocation" });
  if (s !== 200 || !Array.isArray(d)) throw new ToolError(`Could not list locations: ${apiError(s, d)}`);
  const rows = d as Dict[], str = (v: unknown) => (v === null || v === undefined || v === "" || v === false ? "" : pyStr(v as never));
  const main = rows.filter((x) => x.get("IsMainLocation")).map((x) => pyStr(x.get("LocationID") ?? null));
  const dflt = (ctx.userLocation ?? "").trim() || main[0] || (rows.length === 1 ? pyStr(rows[0].get("LocationID") ?? null) : "");
  const locs = rows.map((x) => { const id = pyStr(x.get("LocationID") ?? null);
    return { id, name: str(x.get("Name")) || str(x.get("FriendlyName")) || `Location ${id}`, friendly: str(x.get("FriendlyName")), default: id === dflt }; });
  ctx.cache.props.set(KEY, [0, locs]);
  return locs;
}

/** Name (exact, then unique partial) or LocationID -> location; unknown -> ToolError listing the choices. */
export async function resolveLocation(ctx: Ctx, v: unknown): Promise<Loc> {
  const locs = await loadLocations(ctx), t = String(v).trim();
  let hit = locs.filter((l) => l.id === t);
  if (!hit.length) hit = locs.filter((l) => [l.name.toLowerCase(), l.friendly.toLowerCase()].includes(t.toLowerCase()));
  if (!hit.length && t) {
    hit = locs.filter((l) => l.name.toLowerCase().includes(t.toLowerCase()) || l.friendly.toLowerCase().includes(t.toLowerCase()));
    if (hit.length > 1) throw new ToolError(`Location '${t}' is ambiguous: ${hit.map((l) => `${l.name} (ID ${l.id})`).join("; ")}`);
  }
  if (!hit.length) throw new ToolError(`Unknown location '${t}'. Locations: ${locs.map((l) => `${l.name} (ID ${l.id})${l.default ? ", default" : ""}`).join("; ") || "(none)"}. (Each location is a separate database.)`);
  return hit[0];
}

/** The locations tool: every location with whether this API user can read it. */
export async function tLocations(ctx: Ctx): Promise<string> {
  const t0 = ctx.now().getTime(), locs = await loadLocations(ctx, true);
  const probe = async (l: Loc) => {
    try { const [s] = await api({ ...ctx, location: l.id }, "/Properties", { fields: "PropertyID", pageSize: 1n }); return [200, 204].includes(s) ? "yes" : [401, 403].includes(s) ? `NO (HTTP ${s}: this API user has no access)` : `unknown (HTTP ${s})`; }
    catch (e) { return `unknown (${(e as Error).name})`; }
  };
  const acc: string[] = [];
  for (let i = 0; i < Math.min(locs.length, 30); i += 4) acc.push(...(await Promise.all(locs.slice(i, Math.min(i + 4, 30)).map(probe))));   // 4 at a time
  const lines = ["LocationID|name|default|accessible", ...locs.map((l, i) => `${l.id}|${l.name}${l.friendly && l.friendly !== l.name ? ` (${l.friendly})` : ""}|${l.default ? "yes" : ""}|${acc[i] ?? ""}`)];
  lines.push("Each location is a separate database: PropertyID/UnitID/TenantID values repeat across locations. Pass location='<name or id>' to any tool; omit it for the default. Scope lines name a non-default location.");
  lines.push(`Scope: locations visible to this API user (${locs.length})\n(${fixed((ctx.now().getTime() - t0) / 1000, 1)}s, live)`);
  return lines.join("\n");
}

/** Names a non-default location in every 'Scope:' line (or appends one). */
export function tagLocation(text: string, loc: Loc): string {
  const tag = `[Location ${loc.name}, ID ${loc.id}]`;
  return text.includes("Scope: ") ? text.replaceAll("Scope: ", `Scope: ${tag} `) : `${text}\nScope: ${tag}`;
}
