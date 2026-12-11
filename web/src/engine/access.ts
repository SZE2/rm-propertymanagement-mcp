// What the write-test login may change (read-only: GETs only). The table is written by hand from what was seen live (local/loop/RM-FACTS.md):
// basis "proven" = a real write succeeded or was refused naming the privilege; "expected" = from the privilege's name, not tried; "unknown" = no privilege known.
import type { Ctx } from "./context.ts";

type Flag = "IsView" | "IsEdit" | "IsAdd" | "IsOn";
type Action = { key: string; label: string; status: "available" | "planned" | "not offered"; need: { privilege: string; flag: Flag } | null; basis: "proven" | "expected" | "unknown"; note?: string; unproven?: true };
const need = (privilege: string, flag: Flag) => ({ privilege, flag });
export const ACTIONS: Action[] = [
  { key: "unit_custom_fields", label: "unit custom fields", status: "available", need: need("Units", "IsEdit"), basis: "proven", note: "writes work with Units View+Add+Edit; that Edit is the one needed is inferred" },
  { key: "tenant_custom_fields", label: "tenant custom fields", status: "available", need: need("Customers", "IsEdit"), basis: "proven" },
  { key: "property_custom_fields", label: "property custom fields", status: "available", need: need("Properties", "IsEdit"), basis: "proven" },
  { key: "prospect_custom_fields", label: "prospect custom fields", status: "available", need: need("Prospects", "IsEdit"), basis: "proven" },
  { key: "tenant_note", label: "add a note to a tenant", status: "available", need: need("Customer History / Notes", "IsAdd"), basis: "proven", note: "worked live without Customers Edit" },
  { key: "unit_note", label: "add a note to a unit", status: "available", need: need("Unit History / Notes", "IsAdd"), basis: "proven" },
  { key: "property_note", label: "add a note to a property", status: "available", need: need("Property History / Notes", "IsAdd"), basis: "proven" },
  { key: "prospect_note", label: "add a note to a prospect", status: "available", need: need("Prospect History / Notes", "IsAdd"), basis: "proven" },
  // the API's privilege list (/Privileges) has no market rent privilege, so the one the program names cannot be checked here
  { key: "unit_market_rent", label: "unit market rent", status: "available", need: need("Units", "IsEdit"), basis: "expected", unproven: true,
    note: "not enough: a live POST was refused (HTTP 403) with Units Edit held; Rent Manager's 'Modify market rent' (admin screen: Recurring Charges / Market Rent > Modify market rent) is probably needed too, and the API does not list it" },
  { key: "edit_tenant", label: "edit tenant fields", status: "planned", need: need("Customers", "IsEdit"), basis: "expected" },
  { key: "edit_unit", label: "edit unit fields", status: "available", need: need("Units", "IsEdit"), basis: "proven" },
  { key: "issue_create", label: "create a service issue", status: "planned", need: need("Issues", "IsAdd"), basis: "expected" },
  { key: "issue_edit", label: "edit a service issue", status: "planned", need: need("Issues", "IsEdit"), basis: "expected" },
  { key: "meter_reading_enter", label: "enter meter readings", status: "available", need: need("Metered utilities", "IsOn"), basis: "expected", unproven: true },
  { key: "meter_reading_correct", label: "correct a meter reading", status: "available", need: need("Change current read value and date", "IsOn"), basis: "expected", unproven: true },
  // the login's privilege list has "Meter types" (View, Edit) and "Metered utilities" (On) (write_access, live 2026-12-11)
  { key: "meter_types", label: "read meter types", status: "available", need: need("Meter types", "IsView"), basis: "expected" },
  { key: "meter_add", label: "put a meter on a unit", status: "available", need: need("Metered utilities", "IsOn"), basis: "expected", unproven: true,
    note: "probably also \"Change previous read value and date\" and \"Change meter type associated with a unit\" (admin screen: Utilities)" },
  { key: "meter_type_setup", label: "set up an MU-Plus meter type (units, rate variables, rates, calculations, statement fields)", status: "available", need: need("Meter types", "IsEdit"), basis: "expected", unproven: true,
    note: "a new rate variable, rate or row may need \"Meter types\": Add too; only the meter types in RM_WRITE_METER_TYPES" },
  // post_utility_readings: one call of the workflow endpoint /Utilities/PostUtilities (money); a posting rollback is never offered
  { key: "post_utility_charges", label: "post utility charges", status: "available", need: need("Post utility information", "IsOn"), basis: "expected", unproven: true,
    note: "also \"Metered utilities\": On; that \"Customer transactions\": Add is needed too (the posting creates charges) is a GUESS; \"Posting Rollback\": the API answers an error without it although the posting is made (live 2026-12-11); only the utilities in RM_WRITE_UTILITIES" },
  // comment_utility_charges (and post_utility_readings after a posting): a posted charge sent back whole with a new comment; never tried live
  { key: "utility_charge_comment", label: "set the comment of a utility charge", status: "available", need: need("Customer transactions", "IsEdit"), basis: "unknown", unproven: true,
    note: "a GUESS from the program's tenant transactions privilege; the API's privilege list does not have it, so it cannot be checked here" },
  // the API's privilege list (/Privileges, read live 2026-12-11) has no recurring charge privilege (only "Import Recurring Charges")
  { key: "recurring_charges", label: "recurring charges", status: "available", need: null, basis: "unknown", unproven: true,
    note: "the program's privilege is 'Recurring charges': Add / Edit (admin screen: Recurring Charges / Market Rent > Recurring charges); the API's privilege list has no such name, so it is learned by trying on the test property" },
  // a live charge was refused "Insufficient privileges. Required privilege: Customer transactions." (2026-12-11); /Privileges does not list that name
  { key: "post_charge", label: "post a charge", status: "available", need: need("Customer transactions", "IsAdd"), basis: "proven", unproven: true,
    note: "named by Rent Manager when it refused a live charge; the API's privilege list does not have it, so it cannot be checked here" },
  { key: "credit_tenant", label: "credit a tenant", status: "available", need: need("Allow to credit customers", "IsOn"), basis: "expected", unproven: true,
    note: "probably also \"Customer transactions\": Add (admin screen: Receivables > Tenant transactions), as for a charge" },
  { key: "import_charges", label: "import charges", status: "planned", need: need("Import Charges", "IsOn"), basis: "expected" },
  { key: "import_recurring_charges", label: "import recurring charges", status: "planned", need: need("Import Recurring Charges", "IsOn"), basis: "expected" },
  { key: "payments", label: "payments", status: "planned", need: null, basis: "unknown" },
];
// held by the login but never used by this server, and risky (plus every Delete flag)
const RISKY: [string, Flag][] = [["User defined fields", "IsAdd"], ["User defined fields", "IsEdit"], ["Post security deposit interest", "IsOn"], ["Rollback utility readings", "IsOn"]];
const WORD: Record<string, string> = { IsView: "View", IsEdit: "Edit", IsAdd: "Add", IsOn: "On", IsDelete: "Delete" };
// Rent Manager's admin screen (Privileges) names, where they differ from the API's and are known
const SCREEN: Record<string, string> = { customers: "Tenants / Prospects > Tenants", prospects: "Tenants / Prospects > Prospects", properties: "Properties / Units > Properties",
  units: "Properties / Units > Units", issues: "Service Manager > Issues", "allow to credit customers": "Receivables > Allow to credit tenants", "customer transactions": "Receivables > Tenant transactions", "customer history / notes": "History > Tenant History / Notes",
  "meter types": "Utilities > Meter types", "metered utilities": "Utilities > Metered utilities" };
