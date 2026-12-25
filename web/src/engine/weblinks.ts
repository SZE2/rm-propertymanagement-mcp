// Links from a row to its record's page in the Rent Manager web app: https://<company>.rmx.rentmanager.com/#/<area>/<ID>/details.
// The server builds every link from the row's own ID; no ID, no page or no known company = no link (never an error). The records a
// row names are remembered beside the row (not in it), so choosing columns, renaming or grouping cannot lose them.
import type { Ctx } from "./context.ts";
import { fitTable, linkColumn, resultId, saveView } from "./deliver.ts";
import { pyEq, pyStr, type Cell } from "./py.ts";
import { carryRecords, recordsOf, setRecords, type Rec, type Row } from "./rows.ts";
import { modelInfo } from "./spec.ts";

/** The one table of record types. key = the ID field on the record itself; confirmed = a page was opened and showed the record that
 *  has this ID; the others are a best guess (the page exists, its content was not checked) and are labelled so in every answer. */
type Page = { area: string; model: string; key: string; confirmed: boolean };
export const PAGES: Record<string, Page> = {
  tenant: { area: "tenants", model: "Tenant", key: "TenantID", confirmed: true },
  prospect: { area: "prospects", model: "Prospect", key: "ProspectID", confirmed: true },
  owner: { area: "owners", model: "Owner", key: "OwnerID", confirmed: true },
  vendor: { area: "vendors", model: "Vendor", key: "VendorID", confirmed: true },
  unit: { area: "units", model: "Unit", key: "UnitID", confirmed: true },
  property: { area: "properties", model: "Property", key: "PropertyID", confirmed: true },
  journal: { area: "journals", model: "Journal", key: "JournalID", confirmed: true },   // the internal ID, not the J number
  bill: { area: "bills", model: "Bill", key: "ID", confirmed: true },
  check: { area: "checks", model: "Check", key: "ID", confirmed: false },
  deposit: { area: "deposits", model: "Deposit", key: "DepositID", confirmed: false },
  issue: { area: "servicemanagerissues", model: "ServiceManagerIssue", key: "ServiceManagerIssueID", confirmed: false },
  loan_payable: { area: "loanspayable", model: "LoanPayable", key: "LoanPayableID", confirmed: false },
  invoice: { area: "invoices", model: "Invoice", key: "InvoiceID", confirmed: false },
  purchase_order: { area: "purchaseorders", model: "PurchaseOrder", key: "PurchaseOrderID", confirmed: false },
};
// No page of their own: leases, charges, credits and payments (their rows link to the tenant), credit card charges.

/** ID columns that name another record, most specific first (what a row without a page of its own links to). */
const COLUMNS: [string, string[]][] = [
  ["journal", ["JournalID", "Journal.JournalID"]], ["bill", ["BillID", "BillsBillID", "billid"]], ["check", ["ChecksCheckID"]],
  ["tenant", ["TenantID", "Tenant.TenantID"]], ["prospect", ["ProspectID", "Prospect.ProspectID"]], ["owner", ["OwnerID", "Owner.OwnerID"]], ["vendor", ["VendorID", "Vendor.VendorID"]],
  ["unit", ["UnitID", "Unit.UnitID"]], ["property", ["PropertyID", "Property.PropertyID", "ShortPropertyID"]],
];
/** Report rows carry Hyperlink = "<code>:<ID>[...]" (journals: "12:<JournalID>|<J number>"). 15 (credit card charge) has no page. */
const HYPERLINK: Record<string, string> = { 2: "tenant", 8: "prospect", 9: "owner", 10: "bill", 11: "check", 12: "journal", 13: "deposit" };
/** Reports whose AccountsAccountID is a tenant (elsewhere it can be a vendor), unless prospects were included; Entities/SubEntities = property/unit. */
const TENANT_REPORT = /RentRoll|MoveInMoveOut|LeaseExpiration|AgedReceivables/i;
const PROPERTY_REPORT = /RentRoll|MoveInMoveOut|LeaseExpiration|AgedReceivables|^Delinquency|^Vacancy/i;

const idOf = (v: Cell | undefined) => { const s = v === null || v === undefined ? "" : pyStr(v); return /^[1-9]\d{0,17}$/.test(s) ? s : ""; };

