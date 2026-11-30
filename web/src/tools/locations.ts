// `locations`, ported from the Python engine (server.py t_locations / load_locations): same text, now served by the TS server.
import { RmClient, SessionExpired } from "../rm.ts";

type Loc = { id: string; name: string; friendly: string; isDefault: boolean };

export async function locationsText(rm: RmClient, token: string, userLocation: string): Promise<string> {
  const t0 = Date.now();
  const r = await rm.get("/Current/Locations", token, { params: { fields: "LocationID,Name,FriendlyName,IsMainLocation" } });   // no location header (RM docs)
  if (r.status !== 200 || !Array.isArray(r.body)) throw new Error(`Could not list locations: HTTP ${r.status}`);
  const d = r.body as { LocationID: number; Name?: string; FriendlyName?: string; IsMainLocation?: boolean }[];
  const main = d.filter((x) => x.IsMainLocation).map((x) => String(x.LocationID));
  const dflt = userLocation || main[0] || (d.length === 1 ? String(d[0].LocationID) : "");
  const locs: Loc[] = d.map((x) => ({ id: String(x.LocationID), name: x.Name || x.FriendlyName || `Location ${x.LocationID}`, friendly: x.FriendlyName || "",
    isDefault: String(x.LocationID) === dflt }));
  const probe = async (l: Loc) => {
    try {
      const p = await rm.get("/Properties", token, { params: { fields: "PropertyID", pageSize: 1 }, location: l.id });
      return [200, 204].includes(p.status) ? "yes" : [401, 403].includes(p.status) ? `NO (HTTP ${p.status}: this API user has no access)` : `unknown (HTTP ${p.status})`;
    } catch (e) {
      if (e instanceof SessionExpired) throw e;
      return `unknown (${(e as Error).name})`;
    }
  };
  const acc: string[] = [];
  for (let i = 0; i < Math.min(locs.length, 30); i += 4) acc.push(...(await Promise.all(locs.slice(i, i + 4).map(probe))));   // 4 at a time, like the engine
  const lines = ["LocationID|name|default|accessible"];
  locs.forEach((l, i) => lines.push(`${l.id}|${l.name}${l.friendly && l.friendly !== l.name ? ` (${l.friendly})` : ""}|${l.isDefault ? "yes" : ""}|${acc[i] ?? ""}`));
  lines.push("Each location is a separate database: PropertyID/UnitID/TenantID values repeat across locations. Pass location='<name or id>' to any tool; " +
    "omit it for the default. Scope lines name a non-default location.");
  lines.push(`Scope: locations visible to this API user (${locs.length})\n(${((Date.now() - t0) / 1000).toFixed(1)}s, live)`);
  return lines.join("\n");
}