const screen = (p: string) => { const s = SCREEN[norm(p)] ?? (/ history \/ notes$/.test(norm(p)) ? `History > ${p.trim()}` : ""); return s ? ` (admin screen: ${s})` : ""; };

type Priv = { Description?: string; PrivilegeCategoryID?: unknown } & Record<string, unknown>;
export type AccessLine = { state: "OK" | "MISSING" | "UNKNOWN" | "INFO"; available: boolean; text: string };
export type Access = { lines: AccessLine[]; enable: string[]; extra: string[] };
const norm = (s: unknown) => String(s ?? "").trim().toLowerCase();

/** One GET's rows, or the reason it failed (Rent Manager's UserMessage when it gives one). */
async function rows(ctx: Ctx, p: string, params: Record<string, string>): Promise<Priv[] | string> {
  try {
    const r = await ctx.rmGet!(p, params, {});
    if (r.status === 204) return [];
    let d: any = null; try { d = JSON.parse(r.text); } catch { /* not JSON */ }
    if (r.status !== 200) return `HTTP ${r.status}${d?.UserMessage ? `: ${d.UserMessage}` : ""}`;
    return Array.isArray(d) ? d : "the answer was not a list";
  } catch (e) { return (e as Error).message; }
}

export async function writeAccess(ctx: Ctx): Promise<Access> {
  const lines: AccessLine[] = [], enable = new Set<string>(), extra: string[] = [];
  const [eff, offered, props] = await Promise.all([rows(ctx, "/Current/EffectiveUserPrivileges", { pageSize: "1000" }), rows(ctx, "/Privileges", { pageSize: "1000" }), rows(ctx, "/Properties", { fields: "PropertyID", pageSize: "1000" })]);
  const by = (l: Priv[]) => new Map(l.map((x) => [norm(x.Description), x]));
  const mine = typeof eff === "string" ? null : by(eff), exists = typeof offered === "string" ? null : by(offered);
  if (!mine) lines.push({ state: "UNKNOWN", available: true, text: `UNKNOWN the login's privileges could not be read (/Current/EffectiveUserPrivileges: ${eff}); every action below is UNKNOWN` });
  for (const a of ACTIONS) {
    const tag = `${a.label} (${a.status}${a.basis === "unknown" ? "" : `, ${a.basis}`})${a.unproven ? " (not yet verified live)" : ""}`, row = a.need && mine?.get(norm(a.need.privilege)), off = a.need && exists?.get(norm(a.need.privilege));
    const put = (state: AccessLine["state"], why: string) => lines.push({ state, available: a.status === "available", text: `${state.padEnd(7)} ${tag}: ${why}` });
    if (!a.need) put("UNKNOWN", a.note ?? "no Rent Manager privilege known yet; it will be learned by trying on the test property");
    else if (!mine) put("UNKNOWN", `needs "${a.need.privilege}": ${WORD[a.need.flag]}${screen(a.need.privilege)}`);
    else if (!row) put("UNKNOWN", `privilege "${a.need.privilege}" is not in this login's privilege list${screen(a.need.privilege)}${a.note ? ` (${a.note})` : ""}`);
    else if (off && !off[a.need.flag]) put("UNKNOWN", `"${a.need.privilege}" has no ${WORD[a.need.flag]} setting in Rent Manager; this server's table may be wrong`);
    else if (row[a.need.flag]) put("OK", `"${row.Description}": ${WORD[a.need.flag]}${screen(a.need.privilege)}${a.note ? ` (${a.note})` : ""}`);
    // seen live: some On-only privileges come back as View instead of On; which one Rent Manager means is not known
    else if (a.need.flag === "IsOn" && row.IsView) put("UNKNOWN", `Rent Manager reports "${row.Description}" as View, but it only has an On setting`);
    else { const fix = `enable "${row.Description}": ${WORD[a.need.flag]}${screen(a.need.privilege)} (privilege group ${row.PrivilegeCategoryID})`; put("MISSING", fix); enable.add(fix); }
  }
  if (mine) for (const x of mine.values()) {
    const fl = [...RISKY.filter(([d, f]) => norm(d) === norm(x.Description) && x[f]).map(([, f]) => f), ...(x.IsDelete ? ["IsDelete"] : [])];
    if (fl.length) extra.push(`"${x.Description}": ${fl.map((f) => WORD[f]).join(", ")} (privilege group ${x.PrivilegeCategoryID})`);
  }
  const allowed = String(ctx.env.RM_WRITE_PROPERTIES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (typeof props === "string") lines.push({ state: "UNKNOWN", available: true, text: `UNKNOWN properties could not be read (/Properties: ${props})` });
  else {
    const ids = props.map((p) => String(p.PropertyID)), w = ids.filter((i) => allowed.includes(i)), gone = allowed.filter((i) => !ids.includes(i));
    const list = `this login reaches ${ids.length} propert${ids.length === 1 ? "y" : "ies"}: ${ids.map((i) => `${i}${allowed.includes(i) ? " (writable)" : ""}`).join(", ") || "none"}`;
    const why = !allowed.length ? "RM_WRITE_PROPERTIES in .env is empty" : `none of RM_WRITE_PROPERTIES (${allowed.join(", ")}) is a property this login reaches`;
    lines.push({ state: w.length ? "OK" : "MISSING", available: true, text: w.length ? `OK      properties: ${list}${gone.length ? `; RM_WRITE_PROPERTIES also lists ${gone.join(", ")}, which this login does not reach` : ""}`
      : `MISSING nothing is writable: ${why} (${list})` });
  }
  return { lines, enable: [...enable], extra };
}

/** The report as text (the write_access tool; the doctor prints the same lines). */
export async function accessReport(ctx: Ctx): Promise<string> {
  const r = await writeAccess(ctx);
  return ["What this login may change (OK / MISSING / UNKNOWN):", ...r.lines.map((l) => l.text),
    ...(r.enable.length ? ["", "To enable in Rent Manager:", ...r.enable.map((s) => `- ${s}`)] : []),
    ...(r.extra.length ? ["", "More than this server needs (consider turning off):", ...r.extra.map((s) => `- ${s}`)] : [])].join("\n");
}