/** https://<company>.rmx.rentmanager.com from this user's own Rent Manager address; "" = unknown. A location other than the default is
 *  a separate database whose IDs repeat, and the web address cannot name a location: no links there. */
function webBase(ctx: Ctx): string {
  const m = /^https:\/\/([a-z0-9-]{1,63})\.api\.rentmanager\.com\/?$/i.exec(ctx.rmBase ?? "");
  return m && !ctx.location ? `https://${m[1].toLowerCase()}.rmx.rentmanager.com` : "";
}
const pageUrl = (base: string, rec: Rec) => `${base}/#/${PAGES[rec.type].area}/${rec.id}/details`;
/** The link to one record, "" when there is none. */
export function recordUrl(ctx: Ctx, type: string, id: Cell | undefined): string {
  const base = webBase(ctx), i = idOf(id);
  return base && i && Object.hasOwn(PAGES, type) ? pageUrl(base, { type, id: i }) : "";
}
export const urlPattern = (ctx: Ctx, type: string, column: string) => { const base = webBase(ctx); return base ? `${base}/#/${PAGES[type].area}/{${column}}/details` : ""; };

const typeOfModel = (model?: string) => Object.keys(PAGES).find((t) => PAGES[t].model === model);
/** The ID field a link needs when the caller's own field list leaves it out ("" = nothing to add). */
export function linkField(ctx: Ctx, model: string | undefined, fields: string): string {
  if (!fields || !model || !webBase(ctx)) return "";
  const own = typeOfModel(model), have = fields.split(","), mi = own ? null : modelInfo(ctx.specDir, model);
  const key = own ? PAGES[own].key : ["JournalID", "BillID", "TenantID"].find((k) => mi && k in mi.fields) ?? "";
  return key && !have.includes(key) ? key : "";
}

/** Remember which records each row names. src: the API model and path the rows came from, or the report's name and what was sent. */
export function noteRecords(ctx: Ctx, rows: Row[], src: { model?: string; ctrl?: string; id?: string | null; report?: string; params?: Record<string, string> } = {}) {
  if (!webBase(ctx)) return;
  const own = typeOfModel(src.model), rep = src.report ?? "";
  const parent = src.id ? Object.keys(PAGES).find((t) => ({ ServiceManagerIssue: "ServiceManagerIssues", Property: "Properties" }[PAGES[t].model] ?? PAGES[t].model + "s") === src.ctrl) : undefined;
  const nearer = parent === "property" || parent === "unit" ? undefined : parent;   // Properties/3/... rows are about their own tenant or unit when they name one
  const tenants = TENANT_REPORT.test(rep) && !Object.entries(src.params ?? {}).some(([k, v]) => /prospect/i.test(k) && !/^(false|0|no)$/i.test(v));
  for (const r of rows) {
    const all: Rec[] = [], add = (type: string | undefined, v: Cell | undefined) => { const id = idOf(v); if (type && id && !all.some((x) => x.type === type)) all.push({ type, id }); };
    let first: string | undefined;   // the type this row is about; undefined = the most specific one found
    if (own) { add(own, r.get(PAGES[own].key)); first = own; }
    const h = /^(\d+):(\d+)/.exec(pyStr(r.get("Hyperlink") ?? r.get("HyperLink") ?? ""));
    if (h && !idOf(r.get("BillsBillID"))) { first = HYPERLINK[h[1]] ?? "none"; add(HYPERLINK[h[1]], h[2]); }
    if (nearer && !own) { add(nearer, src.id); first ??= nearer; }
    const acct = r.get("AccountsAccountID"), pros = r.get("isprospect");
    if (r.has("isprospect")) add(["true", "1"].includes(pyStr(pros ?? "").toLowerCase()) ? "prospect" : ["false", "0"].includes(pyStr(pros ?? "").toLowerCase()) ? "tenant" : undefined, acct);
    else if (tenants) add("tenant", acct);
    const kind = { tenant: "tenant", prospect: "prospect" }[pyStr(r.get("EntityType") ?? r.get("AccountType") ?? "").toLowerCase()];
    if (kind) { add(kind, r.get("EntityKeyID") ?? r.get("AccountID")); if (!nearer) first ??= kind; }   // the row says itself whose it is
    for (const [type, cols] of COLUMNS) for (const c of cols) add(type, r.get(c));
    if (PROPERTY_REPORT.test(rep)) { add("unit", r.get("SubEntitiesSubEntityID")); add("property", r.get("EntitiesEntityID")); }
    if (parent) add(parent, src.id!);
    const rank = (x: Rec) => (x.type === first ? -1 : COLUMNS.findIndex(([t]) => t === x.type));
    if (all.length) setRecords(r, { about: first === undefined || all.some((x) => x.type === first), all: all.sort((a, b) => rank(a) - rank(b)) });
  }
}
const own = (r: Row): Rec | null => { const x = recordsOf(r); return x?.about ? x.all[0] : null; };

/** The rows with their link as a last column (tenant_link, unit_link ...; record_link when the rows are of several types).
 *  The same array when no row has a link. */
export function withLinks(ctx: Ctx, rows: Row[]): Row[] {
  const base = webBase(ctx);
  if (!base || !rows.length) return rows;
  const recs = rows.map(own), types = new Set(recs.filter((x) => x !== null).map((x) => x.type));
  if (!types.size) return rows;
  const col = types.size === 1 ? `${[...types][0]}_link` : "record_link";
  if (rows.some((r) => r.has(col))) return rows;
  return rows.map((r, i) => { const m: Row = new Map(r); m.set(col, recs[i] ? pageUrl(base, recs[i]) : null); carryRecords(r, m); return m; });
}

/** Said with the links when a default location is set: the web address cannot name one. */
export const placeNote = (ctx: Ctx) => (webBase(ctx) && ctx.userLocation ? " Links open in the location selected in Rent Manager." : "");
/** Names the best-guess types among these links ("" when all are confirmed). */
export function guessNote(urls: Iterable<string>): string {
  const bad = new Set<string>();
  for (const u of urls) for (const [t, p] of Object.entries(PAGES)) if (!p.confirmed && u.includes(`/#/${p.area}/`)) bad.add(t.replace("_", " "));
  return bad.size ? ` Best guess, not confirmed: ${[...bad].join(", ")} links.` : "";
}

/** fitTable() with links: [table, rows shown, the line about links]. Links never push rows out of the reply: when whole links would,
 *  one line says how to get them instead. jp/cp/saved = the saved raw result, its CSV and the rows in it. */
export function fitLinked(ctx: Ctx, shown: Row[], linked: Row[], limit: number, total: Row | null, budget: number, jp: string, cp: string | null, saved: Row[]): [string, number, string] {
  const [body, n] = fitTable(ctx, shown, limit, total, budget);
  if (linked === shown || !n) return [body, n, ""];
  const col = linkColumn([...linked[0].keys()])!, urls = linked.map((r) => pyStr(r.get(col) ?? "")), some = urls.filter(Boolean);   // every row, also those not shown
  const guess = guessNote(some) + placeNote(ctx), type = col.replace(/_link$/, "").replace("_", " ");
  if (urls.length > 1 && some.length === urls.length && new Set(some).size === 1) return [body, n, `\nOpen in Rent Manager (${type}): ${some[0]}${guess}`];
  if (!ctx.linkLines) {
    const [full, m] = fitTable(ctx, linked, limit, total, budget);
    if (m >= n) return [full, m, `\nCite ${col} (the page in Rent Manager) next to the record.${guess}`];
  }
  const recs = shown.map(own), t = recs.find((x) => x)?.type;
  const idCol = recs.every((x) => !x || x.type === t) ? [...shown[0].keys()].find((c) => shown.every((r, i) => (recs[i] ? pyStr(r.get(c) ?? "") === recs[i].id : idOf(r.get(c)) === ""))) : undefined;
  if (t && idCol) return [body, n, `\nLinks (the page in Rent Manager): ${urlPattern(ctx, t, idCol)}, with the row's ${idCol}.${guess}`];
  // the saved table with the same rows in the same order as this one (deliver() pages that same file)
  const src = cp && pyEq(linked, saved) ? cp : saveView(ctx, jp, linked), names = [...shown[0].keys()].filter((c) => !/[,']/.test(c)).slice(0, 3);
  return [body, n, `\nLinks: read_result(result_id='${resultId(src)}', columns='${[...names, col].join(",")}') has these rows, in this order, with each one's Rent Manager page.${guess}`];
}
