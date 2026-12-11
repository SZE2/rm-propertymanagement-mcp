// The write test branch: set_custom_field over stdio against a fake Rent Manager (invented data) that records every request.
// Nothing may be POSTed without RM_WRITE=1, a listed property, a valid value and a person's confirmation in the form.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { WEB, SPEC } from "./helpers.ts";
import { RmClient, RmError, SessionExpired } from "../src/rm.ts";
import { normalize } from "../src/engine/write.ts";
import { runWrite, table, type Action, type Reader } from "../src/engine/write.ts";
import { makeCtx } from "../src/engine/context.ts";
import { isInputRequiredResult } from "@modelcontextprotocol/server";

const FIELDS = [
  { UserDefinedFieldID: 1, Name: "Pet ", FieldType: "Dropdown", ComboList: "|Cat|Dog" },
  { UserDefinedFieldID: 2, Name: "Smoker", FieldType: "YesNo", ComboList: "Yes|No" },
  { UserDefinedFieldID: 7, Name: "Lease Signed", FieldType: "YesNo", IsRequired: true },
  { UserDefinedFieldID: 3, Name: "Insurance Expires", FieldType: "Date" },
  { UserDefinedFieldID: 4, Name: "Parking Fee", FieldType: "Numeric", PrecisionValue: 2 },
  { UserDefinedFieldID: 5, Name: "Notes", FieldType: "Text" },
  { UserDefinedFieldID: 6, Name: "ID Scan", FieldType: "File" },
];
// prospect fields: Link = the ProspectUserDefinedFieldLink embed (sent only when asked for); undefined = the key is missing (unreadable)
const PFIELDS = [
  { ...FIELDS[0], Link: {} }, { ...FIELDS[5], Link: [{ ProspectUserDefinedFieldLinkID: 1, TenantUserDefinedFieldID: 5, IsSynchronized: false }] },   // {} = no link (as seen live)
  { UserDefinedFieldID: 8, Name: "Move Reason", FieldType: "Text", Link: { ProspectUserDefinedFieldLinkID: 2, TenantUserDefinedFieldID: 12, IsSynchronized: true } },
  { UserDefinedFieldID: 10, Name: "Referral", FieldType: "Text", Link: { ProspectUserDefinedFieldLinkID: 3, TenantUserDefinedFieldID: 13 } },   // a link without IsSynchronized (seen live)
];
// links that name no tenant field: served only when a test adds them (then no tenant field can be proven unsynchronized)
const PBROKEN = [{ UserDefinedFieldID: 9, Name: "Source", FieldType: "Text", Link: undefined }, { UserDefinedFieldID: 11, Name: "Channel", FieldType: "Text", Link: null }];
// tenant-only fields, the tenant side of prospect fields 8 and 10 (tenant definitions show no link, as seen live)
const TFIELDS = [{ UserDefinedFieldID: 12, Name: "Move Reason", FieldType: "Text" }, { UserDefinedFieldID: 13, Name: "Referral", FieldType: "Text" }];
// recurring charges of tenant 20 (invented): 501 and 502 its own plain monthly rows; 503-508 refused (inherited from unit 20, calculated, a calculation, CAM, frequency 2, ended)
const RC0 = { EntityType: "Tenant", EntityKeyID: 20, UnitID: 20, Frequency: 1, ChargeTypeID: 5, Amount: 100, OriginalAmount: 0, AmountPerSquareFoot: 0, Comment: "", FromDate: "2026-01-01T00:00:00", ToDate: null,
  IsCalculated: false, Calculation: "", CamRecurringChargeID: -1, TenantID: 20, UnitTypeID: -1, PropertyID: -1, MetaTag: null, CreateDate: "2026-01-01T00:00:00", CreateUserID: 1, UpdateDate: "2026-01-01T00:00:00", UpdateUserID: 1 };
const RC = [{ ...RC0, RecurringChargeID: 501, SortOrder: 501 }, { ...RC0, RecurringChargeID: 502, SortOrder: 502, ChargeTypeID: 7, Amount: 25, ToDate: "2099-12-31T00:00:00" },
  { ...RC0, RecurringChargeID: 503, SortOrder: 503, EntityType: "Unit" }, { ...RC0, RecurringChargeID: 504, SortOrder: 504, IsCalculated: true }, { ...RC0, RecurringChargeID: 505, SortOrder: 505, Calculation: "x" },
  { ...RC0, RecurringChargeID: 506, SortOrder: 506, CamRecurringChargeID: 9 }, { ...RC0, RecurringChargeID: 507, SortOrder: 507, Frequency: 2 }, { ...RC0, RecurringChargeID: 508, SortOrder: 508, ToDate: "2020-01-31T00:00:00" }];
const CATS = [
  { HistoryCategoryID: 11, Name: "General", IsActive: true, HistoryCategoryTypes: [{ HistoryCategoryTypeID: 1, HistoryCategoryID: 11, HistoryCategoryType: "All" }] },
  { HistoryCategoryID: 12, Name: "Old Stuff", IsActive: false, HistoryCategoryTypes: [{ HistoryCategoryTypeID: 2, HistoryCategoryID: 12, HistoryCategoryType: "All" }] },
  { HistoryCategoryID: 13, Name: "Unit Work", IsActive: true, HistoryCategoryTypes: [{ HistoryCategoryTypeID: 3, HistoryCategoryID: 13, HistoryCategoryType: "Unit" }] },
  { HistoryCategoryID: 14, Name: "Untyped", IsActive: true },
  { HistoryCategoryID: 15, Name: "Tenant Web Updates", IsActive: true, HistoryCategoryTypes: [{ HistoryCategoryTypeID: 4, HistoryCategoryID: 15, HistoryCategoryType: "Unit" }] },
  { HistoryCategoryID: 16, Name: "Software Upgrades", IsActive: true, HistoryCategoryTypes: [{ HistoryCategoryTypeID: 5, HistoryCategoryID: 16, HistoryCategoryType: "Unit" }] },
];

// utility meters (invented): 70 on unit 20 and 71 on unit 22 (property 3, 71 with a current reading and 3 posted readings, average usage 20), 72 on property 4,
// 73-76 refused (pending, in approval, a swap issue, a swap reading)
const M0 = { UtilityID: 1, MeterTypeID: 1, UseDefaultMeterType: true, PropertyID: 3, UnitID: 20, MeterNumber: "M-70", Route: 0, IsLowIncome: false, ClassCode: "", PreviousReading: 100, PreviousReadingDate: "2020-01-01T00:00:00",
  CurrentReading: null, CurrentReadingDate: "0001-01-01T00:00:00", BillingMonth: "NotSet", BillingYear: 0, Comments: "", ReadingType: "NotSet", ReadingUoM: 1, ServiceManagerIssueID: 0, IsPending: false, ApprovalStatus: "NotSet",
  ConcurrencyID: 1, MetaTag: null, CreateDate: "2020-01-02T00:00:00", CreateUserID: 1, UpdateDate: "2020-01-02T00:00:00", UpdateUserID: 1 };
const METERS = [{ ...M0, UtilityMeterReadingID: 70 }, { ...M0, UtilityMeterReadingID: 71, UnitID: 22, MeterNumber: "M-71", CurrentReading: 150, CurrentReadingDate: "2026-02-01T00:00:00", BillingMonth: "March", BillingYear: 2026 },
  { ...M0, UtilityMeterReadingID: 72, UnitID: 21, PropertyID: 4, MeterNumber: "M-72" }, { ...M0, UtilityMeterReadingID: 73, IsPending: true }, { ...M0, UtilityMeterReadingID: 74, ApprovalStatus: "NeedsReview" },
  { ...M0, UtilityMeterReadingID: 75, ServiceManagerIssueID: 9 }, { ...M0, UtilityMeterReadingID: 76, ReadingType: "Swap" }];
const MHIST = [10, 20, 30].map((c, i) => ({ UtilityMeterReadingHistoryID: 600 + i, UnitID: 22, UtilityID: 1, Consumption: c, CurrentReadingDate: `2025-0${i + 1}-01T00:00:00` }));

// market rent state per fake server: rows, and closes = end the open entry the day before a new one (like the program)
const MR = new WeakMap<http.Server, { rows: any[]; next: number; closes: boolean; deny: boolean }>();
// units per fake server (POST /Units REPLACES the row, as live: a key not sent is gone, the server-set keys stay; a GET without fields leaves out
// null and defaults (0, -1, false, NotSet), with fields it returns the named keys, as live): urls = every POST /Units as sent;
// clear / otherId / extra = a server that also clears that key / answers with another unit / adds these keys to every unit GET
// kids = the child records per unit (kept by a POST, as a replace must; kidPost = a server that changes them on a POST); a GET with embeds returns them, [] when none
const UN = new WeakMap<http.Server, { rows: Map<number, any>; urls: string[]; clear: string; otherId: boolean; extra: Record<string, unknown>; set: Record<string, unknown>; kids: Map<number, any>; kidPost?: (k: any) => void }>();
function fakeRm() {
  const posts: { path: string; body: any }[] = [], values = new Map<string, any>([["20:1", { UserDefinedValueID: 900, UserDefinedFieldID: 1, ParentID: 20, Value: "Cat" }]]);
  // history notes: ignoreFilter = a server that ignores Note,ct; fullPage = a full 1000-row page; drop = stored, then the answer is lost
  const notes = { rows: [{ HistoryID: 4000, HistoryCategoryID: 11, ParentID: 20, Note: "an older note" }] as any[], next: 5000, ignoreFilter: false, fullPage: false, drop: false };
  const mr = { rows: [] as any[], next: 800, closes: true, deny: false };   // deny: the GET answers 403
  const un = { rows: new Map<number, any>([20, 21].map((i) => [i, { UnitID: i, PropertyID: i === 20 ? 3 : 4, Name: `T${i}`, UnitTypeID: 7, Comment: "old comment", SquareFootage: 700, Bedrooms: 1, Bathrooms: 1, SortOrder: 0, FloorID: -1, IsLicensed: true, IsAsset: false, Amps: "NotSet",
    IsVacant: null, LastSuccessfulOnlineListingsPosting: "2020-01-03T00:00:00", CreateDate: "2020-01-02T00:00:00", CreateUserID: 1, UpdateDate: "2020-01-02T00:00:00", UpdateUserID: 1 }])),
    urls: [] as string[], clear: "", otherId: false, extra: {} as Record<string, unknown>, set: {} as Record<string, unknown>,
    kids: new Map<number, any>([20, 21].map((i) => [i, { Addresses: [{ AddressID: i, Street: "1 Invented Way" }], HistorySystemNotes: [{ HistoryID: 100 + i, Note: "unit created" }], UserDefinedValues: [{ UserDefinedValueID: 200 + i, Value: "" }] }])), kidPost: undefined as ((k: any) => void) | undefined };
  const on: { post?: () => void } = {};   // called after a custom field POST was stored (set_custom_fields: change another row meanwhile)
  const pf = { rows: [...PFIELDS] as any[], status: 200 }, gets: string[] = [];
  // the unit and tenant lists of a property (whole-property batches): ignoreFilter = a server that ignores the filters (the tool must check each row)
  const lists = { units: [20, 22, 21].map((i) => ({ UnitID: i, PropertyID: i === 21 ? 4 : 3 })) as any[], ignoreFilter: false,
    tenants: [{ TenantID: 20, PropertyID: 3, Status: "Current" }, { TenantID: 22, PropertyID: 3, Status: "Current" }, { TenantID: 23, PropertyID: 3, Status: "Past" }, { TenantID: 21, PropertyID: 4, Status: "Current" }] as any[] };
  // charges (invented): tenant 20 leases unit 20 (property 3, current) and unit 21 (property 4, moved out); balance in cents;
  // status = the POST's answer (not stored unless 200), twin = stored twice, skew = cents the balance moves beyond the amount, drop = stored, answer lost
  const chg = { types: [{ ChargeTypeID: 5, Name: "Late Fee", IsActive: true }, { ChargeTypeID: 6, Name: "Old Fee", IsActive: false }, { ChargeTypeID: 7, Name: "Pet Fee", IsActive: true }, { ChargeTypeID: 8, Name: "pet fee ", IsActive: true }, { ChargeTypeID: 9, Name: "Key Fee", IsActive: true }],
    leases: [{ LeaseID: 1, TenantID: 20, UnitID: 20, PropertyID: 3, MoveOutDate: null }, { LeaseID: 2, TenantID: 20, UnitID: 21, PropertyID: 4, MoveOutDate: "2020-01-01T00:00:00" }] as any[],
    rows: [] as any[], next: 7000, balance: 10000, status: 200, twin: false, skew: 0, drop: false, creditSign: -1, failAmount: 0, cut: 0, storeFail: false, msg: "invented refusal" };   // cut: the comment stored cut to that length; storeFail: stored, then HTTP 500; msg: a refusal's text   // failAmount: a POST of that Amount answers 500   // creditSign: how a credit moves the balance
  // recurring charges of tenant 20 (RC rows, invented): a POST row with RecurringChargeID replaces that row whole, one without adds a row;
  // dropSibling / alterSibling = a server that also removes / changes that row on every POST
  // kids: child embeds per row (GET /RecurringCharges/{id}); kidPost: a server that gives the POSTed row these children
  const rc = { rows: RC.map((x) => ({ ...x })) as any[], next: 60000, dropSibling: 0, alterSibling: 0, kids: {} as Record<number, any>, kidPost: undefined as any };   // prospect definitions served (status 204/500: unreadable); every GET path
  // meters: a POST row replaces that row (stamps kept / set); set = keys the server also changes, post = it also adds a posted reading, failId = that row answers 500
  const mt = { rows: new Map<number, any>(METERS.map((x) => [x.UtilityMeterReadingID, { ...x }])), hist: MHIST.map((x) => ({ ...x })), set: {} as Record<string, unknown>, post: false, failId: 0, extra: {} as Record<string, unknown>, kids: {} as Record<number, any> };   // kids: child embeds per meter
  const server = http.createServer((req, res) => {
    const u = new URL(req.url!, "http://x"), p = u.pathname, send = (s: number, b: unknown) => res.writeHead(s, { "content-type": "application/json" }).end(JSON.stringify(b));
    let raw = ""; req.on("data", (d) => (raw += d)); req.on("end", () => {
      if (p === "/Authentication/AuthorizeUser") return send(200, "tok");
      if (req.method !== "GET" && !/UserDefinedValues$/.test(p)) posts.push({ path: `${req.method} ${p}`, body: raw });
      if (req.method === "GET") gets.push(p);
      if (p === "/Current/EffectiveUserPrivileges") return send(200, [{ Description: "Units", PrivilegeCategoryID: "PropertiesUnits", IsView: true, IsEdit: true }, { Description: "Customers", PrivilegeCategoryID: "CustomersProspects", IsView: true }]);
      if (p === "/Privileges") return send(500, { UserMessage: "Insufficient privileges." });
      if (p === "/Properties") return send(200, [{ PropertyID: 3 }, { PropertyID: 4 }]);
      if (p === "/HistoryCategories") return send(200, CATS);
      const h = /^\/(?:Tenants|Units|Properties|Prospects)\/(\d+)\/HistoryNotes$/.exec(p);
      if (h && req.method === "POST") {
        const body = JSON.parse(raw); for (const n of body) notes.rows.push({ HistoryID: ++notes.next, ...n });
        return notes.drop ? void req.socket.destroy() : send(200, body);
      }
      if (h && notes.fullPage) return send(200, Array.from({ length: 1000 }, (_, i) => ({ HistoryID: i + 1, HistoryCategoryID: 11, ParentID: Number(h[1]), Note: "x" })));
      const ct = /^Note,ct,(.+)$/.exec(u.searchParams.get("filters") ?? "")?.[1];
      if (h) return send(200, notes.rows.filter((n) => n.ParentID === Number(h[1]) && (notes.ignoreFilter || !ct || n.Note.includes(ct))));
      if (p === "/Units" && req.method === "POST") {
        un.urls.push(req.url!);
        const rows = (JSON.parse(raw) as any[]).map((it) => {
          const was = un.rows.get(it.UnitID) ?? {}, row = { ...it, IsVacant: was.IsVacant, LastSuccessfulOnlineListingsPosting: was.LastSuccessfulOnlineListingsPosting, CreateDate: was.CreateDate, CreateUserID: was.CreateUserID, UpdateDate: "2026-06-01T00:00:00", UpdateUserID: 2 };
          delete row[un.clear]; Object.assign(row, un.set); un.rows.set(row.UnitID, row); un.kidPost?.(un.kids.get(row.UnitID)); return row;
        });
        return send(200, un.otherId ? rows.map((x) => ({ ...x, UnitID: 999 })) : rows);
      }
      const ur = /^\/Units\/(\d+)$/.exec(p), urow = ur && un.rows.get(Number(ur[1])), uf = u.searchParams.get("fields"), emb = u.searchParams.get("embeds");
      if (urow && emb) return send(200, { UnitID: urow.UnitID, ...Object.fromEntries(emb.split(",").map((e) => [e, un.kids.get(urow.UnitID)?.[e] ?? []])), ...un.extra });
      if (urow) return send(200, { ...(uf ? Object.fromEntries(uf.split(",").filter((k) => k in urow).map((k) => [k, urow[k]])) : Object.fromEntries(Object.entries(urow).filter(([, v]) => ![null, 0, -1, false, "NotSet"].includes(v as never)))), ...un.extra });
      const mrp = /^\/Units\/(\d+)\/MarketRent$/.exec(p);
      if (mrp && req.method === "POST") {
        const body = JSON.parse(raw);
        for (const it of body) {
          const row = mr.rows.find((x) => x.MarketRentID === it.MarketRentID);
          if (row) { Object.assign(row, it); continue; }
          if (mr.closes) for (const x of mr.rows) if (x.UnitID === it.UnitID && !x.ToDate) x.ToDate = new Date(Date.parse(`${it.FromDate.slice(0, 10)}T00:00:00Z`) - 864e5).toISOString().slice(0, 10) + "T00:00:00";
          mr.rows.push({ MarketRentID: ++mr.next, ...it });
        }
        return send(200, body);
      }
      if (mrp && mr.deny) return send(403, { UserMessage: "invented refusal" });
      if (mrp) { const rows = mr.rows.filter((x) => x.UnitID === Number(mrp[1])); return rows.length ? send(200, rows) : void res.writeHead(204).end(); }
      if (p === "/UtilityMeterReadings" && req.method === "POST") {
        const body = JSON.parse(raw) as any[];
        if (body.some((it) => it.UtilityMeterReadingID === mt.failId)) return send(500, { UserMessage: "invented refusal" });
        for (const it of body) {
          const was = mt.rows.get(it.UtilityMeterReadingID) ?? {};
          mt.rows.set(it.UtilityMeterReadingID, { ...it, CreateDate: was.CreateDate, CreateUserID: was.CreateUserID, UpdateDate: "2026-06-01T00:00:00", UpdateUserID: 2, ...mt.set });
          if (mt.post) mt.hist.push({ UtilityMeterReadingHistoryID: 700 + mt.hist.length, UnitID: it.UnitID, UtilityID: it.UtilityID, Consumption: 1, CurrentReadingDate: it.CurrentReadingDate });
        }
        return send(200, body);
      }
      const pick = (x: any, fl: string | null) => (fl ? Object.fromEntries(fl.split(",").filter((k) => k in x).map((k) => [k, x[k]])) : x);
      const mf = /^(\w+),eq,(\d+)$/.exec(u.searchParams.get("filters") ?? "");
      if (p === "/UtilityMeterReadings") return send(200, [...mt.rows.values()].filter((x) => !mf || x[mf[1]] === Number(mf[2])).map((x) => pick(x, u.searchParams.get("fields"))));
      const mr1 = /^\/UtilityMeterReadings\/(\d+)$/.exec(p), mrow = mr1 && mt.rows.get(Number(mr1[1]));
      if (mr1) return mrow ? send(200, { ...pick(mrow, u.searchParams.get("fields")), ...(u.searchParams.get("embeds") ? { UtilityMeterLinkedReadings: [], UtilityReadingFileMap: null, ...mt.kids[Number(mr1[1])] } : {}), ...mt.extra }) : void res.writeHead(204).end();
      if (p === "/UtilityMeterReadingHistory") {
        const f2 = Object.fromEntries((u.searchParams.get("filters") ?? "").split(";").map((x) => x.split(",")).map(([k, , v]) => [k, Number(v)]));
        return send(200, mt.hist.filter((x) => x.UnitID === f2.UnitID && x.UtilityID === f2.UtilityID));
      }
      if (p === "/ChargeTypes") return send(200, chg.types);
      const rk = /^\/RecurringCharges\/(\d+)$/.exec(p);
      if (rk) return send(200, { RecurringChargeID: Number(rk[1]), CreditAllocations: [], RecurringChargeExceptions: [], ...rc.kids[Number(rk[1])] });
      const cp = /^\/Tenants\/(\d+)\/(Charges|Credits|Leases|Balance|RecurringCharges)$/.exec(p), tid = Number(cp?.[1]);
      if (cp?.[2] === "RecurringCharges" && req.method === "POST") {
        const body = JSON.parse(raw);
        for (const it of body) {
          const was = rc.rows.findIndex((x) => x.RecurringChargeID === it.RecurringChargeID && it.RecurringChargeID !== undefined), stamp = { UpdateDate: "2026-06-01T00:00:00", UpdateUserID: 2 };
          if (was >= 0) rc.rows[was] = { ...it, CreateDate: rc.rows[was].CreateDate, CreateUserID: rc.rows[was].CreateUserID, ...stamp };
          else rc.rows.push({ RecurringChargeID: ++rc.next, OriginalAmount: 0, AmountPerSquareFoot: 0, IsCalculated: false, Calculation: "", CamRecurringChargeID: -1, SortOrder: rc.next, TenantID: tid, UnitTypeID: -1, PropertyID: -1, ToDate: null, MetaTag: null, ...it, CreateDate: "2026-06-01T00:00:00", CreateUserID: 2, ...stamp });
        }
        rc.rows = rc.rows.filter((x) => x.RecurringChargeID !== rc.dropSibling);
        for (const x of rc.rows) if (x.RecurringChargeID === rc.alterSibling) x.Comment = "changed by the server";
        if (rc.kidPost) for (const it of body) rc.kids[it.RecurringChargeID] = rc.kidPost;
        return send(200, body);
      }
      if (cp?.[2] === "RecurringCharges") {   // with fields: the named keys (defaults included); without: defaults left out, as live
        const rf = u.searchParams.get("fields");
        return send(200, rc.rows.filter((x) => x.TenantID === tid).map((x) => (rf ? Object.fromEntries(rf.split(",").filter((k) => k in x).map((k) => [k, x[k]])) : Object.fromEntries(Object.entries(x).filter(([, v]) => ![null, 0, -1, false, ""].includes(v as never))))));
      }
      if (cp?.[2] === "Leases") return send(200, chg.leases.filter((l) => l.TenantID === tid));
      if (cp?.[2] === "Balance") return send(200, chg.balance / 100);
      if (cp && req.method === "POST") {
        const body = JSON.parse(raw);
        if (chg.status !== 200 || body[0]?.Amount === chg.failAmount) return send(chg.status !== 200 ? chg.status : 500, { UserMessage: chg.msg });
        const cr = cp[2] === "Credits";
        for (const it of body) for (let k = chg.twin ? 2 : 1; k > 0; k--) { chg.rows.push({ [cr ? "CreditID" : "ChargeID"]: ++chg.next, seg: cp[2], ...it, ...(chg.cut ? { Comment: it.Comment.slice(0, chg.cut) } : {}) }); chg.balance += (cr ? chg.creditSign : 1) * Math.round(it.Amount * 100) + chg.skew; }
        return chg.drop ? void req.socket.destroy() : send(chg.storeFail ? 500 : 200, body);
      }
      if (cp) { const c = /^Comment,ct,(.+)$/.exec(u.searchParams.get("filters") ?? "")?.[1]; return send(200, chg.rows.filter((x) => x.seg === cp[2] && x.AccountID === tid && (!c || x.Comment.includes(c)))); }
      const m = /^\/(Tenants|Units|Properties|Prospects)\/(\d+)(\/UserDefinedValues)?$/.exec(p);
      if (p === "/Tenants/UserDefinedFields") return send(200, [...FIELDS, ...TFIELDS]);
      if (["/Units/UserDefinedFields", "/Properties/UserDefinedFields"].includes(p)) return send(200, FIELDS);
      const link = u.searchParams.get("embeds") === "ProspectUserDefinedFieldLink";
      if (p === "/Prospects/UserDefinedFields") return pf.status === 204 ? void res.writeHead(204).end() : send(pf.status, pf.status !== 200 ? {} : pf.rows.map(({ Link, ...x }) => (link && Link !== undefined ? { ...x, ProspectUserDefinedFieldLink: Link } : x)));
      if ((p === "/Units" || p === "/Tenants") && req.method === "GET") {
        const fl = Object.fromEntries((u.searchParams.get("filters") ?? "").split(";").filter(Boolean).map((x) => x.split(",")).map(([k, , v]) => [k, v]));
        return send(200, (p === "/Units" ? lists.units : lists.tenants).filter((x) => lists.ignoreFilter || Object.entries(fl).every(([k, v]) => String(x[k]) === v)));
      }
      if (!m) return send(404, {});
      // property N is on property N; prospects 30 (property 3), 31 (property 4), 32 (PropertyID 0), 33 (no PropertyID)
      if (!m[3]) return send(200, m[1] === "Properties" ? { Name: `P${m[2]}`, PropertyID: Number(m[2]) } : m[1] === "Prospects" ? { Name: `R${m[2]}`, ...({ 30: { PropertyID: 3 }, 31: { PropertyID: 4 }, 32: { PropertyID: 0 } } as Record<string, object>)[m[2]] }
        : { Name: `T${m[2]}`, PropertyID: ["20", "22"].includes(m[2]) ? 3 : 4 });
      if (req.method === "POST") {
        const body = JSON.parse(raw); posts.push({ path: p, body });
        if (body[0].Value === "fail") return send(500, { UserMessage: "invented failure" });   // refused, nothing stored
        if (body[0].Value === "drop") { for (const v of body) values.set(`${m[2]}:${v.UserDefinedFieldID}`, { UserDefinedValueID: 902, ...v }); return void req.socket.destroy(); }   // written, answer lost
        for (const v of body) values.set(`${m[2]}:${v.UserDefinedFieldID}`, { UserDefinedValueID: 901, ...v });
        on.post?.();
        return send(200, body);
      }
      const fid = /UserDefinedFieldID,eq,(\d+)/.exec(u.searchParams.get("filters") ?? "")?.[1];
      void fid;   // like a server that ignores the filter: the tool must pick the row itself
      return send(200, [...values.entries()].filter(([k]) => k.startsWith(m[2] + ":")).map(([, v]) => v));
    });
  });
  MR.set(server, mr); UN.set(server, un);
  return new Promise<{ server: http.Server; url: string; posts: typeof posts; values: typeof values; notes: typeof notes; on: typeof on; pf: typeof pf; gets: typeof gets; chg: typeof chg; rc: typeof rc; mt: typeof mt; lists: typeof lists }>((r) => server.listen(0, "127.0.0.1", () => r({ server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, posts, values, notes, on, pf, gets, chg, rc, mt, lists })));
}

/** A stdio server in a temp folder; `answer` is what the person does with the form (undefined: the client cannot show forms). */
async function connect(url: string, env: string, answer?: () => { action: string; content?: unknown }) {
  const repo = path.join(WEB, ".."), R = mkdtempSync(path.join(tmpdir(), "rmw-"));
  for (const d of ["recipes", "skills", "concepts.json", "report_keywords.json", "spec"]) symlinkSync(d === "spec" ? SPEC(repo) : path.join(repo, d), path.join(R, d));
  writeFileSync(path.join(R, ".env"), `RM_COMPANY=examplecompany\nRM_USERNAME=u\nRM_PASSWORD=p\nRM_BASE_URL=${url}\nRM_MCP_LOG=off\nRM_RATE=1000\n${env}`);
  const c = new Client({ name: "t", version: "1" }, { capabilities: answer ? { elicitation: { form: {} } } : {} });
  const forms: string[] = [], schemas: any[] = [];
  if (answer) c.setRequestHandler("elicitation/create", async (req) => { forms.push((req.params as { message: string }).message); schemas.push((req.params as { requestedSchema: unknown }).requestedSchema); return answer() as never; });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(WEB, "src", "stdio.ts"), "--root", R], cwd: R, env: { PATH: process.env.PATH! }, stderr: "ignore" }));
  const call = async (args: Record<string, unknown>, name = "set_custom_field") => { const r = await c.callTool({ name, arguments: args }); return (r.content as { text: string }[])[0].text; };
  return { c, call, forms, schemas, R };
}
const ON = "RM_WRITE=1\nRM_WRITE_PROPERTIES=3\n", yes = () => ({ action: "accept", content: { confirm: true } });

test("writes off (the default): no write tool, the read-only server as before", async () => {
  const f = await fakeRm(), { c } = await connect(f.url, "", yes);
  try {
    assert.equal(c.getServerVersion()?.name, "rentmanager-readonly");
    assert.ok(!(await c.listTools()).tools.some((t) => ["set_custom_field", "write_access"].includes(t.name)));
    await assert.rejects(c.callTool({ name: "set_custom_field", arguments: { kind: "tenant", id: 20, field: "Pet", value: "Dog" } }).then((r) => { if (r.isError) throw new Error("refused"); }));
    assert.equal(f.posts.length, 0);
  } finally { await c.close(); f.server.close(); }
});

test("confirmed change: form shows old and new, one POST, read back, logged", async () => {
  const f = await fakeRm(), { c, call, forms, schemas, R } = await connect(f.url, ON, yes);
  try {
    assert.equal(c.getServerVersion()?.name, "rentmanager-write-test");
    assert.match(await call({ kind: "tenant", id: 20 }, "custom_fields"), /1 \| Pet \| one of: Cat \| Dog \| now: 'Cat'/);
    assert.match(await call({ kind: "tenant", id: 20, field: "pet", value: "dog" }), /^DONE: .*from 'Cat' to 'Dog'/);
    assert.match(forms[0], /Now: Cat\nNew: Dog/);
    assert.equal(JSON.stringify(schemas[0]), '{"type":"object","properties":{"confirm":{"type":"boolean","title":"Write this change to Rent Manager","default":false}},"required":["confirm"]}');   // unchanged by the money form
    assert.deepEqual(f.posts, [{ path: "/Tenants/20/UserDefinedValues", body: [{ UserDefinedValueID: 900, UserDefinedFieldID: 1, ParentID: 20, Value: "Dog" }] }]);
    assert.match(await call({ kind: "tenant", id: 20, field: "1", value: "" }), /^DONE: .*to ''/);          // clear
    assert.match(await call({ kind: "tenant", id: 20, field: "Insurance Expires", value: "2027-04-30" }), /^DONE/);   // add
    assert.equal(f.posts[2].body[0].Value, "2027/4/30");
    assert.match(await call({ kind: "tenant", id: 20, field: "Smoker", value: "" }), /^NO CHANGE/);
    assert.equal(f.posts.length, 3);
    assert.equal(readFileSync(path.join(R, "local", "write_log.jsonl"), "utf8").trim().split("\n").length, 3);
  } finally { await c.close(); f.server.close(); }
});

test("write_access: GETs only, one line per action, the privilege to enable", async () => {
  const f = await fakeRm(), { c, call } = await connect(f.url, ON, yes);
  try {
    assert.equal((await c.listTools()).tools.find((t) => t.name === "write_access")?.annotations?.readOnlyHint, true);
    const out = await call({}, "write_access");
    assert.match(out, /^OK +unit custom fields/m);
    assert.match(out, /^MISSING tenant custom fields .*enable "Customers": Edit \(admin screen: Tenants \/ Prospects > Tenants\) \(privilege group CustomersProspects\)/m);
    assert.match(out, /^OK +properties: .*3 \(writable\), 4$/m);
    assert.equal(f.posts.length, 0);
  } finally { await c.close(); f.server.close(); }
});

test("refused before any form: other property, bad value, unwritable type, unknown field", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, ON, yes);
  try {
    assert.match(await call({ kind: "tenant", id: 21, field: "Pet", value: "Dog" }), /^NOT RUN: .*not a test property/);
    assert.match(await call({ kind: "tenant", id: 20, field: "Pet", value: "Fish" }), /^NOT RUN: .*one of: Cat \| Dog/);
    assert.match(await call({ kind: "tenant", id: 20, field: "Smoker", value: "maybe" }), /^NOT RUN: .*Yes or No/);
    assert.match(await call({ kind: "tenant", id: 20, field: "Insurance Expires", value: "2027-02-30" }), /^NOT RUN/);
    assert.match(await call({ kind: "tenant", id: 20, field: "Parking Fee", value: "12.345" }), /^NOT RUN: .*2 decimals/);
    assert.match(await call({ kind: "tenant", id: 20, field: "ID Scan", value: "x" }), /^NOT RUN: .*File field/);
    assert.match(await call({ kind: "tenant", id: 20, field: "Pets", value: "x" }), /^NOT RUN: No custom field/);
    assert.match(await call({ kind: "tenant", id: 20, field: "Lease Signed", value: "" }), /^NOT RUN: .*required/);
    assert.deepEqual([forms.length, f.posts.length], [0, 0]);
  } finally { await c.close(); f.server.close(); }
});

test("no confirmation, no write: declined, unticked, no property list, client without forms", async () => {
  const f = await fakeRm(), args = { kind: "tenant", id: 20, field: "Pet", value: "Dog" };
  for (const [env, answer] of [[ON, () => ({ action: "decline" })], [ON, () => ({ action: "accept", content: { confirm: false } })], ["RM_WRITE=1\n", yes], [ON, undefined]] as const) {
    const { c, call } = await connect(f.url, env, answer);
    try { assert.doesNotMatch(await call(args).catch((e) => `rejected ${e.message}`), /^DONE/); } finally { await c.close(); }
  }
  assert.equal(f.posts.length, 0);
  f.server.close();
});

test("the value changed while the form was open: asked again with the fresh value; a lost answer is reported and logged, not retried", async () => {
  const f = await fakeRm();
  let n = 0;
  const { c, call, forms, R } = await connect(f.url, ON, () => { if (n++ === 0) f.values.set("20:1", { UserDefinedValueID: 900, UserDefinedFieldID: 1, ParentID: 20, Value: "" }); return yes(); });
  try {
    assert.match(await call({ kind: "tenant", id: 20, field: "Pet", value: "Dog" }), /^DONE: .*from '' to 'Dog'/);
    assert.match(forms[0], /Now: Cat/); assert.match(forms[1], /Now: \(empty\)/);
    assert.equal(f.posts.length, 1);
    assert.match(await call({ kind: "tenant", id: 20, field: "Notes", value: "drop" }), /^ERROR: .*MAY have been written.*reads 'drop'/);
    assert.equal(f.posts.length, 2);
    assert.match(readFileSync(path.join(R, "local", "write_log.jsonl"), "utf8"), /"result":"no answer"/);
  } finally { await c.close(); f.server.close(); }
});

test("rm.ts: write() needs writes: true and a listed path; nothing leaves otherwise", async () => {
  const sent: string[] = [], fetchImpl = (async (u: string, i: RequestInit) => { sent.push(`${i.method} ${u}`); return new Response("[]"); }) as never;
  const mk = (writes: boolean) => new RmClient({ baseUrl: "http://rm.test", allow: /^\/x$/, writes, fetchImpl });
  await assert.rejects(mk(false).write("POST", "/Tenants/1/UserDefinedValues", "t", []), RmError);
  await assert.rejects(mk(true).write("POST", "/Tenants/1", "t", []), RmError);
  await assert.rejects(mk(true).write("POST", "/Tenants/1/UserDefinedValues?x=/Tenants", "t", []), RmError);
  await assert.rejects(mk(true).write("DELETE" as never, "/Tenants/1/UserDefinedValues", "t", []), RmError);
  assert.equal(sent.length, 0);
  assert.equal((await mk(true).write("POST", "/Units/2/UserDefinedValues", "t", [])).status, 200);
  assert.deepEqual(sent, ["POST http://rm.test/Units/2/UserDefinedValues"]);
});

test("normalize: stored forms", () => {
  assert.equal(normalize(FIELDS[1] as never, "y"), "Yes");
  assert.equal(normalize(FIELDS[4] as never, "-12.5"), "-12.5");
  assert.equal(normalize(FIELDS[0] as never, " "), "");
});

// ---- add_note (invented categories and text) and the engine's guards
const NOTE = { kind: "tenant", id: 20, category: "general", text: "  Called about the leak\nwill call back  " };

test("add_note: the form shows record, category and text; one POST with only whitelisted keys; marker; DONE with id; never twice", async () => {
  const f = await fakeRm(), { c, call, forms, R } = await connect(f.url, ON, yes);
  try {
    const t = (await c.listTools()).tools.find((x) => x.name === "add_note");
    assert.deepEqual([t?.annotations?.readOnlyHint, t?.annotations?.destructiveHint, t?.annotations?.idempotentHint], [false, false, false]);
    assert.equal(await call({ kind: "tenant" }, "note_categories"), "Active note categories for tenant notes (2), id | name:\n11 | General\n14 | Untyped");
    assert.match(await call(NOTE, "add_note"), /^DONE: tenant 20 "T20" note added \(confirmed by the user, read back from Rent Manager; id 5001\)\.$/);
    assert.equal(forms[0], 'Rent Manager change, please confirm:\ntenant 20 "T20" (property 3)\nNote\nNow: (nothing: a new entry)\nNew: General: Called about the leak\nwill call back');
    assert.deepEqual(f.posts.map((p) => p.path), ["POST /Tenants/20/HistoryNotes"]);
    const [b] = JSON.parse(f.posts[0].body);
    assert.deepEqual(Object.keys(b).sort(), ["HistoryCategoryID", "HistoryDate", "Note", "ParentID"]);
    assert.deepEqual([b.HistoryCategoryID, b.ParentID], [11, 20]);
    assert.match(b.Note, /^Called about the leak\nwill call back\n\[MCP test [0-9a-f]{12}\]$/);
    assert.match(b.HistoryDate, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/);
    const line = JSON.parse(readFileSync(path.join(R, "local", "write_log.jsonl"), "utf8").trim());
    assert.deepEqual([line.action, line.ref, line.result, line.old], ["add_note", 5001, "written", null]);
    assert.match(await call(NOTE, "add_note"), /^ALREADY WRITTEN: tenant 20 "T20": note already there \(HistoryID 5001\)/);
    f.notes.ignoreFilter = true;   // a server that ignores the filter: matched by the marker, not by trusting it
    assert.match(await call(NOTE, "add_note"), /^ALREADY WRITTEN: .*HistoryID 5001/);
    assert.deepEqual([forms.length, f.posts.length], [1, 1]);
  } finally { await c.close(); f.server.close(); }
});

test("add_note duplicates: a full page cannot prove there is none; a lost answer after the note was stored never leads to a second POST", async () => {
  const f = await fakeRm(), { c, call, R } = await connect(f.url, ON, yes);
  try {
    f.notes.fullPage = true;
    assert.match(await call(NOTE, "add_note"), /^NOT RUN: .*too many notes/);
    f.notes.fullPage = false; f.notes.drop = true;
    assert.match(await call(NOTE, "add_note"), /^ERROR: .*MAY have been written. Note now reads 'Called about the leak'/);
    f.notes.drop = false;
    assert.match(await call(NOTE, "add_note"), /^ALREADY WRITTEN/);
    assert.equal(f.posts.length, 1);
    assert.match(readFileSync(path.join(R, "local", "write_log.jsonl"), "utf8"), /"result":"no answer"/);
  } finally { await c.close(); f.server.close(); }
});

test("add_note refused with nothing sent: category inactive, wrong type or unknown, bad text, other property, declined, no form support", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, ON, yes);
  try {
    assert.match(await call({ ...NOTE, category: "Old Stuff" }, "add_note"), /^NOT RUN: .*not active/);
    assert.match(await call({ ...NOTE, category: "13" }, "add_note"), /^NOT RUN: .*not for tenant notes \(it is for: Unit\)/);
    assert.match(await call({ ...NOTE, category: "Nope" }, "add_note"), /^NOT RUN: No note category/);
    assert.match(await call({ ...NOTE, text: "   " }, "add_note"), /^NOT RUN: .*empty/);
    assert.match(await call({ ...NOTE, text: "x".repeat(2001) }, "add_note"), /^NOT RUN: .*at most 2000/);
    assert.match(await call({ ...NOTE, text: "a\tb" }, "add_note"), /^NOT RUN: .*control characters/);
    assert.match(await call({ ...NOTE, id: 21 }, "add_note"), /^NOT RUN: .*not a test property/);
    assert.equal(forms.length, 0);
  } finally { await c.close(); }
  for (const answer of [() => ({ action: "decline" }), undefined]) {
    const { c, call } = await connect(f.url, ON, answer);
    try { assert.doesNotMatch(await call(NOTE, "add_note").catch((e) => `rejected ${e.message}`), /^DONE/); } finally { await c.close(); }
  }
  assert.equal(f.posts.length, 0);
  f.server.close();
});

test("after a written change the same change back again asks the person again", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, ON, yes);
  try {
    assert.match(await call({ kind: "tenant", id: 20, field: "Pet", value: "Dog" }), /^DONE/);
    f.values.set("20:1", { UserDefinedValueID: 900, UserDefinedFieldID: 1, ParentID: 20, Value: "Cat" });
    assert.match(await call({ kind: "tenant", id: 20, field: "Pet", value: "Dog" }), /^DONE/);
    assert.deepEqual([forms.length, f.posts.length], [2, 2]);
  } finally { await c.close(); f.server.close(); }
});

/** The engine alone: a fake action and a fake context (unit 5 on property 3). */
function engine(props = "3", over: Partial<Action> = {}, send?: (p: string, body: unknown) => Promise<{ status: number; text: string }>) {
  const writes: string[] = [], seen: unknown[][] = [], R = mkdtempSync(path.join(tmpdir(), "rmw-"));
  const ctx = makeCtx({ root: R, env: { RM_WRITE_PROPERTIES: props }, rmGet: async (p) => ({ status: 200, headers: new Headers(), text: JSON.stringify(p === "/Units/5" ? { Name: "U5", PropertyID: 3 } : null) }),
    rmWrite: send ?? (async (p) => { writes.push(p); await new Promise((r) => setTimeout(r, 30)); return { status: 200, text: "[]" }; }) });
  const a: Action = { name: "fake", tool: {}, kinds: { unit: "Units" }, path: (c, id) => `/${c}/${id}/Things`, parentKey: "ParentID",
    plan: async (...args) => { seen.push(args); return { changes: [{ what: "thing", old: "A", new: "B", items: [{ V: "B" }], check: async () => ({ ok: true, seen: "B" }) }] }; }, ...over };
  const run = (responses?: Record<string, unknown>, rows: any = { kind: "unit", id: 5 }) => runWrite(ctx, a, rows, responses);
  const confirm = async (rows?: any) => { const r = await run(undefined, rows); assert.ok(isInputRequiredResult(r)); return { [Object.keys((r as { inputRequests: object }).inputRequests)[0]]: { action: "accept", content: { confirm: true } } }; };
  return { ctx, run, confirm, writes, seen };
}

test("engine: allow-list before any action code; the action sees GETs and the clock only", async () => {
  const off = engine("9");
  await assert.rejects(off.run(), /not a test property/);
  assert.equal(off.seen.length, 0);
  const e = engine(), ok = await e.run(await e.confirm());
  assert.match(String(ok), /^DONE: unit 5 "U5" thing changed from 'A' to 'B'/);
  assert.deepEqual(e.writes, ["/Units/5/Things"]);
  for (const args of e.seen) {
    assert.deepEqual(Object.keys(args[0] as object).sort(), ["get", "now", "setting"]);   // setting answers RM_WRITE_* only
    assert.ok(!args.some((x) => x === e.ctx || (x && typeof x === "object" && "rmWrite" in x)));
  }
});

test("engine: a path outside /{coll}/{id}/ is refused with nothing sent", async () => {
  for (const bad of ["/Units/55/Things", "/Units/Things", "/Tenants/5/Things"]) {
    const e = engine("3", { path: () => bad });
    await assert.rejects(e.run(await e.confirm()), /not under \/Units\/5\//);
    assert.equal(e.writes.length, 0);
  }
});

test("engine: a replayed approval never writes twice; a concurrent identical call is refused", async () => {
  const e = engine(), yesKey = await e.confirm();
  assert.match(String(await e.run(yesKey)), /^DONE/);
  const again = await e.run(yesKey);   // the record reads 'A' again, the same answer is sent again
  assert.ok(isInputRequiredResult(again));
  assert.notDeepEqual(Object.keys((again as { inputRequests: object }).inputRequests), Object.keys(yesKey));
  assert.equal(e.writes.length, 1);
  const k2 = await e.confirm(), both = await Promise.allSettled([e.run(k2), e.run(k2)]);
  assert.deepEqual(both.map((x) => x.status).sort(), ["fulfilled", "rejected"]);
  assert.match(String((both.find((x) => x.status === "rejected") as PromiseRejectedResult).reason), /being written right now/);
  assert.equal(e.writes.length, 2);
});

test("rm.ts: HistoryNotes POST only for one record of the four kinds", async () => {
  const sent: string[] = [], rm = new RmClient({ baseUrl: "http://rm.test", allow: /^\/x$/, writes: true, fetchImpl: (async (u: string, i: RequestInit) => { sent.push(`${i.method} ${u}`); return new Response("[]"); }) as never });
  for (const bad of ["/Units/2/HistoryNotes/1", "/HistoryNotes", "/Units/HistoryNotes", "/Owners/2/HistoryNotes", "/Units/2/HistoryNotes?x=1", "/Units/2/HistoryNotes#", "/Units/2/HistoryNotes/"])
    await assert.rejects(rm.write("POST", bad, "t", []), RmError, bad);
  await assert.rejects(rm.write("DELETE" as never, "/Units/2/HistoryNotes", "t", []), RmError);
  assert.equal(sent.length, 0);
  assert.equal((await rm.write("POST", "/Units/2/HistoryNotes", "t", [])).status, 200);
  assert.deepEqual(sent, ["POST http://rm.test/Units/2/HistoryNotes"]);
});

test("add_note: a category that may show on the tenant web portal is refused and not listed", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, ON, yes);
  try {
    assert.match(await call({ kind: "unit", id: 20, category: "Tenant Web Updates", text: "x" }, "add_note"), /^NOT RUN: notes in category 'Tenant Web Updates' may be visible to tenants in the web portal; this tool does not write them$/);
    const listed = await call({ kind: "unit" }, "note_categories");   // whole words only: "Software" is not "twa"
    assert.doesNotMatch(listed, /Tenant Web/);
    assert.match(listed, /^16 \| Software Upgrades$/m);
    assert.deepEqual([forms.length, f.posts.length], [0, 0]);
  } finally { await c.close(); f.server.close(); }
});

// ---- set_market_rent (invented amounts; dates relative to today, kept days away from it so the clock's time zone does not matter)
const dayAt = (n: number) => { const d = new Date(); d.setDate(d.getDate() + n); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };

test("set_market_rent: a new entry on a unit with none, then after the open one (the program ends it); a retry changes nothing", async () => {
  const f = await fakeRm(), { c, call, forms, R } = await connect(f.url, ON + "RM_WRITE_UNPROVEN=1\n", yes), A = dayAt(10), B = dayAt(20);
  const set = (a: Record<string, unknown>) => call({ id: 20, ...a }, "set_market_rent");
  try {
    const t = (await c.listTools()).tools.find((x) => x.name === "set_market_rent");
    assert.deepEqual([t?.annotations?.readOnlyHint, t?.annotations?.destructiveHint, t?.annotations?.idempotentHint], [false, false, true]);
    assert.equal((await c.listTools()).tools.find((x) => x.name === "market_rent")?.annotations?.readOnlyHint, true);
    assert.equal(await call({ id: 20 }, "market_rent"), "Unit 20 has no market rent entries, or this login may not view market rent (Rent Manager privilege 'Modify market rent', admin screen: Recurring Charges / Market Rent > Modify market rent).");
    assert.match(await set({ amount: "1200", from: A }), new RegExp(`^DONE: unit 20 "T20" market rent from ${A} changed from '' to '1200'`));
    assert.match(forms[0], new RegExp(`Market rent from ${A}\nNow: \\(empty\\)\nNew: 1200$`));
    assert.deepEqual(f.posts.map((p) => [p.path, JSON.parse(p.body)]), [["POST /Units/20/MarketRent", [{ Amount: 1200, FromDate: `${A}T00:00:00`, UnitID: 20 }]]]);
    assert.match(await set({ amount: 1250.5, from: B, comment: " invented survey " }), /^DONE: .*changed from '1200' to '1250\.5 \(comment: invented survey\)'/);
    assert.match(forms[1], /Now: 1200\nNew: 1250\.5 \(comment: invented survey\)$/);
    assert.deepEqual(JSON.parse(f.posts[1].body), [{ Amount: 1250.5, FromDate: `${B}T00:00:00`, Comment: "invented survey", UnitID: 20 }]);
    assert.equal(await call({ id: 20 }, "market_rent"), `Market rent of unit 20 (2), from | to | amount | comment:\n${A} | ${dayAt(19)} | 1200 | \n${B} |  | 1250.5 | invented survey`);
    assert.match(await set({ amount: "1250.50", from: B, comment: "invented survey" }), /^NO CHANGE: .*already 1250\.5/);
    assert.match(await set({ amount: "1250.50", from: B }), /^NO CHANGE/);   // no comment given: the entry's comment is kept
    assert.equal(f.posts.length, 2);
    assert.deepEqual(readFileSync(path.join(R, "local", "write_log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).result), ["written", "written"]);
  } finally { await c.close(); f.server.close(); }
});

test("set_market_rent: the latest entry's own date edits it; earlier, past, bad dates and bad amounts are refused with nothing sent", async () => {
  const f = await fakeRm(), mr = MR.get(f.server)!, { c, call, forms } = await connect(f.url, ON + "RM_WRITE_UNPROVEN=1\n", yes), L = dayAt(10);
  mr.rows.push({ MarketRentID: 700, UnitID: 20, Amount: 1000, Comment: "older", FromDate: `${dayAt(-30)}T00:00:00`, ToDate: `${dayAt(9)}T00:00:00` },
    { MarketRentID: 701, UnitID: 20, Amount: 1100, FromDate: `${L}T00:00:00` });
  const set = (a: Record<string, unknown>) => call({ id: 20, ...a }, "set_market_rent");
  try {
    assert.match(await set({ amount: "1150", from: L }), /^DONE: .*changed from '1100' to '1150'/);
    assert.deepEqual(JSON.parse(f.posts[0].body), [{ MarketRentID: 701, Amount: 1150, FromDate: `${L}T00:00:00`, Comment: "", UnitID: 20 }]);
    assert.match(await set({ amount: "1150", from: L, comment: "invented note" }), /^DONE: .*changed from '1150' to '1150 \(comment: invented note\)'/);   // comment only
    assert.match(forms[1], /Now: 1150\nNew: 1150 \(comment: invented note\)$/);
    assert.deepEqual(JSON.parse(f.posts[1].body), [{ MarketRentID: 701, Amount: 1150, FromDate: `${L}T00:00:00`, Comment: "invented note", UnitID: 20 }]);
    assert.match(await set({ amount: "1150", from: dayAt(5) }), /^NOT RUN: .*before the latest entry is refused/);
    assert.match(await set({ amount: "1150", from: dayAt(-5) }), /^NOT RUN: a past From date is refused/);
    for (const amount of ["0", "-5", "12.345", "abc", "100000.01", ""]) assert.match(await set({ amount, from: L }), /^NOT RUN: amount .*above 0 and at most 100000 with up to 2 decimals/, amount);
    for (const from of ["2099-02-30", "2099-2-3", "soon"]) assert.match(await set({ amount: "1", from }), /^NOT RUN: from .* is not a date/, from);
    assert.match(await set({ amount: "1", from: L, comment: "x".repeat(201) }), /^NOT RUN: .*at most 200/);
    assert.match(await set({ amount: "1", from: L, comment: "a\nb" }), /^NOT RUN: .*one line only/);
    assert.match(await call({ kind: "tenant", id: 20, amount: "1", from: L }, "set_market_rent"), /^NOT RUN: kind must be unit/);
    assert.deepEqual([forms.length, f.posts.length], [2, 2]);
  } finally { await c.close(); f.server.close(); }
});

test("set_market_rent: if Rent Manager leaves the earlier entry open the read-back fails (ERROR, logged failed)", async () => {
  const f = await fakeRm(), mr = MR.get(f.server)!, { c, call, R } = await connect(f.url, ON + "RM_WRITE_UNPROVEN=1\n", yes), S = dayAt(-30);
  mr.closes = false; mr.rows.push({ MarketRentID: 700, UnitID: 20, Amount: 1000, FromDate: `${S}T00:00:00` });
  try {
    assert.match(await call({ id: 20, amount: "1300", from: dayAt(10) }, "set_market_rent"), new RegExp(`^ERROR: Rent Manager answered HTTP 200; market rent from .* now reads '1300; the entry from ${S} was left open'`));
    assert.equal(f.posts.length, 1);
    assert.match(readFileSync(path.join(R, "local", "write_log.jsonl"), "utf8"), /"result":"failed"/);
  } finally { await c.close(); f.server.close(); }
});

test("set_market_rent: nothing sent for an unlisted property, a declined form or a client without forms", async () => {
  const f = await fakeRm(), args = { id: 20, amount: "1200", from: dayAt(10) };
  for (const [a, answer] of [[{ ...args, id: 21 }, yes], [args, () => ({ action: "decline" })], [args, undefined]] as const) {
    const { c, call } = await connect(f.url, ON + "RM_WRITE_UNPROVEN=1\n", answer);
    try { assert.doesNotMatch(await call(a, "set_market_rent").catch((e) => `rejected ${e.message}`), /^DONE/); } finally { await c.close(); }
  }
  assert.equal(f.posts.length, 0);
  f.server.close();
});

test("market_rent and set_market_rent: a refused GET (HTTP 403) names the privilege; nothing sent", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, UP, yes), why = "this login may not view market rent (Rent Manager privilege 'Modify market rent', admin screen: Recurring Charges / Market Rent > Modify market rent).";
  MR.get(f.server)!.deny = true;
  try {
    assert.equal(await call({ id: 20 }, "market_rent"), `NOT RUN: unit 20: ${why}`);
    assert.equal(await call({ id: 20, amount: "1200", from: dayAt(10) }, "set_market_rent"), `NOT RUN: unit 20: ${why}`);
    assert.deepEqual([forms.length, f.posts.length], [0, 0]);
  } finally { await c.close(); f.server.close(); }
});

test("rm.ts: MarketRent POST only for one unit", async () => {
  const sent: string[] = [], rm = new RmClient({ baseUrl: "http://rm.test", allow: /^\/x$/, writes: true, fetchImpl: (async (u: string, i: RequestInit) => { sent.push(`${i.method} ${u}`); return new Response("[]"); }) as never });
  for (const bad of ["/Units/2/MarketRent/5", "/MarketRents", "/MarketRents/BulkModifyMarketRents", "/Tenants/2/MarketRent", "/Units/MarketRent", "/Units/2/MarketRent?x=1"])
    await assert.rejects(rm.write("POST", bad, "t", []), RmError, bad);
  await assert.rejects(rm.write("DELETE" as never, "/Units/2/MarketRent", "t", []), RmError);
  assert.equal(sent.length, 0);
  assert.equal((await rm.write("POST", "/Units/2/MarketRent", "t", [])).status, 200);
  assert.deepEqual(sent, ["POST http://rm.test/Units/2/MarketRent"]);
});

// ---- set_unit_field: POST /Units (collection level; a row without UnitID would create a unit; the row is replaced whole). Invented units 20 (property 3) and 21 (property 4).
const unitPosts = (f: { posts: { path: string; body: any }[] }) => f.posts.filter((p) => p.path === "POST /Units");
// unit 20 as sent back: every field the fields-read returns, defaults included (SortOrder 0, FloorID -1, IsAsset false, Amps NotSet), without the server-set keys
const U20 = { UnitID: 20, PropertyID: 3, Name: "T20", UnitTypeID: 7, Comment: "old comment", SquareFootage: 700, Bedrooms: 1, Bathrooms: 1, SortOrder: 0, FloorID: -1, IsLicensed: true, IsAsset: false, Amps: "NotSet" };
const noStamps = (r: any) => Object.fromEntries(Object.entries(r).filter(([k]) => !/^((Create|Update)(Date|UserID)|IsVacant|LastSuccessfulOnlineListingsPosting)$/.test(k)));

test("set_unit_field: the whole row as read with one change to /Units, no query string; nothing else changes; form Now/New; DONE; logged", async () => {
  const f = await fakeRm(), un = UN.get(f.server)!, { c, call, forms, R } = await connect(f.url, ON, yes);
  try {
    const t = (await c.listTools()).tools.find((x) => x.name === "set_unit_field");
    assert.deepEqual([t?.annotations?.readOnlyHint, t?.annotations?.destructiveHint, t?.annotations?.idempotentHint], [false, true, true]);
    assert.deepEqual((t?.inputSchema.properties as any).field.enum, ["Comment", "Bedrooms", "Bathrooms", "SquareFootage"]);
    assert.match(await call({ id: 20, field: "Bedrooms", value: "2" }, "set_unit_field"), /^DONE: unit 20 "T20" bedrooms changed from '1' to '2' \(confirmed by the user/);
    assert.match(forms[0], /Bedrooms\nNow: 1\nNew: 2\nThe whole unit row is sent back as read \(13 fields\), Rent Manager replaces the row\.$/);
    assert.deepEqual(unitPosts(f).map((p) => JSON.parse(p.body)), [[{ ...U20, Bedrooms: 2 }]]);
    assert.deepEqual(un.urls, ["/Units"]);
    assert.deepEqual(noStamps(un.rows.get(20)), { ...U20, Bedrooms: 2 });   // every other field kept
    assert.equal(un.rows.get(20).CreateDate, "2020-01-02T00:00:00");
    assert.match(await call({ id: 20, field: "Bathrooms", value: "1.5" }, "set_unit_field"), /^DONE: .*from '1' to '1\.5'/);
    assert.match(await call({ id: 20, field: "Comment", value: " invented\nsecond line " }, "set_unit_field"), /^DONE: .*from 'old comment' to 'invented\nsecond line'/);
    assert.deepEqual(unitPosts(f).slice(1).map((p) => JSON.parse(p.body)), [[{ ...U20, Bedrooms: 2, Bathrooms: 1.5 }], [{ ...U20, Bedrooms: 2, Bathrooms: 1.5, Comment: "invented\nsecond line" }]]);
    assert.deepEqual(noStamps(un.rows.get(20)), { ...U20, Bedrooms: 2, Bathrooms: 1.5, Comment: "invented\nsecond line" });
    const lines = readFileSync(path.join(R, "local", "write_log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => [l.action, l.id, l.old, l.new, l.result]), [["set_unit_field", 20, "1", "2", "written"], ["set_unit_field", 20, "1", "1.5", "written"], ["set_unit_field", 20, "old comment", "invented\nsecond line", "written"]]);
  } finally { await c.close(); f.server.close(); }
});

test("set_unit_field: the body is built from the read right before the write (another field changed meanwhile is kept); Name, PropertyID or UnitTypeID unreadable stops it before the form", async () => {
  const f = await fakeRm(), un = UN.get(f.server)!, { call, c, forms } = await connect(f.url, ON, () => { Object.assign(un.rows.get(20), { Name: "T20 renamed", SquareFootage: 750 }); return yes(); });
  try {
    assert.match(await call({ id: 20, field: "Bedrooms", value: "2" }, "set_unit_field"), /^DONE: unit 20 "T20 renamed" bedrooms changed from '1' to '2'/);
    assert.deepEqual(unitPosts(f).map((p) => JSON.parse(p.body)), [[{ ...U20, Bedrooms: 2, Name: "T20 renamed", SquareFootage: 750 }]]);
    for (const v of [null, undefined, 0]) {
      un.rows.get(20).UnitTypeID = v;
      assert.equal(await call({ id: 20, field: "Bedrooms", value: "3" }, "set_unit_field"), "NOT RUN: unit 20: UnitTypeID could not be read; Rent Manager requires them with the change. Nothing was proposed.", String(v));
    }
    assert.deepEqual([forms.length, unitPosts(f).length], [1, 1]);
  } finally { await c.close(); f.server.close(); }
});

test("set_unit_field: the value changed between the form and the confirmation: a new form with the fresh value, nothing sent", async () => {
  const f = await fakeRm(), un = UN.get(f.server)!, { call, c, forms } = await connect(f.url, ON, seq(() => { un.rows.get(20).Bedrooms = 3; return yes(); }, () => ({ action: "decline" })));
  try {
    assert.match(await call({ id: 20, field: "Bedrooms", value: "2" }, "set_unit_field"), /^NOT WRITTEN: the user did not confirm/);
    assert.match(forms[0], /Now: 1\nNew: 2/); assert.match(forms[1], /Now: 3\nNew: 2/);
    assert.equal(unitPosts(f).length, 0);
  } finally { await c.close(); f.server.close(); }
});

test("set_unit_field: a field this server does not know (or a nested value) in the row is refused before the form; nothing sent", async () => {
  const f = await fakeRm(), un = UN.get(f.server)!, { call, c, forms } = await connect(f.url, ON, yes);
  try {
    un.extra = { Mystery: 5 };
    assert.equal(await call({ id: 20, field: "Bedrooms", value: "2" }, "set_unit_field"), "NOT RUN: unit 20 has a field this server does not know (Mystery); not written");
    un.extra = {}; un.rows.get(20).Amps = { Value: 1 };
    assert.equal(await call({ id: 20, field: "Bedrooms", value: "2" }, "set_unit_field"), "NOT RUN: unit 20 has a field this server does not know (Amps); not written");
    assert.deepEqual([forms.length, f.posts.length], [0, 0]);
  } finally { await c.close(); f.server.close(); }
});

test("set_unit_field: bad values, unknown and excluded fields are NOT RUN; an unchanged value is NO CHANGE; nothing POSTed", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, ON, yes);
  const set = (field: string, value: string) => call({ id: 20, field, value }, "set_unit_field");
  try {
    assert.match(await set("Bathrooms", "1.3"), /^NOT RUN: bathrooms '1\.3' .*steps of 0\.5/);
    for (const v of ["-1", "21", "two", "1.5", ""]) assert.match(await set("Bedrooms", v), /^NOT RUN: bedrooms .*whole number 0 to 20/, v);
    for (const v of ["1.25", "21", "-0.5", "abc"]) assert.match(await set("Bathrooms", v), /^NOT RUN: bathrooms/, v);
    for (const v of ["-1", "1000001", "1.5", "", "abc"]) assert.match(await set("SquareFootage", v), /^NOT RUN: square footage .*whole number 0 to 1000000/, v);
    assert.match(await set("Comment", "x".repeat(1001)), /^NOT RUN: .*1001 characters; at most 1000/);
    for (const v of ["a\tb", "a\rb", "a\u0000b", "a\u007fb"]) assert.match(await set("Comment", v), /^NOT RUN: .*control characters/, JSON.stringify(v));
    for (const k of ["Foo", "SortOrder", "PropertyID", "UnitID", "Name", "constructor", "bedrooms"]) assert.match(await set(k, "1"), /^NOT RUN: field .* cannot be changed by this tool; it changes only: Comment, Bedrooms, Bathrooms, SquareFootage\./, k);
    assert.match(await set("Bedrooms", "1"), /^NO CHANGE: unit 20 "T20": bedrooms is already '1'/);
    assert.match(await set("Bathrooms", "1.0"), /^NO CHANGE/);
    assert.match(await set("Comment", " old comment "), /^NO CHANGE/);
    assert.deepEqual([forms.length, f.posts.length], [0, 0]);
  } finally { await c.close(); f.server.close(); }
});

test("set_unit_field: a field the POST cleared anyway is an ERROR naming it (ALSO CHANGED), logged failed", async () => {
  const f = await fakeRm(), un = UN.get(f.server)!, { c, call, R } = await connect(f.url, ON, yes);
  un.clear = "SquareFootage";
  try {
    assert.match(await call({ id: 20, field: "Bedrooms", value: "3" }, "set_unit_field"), /^ERROR: Rent Manager answered HTTP 200; bedrooms now reads '3; ALSO CHANGED: SquareFootage' \(wanted '3'\)/);
    assert.equal(unitPosts(f).length, 1);
    assert.match(readFileSync(path.join(R, "local", "write_log.jsonl"), "utf8"), /"result":"failed"/);
  } finally { await c.close(); f.server.close(); }
});

test("set_unit_field: the unit's child records are read before and after: one the POST dropped or changed is ALSO CHANGED (failed); only a new system note is fine; unreadable ones stop it before the form", async () => {
  const f = await fakeRm(), un = UN.get(f.server)!, { c, call, forms, R } = await connect(f.url, ON, yes);
  try {
    un.kidPost = (k) => k.HistorySystemNotes.push({ HistoryID: 999, Note: "bedrooms changed" });   // Rent Manager logging the edit
    assert.match(await call({ id: 20, field: "Bedrooms", value: "2" }, "set_unit_field"), /^DONE: unit 20 "T20" bedrooms changed from '1' to '2'/);
    un.kidPost = (k) => { k.Addresses = []; };
    assert.match(await call({ id: 20, field: "Bedrooms", value: "3" }, "set_unit_field"), /^ERROR: Rent Manager answered HTTP 200; bedrooms now reads '3; ALSO CHANGED: Addresses \(1 rows -> 0 rows\)' \(wanted '3'\)/);
    un.kidPost = (k) => { k.HistorySystemNotes[0].Note = "rewritten"; k.UserDefinedValues[0].Value = "x"; };
    assert.match(await call({ id: 20, field: "Bedrooms", value: "4" }, "set_unit_field"), /now reads '4; ALSO CHANGED: HistorySystemNotes \(2 rows -> 2 rows\), UserDefinedValues \(1 rows -> 1 rows\)'/);
    assert.deepEqual(logOf(R).map((l) => l.result), ["written", "failed", "failed"]);
    un.kidPost = undefined; un.kids.get(20).UnitStatuses = "not a list";
    const n = forms.length;
    assert.equal(await call({ id: 20, field: "Bedrooms", value: "5" }, "set_unit_field"), "NOT RUN: unit 20: its UnitStatuses could not be read, so the write could not be checked after. Nothing was proposed.");
    assert.deepEqual([forms.length - n, unitPosts(f).length], [0, 3]);
  } finally { await c.close(); f.server.close(); }
});

test("set_unit_field: SortOrder renumbered by Rent Manager during the write is not a failure; another field changed is still ALSO CHANGED", async () => {
  const f = await fakeRm(), un = UN.get(f.server)!, { c, call } = await connect(f.url, ON, yes);
  un.set = { SortOrder: 5 };
  try {
    assert.match(await call({ id: 20, field: "Bedrooms", value: "3" }, "set_unit_field"), /^DONE: .*bedrooms changed from '1' to '3'/);
    un.set = { SortOrder: 6, FloorID: 2 };
    assert.match(await call({ id: 20, field: "Bedrooms", value: "4" }, "set_unit_field"), /^ERROR: .*ALSO CHANGED: FloorID'/);
  } finally { await c.close(); f.server.close(); }
});

test("set_unit_field: a default the plain GET hides (FloorID -1, IsAsset false, SortOrder 0) is read by name, sent back as read and unchanged after; the server-set keys are not sent", async () => {
  const f = await fakeRm(), un = UN.get(f.server)!, { c, call } = await connect(f.url, ON, yes);
  try {
    assert.match(await call({ id: 20, field: "Bedrooms", value: "2" }, "set_unit_field"), /^DONE/);
    const [b] = JSON.parse(unitPosts(f)[0].body);
    assert.deepEqual([b.FloorID, b.IsAsset, b.SortOrder, "IsVacant" in b, "LastSuccessfulOnlineListingsPosting" in b, "UpdateDate" in b], [-1, false, 0, false, false, false]);
    assert.deepEqual([un.rows.get(20).FloorID, un.rows.get(20).IsAsset, un.rows.get(20).SortOrder], [-1, false, 0]);
    un.clear = "LastSuccessfulOnlineListingsPosting";   // a server-set key that changes with the write is still reported
    assert.match(await call({ id: 20, field: "Bedrooms", value: "3" }, "set_unit_field"), /^ERROR: .*ALSO CHANGED: LastSuccessfulOnlineListingsPosting/);
  } finally { await c.close(); f.server.close(); }
});

test("set_unit_field: SquareFootage set, set to 0 (the GET then leaves it out) and undone", async () => {
  const f = await fakeRm(), un = UN.get(f.server)!, { c, call } = await connect(f.url, ON, yes);
  try {
    assert.match(await call({ id: 20, field: "SquareFootage", value: "900" }, "set_unit_field"), /^DONE: unit 20 "T20" square footage changed from '700' to '900'/);
    assert.match(await call({ id: 20, field: "SquareFootage", value: "0" }, "set_unit_field"), /^DONE: .*from '900' to '0'/);
    assert.match(await call({}, "undo_last_write"), /^DONE: .*square footage changed from '0' to '900'/);
    assert.deepEqual(unitPosts(f).map((p) => JSON.parse(p.body)[0].SquareFootage), [900, 0, 900]);
    assert.deepEqual(noStamps(un.rows.get(20)), { ...U20, SquareFootage: 900 });
  } finally { await c.close(); f.server.close(); }
});

test("set_unit_field: an answer naming another unit is an ERROR (possible create), logged failed, no read-back claim", async () => {
  const f = await fakeRm(), un = UN.get(f.server)!, { c, call, R } = await connect(f.url, ON, yes);
  un.otherId = true;
  try {
    assert.match(await call({ id: 20, field: "Bedrooms", value: "3" }, "set_unit_field"), /^ERROR: UNEXPECTED: Rent Manager returned a different record \(possible create\)/);
    assert.equal(unitPosts(f).length, 1);
    const line = JSON.parse(readFileSync(path.join(R, "local", "write_log.jsonl"), "utf8").trim());
    assert.deepEqual([line.result, line.after], ["failed", "UNEXPECTED: Rent Manager returned a different record (possible create)"]);
  } finally { await c.close(); f.server.close(); }
});

test("set_unit_field: nothing sent for an unlisted property, a declined form or a client without forms", async () => {
  const f = await fakeRm(), args = { id: 20, field: "Bedrooms", value: "2" };
  for (const [a, answer] of [[{ ...args, id: 21 }, yes], [args, () => ({ action: "decline" })], [args, undefined]] as const) {
    const { c, call } = await connect(f.url, ON, answer);
    try { assert.doesNotMatch(await call(a, "set_unit_field").catch((e) => `rejected ${e.message}`), /^DONE/); } finally { await c.close(); }
  }
  assert.equal(f.posts.length, 0);
  f.server.close();
});

test("engine: a collection-level action sends one whole row of the target (its UnitID and allow-listed PropertyID, no nested values); anything else is refused with nothing sent", async () => {
  const coll = (items: any[], over: Partial<Action> = {}) => engine("3", { collectionPost: true, parentKey: "UnitID", path: (c) => `/${c}`,
    plan: async () => ({ changes: [{ what: "thing", old: "A", new: "B", items, check: async () => ({ ok: true, seen: "B" }) }] }), ...over });
  const ok = { UnitID: 5, PropertyID: 3, Name: "U5", Bedrooms: 2 };
  const cases: [any[], RegExp, Partial<Action>?][] = [
    [[ok, ok], /2 change items/],
    [[], /0 change items/],
    [[null], /not a row/],
    [[[ok]], /not a row/],
    [[{ PropertyID: 3, Bedrooms: 2 }], /the row's UnitID is not 5/],
    [[{ ...ok, UnitID: 6 }], /the row's UnitID is not 5/],
    [[{ ...ok, UnitID: "5" }], /the row's UnitID is not 5/],
    [[{ ...ok, PropertyID: 4 }], /the row's PropertyID is not 3/],
    [[{ UnitID: 5, Bedrooms: 2 }], /the row's PropertyID is not 3/],
    [[{ ...ok, Bedrooms: { a: 1 } }], /the value of Bedrooms is not text/],
    [[{ ...ok, Bedrooms: [2] }], /the value of Bedrooms is not text/],
    [[{ ...ok, Bedrooms: null }], /the value of Bedrooms is not text/],
    [[{ ...ok, Bedrooms: Infinity }], /the value of Bedrooms is not text/],
    [[ok], /write path \/Units\/5 is not \/Units;/, { path: (c, id) => `/${c}/${id}` }],
    [[ok], /write path \/Units\?x=1 is not \/Units;/, { path: (c) => `/${c}?x=1` }],
    [[ok], /write path \/Tenants is not \/Units;/, { path: () => "/Tenants" }],
  ];
  for (const [items, re, over] of cases) {
    const e = coll(items, over);
    await assert.rejects(e.run(await e.confirm()), (err: Error) => re.test(err.message) && /nothing was sent/.test(err.message), `${JSON.stringify(items)} ${re}`);
    assert.equal(e.writes.length, 0);
  }
  const sent: unknown[] = [], ok2 = engine("3", { collectionPost: true, parentKey: "UnitID", path: (c) => `/${c}`,
    plan: async () => ({ changes: [{ what: "thing", old: "A", new: "B", items: [{ ...ok, IsAsset: false }], check: async () => ({ ok: true, seen: "B" }) }] }) }, async (_p, b) => { sent.push(b); return { status: 200, text: JSON.stringify(b) }; });
  const form = await ok2.run();
  assert.match(JSON.stringify(form), /The whole unit row is sent back as read \(5 fields\), Rent Manager replaces the row\./);
  assert.match(String(await ok2.run(await ok2.confirm())), /^DONE/);
  assert.deepEqual(sent, [[{ ...ok, IsAsset: false }]]);
  const per = engine("3", { path: (c) => `/${c}` });   // a per-record action may not use the collection path
  await assert.rejects(per.run(await per.confirm()), /not under \/Units\/5\//);
  assert.equal(per.writes.length, 0);
});

test("rm.ts: POST /Units only as one whole row of an existing unit (UnitID, Name, PropertyID, UnitTypeID; known unit fields only; no nested values), no query string", async () => {
  const sent: string[] = [], rm = new RmClient({ baseUrl: "http://rm.test", allow: /^\/x$/, writes: true, fetchImpl: (async (u: string, i: RequestInit) => { sent.push(`${i.method} ${u} ${i.body}`); return new Response("[]"); }) as never });
  const row = { UnitID: 5, PropertyID: 3, Name: "x", UnitTypeID: 7, Bedrooms: 2, Comment: "", IsAsset: false, Amps: "NotSet" }, { UnitID: _u, ...noId } = row;
  const { Name: _n, ...noName } = row, { PropertyID: _p, ...noProp } = row, { UnitTypeID: _t, ...noType } = row;
  for (const body of [[{ Bedrooms: 2 }], [{ ...row, UnitID: 0 }], [{ ...row, UnitID: -5 }], [{ ...row, UnitID: 1.5 }], [{ ...row, UnitID: "5" }], [row, { ...row, UnitID: 6 }], [], row, null, [null], [[row]],
    [noId], [noName], [{ ...row, Name: "" }], [{ ...row, Name: "  " }], [{ ...row, Name: 5 }], [noProp], [{ ...row, PropertyID: "3" }], [noType], [{ ...row, UnitTypeID: null }], [{ ...row, UnitTypeID: 0 }],
    [{ ...row, Mystery: 1 }], [{ ...row, CreateDate: "2020-01-02T00:00:00" }], [{ ...row, IsVacant: false }], [{ ...row, LastSuccessfulOnlineListingsPosting: "2020-01-03T00:00:00" }], [{ ...row, Property: { PropertyID: 3 } }], [{ ...row, Amps: { a: 1 } }], [{ ...row, Comment: null }], [{ ...row, Bedrooms: Infinity }], [{ ...row, Bedrooms: [2] }]])
    await assert.rejects(rm.write("POST", "/Units", "t", body), RmError, JSON.stringify(body));
  for (const bad of ["/Units?x=1", "/Units/5", "/Units/", "/units"]) await assert.rejects(rm.write("POST", bad, "t", [row]), RmError, bad);
  await assert.rejects(new RmClient({ baseUrl: "http://rm.test", allow: /^\/x$/, fetchImpl: (async () => new Response("[]")) as never }).write("POST", "/Units", "t", [row]), RmError);   // writes off
  assert.equal(sent.length, 0);
  assert.equal((await rm.write("POST", "/Units", "t", [row])).status, 200);
  assert.deepEqual(sent, [`POST http://rm.test/Units ${JSON.stringify([row])}`]);
});

test("unproven actions (set_market_rent): without RM_WRITE_UNPROVEN it is not listed, a direct call is NOT RUN, nothing is sent", async () => {
  const f = await fakeRm(), { c, call } = await connect(f.url, ON, yes);
  try {
    const names = (await c.listTools()).tools.map((t) => t.name);
    assert.ok(["set_custom_field", "add_note", "market_rent", "custom_fields", "note_categories", "write_access"].every((n) => names.includes(n)));
    assert.ok(!names.includes("set_market_rent") && names.includes("set_unit_field"));
    assert.equal(await call({ id: 20, amount: "1", from: dayAt(10) }, "set_market_rent"), "NOT RUN: set_market_rent is not yet verified against Rent Manager and is switched off (RM_WRITE_UNPROVEN).");
    assert.equal(f.posts.length, 0);
  } finally { await c.close(); f.server.close(); }
});

// ---- undo_last_write (invented values): puts back what the last logged write replaced, through the same form and engine
const logOf = (R: string) => readFileSync(path.join(R, "local", "write_log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const addLine = (R: string, rec: Record<string, unknown>) => { mkdirSync(path.join(R, "local"), { recursive: true }); appendFileSync(path.join(R, "local", "write_log.jsonl"), JSON.stringify(rec) + "\n"); };
const seq = (...as: (() => { action: string; content?: unknown })[]) => { let i = 0; return () => as[Math.min(i++, as.length - 1)](); };
const PET = { kind: "tenant", id: 20, field: "Pet", value: "Dog" };

test("undo_last_write: the form has a title and old/new swapped; one POST with the old value; read back; logged undoOf; no redo", async () => {
  const f = await fakeRm(), { c, call, forms, R } = await connect(f.url, ON, yes), undo = (a = {}) => call(a, "undo_last_write");
  try {
    const t = (await c.listTools()).tools.find((x) => x.name === "undo_last_write");
    assert.deepEqual([t?.annotations?.readOnlyHint, (t?.inputSchema as any).additionalProperties], [false, false]);
    assert.match(await call(PET), /^DONE/);
    const [w] = logOf(R);
    assert.deepEqual(w.revert, { kind: "tenant", id: 20, field: "1", value: "Cat" });
    assert.match(await undo(), /^DONE: tenant 20 "T20" field 'Pet' changed from 'Dog' to 'Cat' \(confirmed by the user, read back from Rent Manager\)\.$/);
    assert.equal(forms[1], `Undo of the write made ${w.ts}\nRent Manager change, please confirm:\ntenant 20 "T20" (property 3)\nField 'Pet'\nNow: Dog\nNew: Cat`);
    assert.deepEqual(f.posts[1], { path: "/Tenants/20/UserDefinedValues", body: [{ UserDefinedValueID: 900, UserDefinedFieldID: 1, ParentID: 20, Value: "Cat" }] });
    const u = logOf(R)[1];
    assert.deepEqual([u.result, u.undoOf, u.old, u.new, u.after], ["written", w.ts, "Dog", "Cat", "Cat"]);
    assert.equal(await undo(), "NOT RUN: the last write was itself an undo; set the value again with set_custom_field");
    assert.equal(await undo({ kind: "tenant", id: 20 }), "NOT RUN: the last write was itself an undo; set the value again with set_custom_field");
    assert.deepEqual([forms.length, f.posts.length], [2, 2]);
  } finally { await c.close(); f.server.close(); }
});

test("undo_last_write: a field empty before is cleared again; a date stored as YYYY/M/D is put back", async () => {
  const f = await fakeRm(), { c, call } = await connect(f.url, ON, yes), undo = () => call({}, "undo_last_write");
  f.values.set("20:3", { UserDefinedValueID: 903, UserDefinedFieldID: 3, ParentID: 20, Value: "2030/1/5" });
  try {
    assert.match(await call({ kind: "tenant", id: 20, field: "Notes", value: "invented" }), /^DONE/);
    assert.match(await undo(), /^DONE: .*field 'Notes' changed from 'invented' to ''/);
    assert.equal(f.posts[1].body[0].Value, "");
    assert.match(await call({ kind: "tenant", id: 20, field: "Insurance Expires", value: "2027-04-30" }), /^DONE: .*from '2030\/1\/5' to '2027\/4\/30'/);
    assert.match(await undo(), /^DONE: .*from '2027\/4\/30' to '2030\/1\/5'/);
    assert.equal(f.posts[3].body[0].Value, "2030/1/5");
    assert.match(await call({ kind: "tenant", id: 20, field: "Pet", value: "" }), /^DONE: .*from 'Cat' to ''/);   // a clear: the write left ''
    assert.match(await undo(), /^DONE: .*field 'Pet' changed from '' to 'Cat'/);
    assert.equal(f.posts[5].body[0].Value, "Cat");
    assert.match(await call(PET), /^DONE/);
    f.values.set("20:1", { UserDefinedValueID: 900, UserDefinedFieldID: 1, ParentID: 20, Value: "Cat" });   // put back by hand already
    assert.match(await undo(), /^NO CHANGE: tenant 20 "T20": 'Pet' is already 'Cat'\./);
    assert.equal(f.posts.length, 7);
  } finally { await c.close(); f.server.close(); }
});

test("normalize: a date in the stored form YYYY/M/D is accepted as it is", () => {
  assert.equal(normalize(FIELDS[3] as never, "2030/1/5"), "2030/1/5");
  assert.equal(normalize(FIELDS[3] as never, "2030-01-05"), "2030/1/5");
  for (const v of ["2030/2/30", "2030-1/5", "2030/1"]) assert.throws(() => normalize(FIELDS[3] as never, v), /does not fit/, v);
});

test("undo_last_write: changed since the write, or between the form and the confirmation: NOT RUN, nothing sent", async () => {
  const f = await fakeRm(), bird = () => f.values.set("20:1", { UserDefinedValueID: 900, UserDefinedFieldID: 1, ParentID: 20, Value: "Bird" });
  const { c, call, forms, R } = await connect(f.url, ON, seq(yes, () => { bird(); return yes(); }));
  try {
    assert.match(await call(PET), /^DONE/);
    const ts = logOf(R)[0].ts;
    assert.match(await call({}, "undo_last_write"), new RegExp(`^NOT RUN: tenant 20 field 'Pet' now reads 'Bird', not 'Dog' as the write of ${ts} left it: it was changed since\\. Nothing was undone\\.$`));
    assert.deepEqual([forms.length, f.posts.length], [2, 1]);   // the form was shown, then the value changed: the confirmed call wrote nothing
    f.values.set("20:1", { UserDefinedValueID: 900, UserDefinedFieldID: 1, ParentID: 20, Value: "Fish" });
    assert.match(await call({}, "undo_last_write"), /^NOT RUN: .*now reads 'Fish', not 'Dog'/);
    assert.deepEqual([forms.length, f.posts.length], [2, 1]);
    assert.equal(logOf(R).length, 1);
  } finally { await c.close(); f.server.close(); }
});

test("undo_last_write refuses with nothing sent: a note, market rent, an old log line, a failed line, a no-answer line", async () => {
  const f = await fakeRm(), { c, call, forms, R } = await connect(f.url, ON + "RM_WRITE_UNPROVEN=1\n", yes), undo = () => call({}, "undo_last_write");
  try {
    assert.match(await call(NOTE, "add_note"), /^DONE/);
    assert.equal(await undo(), "NOT RUN: a note can only be undone by deleting it, which this server never does. Add a correcting note, or remove it in Rent Manager yourself.");
    assert.match(await call({ id: 20, amount: "1200", from: dayAt(10) }, "set_market_rent"), /^DONE/);
    assert.match(await undo(), /^NOT RUN: market rent is not undone by this tool: undoing an added entry means deleting it\./);
    assert.match(await call({ kind: "tenant", id: 20, field: "Notes", value: "drop" }), /^ERROR: .*MAY have been written/);
    assert.match(await undo(), /^NOT RUN: the last write \(.+, set_custom_field tenant 20\) ended 'no answer': its outcome is not known, so it is not undone\. Read the record and set it by hand\.$/);
    const sent = f.posts.length, shown = forms.length;
    addLine(R, { ts: "2026-01-02T00:00:00.000Z", key: "k", base: "b", action: "set_custom_field", kind: "tenant", id: 20, what: "field 'Pet'", old: "Cat", new: "Dog", after: "Dog; x", revert: { kind: "tenant", id: 20, field: "1", value: "Cat" }, result: "failed" });
    assert.match(await undo(), /^NOT RUN: the last write \(2026-01-02T00:00:00\.000Z, set_custom_field tenant 20\) ended 'failed'/);
    addLine(R, { ts: "2026-01-03T00:00:00.000Z", key: "k", base: "b", kind: "tenant", id: 20, what: "field 'Pet'", old: "Cat", new: "Dog", result: "written" });   // before undo existed
    assert.equal(await undo(), "NOT RUN: that write was logged without undo information");
    assert.deepEqual([forms.length, f.posts.length], [shown, sent]);
  } finally { await c.close(); f.server.close(); }
});

test("undo_last_write: kind and id pick that record's last write; nothing logged = nothing to undo; extra arguments are refused", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, ON, yes), undo = (a: Record<string, unknown> = {}) => call(a, "undo_last_write");
  try {
    assert.equal(await undo(), "NOT RUN: nothing this server wrote can be undone");
    assert.match(await call(PET), /^DONE/);
    assert.match(await call({ kind: "unit", id: 20, category: "General", text: "invented" }, "add_note"), /^DONE/);
    assert.match(await undo(), /^NOT RUN: a note can only be undone/);
    assert.equal(await undo({ kind: "unit", id: 99 }), "NOT RUN: nothing this server wrote can be undone");
    assert.equal(await undo({ kind: "tenant" }), "NOT RUN: give both kind and id, or neither.");
    for (const a of [{ confirm: true }, { kind: "tenant", id: 20, confirm: true }, { kind: "tenant", id: 20, value: "Dog" }])
      assert.match(await undo(a), /^NOT RUN: undo_last_write takes only kind and id/);
    assert.deepEqual([forms.length, f.posts.length], [2, 2]);
    assert.match(await undo({ kind: "tenant", id: 20 }), /^DONE: tenant 20 .*from 'Dog' to 'Cat'/);
    assert.deepEqual([forms.length, f.posts.length], [3, 3]);
  } finally { await c.close(); f.server.close(); }
});

test("undo_last_write: no form, no write (client without forms, declined form)", async () => {
  const f = await fakeRm(), line = { ts: "2026-01-02T00:00:00.000Z", key: "k", base: "b", action: "set_custom_field", kind: "tenant", id: 20, what: "field 'Pet'", old: "Dog", new: "Cat", after: "Cat", revert: { kind: "tenant", id: 20, field: "1", value: "Dog" }, result: "written" };
  const nf = await connect(f.url, ON);
  try { addLine(nf.R, line); assert.doesNotMatch(await nf.call({}, "undo_last_write").catch((e) => `rejected ${e.message}`), /^DONE/); } finally { await nf.c.close(); }
  const { c, call, forms, R } = await connect(f.url, ON, seq(yes, () => ({ action: "decline" })));
  try {
    assert.match(await call(PET), /^DONE/);
    assert.match(await call({}, "undo_last_write"), /^NOT WRITTEN: the user did not confirm/);
    const d = logOf(R)[1];
    assert.deepEqual([d.result, d.undoOf, forms.length, f.posts.length], ["declined", logOf(R)[0].ts, 2, 1]);
  } finally { await c.close(); f.server.close(); }
});

test("undo_last_write of set_unit_field: put back with RM_WRITE=1 alone; a value the GET leaves out reads 0, is set and undone", async () => {
  const f = await fakeRm(), un = UN.get(f.server)!, { c, call, forms, R } = await connect(f.url, ON, yes);
  try {
    assert.match(await call({ id: 20, field: "Bedrooms", value: "2" }, "set_unit_field"), /^DONE/);
    assert.deepEqual(logOf(R)[0].revert, { id: 20, field: "Bedrooms", value: "1" });
    assert.match(await call({}, "undo_last_write"), /^DONE: unit 20 "T20" bedrooms changed from '2' to '1'/);
    assert.match(forms[1], /^Undo of the write made .*\nBedrooms\nNow: 2\nNew: 1\nThe whole unit row is sent back as read \(13 fields\), Rent Manager replaces the row\.$/s);
    assert.deepEqual(unitPosts(f).map((p) => JSON.parse(p.body)), [[{ ...U20, Bedrooms: 2 }], [U20]]);
    un.rows.get(20).Bathrooms = null;   // left out by the GET: shown as 0 (not nullable in the spec; live, an empty value reads 0)
    assert.match(await call({ id: 20, field: "Bathrooms", value: "2" }, "set_unit_field"), /^DONE: .*from '0' to '2'/);
    assert.match(forms[2], /Now: 0\nNew: 2\nThe whole unit row is sent back as read \(13 fields\)/);
    assert.deepEqual(logOf(R)[2].revert, { id: 20, field: "Bathrooms", value: "0" });
    assert.match(await call({}, "undo_last_write"), /^DONE: .*bathrooms changed from '2' to '0'/);
    assert.deepEqual(unitPosts(f).slice(2).map((p) => JSON.parse(p.body)[0].Bathrooms), [2, 0]);
    assert.equal(unitPosts(f).length, 4);
  } finally { await c.close(); f.server.close(); }
});

test("engine: a write the log could not record says so in the reply", { skip: process.getuid?.() === 0 && "root ignores file modes" }, async () => {
  const e = engine(), yesKey = await e.confirm();
  mkdirSync(path.join(e.ctx.dataDir, "local"), { recursive: true });
  writeFileSync(path.join(e.ctx.dataDir, "local", "write_log.jsonl"), ""); chmodSync(path.join(e.ctx.dataDir, "local", "write_log.jsonl"), 0o400);
  assert.match(String(await e.run(yesKey)), /^DONE: .* WARNING: the write happened, but local\/write_log\.jsonl did not record it, so undo_last_write will not know about it\.$/);
  assert.equal(e.writes.length, 1);
});

// ---- set_custom_fields (a batch of custom field changes, one form; invented units 20 and 22 on property 3, 21 on property 4)
const UP = ON + "RM_WRITE_UNPROVEN=1\n", udf = (f: { posts: { path: string; body: any }[] }) => f.posts.filter((p) => /UserDefinedValues$/.test(p.path));
const ROW3 = [{ kind: "unit", id: 20, field: "Notes", value: "invented" }, { kind: "unit", id: 20, field: "Smoker", value: "yes" }, { kind: "unit", id: 22, field: "Pet", value: "dog" }];
const batch = (call: (a: Record<string, unknown>, n?: string) => Promise<string>, changes: unknown) => call({ changes }, "set_custom_fields");

test("set_custom_fields: one form lists every row; one POST per row in order; DONE row by row; each log line has batch, row, of and revert", async () => {
  const f = await fakeRm(), { c, call, forms, R } = await connect(f.url, UP, yes);
  try {
    const t = (await c.listTools()).tools.find((x) => x.name === "set_custom_fields");
    assert.deepEqual([(t?.inputSchema as any).additionalProperties, (t?.inputSchema.properties as any).changes.minItems, (t?.inputSchema.properties as any).changes.maxItems, (t?.inputSchema.properties as any).changes.items.additionalProperties], [false, 2, 25, false]);
    assert.equal(await batch(call, ROW3), `DONE: 3 changes written and read back:\n1. unit 20 "T20" field 'Notes': '' -> 'invented'\n2. unit 20 "T20" field 'Smoker': '' -> 'Yes'\n3. unit 22 "T22" field 'Pet': '' -> 'Dog'`);
    assert.deepEqual(forms, [`Rent Manager changes (3), please confirm all or none:\n| # | record                     | change         | now     | new      |\n|---|----------------------------|----------------|---------|----------|\n` +
      `| 1 | unit 20 "T20" (property 3) | field 'Notes'  | (empty) | invented |\n| 2 | unit 20 "T20" (property 3) | field 'Smoker' | (empty) | Yes      |\n| 3 | unit 22 "T22" (property 3) | field 'Pet'    | (empty) | Dog      |\n` +
      `They are written one at a time in this order; the first that fails stops the rest.`]);
    assert.deepEqual(udf(f).map((p) => [p.path, p.body[0].Value]), [["/Units/20/UserDefinedValues", "invented"], ["/Units/20/UserDefinedValues", "Yes"], ["/Units/22/UserDefinedValues", "Dog"]]);
    const L = logOf(R);
    assert.deepEqual(L.map((l) => [l.action, l.result, l.row, l.of, l.batch === l.key, l.base === L[0].base, !!l.revert]), [1, 2, 3].map((i) => ["set_custom_field", "written", i, 3, true, true, true]));
  } finally { await c.close(); f.server.close(); }
});

test("set_custom_fields: wrong shape, other property, bad value, unknown field, the same field twice: NOT RUN, no form, nothing sent", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, UP, yes), r = ROW3[0];
  try {
    for (const changes of [Array.from({ length: 26 }, (_, i) => ({ ...r, id: 20 + (i % 2) })), [r], [], "x"]) assert.match(await batch(call, changes), /^NOT RUN: changes must be a list of 2 to 25 rows/);
    assert.match(await call({ changes: ROW3, confirm: true }, "set_custom_fields"), /^NOT RUN: set_custom_fields takes only changes \(not confirm\)/);
    assert.match(await batch(call, [r, { ...ROW3[2], confirm: true }]), /^NOT RUN: row 2: a row has exactly kind, id, field, value/);
    assert.match(await batch(call, [r, { kind: "unit", id: 22, field: "Pet" }]), /^NOT RUN: row 2: a row has exactly/);   // a missing value is not a clear
    assert.equal(await batch(call, [r, { ...ROW3[2], id: 21 }]), "NOT RUN: row 2: unit 21 is on property 4, which is not a test property. Writes are limited to the properties listed in RM_WRITE_PROPERTIES. Nothing was proposed.");
    assert.match(await batch(call, [r, { ...ROW3[2], value: "Fish" }]), /^NOT RUN: row 2: 'Fish' does not fit field 'Pet': it accepts one of: Cat \| Dog\. Nothing was proposed\.$/);
    assert.match(await batch(call, [{ ...r, field: "Nope" }, r]), /^NOT RUN: row 1: No custom field 'Nope'/);
    assert.equal(await batch(call, [{ kind: "unit", id: 20, field: "Pet", value: "Dog" }, { kind: "unit", id: 20, field: "1", value: "" }]), "NOT RUN: rows 1 and 2 change the same field (unit 20 field 'Pet'). Nothing was proposed.");
    assert.deepEqual([forms.length, f.posts.length], [0, 0]);
  } finally { await c.close(); f.server.close(); }
});

test("set_custom_fields: a row already at its value is named in the form and not written; all rows already set: NO CHANGE", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, UP, yes);
  try {
    assert.equal(await batch(call, [{ kind: "unit", id: 20, field: "Pet", value: "cat" }, ROW3[2]]), `DONE: 1 changes written and read back:\n1. unit 22 "T22" field 'Pet': '' -> 'Dog'\nAlready set, not written: unit 20 field 'Pet' is 'Cat'`);
    assert.match(forms[0], /^Rent Manager changes \(1\), please confirm all or none:\n\| # \| record .*\n\|---.*\n\| 1 \| unit 22 .*\nAlready set, not written: unit 20 field 'Pet' is 'Cat'\nThey are written/);
    assert.match(await batch(call, [{ kind: "unit", id: 20, field: "Pet", value: "Cat" }, { kind: "unit", id: 22, field: "Pet", value: "Dog" }]), /^NO CHANGE: every row is already set\. Already set, not written: unit 20 field 'Pet' is 'Cat'; unit 22 field 'Pet' is 'Dog'$/);
    assert.deepEqual([forms.length, udf(f).length], [1, 1]);
  } finally { await c.close(); f.server.close(); }
});

test("set_custom_fields: row 2 refused (HTTP 500): row 1 written, row 3 not sent, PARTLY WRITTEN, 2 log lines; row 1 refused: NOT WRITTEN", async () => {
  const f = await fakeRm(), { c, call, R } = await connect(f.url, UP, yes);
  try {
    const out = await batch(call, [ROW3[0], { kind: "unit", id: 22, field: "Notes", value: "fail" }, ROW3[2]]);
    assert.match(out, /^PARTLY WRITTEN: 1 of 3 changes written and read back; the first failure stopped the rest:\n1\. unit 20 "T20" field 'Notes': written: '' -> 'invented'\n2\. unit 22 "T22" field 'Notes': FAILED: Rent Manager answered HTTP 500; field 'Notes' now reads '' \(wanted 'fail'\)\. .*\n3\. unit 22 "T22" field 'Pet': NOT SENT \(still ''\)$/);
    assert.equal(udf(f).length, 2);
    assert.deepEqual(logOf(R).map((l) => [l.row, l.result]), [[1, "written"], [2, "failed"]]);
    assert.match(await batch(call, [{ kind: "unit", id: 20, field: "Notes", value: "fail" }, ROW3[2]]), /^NOT WRITTEN: 0 of 2 changes written .*\n1\. .*FAILED: Rent Manager answered HTTP 500.*\n2\. .*NOT SENT/);
    assert.equal(udf(f).length, 3);
  } finally { await c.close(); f.server.close(); }
});

test("set_custom_fields: no answer on row 2 stops the batch (MAY have been written); a row changed while earlier rows were written is not sent", async () => {
  const f = await fakeRm(), { c, call } = await connect(f.url, UP, yes);
  try {
    assert.match(await batch(call, [ROW3[0], { kind: "unit", id: 22, field: "Notes", value: "drop" }, ROW3[2]]), /^PARTLY WRITTEN: 1 of 3 [^]*\n2\. .*FAILED: No answer from Rent Manager .*MAY have been written\. Field 'Notes' now reads 'drop'.*\n3\. .*NOT SENT/);
    assert.equal(udf(f).length, 2);
    let n = 0; f.on.post = () => { if (++n === 2) f.values.set("20:4", { UserDefinedValueID: 904, UserDefinedFieldID: 4, ParentID: 20, Value: "9" }); };
    const rows = [{ kind: "unit", id: 22, field: "Smoker", value: "No" }, { kind: "unit", id: 22, field: "Parking Fee", value: "5" }, { kind: "unit", id: 20, field: "Parking Fee", value: "7" }];
    assert.match(await batch(call, rows), /^PARTLY WRITTEN: 2 of 3 [^]*\n3\. unit 20 "T20" field 'Parking Fee': NOT SENT: it now reads '9', not '' as the form showed$/);
    assert.deepEqual(udf(f).slice(2).map((p) => p.path), ["/Units/22/UserDefinedValues", "/Units/22/UserDefinedValues"]);
  } finally { await c.close(); f.server.close(); }
});

test("set_custom_fields: declined = one declined line per row, nothing sent; verified live, so listed and run with RM_WRITE=1 alone", async () => {
  const f = await fakeRm(), d = await connect(f.url, UP, () => ({ action: "decline" }));
  try {
    assert.equal(await batch(d.call, ROW3), "NOT WRITTEN: the user did not confirm. Nothing was sent; the 3 changes were not made.");
    assert.deepEqual(logOf(d.R).map((l) => [l.result, l.row, l.of]), [["declined", 1, 3], ["declined", 2, 3], ["declined", 3, 3]]);
  } finally { await d.c.close(); }
  const { c, call } = await connect(f.url, ON, yes);
  try {
    assert.ok((await c.listTools()).tools.some((t) => t.name === "set_custom_fields"));
    assert.match(await batch(call, ROW3), /^DONE: 3 changes written and read back/);
    assert.equal(udf(f).length, 3);
  } finally { await c.close(); f.server.close(); }
});

test("engine: a replayed batch approval asks again and sends nothing more", async () => {
  const e = engine("3", { plan: async (_r, _t, a) => ({ changes: [{ what: `thing ${a.n}`, old: "A", new: "B", items: [{ V: "B" }], check: async () => ({ ok: true, seen: "B" }) }] }) });
  const rows = [{ kind: "unit", id: 5, n: 1 }, { kind: "unit", id: 5, n: 2 }], yesKey = await e.confirm(rows);
  assert.match(String(await e.run(yesKey, rows)), /^DONE: 2 changes written/);
  const again = await e.run(yesKey, rows);
  assert.ok(isInputRequiredResult(again));
  assert.notDeepEqual(Object.keys((again as { inputRequests: object }).inputRequests), Object.keys(yesKey));
  assert.equal(e.writes.length, 2);
});

test("undo_last_write of a batch: all rows in one form, newest first; changed since, partly written, or kind and id: refused with nothing sent", async () => {
  const f = await fakeRm(), { call, c, forms, R } = await connect(f.url, UP, yes), undo = (a = {}) => call(a, "undo_last_write"), rows = [ROW3[0], ROW3[2]];
  try {
    assert.match(await batch(call, rows), /^DONE/);
    assert.match(await undo({ kind: "unit", id: 22 }), /^NOT RUN: that write was one row of a batch of 2 changes/);
    assert.match(await undo(), /^DONE: 2 changes written and read back:\n1\. unit 22 "T22" field 'Pet': 'Dog' -> ''\n2\. unit 20 "T20" field 'Notes': 'invented' -> ''$/);
    assert.equal(forms[1], `Undo of the write made ${logOf(R)[1].ts}\nRent Manager changes (2), please confirm all or none:\n| # | record                     | change        | now      | new                      |\n|---|----------------------------|---------------|----------|--------------------------|\n` +
      `| 1 | unit 22 "T22" (property 3) | field 'Pet'   | Dog      | (empty: clear the field) |\n| 2 | unit 20 "T20" (property 3) | field 'Notes' | invented | (empty: clear the field) |\nThey are written one at a time in this order; the first that fails stops the rest.`);
    assert.deepEqual(udf(f).map((p) => p.body[0].Value), ["invented", "Dog", "", ""]);
    assert.ok(logOf(R).slice(2).every((l) => l.undoOf === logOf(R)[1].ts && l.result === "written"));
    assert.equal(await undo(), "NOT RUN: the last write was itself an undo; set the value again with set_custom_field");
    assert.match(await batch(call, rows), /^DONE/);
    f.values.set("22:1", { UserDefinedValueID: 905, UserDefinedFieldID: 1, ParentID: 22, Value: "Bird" });
    assert.match(await undo(), /^NOT RUN: unit 22 field 'Pet' now reads 'Bird', not 'Dog' as the write of .* left it: it was changed since\. Nothing was undone\.$/);
    assert.match(await batch(call, [{ kind: "unit", id: 20, field: "Notes", value: "again" }, { kind: "unit", id: 22, field: "Notes", value: "fail" }, { kind: "unit", id: 22, field: "Smoker", value: "Yes" }]), /^PARTLY WRITTEN/);
    const sent = udf(f).length, shown = forms.length;
    assert.match(await undo(), /^NOT RUN: the last write \(.+\) was a batch of 3 changes that was not completely written/);
    assert.deepEqual([forms.length, udf(f).length], [shown, sent]);
  } finally { await c.close(); f.server.close(); }
});

test("undo_last_write after a failed undo: its outcome is not known (not 'itself an undo'); an old line without action does not say undefined", async () => {
  const f = await fakeRm(), s = await connect(f.url, ON, yes);
  try {
    addLine(s.R, { ts: "2026-01-04T00:00:00.000Z", key: "k", base: "b", action: "set_custom_field", kind: "tenant", id: 20, what: "field 'Pet'", old: "Dog", new: "Cat", after: "Dog", undoOf: "2026-01-03T00:00:00.000Z", result: "failed" });
    assert.match(await s.call({}, "undo_last_write"), /^NOT RUN: the last write \(2026-01-04T00:00:00\.000Z, set_custom_field tenant 20\) ended 'failed': its outcome is not known/);
    addLine(s.R, { ts: "2026-01-05T00:00:00.000Z", key: "k", base: "b", kind: "tenant", id: 20, what: "field 'Pet'", old: "Dog", new: "Cat", result: "no answer" });
    const out = await s.call({}, "undo_last_write");
    assert.match(out, /an unknown action tenant 20\) ended 'no answer'/);
    assert.doesNotMatch(out, /undefined/);
    assert.deepEqual([s.forms.length, f.posts.length], [0, 0]);
  } finally { await s.c.close(); f.server.close(); }
});

// ---- custom fields of properties and prospects (verified live 2026-12-11: RM_WRITE=1 alone); invented records, see fakeRm
test("set_custom_field on a property and a prospect: POST to /{coll}/{id}/UserDefinedValues with ParentID; the form names the record", async () => {
  const f = await fakeRm(), { call, c, forms } = await connect(f.url, ON, yes);
  try {
    assert.match(await call({ kind: "property", id: 3 }, "custom_fields"), /^Custom fields of property records \(7\) with the values of property 3:\n1 \| Pet \| one of: Cat \| Dog \| now: ''/);
    assert.match(await call({ kind: "property", id: 3, field: "Pet", value: "dog" }), /^DONE: property 3 "P3" field 'Pet' changed from '' to 'Dog'/);
    assert.equal(forms[0], `Rent Manager change, please confirm:\nproperty 3 "P3" (property 3)\nField 'Pet'\nNow: (empty)\nNew: Dog`);
    assert.match(await call({ kind: "prospect", id: 30, field: "Notes", value: "invented" }), /^DONE: prospect 30 "R30" field 'Notes' changed from '' to 'invented'/);
    assert.equal(forms[1], `Rent Manager change, please confirm:\nprospect 30 "R30" (property 3)\nField 'Notes'\nNow: (empty)\nNew: invented`);
    assert.deepEqual(udf(f), [{ path: "/Properties/3/UserDefinedValues", body: [{ UserDefinedFieldID: 1, Value: "Dog", ParentID: 3 }] }, { path: "/Prospects/30/UserDefinedValues", body: [{ UserDefinedFieldID: 5, Value: "invented", ParentID: 30 }] }]);
  } finally { await c.close(); f.server.close(); }
});

test("prospect custom fields: no property, an unlisted property, a synchronized field or an unreadable link is refused with nothing sent", async () => {
  const f = await fakeRm(), { call, c, forms } = await connect(f.url, UP, yes), set = (id: number, field: string) => call({ kind: "prospect", id, field, value: "x" });
  f.pf.rows.push(...PBROKEN);
  try {
    const list = await call({ kind: "prospect" }, "custom_fields");
    assert.match(list, /^1 \| Pet \| one of: Cat \| Dog$/m);
    assert.match(list, /^8 \| Move Reason \| synchronized with tenants: not writable$/m);
    assert.match(list, /^9 \| Source \| link to tenant fields unreadable: not writable$/m);
    for (const n of ["10 | Referral", "11 | Channel"]) assert.ok(list.includes(`${n} | link to tenant fields unreadable: not writable`), n);
    for (const id of [32, 33]) assert.equal(await set(id, "Notes"), `NOT RUN: prospect ${id} is on property (none), which is not a test property. Writes are limited to the properties listed in RM_WRITE_PROPERTIES.`);
    assert.match(await set(31, "Notes"), /^NOT RUN: prospect 31 is on property 4, which is not a test property/);
    assert.match(await call({ kind: "property", id: 4, field: "Notes", value: "x" }), /^NOT RUN: property 4 is on property 4, which is not a test property/);
    assert.equal(await set(30, "Move Reason"), "NOT RUN: field 'Move Reason' is kept synchronized with a tenant field; changing it would also change tenants. Not supported.");
    for (const n of ["Source", "Referral", "Channel"]) assert.match(await set(30, n), new RegExp(`^NOT RUN: field '${n}': whether it is kept synchronized with a tenant field cannot be read`));
    assert.match(await batch(call, [{ kind: "unit", id: 20, field: "Notes", value: "x" }, { kind: "prospect", id: 30, field: "8", value: "x" }]), /^NOT RUN: row 2: field 'Move Reason' is kept synchronized/);
    assert.deepEqual([forms.length, f.posts.length], [0, 0]);
  } finally { await c.close(); f.server.close(); }
});

test("set_custom_fields: a record name with a line break is shown quoted in the form and the reply, so it cannot look like more rows", async () => {
  const f = await fakeRm(), { call, c, forms } = await connect(f.url, ON, yes);
  UN.get(f.server)!.rows.get(20).Name = "T20\n2. unit 99 \"X\"";
  try {
    const out = await batch(call, [ROW3[0], ROW3[2]]);
    assert.match(forms[0].split("\n")[3], /^\| 1 \| unit 20 "T20\\n2\. unit 99 \\"X\\"" \(property 3\) \| field 'Notes' \| \(empty\) \| invented \|$/);
    assert.equal(forms[0].split("\n").length, 6);
    assert.equal(out.split("\n")[1], `1. unit 20 "T20\\n2. unit 99 \\"X\\"" field 'Notes': '' -> 'invented'`);
  } finally { await c.close(); f.server.close(); }
});

test("rm.ts: UserDefinedValues POST only for one tenant, unit, property or prospect", async () => {
  const sent: string[] = [], rm = new RmClient({ baseUrl: "http://rm.test", allow: /^\/x$/, writes: true, fetchImpl: (async (u: string, i: RequestInit) => { sent.push(`${i.method} ${u}`); return new Response("[]"); }) as never });
  for (const bad of ["/Owners/1/UserDefinedValues", "/Vendors/1/UserDefinedValues", "/Properties/UserDefinedValues", "/Prospects/1/UserDefinedFields", "/Properties/1/UserDefinedValues?x=1"])
    await assert.rejects(rm.write("POST", bad, "t", []), RmError, bad);
  assert.equal(sent.length, 0);
  for (const ok of ["/Properties/1/UserDefinedValues", "/Prospects/2/UserDefinedValues"]) assert.equal((await rm.write("POST", ok, "t", [])).status, 200);
  assert.deepEqual(sent, ["POST http://rm.test/Properties/1/UserDefinedValues", "POST http://rm.test/Prospects/2/UserDefinedValues"]);
});

// ---- tenant fields kept synchronized with a prospect field (the link is read from the prospect definitions); invented fields 12 and 13
test("tenant custom fields: the tenant side of a synchronized or unreadable link is refused alone, as a batch row and as an undo; others write", async () => {
  const f = await fakeRm(), { call, c, forms, R } = await connect(f.url, ON, yes), set = (field: string) => call({ kind: "tenant", id: 20, field, value: "x" });
  try {
    const list = await call({ kind: "tenant" }, "custom_fields");
    assert.match(list, /^12 \| Move Reason \| synchronized with prospects: not writable$/m);
    assert.match(list, /^13 \| Referral \| link to prospect fields unreadable: not writable$/m);
    assert.match(list, /^5 \| Notes \| any text$/m);
    assert.equal(await set("Move Reason"), "NOT RUN: field 'Move Reason' is kept synchronized with a prospect field; changing it would also change prospects. Not supported.");
    assert.equal(await set("13"), "NOT RUN: field 'Referral': whether it is kept synchronized with a prospect field cannot be read; changing it might also change prospects. Not supported.");
    assert.equal(await batch(call, [ROW3[0], { kind: "tenant", id: 20, field: "12", value: "x" }]), "NOT RUN: row 2: field 'Move Reason' is kept synchronized with a prospect field; changing it would also change prospects. Not supported. Nothing was proposed.");
    addLine(R, { ts: "2026-01-02T00:00:00.000Z", key: "k", base: "b", action: "set_custom_field", kind: "tenant", id: 20, what: "field 'Move Reason'", old: "", new: "x", after: "x", revert: { kind: "tenant", id: 20, field: "12", value: "" }, result: "written" });
    f.values.set("20:12", { UserDefinedValueID: 906, UserDefinedFieldID: 12, ParentID: 20, Value: "x" });
    assert.match(await call({}, "undo_last_write"), /^NOT RUN: field 'Move Reason' is kept synchronized with a prospect field/);
    assert.deepEqual([forms.length, f.posts.length], [0, 0]);
    assert.match(await call({ kind: "tenant", id: 20, field: "Notes", value: "invented" }), /^DONE/);   // linked, not synchronized
    assert.match(await call(PET), /^DONE/);
    assert.deepEqual([forms.length, udf(f).length], [2, 2]);
  } finally { await c.close(); f.server.close(); }
});

test("tenant custom fields: prospect definitions unreadable (204, error, a link naming no tenant field): every tenant field refused; unit fields unaffected, no extra request", async () => {
  const f = await fakeRm(), { call, c, forms } = await connect(f.url, ON, yes), cannot = /^NOT RUN: field 'Pet': whether it is kept synchronized with a prospect field cannot be read/;
  try {
    for (const s of [204, 500]) { f.pf.status = s; assert.match(await call(PET), cannot, String(s)); }
    f.pf.status = 200; f.pf.rows.push(PBROKEN[0]);
    assert.match(await call(PET), cannot);
    assert.match(await call({ kind: "tenant" }, "custom_fields"), /^1 \| Pet \| link to prospect fields unreadable: not writable$/m);
    assert.deepEqual([forms.length, f.posts.length], [0, 0]);
    const n = f.gets.length;
    assert.match(await call({ kind: "unit", id: 20, field: "Pet", value: "Dog" }), /^DONE/);
    assert.match(await call({ kind: "unit" }, "custom_fields"), /^1 \| Pet \| one of: Cat \| Dog$/m);
    assert.ok(!f.gets.slice(n).includes("/Prospects/UserDefinedFields"));
  } finally { await c.close(); f.server.close(); }
});

test("add_note on a property or a prospect: with RM_WRITE=1 alone (verified live 2026-12-11)", async () => {
  const f = await fakeRm(), { call, c } = await connect(f.url, ON, yes);
  try {
    assert.match(await call({ ...NOTE, kind: "property", id: 3 }, "add_note"), /^DONE: property 3 "P3" note added/);
    assert.match(await call({ ...NOTE, kind: "prospect", id: 30 }, "add_note"), /^DONE: prospect 30 "R30" note added/);
    assert.deepEqual(f.posts.map((p) => p.path), ["POST /Properties/3/HistoryNotes", "POST /Prospects/30/HistoryNotes"]);
  } finally { await c.close(); f.server.close(); }
});

test("engine: a write rm.ts refused before it left is NOT SENT with no log line and no attempt; a 401 is NOT WRITTEN; a network error stays MAY have been written", async () => {
  const lines = (e: ReturnType<typeof engine>) => { try { return readFileSync(path.join(e.ctx.dataDir, "local", "write_log.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
  const local = engine("3", {}, async () => { throw new RmError("read-only: POST /Units/5/Things is not an allowed write"); }), k = await local.confirm();
  await assert.rejects(local.run(k), (e: Error) => e.message === "NOT SENT: read-only: POST /Units/5/Things is not an allowed write. Nothing was sent.");
  assert.deepEqual([lines(local).length, Object.keys(await local.confirm())], [0, Object.keys(k)]);   // not an attempt: the same approval still fits
  const rows = [{ kind: "unit", id: 5 }, { kind: "unit", id: 5, n: 2 }], b = engine("3", { plan: async (_r, _t, a) => ({ changes: [{ what: `thing ${a.n}`, old: "A", new: "B", items: [{ V: "B" }], check: async () => ({ ok: true, seen: "A" }) }] }) },
    async () => { throw new RmError("POST /Units is sent only as one row with the UnitID of an existing unit; nothing was sent"); });
  await assert.rejects(b.run(await b.confirm(rows), rows), (e: Error) => /^NOT WRITTEN: 0 of 2 [^]*\n1\. .*FAILED: NOT SENT: POST \/Units is sent only as one row with the UnitID of an existing unit\. Nothing was sent\.\n2\. .*NOT SENT \(still 'A'\)$/.test(e.message));
  assert.equal(lines(b).length, 0);
  const s = engine("3", {}, async () => { throw new SessionExpired(); });
  await assert.rejects(s.run(await s.confirm()), /: NOT WRITTEN: RM_SESSION_EXPIRED: .* \(Rent Manager answered HTTP 401; nothing was written\)\.$/);
  assert.equal(lines(s).length, 0);
  const net = engine("3", {}, async () => { throw new TypeError("fetch failed"); });
  await assert.rejects(net.run(await net.confirm()), /: No answer from Rent Manager \(TypeError\); the change MAY have been written\. Thing now reads 'B'/);
  assert.deepEqual(lines(net).map((l) => l.result), ["no answer"]);
});

// ---- post_charge (money; invented charge types, amounts and records)
const MONEY = ON + "RM_WRITE_UNPROVEN=1\nRM_WRITE_MONEY=1\nRM_WRITE_CHARGE_TYPES=5,6,7,8\n", MISSING = Symbol("missing");
/** The person confirms and types `typed` again (MISSING: the field left out). */
const typing = (o: { typed: unknown }) => () => ({ action: "accept", content: o.typed === MISSING ? { confirm: true } : { confirm: true, amount: o.typed } });
const CHG = { id: 20, charge_type: "late fee", amount: "12.5", comment: "invented test" };
const charge = (call: (a: Record<string, unknown>, n?: string) => Promise<string>, a: Record<string, unknown> = {}) => call({ ...CHG, ...a }, "post_charge");

test("post_charge: the form names type, amount, date, unit and comment and asks for the amount again; one POST of fixed keys; read back; DONE says it cannot be undone; logged without revert", async () => {
  const f = await fakeRm(), o = { typed: "12.50" as unknown }, { c, call, forms, schemas, R } = await connect(f.url, MONEY, typing(o)), today = dayAt(0);
  try {
    const t = (await c.listTools()).tools.find((x) => x.name === "post_charge");
    assert.match(String(t?.description), /cannot be posted twice on the same day/);
    const out = await charge(call);
    assert.match(out, /^DONE: tenant 20 "T20" charge added \(confirmed by the user, read back from Rent Manager; id 7001\)\. This server cannot undo or void it; to remove it, reverse it in Rent Manager\.$/);
    assert.match(forms[0], new RegExp(`^Rent Manager change, please confirm:\ntenant 20 "T20" \\(property 3\\)\nCharge\nNow: \\(nothing: a new entry\\)\nNew: 12\\.50 Late Fee \\(type 5\\) on ${today}, unit 20, comment: \\[MCP test [0-9a-f]{12}\\] invented test\nType the amount again`));
    assert.deepEqual(schemas[0].required, ["confirm", "amount"]);
    assert.deepEqual(schemas[0].properties.amount, { type: "string", title: "Type the amount again", minLength: 1, maxLength: 12 });
    assert.deepEqual(f.posts.map((x) => x.path), ["POST /Tenants/20/Charges"]);
    const [b] = JSON.parse(f.posts[0].body as string);
    assert.deepEqual(b, { ChargeTypeID: 5, Amount: 12.5, TransactionDate: `${today}T00:00:00`, Comment: b.Comment, UnitID: 20, PropertyID: 3, AccountID: 20 });
    assert.match(b.Comment, /^\[MCP test [0-9a-f]{12}\] invented test$/);   // the marker first: a comment cut short keeps it
    const [line] = logOf(R);
    assert.deepEqual([line.action, line.result, line.ref, line.old, "revert" in line], ["post_charge", "written", 7001, null, false]);
    assert.match(await call({}, "undo_last_write"), /^NOT RUN: a posted charge is not undone by this server \(voiding is never done here\)\. Reverse it in Rent Manager\.$/);
    assert.match(await charge(call), /^ALREADY WRITTEN: tenant 20 "T20": charge already there \(ChargeID 7001\)\.$/);   // the same charge again the same day
    assert.equal(f.posts.length, 1);
  } finally { await c.close(); f.server.close(); }
});

test("post_charge: switched off without RM_WRITE_MONEY or RM_WRITE_UNPROVEN (not listed, NOT RUN, nothing sent)", async () => {
  const f = await fakeRm();
  for (const [env, why] of [[ON + "RM_WRITE_UNPROVEN=1\nRM_WRITE_CHARGE_TYPES=5\n", "posts money and is switched off (RM_WRITE_MONEY)"], [ON + "RM_WRITE_MONEY=1\nRM_WRITE_CHARGE_TYPES=5\n", "is not yet verified against Rent Manager and is switched off (RM_WRITE_UNPROVEN)"]]) {
    const { c, call } = await connect(f.url, env, typing({ typed: "12.50" }));
    try {
      assert.ok(!(await c.listTools()).tools.some((t) => t.name === "post_charge"));
      assert.equal(await charge(call), `NOT RUN: post_charge ${why}.`);
    } finally { await c.close(); }
  }
  assert.equal(f.posts.length, 0);
  f.server.close();
});

test("post_charge: the amount typed again: other formats of the same amount write; wrong, empty, missing or 3 decimals are NOT WRITTEN, nothing sent, logged declined", async () => {
  const f = await fakeRm(), o = { typed: "" as unknown }, { c, call, R } = await connect(f.url, MONEY + "RM_WRITE_MAX_AMOUNT=2000\n", typing(o));
  try {
    for (const [typed, n] of [["$12.50", 1], [" 12.5 ", 2], ["1,012.50", 3]] as const) {
      o.typed = typed;
      assert.match(await charge(call, { comment: `ok ${n}`, ...(n === 3 ? { amount: 1012.5, charge_type: "7" } : {}) }), /^DONE/, String(typed));
    }
    const sent = f.posts.length;
    for (const typed of ["12.51", "", MISSING, "12.505", "1,00", "twelve", 12.5]) {
      o.typed = typed;
      assert.equal(await charge(call, { comment: "wrong" }), "NOT WRITTEN: the amount typed again did not match 12.50. Nothing was sent.", String(typed));
    }
    assert.equal(f.posts.length, sent);
    const declined = logOf(R).filter((l) => l.result === "declined");
    assert.equal(declined.length, 7);
    assert.ok(declined.every((l) => l.reason === "amount mismatch"));
  } finally { await c.close(); f.server.close(); }
});

test("post_charge: refused before any form: confirm or amount arguments, limit, decimals, zero, negative, charge type not listed / list unset / inactive / ambiguous / unknown, unit not on a lease or on another property, tenant on an unlisted property", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, MONEY + "RM_WRITE_MAX_AMOUNT=100\n", typing({ typed: "12.50" }));
  try {
    for (const [a, want] of [
      [{ amount_again: "12.50" }, /^NOT RUN: post_charge takes only id, charge_type, amount, unit and comment \(not amount_again\)/],
      [{ confirm: true }, /\(not confirm\)/],
      [{ amount: "100.01" }, /^NOT RUN: amount 100\.01 is above this test's limit of 100\.00 \(RM_WRITE_MAX_AMOUNT\)\.$/],
      [{ amount: "1.005" }, /^NOT RUN: amount '1\.005' is not accepted/],
      [{ amount: 0 }, /^NOT RUN: amount '0' is not accepted/],
      [{ amount: "-5" }, /^NOT RUN: amount '-5' is not accepted/],
      [{ charge_type: "Key Fee" }, /^NOT RUN: charge type 'Key Fee' \(9\) is not in RM_WRITE_CHARGE_TYPES/],
      [{ charge_type: "6" }, /^NOT RUN: charge type 'Old Fee' \(6\) is not active\.$/],
      [{ charge_type: "Pet Fee" }, /^NOT RUN: Several charge types are named 'Pet Fee': use the ChargeTypeID \(7, 8\)\.$/],
      [{ charge_type: "Nope" }, /^NOT RUN: No charge type 'Nope'\.$/],
      [{ unit: 99 }, /^NOT RUN: unit 99 is not on any lease of tenant 20\.$/],
      [{ unit: 21 }, /^NOT RUN: unit 21 is on property 4, not the tenant's property 3\.$/],
      [{ id: 21 }, /^NOT RUN: tenant 21 is on property 4, which is not a test property/],
      [{ comment: "a\nb" }, /^NOT RUN: The comment has control characters/],
    ] as const) assert.match(await charge(call, a), want as RegExp, JSON.stringify(a));
    assert.deepEqual([forms.length, f.posts.length], [0, 0]);
  } finally { await c.close(); f.server.close(); }
  const g = await fakeRm(), { c: c2, call: call2 } = await connect(g.url, ON + "RM_WRITE_UNPROVEN=1\nRM_WRITE_MONEY=1\n", typing({ typed: "12.50" }));
  try { assert.equal(await charge(call2), "NOT RUN: set RM_WRITE_CHARGE_TYPES in .env to the charge type ids this test may post"); }
  finally { await c2.close(); g.server.close(); }
  assert.equal(g.posts.length, 0);
});

test("post_charge: read-back failures: balance moved by another amount, two marked charges, HTTP 500, no answer (MAY have been written, logged, not retried)", async () => {
  const f = await fakeRm(), o = { typed: "12.50" }, { c, call, R } = await connect(f.url, MONEY, typing(o));
  try {
    f.chg.skew = 1;
    assert.equal(await charge(call, { comment: "skew" }), "ERROR: WRITTEN BUT NOT AS EXPECTED: a new charge 7001 exists (the balance moved by 12.51, not 12.50). Do NOT post it again; check it in Rent Manager.");
    f.chg.skew = 0; f.chg.twin = true;
    assert.equal(await charge(call, { comment: "twin" }), "ERROR: WRITTEN BUT NOT AS EXPECTED: 2 new charges exist (7002, 7003). Do NOT post again; check them in Rent Manager.");
    f.chg.twin = false; f.chg.status = 500;
    assert.match(await charge(call, { comment: "refused" }), /^ERROR: Rent Manager answered HTTP 500; charge now reads '0 charges with marker/);
    f.chg.status = 200; f.chg.drop = true;
    assert.match(await charge(call, { comment: "lost" }), /^ERROR: No answer from Rent Manager .*the change MAY have been written\. Charge now reads '12\.50 Late Fee/);
    assert.deepEqual(logOf(R).map((l) => l.result), ["failed", "failed", "failed", "no answer"]);
    assert.equal(f.posts.length, 4);
    assert.match(await charge(call, { comment: "lost" }), /^ALREADY WRITTEN/);   // the lost one is found by its marker, never sent again
    assert.equal(f.posts.length, 4);
  } finally { await c.close(); f.server.close(); }
});

test("post_charge: stored with the marker cut off, or stored but answered HTTP 500: WRITTEN BUT NOT AS EXPECTED, never proposed again; a privilege refusal that left nothing does not block a retry, another refusal does", async () => {
  const f = await fakeRm(), { c, call, forms, R } = await connect(f.url, MONEY, typing({ typed: "12.50" }));
  try {
    f.chg.cut = 12;   // Rent Manager keeps only "[MCP test ab"
    assert.match(await charge(call, { comment: "cut" }), /^ERROR: WRITTEN BUT NOT AS EXPECTED: a new charge 7001 exists \(the marker [0-9a-f]{12} is not in its comment\)\. Do NOT post it again; check it in Rent Manager\.$/);
    f.chg.cut = 0;
    const n = forms.length;
    assert.match(await charge(call, { comment: "cut" }), /^NOT RUN: this same charge was sent before \(\d{4}-\d\d-\d\dT[^,]+, result failed, id 7001\)\. Check the tenant's ledger in Rent Manager; to post another, change the comment\.$/);
    assert.equal(forms.length, n);
    f.chg.storeFail = true;
    assert.equal(await charge(call, { comment: "stored" }), "ERROR: WRITTEN BUT NOT AS EXPECTED: a new charge 7002 exists (Rent Manager answered HTTP 500). Do NOT post it again; check it in Rent Manager.");
    f.chg.storeFail = false;
    assert.match(await charge(call, { comment: "stored" }), /^ALREADY WRITTEN: tenant 20 "T20": charge already there \(ChargeID 7002\)\.$/);
    f.chg.status = 500; f.chg.msg = "Insufficient privileges. Required privilege: Customer transactions.";
    assert.match(await charge(call, { comment: "privilege" }), /^ERROR: Rent Manager answered HTTP 500; charge now reads '0 charges with marker [0-9a-f]{12}' .*Insufficient privileges/);
    f.chg.msg = "invented refusal";
    assert.match(await charge(call, { comment: "refused" }), /^ERROR: Rent Manager answered HTTP 500; charge now reads '0 charges with marker/);
    f.chg.status = 200;
    assert.match(await charge(call, { comment: "privilege" }), /^DONE: tenant 20 "T20" charge added \(.*id 7003\)/);   // asked again in a new form, then sent
    assert.match(await charge(call, { comment: "refused" }), /^NOT RUN: this same charge was sent before \([^,]+, result failed, id unknown\)\./);
    assert.deepEqual(logOf(R).map((l) => [l.result, l.ref ?? null, l.refused ?? false]), [["failed", 7001, false], ["failed", 7002, false], ["failed", null, true], ["failed", null, false], ["written", 7003, false]]);
    assert.ok(logOf(R).every((l) => /^[0-9a-f]{12}$/.test(l.marker)));
    assert.equal(f.posts.length, 5);
  } finally { await c.close(); f.server.close(); }
});

test("rm.ts: POST /Tenants/{id}/Charges only as one new charge of that tenant; payments and other paths are not listed", async () => {
  const sent: string[] = [], rm = new RmClient({ baseUrl: "http://rm.test", allow: /^\/x$/, writes: true, fetchImpl: (async (u: string, i: RequestInit) => { sent.push(`${i.method} ${u}`); return new Response("[]"); }) as never });
  const ok = { AccountID: 1, ChargeTypeID: 5, Amount: 12.5, TransactionDate: "2026-01-02T00:00:00", Comment: "x", UnitID: 2, PropertyID: 3 };
  for (const [p, body] of [["/Tenants/1/Charges", [ok, ok]], ["/Tenants/1/Charges", [{ ...ok, ChargeID: 9 }]], ["/Tenants/1/Charges", [{ ...ok, ID: 9 }]], ["/Tenants/1/Charges", [{ ...ok, Allocations: [] }]],
    ["/Tenants/1/Charges", [{ ...ok, Reference: "r" }]], ["/Tenants/1/Charges", [{ ...ok, Amount: 0 }]], ["/Tenants/1/Charges", [{ ...ok, Amount: -1 }]], ["/Tenants/1/Charges", [{ ...ok, AccountID: 2 }]],
    ["/Tenants/1/Charges", [{ ...ok, Amount: "12.5" }]], ["/Tenants/1/Charges", ok], ["/Tenants/1/Payments", [ok]], ["/Tenants/1/RecurringCharges", [ok]], ["/Charges", [ok]], ["/Tenants/1/Charges?x=1", [ok]]] as const)
    await assert.rejects(rm.write("POST", p, "t", body), RmError, `${p} ${JSON.stringify(body)}`);
  assert.equal(sent.length, 0);
  assert.equal((await rm.write("POST", "/Tenants/1/Charges", "t", [ok])).status, 200);
  assert.deepEqual(sent, ["POST http://rm.test/Tenants/1/Charges"]);
});

test("engine: a money action (retype) is never batched", async () => {
  const e = engine("3", { retype: () => "1.00" });
  await assert.rejects(e.run(undefined, [{ kind: "unit", id: 5 }, { kind: "unit", id: 5 }]), /fake writes one row at a time/);
  assert.equal(e.writes.length, 0);
});

// ---- credit_tenant and set_recurring_charge (money; invented records and amounts)
const credit = (call: (a: Record<string, unknown>, n?: string) => Promise<string>, a: Record<string, unknown> = {}) => call({ ...CHG, ...a }, "credit_tenant");

test("credit_tenant: a positive amount to /Credits, the form says it applies to the oldest open charge; balance down by the amount; DONE, not undoable; never twice; retype mismatch not written", async () => {
  const f = await fakeRm(), o = { typed: "12.50" as unknown }, { c, call, forms, schemas, R } = await connect(f.url, MONEY, typing(o)), today = dayAt(0);
  try {
    assert.match(String((await c.listTools()).tools.find((x) => x.name === "credit_tenant")?.description), /oldest open charge/);
    assert.match(await credit(call), /^DONE: tenant 20 "T20" credit added \(confirmed by the user, read back from Rent Manager; id 7001\)\. This server cannot undo or void it; to remove it, reverse it in Rent Manager\.$/);
    assert.match(forms[0], new RegExp(`\nCredit\nNow: \\(nothing: a new entry\\)\nNew: 12\\.50 Late Fee \\(type 5\\) on ${today}, unit 20, comment: \\[MCP test [0-9a-f]{12}\\] invented test\nRent Manager applies a credit to the tenant's oldest open charge\\.\nType the amount again to confirm it\\. This server cannot undo it\\.$`));
    assert.deepEqual(schemas[0].required, ["confirm", "amount"]);
    assert.deepEqual(f.posts.map((x) => x.path), ["POST /Tenants/20/Credits"]);
    const [b] = JSON.parse(f.posts[0].body as string);
    assert.deepEqual(b, { ChargeTypeID: 5, Amount: 12.5, TransactionDate: `${today}T00:00:00`, Comment: b.Comment, UnitID: 20, PropertyID: 3, AccountID: 20 });   // positive, no allocations
    assert.equal(f.chg.balance, 10000 - 1250);
    assert.match(await call({}, "undo_last_write"), /^NOT RUN: a credit is not undone by this server \(voiding is never done here\)\. Reverse it in Rent Manager\.$/);
    assert.match(await credit(call), /^ALREADY WRITTEN: tenant 20 "T20": credit already there \(CreditID 7001\)\.$/);
    assert.match(await charge(call), /^DONE/);   // a charge with the same arguments is another transaction (its own marker)
    o.typed = "12.51";
    assert.equal(await credit(call, { comment: "other" }), "NOT WRITTEN: the amount typed again did not match 12.50. Nothing was sent.");
    assert.equal(f.posts.length, 2);
    assert.deepEqual(logOf(R).map((l) => [l.action, l.result]), [["credit_tenant", "written"], ["post_charge", "written"], ["credit_tenant", "declined"]]);
  } finally { await c.close(); f.server.close(); }
});

test("credit_tenant: a balance that moved the wrong way is an ERROR (logged failed); the same checks as post_charge refuse before any form", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, MONEY + "RM_WRITE_MAX_AMOUNT=100\n", typing({ typed: "12.50" }));
  try {
    f.chg.creditSign = 1;
    assert.equal(await credit(call), "ERROR: WRITTEN BUT NOT AS EXPECTED: a new credit 7001 exists (the balance moved by 12.50, not -12.50). Do NOT post it again; check it in Rent Manager.");
    const n = forms.length;
    for (const [a, want] of [[{ amount: "-5" }, /^NOT RUN: amount '-5' is not accepted/], [{ amount: "100.01" }, /above this test's limit/], [{ charge_type: "Key Fee" }, /not in RM_WRITE_CHARGE_TYPES/],
      [{ unit: 21 }, /^NOT RUN: unit 21 is on property 4/], [{ confirm: true }, /^NOT RUN: credit_tenant takes only id, charge_type, amount, unit and comment \(not confirm\)/]] as const)
      assert.match(await credit(call, a), want as RegExp, JSON.stringify(a));
    assert.deepEqual([forms.length - n, f.posts.length], [0, 1]);
  } finally { await c.close(); f.server.close(); }
});

test("credit_tenant and set_recurring_charge: switched off without RM_WRITE_MONEY or RM_WRITE_UNPROVEN (not listed, NOT RUN, nothing sent)", async () => {
  const f = await fakeRm();
  for (const [env, why] of [[ON + "RM_WRITE_UNPROVEN=1\nRM_WRITE_CHARGE_TYPES=5\n", "posts money and is switched off (RM_WRITE_MONEY)"], [ON + "RM_WRITE_MONEY=1\nRM_WRITE_CHARGE_TYPES=5\n", "is not yet verified against Rent Manager and is switched off (RM_WRITE_UNPROVEN)"]]) {
    const { c, call } = await connect(f.url, env, typing({ typed: "12.50" }));
    try {
      assert.ok(!(await c.listTools()).tools.some((t) => ["credit_tenant", "set_recurring_charge"].includes(t.name)));
      assert.equal(await credit(call), `NOT RUN: credit_tenant ${why}.`);
      assert.equal(await call({ id: 20, mode: "amount", recurring_charge_id: 501, amount: "120" }, "set_recurring_charge"), `NOT RUN: set_recurring_charge ${why}.`);
    } finally { await c.close(); }
  }
  assert.equal(f.posts.length, 0);
  f.server.close();
});

const firstOf = (k: number) => { const d = new Date(), x = new Date(d.getFullYear(), d.getMonth() + k, 1); return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-01`; };
const recur = (call: (a: Record<string, unknown>, n?: string) => Promise<string>, a: Record<string, unknown>) => call({ id: 20, ...a }, "set_recurring_charge");
const rcPosts = (f: { posts: { path: string; body: any }[] }) => f.posts.filter((p) => p.path === "POST /Tenants/20/RecurringCharges").map((p) => JSON.parse(p.body as string));

test("set_recurring_charge add: one new row of fixed keys from a future month's first day; amount typed again; other rows unchanged; DONE not undoable; the same row again ALREADY WRITTEN", async () => {
  const f = await fakeRm(), o = { typed: "40" as unknown }, { c, call, forms, schemas, R } = await connect(f.url, MONEY, typing(o)), from = firstOf(1);
  try {
    assert.match(await recur(call, { mode: "add", charge_type: "Late Fee", amount: "40", from }), /^DONE: tenant 20 "T20" recurring charge added \(confirmed by the user, read back from Rent Manager; id 60001\)\. This server does not remove it \(that is a delete\): end it with set_recurring_charge mode end/);
    assert.deepEqual(rcPosts(f), [[{ EntityType: "Tenant", UnitID: 20, Frequency: 1, ChargeTypeID: 5, Amount: 40, FromDate: `${from}T00:00:00`, Comment: "", EntityKeyID: 20 }]]);
    assert.match(forms[0], new RegExp(`\nRecurring charge\nNow: \\(nothing: a new entry\\)\nNew: recurring charge \\(new\\): Late Fee \\(type 5\\), unit 20, amount 40\\.00, from ${from}, to \\(no end\\)\nMode: add \\(Frequency 1, as the tenant's existing rows\\)\\. It posts this charge from ${from} until it is ended\\.\nType the amount again to confirm it\\. This server cannot undo it\\.$`));
    assert.deepEqual(schemas[0].required, ["confirm", "amount"]);
    assert.match(await call({}, "undo_last_write"), /^NOT RUN: that recurring charge write cannot be undone here: an added row would have to be deleted/);
    assert.match(await recur(call, { mode: "add", charge_type: "5", amount: 40, from }), /^ALREADY WRITTEN: tenant 20 "T20": recurring charge already there \(RecurringChargeID 60001\)\.$/);
    o.typed = "4";
    assert.equal(await recur(call, { mode: "add", charge_type: "Late Fee", amount: "40", from: firstOf(2), to: firstOf(3) }), "NOT WRITTEN: the amount typed again did not match 40.00. Nothing was sent.");
    assert.equal(rcPosts(f).length, 1);
    assert.deepEqual(logOf(R).map((l) => [l.result, "revert" in l]), [["written", false], ["declined", false]]);
  } finally { await c.close(); f.server.close(); }
});

test("set_recurring_charge: refused before any form: bad from / to, unknown mode, arguments of another mode, an inherited / calculated / CAM / other-frequency / ended / unknown row, a past end date", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, MONEY, typing({ typed: "40" }));
  try {
    for (const [a, want] of [
      [{ mode: "add", charge_type: "5", amount: 40, from: firstOf(1).replace(/01$/, "15") }, /^NOT RUN: from '.*' is not accepted: the first day of a month after this one/],
      [{ mode: "add", charge_type: "5", amount: 40, from: firstOf(0) }, /^NOT RUN: from '.*' is not accepted/],
      [{ mode: "add", charge_type: "5", amount: 40, from: "2020-01-01" }, /^NOT RUN: from '2020-01-01' is not accepted/],
      [{ mode: "add", charge_type: "5", amount: 40, from: firstOf(2), to: firstOf(1) }, /^NOT RUN: to '.*' is not accepted: a date \(YYYY-MM-DD\) not before from/],
      [{ mode: "add", charge_type: "5", amount: 0, from: firstOf(1) }, /^NOT RUN: amount '0' is not accepted/],
      [{ mode: "delete", recurring_charge_id: 501 }, /^NOT RUN: mode must be add, amount, end\.$/],
      [{ mode: "end", recurring_charge_id: 501, to: dayAt(5), amount: 1 }, /^NOT RUN: set_recurring_charge mode end takes only id, mode, recurring_charge_id, to \(not amount\)/],
      [{ mode: "amount", recurring_charge_id: 503, amount: 120 }, /^NOT RUN: recurring charge 503 is inherited from Unit 20; this tool changes only the tenant's own plain recurring charges\.$/],
      [{ mode: "amount", recurring_charge_id: 504, amount: 120 }, /^NOT RUN: recurring charge 504 is calculated;/],
      [{ mode: "end", recurring_charge_id: 505, to: dayAt(5) }, /^NOT RUN: recurring charge 505 is calculated \(it has a calculation\);/],
      [{ mode: "amount", recurring_charge_id: 506, amount: 120 }, /^NOT RUN: recurring charge 506 is a CAM charge;/],
      [{ mode: "amount", recurring_charge_id: 507, amount: 120 }, /^NOT RUN: recurring charge 507 is of frequency 2 \(only 1 is supported\);/],
      [{ mode: "amount", recurring_charge_id: 508, amount: 120 }, /^NOT RUN: recurring charge 508 ended on 2020-01-31; an ended recurring charge is not changed\.$/],
      [{ mode: "amount", recurring_charge_id: 999, amount: 120 }, /^NOT RUN: tenant 20 has no recurring charge 999\.$/],
      [{ mode: "end", recurring_charge_id: 501, to: dayAt(-1) }, /^NOT RUN: to '.*' is not accepted: a date \(YYYY-MM-DD\), today or later/],
      [{ mode: "end", recurring_charge_id: 501, to: "2026-02-30" }, /^NOT RUN: to '2026-02-30' is not accepted/],
      [{ mode: "amount", recurring_charge_id: 501, amount: "100.00" }, /^NO CHANGE: tenant 20 "T20": recurring charge 501 is already 100\.00\.$/],
      [{ id: 21, mode: "amount", recurring_charge_id: 501, amount: 120 }, /^NOT RUN: tenant 21 is on property 4/],
    ] as const) assert.match(await recur(call, a), want as RegExp, JSON.stringify(a));
    assert.deepEqual([forms.length, f.posts.length], [0, 0]);
  } finally { await c.close(); f.server.close(); }
});

test("set_recurring_charge amount: the whole row as read (hidden defaults included, no stamps, no nulls) with the new amount; form names the row; undo puts the old amount back after it is typed again", async () => {
  const f = await fakeRm(), o = { typed: "120" as unknown }, { c, call, forms, R } = await connect(f.url, MONEY, typing(o));
  try {
    assert.match(await recur(call, { mode: "amount", recurring_charge_id: 501, amount: "120" }), /^DONE: tenant 20 "T20" recurring charge 501 amount changed from '100\.00' to '120\.00' \(confirmed by the user, read back from Rent Manager\)\.$/);
    const { CreateDate, CreateUserID, UpdateDate, UpdateUserID, MetaTag, ToDate, ...kept } = RC[0]; void [CreateDate, CreateUserID, UpdateDate, UpdateUserID, MetaTag, ToDate];
    assert.deepEqual(rcPosts(f), [[{ ...kept, Amount: 120 }]]);   // CamRecurringChargeID -1, IsCalculated false, Calculation '', UnitTypeID -1: the plain GET hides them
    assert.match(forms[0], /\nRecurring charge 501 amount\nNow: 100\.00\nNew: 120\.00\nMode: amount\. recurring charge 501: Late Fee \(type 5\), unit 20, amount 100\.00, from 2026-01-01, to \(no end\)\.\nThe whole row is sent back as read \(18 fields\)\.\nType the amount again to confirm it\.$/);
    assert.deepEqual(logOf(R).at(-1)!.revert, { mode: "amount", recurring_charge_id: 501, amount: "100.00" });
    o.typed = "100";
    assert.match(await call({}, "undo_last_write"), /^DONE: tenant 20 "T20" recurring charge 501 amount changed from '120\.00' to '100\.00'/);
    assert.match(forms[1], /^Undo of the write made .*\nNow: 120\.00\nNew: 100\.00\n/s);
    assert.equal(rcPosts(f)[1][0].Amount, 100);
  } finally { await c.close(); f.server.close(); }
});

test("set_recurring_charge end: the whole row with the To date, no amount field in the form; an empty old end has no undo; a later end of a dated row can be undone", async () => {
  const f = await fakeRm(), { c, call, forms, schemas } = await connect(f.url, MONEY, yes), to = dayAt(10);
  try {
    assert.match(await recur(call, { mode: "end", recurring_charge_id: 501, to }), new RegExp(`^DONE: tenant 20 "T20" recurring charge 501 end date changed from '' to '${to}' .* This server cannot undo it \\(the row had no end date before\\)`));
    assert.deepEqual(schemas[0], { type: "object", properties: { confirm: { type: "boolean", title: "Write this change to Rent Manager", default: false } }, required: ["confirm"] });
    assert.doesNotMatch(forms[0], /Type the amount again/);
    assert.match(forms[0], /\nNow: \(empty\)\nNew: \d{4}-\d\d-\d\d\nMode: end\. .*\nThe whole row is sent back as read \(19 fields\)\.\nThis server cannot undo it \(the row has no end date now\)\.$/);
    assert.equal(rcPosts(f)[0][0].ToDate, `${to}T00:00:00`);
    assert.match(await call({}, "undo_last_write"), /^NOT RUN: that recurring charge write cannot be undone here/);
    assert.match(await recur(call, { mode: "end", recurring_charge_id: 502, to }), /^DONE: .*recurring charge 502 end date changed from '2099-12-31' to/);
    assert.match(await call({}, "undo_last_write"), /^DONE: .*recurring charge 502 end date changed from '.*' to '2099-12-31'/);
    assert.equal(rcPosts(f).length, 3);
  } finally { await c.close(); f.server.close(); }
});

test("set_recurring_charge: a POST that drops or changes another row of the tenant is an ERROR (REMOVED / ALSO CHANGED), logged failed", async () => {
  const f = await fakeRm(), { c, call, R } = await connect(f.url, MONEY, typing({ typed: "120" }));
  try {
    f.rc.dropSibling = 502;
    assert.match(await recur(call, { mode: "amount", recurring_charge_id: 501, amount: "120" }), /^ERROR: Rent Manager answered HTTP 200; recurring charge 501 amount now reads '120\.00; REMOVED: 502' \(wanted '120\.00'\)/);
    f.rc.dropSibling = 0; f.rc.alterSibling = 503;
    assert.match(await recur(call, { mode: "add", charge_type: "5", amount: "120", from: firstOf(1) }), /^ERROR: .*recurring charge now reads 'recurring charge 60001: .*; ALSO CHANGED: recurring charge 503 \(Comment\)'/);
    assert.deepEqual(logOf(R).map((l) => l.result), ["failed", "failed"]);
  } finally { await c.close(); f.server.close(); }
});

test("set_recurring_charge amount / end: a row with exceptions or credit allocations (or unreadable ones) is refused before the form; children that appear with the write are ALSO CHANGED", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, MONEY, typing({ typed: "120" }));
  try {
    f.rc.kids[501] = { RecurringChargeExceptions: [{ RecurringChargeExceptionID: 1 }] };
    assert.equal(await recur(call, { mode: "amount", recurring_charge_id: 501, amount: "120" }), "NOT RUN: recurring charge 501 has 1 RecurringChargeExceptions; whether they survive the row being sent back is not proven, so it is not changed here.");
    f.rc.kids[501] = { CreditAllocations: "unreadable" };
    assert.match(await recur(call, { mode: "amount", recurring_charge_id: 501, amount: "120" }), /^NOT RUN: recurring charge 501 has CreditAllocations that cannot be read;/);
    f.rc.kids[502] = { CreditAllocations: [{ CreditAllocationID: 1 }, { CreditAllocationID: 2 }] };
    assert.match(await recur(call, { mode: "end", recurring_charge_id: 502, to: dayAt(40) }), /^NOT RUN: recurring charge 502 has 2 CreditAllocations;/);
    assert.deepEqual([forms.length, rcPosts(f).length], [0, 0]);
    f.rc.kids = {}; f.rc.kidPost = { CreditAllocations: [{ CreditAllocationID: 3 }] };
    assert.match(await recur(call, { mode: "amount", recurring_charge_id: 501, amount: "120" }), /^ERROR: .*ALSO CHANGED: CreditAllocations \(0 rows -> 1 rows\)'/);
    assert.equal(rcPosts(f).length, 1);
  } finally { await c.close(); f.server.close(); }
});

test("rm.ts: Credits and RecurringCharges POSTs only as one row of that tenant with fixed keys; allocations, ids, other tenants, nested rows refused", async () => {
  const sent: string[] = [], rm = new RmClient({ baseUrl: "http://rm.test", allow: /^\/x$/, writes: true, fetchImpl: (async (u: string, i: RequestInit) => { sent.push(`${i.method} ${u}`); return new Response("[]"); }) as never });
  const cr = { AccountID: 1, ChargeTypeID: 5, Amount: 12.5, TransactionDate: "2026-01-02T00:00:00", Comment: "x", UnitID: 2, PropertyID: 3 };
  const { CreateDate, CreateUserID, UpdateDate, UpdateUserID, MetaTag, ToDate, ...row } = { ...RC[0], EntityKeyID: 1, TenantID: 1 }; void [CreateDate, CreateUserID, UpdateDate, UpdateUserID, MetaTag, ToDate];
  for (const [p, body] of [["/Tenants/1/Credits", [{ ...cr, Preallocations: [] }]], ["/Tenants/1/Credits", [{ ...cr, Allocations: [] }]], ["/Tenants/1/Credits", [{ ...cr, CreditID: 9 }]], ["/Tenants/1/Credits", [{ ...cr, ID: 9 }]],
    ["/Tenants/1/Credits", [{ ...cr, Amount: -12.5 }]], ["/Tenants/1/Credits", [{ ...cr, Amount: 0 }]], ["/Tenants/1/Credits", [{ ...cr, AccountID: 2 }]], ["/Tenants/1/Credits", [cr, cr]],
    ["/Tenants/1/RecurringCharges", [row, row]], ["/Tenants/1/RecurringCharges", [{ ...row, CreditAllocations: [] }]], ["/Tenants/1/RecurringCharges", [{ ...row, RecurringChargeExceptions: [] }]],
    ["/Tenants/1/RecurringCharges", [{ ...row, CreateDate: "2026-01-01T00:00:00" }]], ["/Tenants/1/RecurringCharges", [{ ...row, Frequency: 2 }]], ["/Tenants/1/RecurringCharges", [{ ...row, Amount: -1 }]],
    ["/Tenants/1/RecurringCharges", [{ ...row, Amount: "1" }]], ["/Tenants/1/RecurringCharges", [{ ...row, EntityKeyID: 2 }]], ["/Tenants/1/RecurringCharges", [{ ...row, TenantID: 2 }]],
    ["/Tenants/1/RecurringCharges", [{ ...row, EntityType: "Unit" }]], ["/Tenants/1/RecurringCharges", [{ ...row, ChargeTypeID: 0 }]], ["/Tenants/1/RecurringCharges?x=1", [row]], ["/RecurringCharges", [row]]] as const)
    await assert.rejects(rm.write("POST", p, "t", body), RmError, `${p} ${JSON.stringify(body)}`);
  assert.equal(sent.length, 0);
  assert.equal((await rm.write("POST", "/Tenants/1/Credits", "t", [cr])).status, 200);
  assert.equal((await rm.write("POST", "/Tenants/1/RecurringCharges", "t", [row])).status, 200);
  assert.equal((await rm.write("POST", "/Tenants/1/RecurringCharges", "t", [{ EntityType: "Tenant", UnitID: 2, Frequency: 1, ChargeTypeID: 5, Amount: 40, FromDate: "2027-01-01T00:00:00", Comment: "", EntityKeyID: 1 }])).status, 200);
  assert.deepEqual(sent, ["POST http://rm.test/Tenants/1/Credits", "POST http://rm.test/Tenants/1/RecurringCharges", "POST http://rm.test/Tenants/1/RecurringCharges"]);
});

// ---- meters: set_meter_reading / set_meter_readings (unproven; invented meters, readings and history)
const reading = (call: (a: Record<string, unknown>, n?: string) => Promise<string>, a: Record<string, unknown>) => call(a, "set_meter_reading");
const meterPosts = (f: { posts: { path: string; body: any }[] }) => f.posts.filter((p) => p.path === "POST /UtilityMeterReadings").map((p) => JSON.parse(p.body as string));
const { MetaTag: _mt, ...M70 } = noStamps(METERS[0]) as any; void _mt;

test("meters: listed with RM_WRITE=1 alone; one property's or unit's rows; none = how to set one up; property and unit both or neither refused", async () => {
  const f = await fakeRm(), { c, call } = await connect(f.url, ON, yes);
  try {
    const names = (await c.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes("meters") && !names.includes("set_meter_reading") && !names.includes("set_meter_readings"));
    const out = await call({ unit: 22 }, "meters");
    assert.equal(out, "Meters of unit 22 (1), id | unit | utility | meter number | meter type | previous | current | billing month/year | pending / approval:\n71 | 22 | 1 | M-71 | default | 100 on 2020-01-01 | 150 on 2026-02-01 | March 2026 | not pending / NotSet");
    assert.match(await call({ property: 3 }, "meters"), /^Meters of property 3 \(6\)/);
    assert.equal(await call({ property: 9 }, "meters"), "No meters on property 9; a meter is set up in the program: Services > Meter Readings (pick the utility and property, enter a meter number and previous reading for the unit).");
    for (const a of [{}, { property: 3, unit: 22 }, { unit: "x" }]) assert.match(await call(a, "meters"), /^NOT RUN: give property \(a PropertyID\) or unit \(a UnitID\), one of them$/);
    assert.equal(f.posts.length, 0);
  } finally { await c.close(); f.server.close(); }
});

test("set_meter_reading: form names the meter, Now/New, previous reading, usage, billing; the whole row as read with only the reading and date; read back; DONE; an empty old reading has no undo", async () => {
  const f = await fakeRm(), { c, call, forms, R } = await connect(f.url, UP, yes), today = dayAt(0);
  try {
    assert.equal(await reading(call, { id: 70, reading: "123.4" }), `DONE: meter 70 "meter M-70 (unit 20)" current reading changed from '' to '123.4 on ${today}' (confirmed by the user, read back from Rent Manager).`);
    const body = { ...M70, CurrentReading: 123.4, CurrentReadingDate: `${today}T00:00:00` };
    assert.deepEqual(meterPosts(f), [[body]]);
    assert.equal(forms[0], `Rent Manager change, please confirm:\nmeter 70 "meter M-70 (unit 20)" (property 3)\nCurrent reading\nNow: (empty)\nNew: 123.4 on ${today}\nThe whole meter row is sent back as read (${Object.keys(body).length} fields), Rent Manager replaces the row.\nPrevious reading: 100 on 2020-01-01\nUsage: 23.4\nNo posted history to compare the usage with.\nBilling month/year: NotSet 0`);
    assert.deepEqual(logOf(R).map((l) => [l.action, l.kind, l.id, l.result, "revert" in l]), [["set_meter_reading", "meter", 70, "written", false]]);
    assert.equal(await call({}, "undo_last_write"), "NOT RUN: that meter reading cannot be undone here: the reading was empty before, and putting back an empty reading is not proven. Correct it in Rent Manager.");
    assert.equal(meterPosts(f).length, 1);
  } finally { await c.close(); f.server.close(); }
});

test("set_meter_reading: a reading that had a value is undone (form, the old reading and date back); the same reading and date is NO CHANGE", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, UP, yes), d = dayAt(-1);
  try {
    assert.match(await reading(call, { id: 71, reading: 160, date: d }), /^DONE: .*from '150 on 2026-02-01' to '160 on /);
    assert.match(forms[0], /\nAverage usage of the last 3 posted readings: 20\nBilling month\/year: March 2026$/);
    assert.match(await call({}, "undo_last_write"), /^DONE: meter 71 .*from '160 on .*' to '150 on 2026-02-01'/);
    assert.match(forms[1], /^Undo of the write made /);
    assert.deepEqual(meterPosts(f).map((b) => [b[0].CurrentReading, b[0].CurrentReadingDate]), [[160, `${d}T00:00:00`], [150, "2026-02-01T00:00:00"]]);
    assert.equal(await reading(call, { id: 71, reading: "150.0", date: "2026-02-01" }), `NO CHANGE: meter 71 "meter M-71 (unit 22)": the current reading is already 150 on 2026-02-01.`);
    assert.equal(meterPosts(f).length, 2);
  } finally { await c.close(); f.server.close(); }
});

test("set_meter_reading: refused before any form with nothing sent: below previous (rollover), future date, date not after the previous one, pending, in approval, swap issue, swap reading, unknown field, decimals, extra arguments, other property, unusual usage", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, UP, yes);
  try {
    for (const [a, want] of [
      [{ id: 70, reading: 99.9 }, /^NOT RUN: reading 99\.9 is below the previous reading 100; a meter that rolled over is not supported here: enter it in the program\.$/],
      [{ id: 70, reading: 120, date: dayAt(1) }, /^NOT RUN: date .* is in the future\.$/],
      [{ id: 70, reading: 120, date: "2020-01-01" }, /^NOT RUN: date 2020-01-01 is not after the previous reading's date 2020-01-01\.$/],
      [{ id: 70, reading: 120, date: "2026-02-30" }, /^NOT RUN: date '2026-02-30' is not a date/],
      [{ id: 73, reading: 120 }, /^NOT RUN: meter 73 is pending \(IsPending\); this tool changes only plain readings/],
      [{ id: 74, reading: 120 }, /^NOT RUN: meter 74 is in approval \(ApprovalStatus NeedsReview\)/],
      [{ id: 75, reading: 120 }, /^NOT RUN: meter 75 is linked to service issue 9 \(a meter swap\)/],
      [{ id: 76, reading: 120 }, /^NOT RUN: meter 76 is a Swap reading \(only standard readings\)/],
      [{ id: 70, reading: "120.12345" }, /^NOT RUN: reading '120\.12345' is not accepted: a number, 0 or more, with up to 4 decimals\.$/],
      [{ id: 70, reading: "-1" }, /^NOT RUN: reading '-1' is not accepted/],
      [{ id: 70, reading: 120, confirm: true }, /^NOT RUN: set_meter_reading takes only id, reading, date and allow_unusual \(not confirm\)/],
      [{ id: 70, reading: 120, allow_unusual: "yes" }, /^NOT RUN: allow_unusual is true or false\.$/],
      [{ id: 72, reading: 120 }, /^NOT RUN: meter 72 is on property 4, which is not a test property/],
      [{ id: 99, reading: 120 }, /^NOT RUN: No meter 99/],
      [{ id: 71, reading: 170, date: dayAt(-1) }, /^NOT RUN: usage 70 is more than 3 times the average of the last 3 posted readings \(20\)\. .*allow_unusual: true\.$/],
    ] as const) assert.match(await reading(call, a), want as RegExp, JSON.stringify(a));
    f.mt.extra = { NewThing: 1 };
    assert.match(await reading(call, { id: 70, reading: 120 }), /^NOT RUN: meter 70 has a field this server does not know \(NewThing\); not written$/);
    assert.deepEqual([forms.length, f.posts.length], [0, 0]);
  } finally { await c.close(); f.server.close(); }
});

test("set_meter_reading: an unusual usage with allow_unusual: the form prints UNUSUAL and the write goes through", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, UP, yes);
  try {
    assert.match(await reading(call, { id: 71, reading: 170, date: dayAt(-1), allow_unusual: true }), /^DONE: .*to '170 on /);
    assert.match(forms[0], /\nPrevious reading: 100 on 2020-01-01\nUsage: 70\nUNUSUAL: usage 70 against an average of 20\nBilling month\/year: March 2026$/);
    assert.equal(meterPosts(f).length, 1);
  } finally { await c.close(); f.server.close(); }
});

test("set_meter_reading: a save that raises ConcurrencyID (as Rent Manager does on every save, live) is DONE, not ALSO CHANGED", async () => {
  const f = await fakeRm(), { c, call } = await connect(f.url, UP, yes);
  try {
    f.mt.set = { ConcurrencyID: 99 };
    assert.match(await reading(call, { id: 70, reading: 120 }), /^DONE: meter 70 .* current reading changed from '' to '120 on /);
  } finally { await c.close(); f.server.close(); }
});

test("set_meter_reading: read-back failures: the server also changed PreviousReading (ALSO CHANGED), a posted reading appeared (POSTED); logged failed", async () => {
  const f = await fakeRm(), { c, call, R } = await connect(f.url, UP, yes);
  try {
    f.mt.set = { PreviousReading: 0 };
    assert.match(await reading(call, { id: 70, reading: 120 }), /^ERROR: Rent Manager answered HTTP 200; current reading now reads '120 on .*; ALSO CHANGED: PreviousReading' \(wanted '120 on /);
    f.mt.set = {}; f.mt.post = true;
    assert.match(await reading(call, { id: 71, reading: 160, date: dayAt(-1) }), /^ERROR: Rent Manager answered HTTP 200; current reading now reads '160 on .*; POSTED: 4 posted readings, 3 before'/);
    assert.deepEqual(logOf(R).map((l) => l.result), ["failed", "failed"]);
  } finally { await c.close(); f.server.close(); }
});

test("set_meter_reading: a meter with linked readings or a reading file map (or unreadable ones) is refused before the form; none ([], null or {}) writes", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, UP, yes);
  try {
    f.mt.kids[70] = { UtilityMeterLinkedReadings: [{ UtilityMeterLinkedReadingID: 1 }] };
    assert.equal(await reading(call, { id: 70, reading: "120" }), "NOT RUN: meter 70 has 1 UtilityMeterLinkedReadings; whether they survive the row being sent back is not proven, so it is not changed here.");
    f.mt.kids[70] = { UtilityReadingFileMap: { UtilityReadingFileMapID: 3 } };
    assert.match(await reading(call, { id: 70, reading: "120" }), /^NOT RUN: meter 70 has 1 UtilityReadingFileMap;/);
    f.mt.kids[70] = { UtilityMeterLinkedReadings: undefined };
    assert.match(await reading(call, { id: 70, reading: "120" }), /^NOT RUN: meter 70 has UtilityMeterLinkedReadings that cannot be read;/);
    assert.deepEqual([forms.length, meterPosts(f).length], [0, 0]);
    f.mt.kids[70] = { UtilityReadingFileMap: {} };
    assert.match(await reading(call, { id: 70, reading: "120" }), /^DONE/);
  } finally { await c.close(); f.server.close(); }
});

test("set_meter_readings: one form with every meter and its usage lines; row 2 refused (HTTP 500) stops row 3; switched off without RM_WRITE_UNPROVEN", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, UP, yes), d = dayAt(-1), rows = [{ id: 70, reading: 110 }, { id: 71, reading: 160, date: d }, { id: 70, reading: 111 }];
  try {
    assert.match(await call({ changes: [rows[0], { ...rows[1], kind: "meter" }] }, "set_meter_readings"), /^NOT RUN: row 2: a row has id, reading \(optional: date, allow_unusual\) \(it has id, reading, date, kind\)/);
    assert.match(await call({ changes: [rows[0], rows[2]] }, "set_meter_readings"), /^NOT RUN: rows 1 and 2 change the same field \(meter 70 current reading\)/);
    f.mt.failId = 71;
    const out = await call({ changes: [rows[0], rows[1], { id: 76, reading: 120 }] }, "set_meter_readings");
    assert.match(out, /^NOT RUN: row 3: meter 76 is a Swap reading/);
    f.mt.rows.set(77, { ...METERS[0], UtilityMeterReadingID: 77, UnitID: 22, MeterNumber: "M-77", UtilityID: 2 });
    const res = await call({ changes: [rows[0], rows[1], { id: 77, reading: 120 }] }, "set_meter_readings");
    assert.match(res, new RegExp(`^PARTLY WRITTEN: 1 of 3 changes written and read back; the first failure stopped the rest:\\n1\\. meter 70 "meter M-70 \\(unit 20\\)" current reading: written: '' -> '110 on ${dayAt(0)}'\\n2\\. meter 71 "meter M-71 \\(unit 22\\)" current reading: FAILED: Rent Manager answered HTTP 500; .*\\n3\\. meter 77 "meter M-77 \\(unit 22\\)" current reading: NOT SENT \\(still ''\\)$`));
    assert.match(forms[0], /^Rent Manager changes \(3\), please confirm all or none:\n\| # .*\n\|---.*\n\| 1 \| meter 70 "meter M-70 \(unit 20\)" \(property 3\) \| current reading \| \(empty\) +\| 110 on .*\n\| 2 \| meter 71 .*\| 150 on 2026-02-01 \| 160 on .*\n\| 3 \| meter 77 .*\nRow 1:\n   Previous reading: 100 on 2020-01-01\n   Usage: 10\n   No posted history to compare the usage with\.\n   Billing month\/year: NotSet 0\nRow 2:\n   Previous reading: 100 on 2020-01-01\n   Usage: 60\n   Average usage of the last 3 posted readings: 20\n/);
    assert.deepEqual(meterPosts(f).map((b) => b[0].UtilityMeterReadingID), [70, 71]);
    f.mt.failId = 0;
    assert.match(await call({ changes: [{ id: 70, reading: 115 }, { id: 71, reading: 170, date: d }] }, "set_meter_readings"), /^NOT RUN: row 2: usage 70 is more than 3 times/);
    assert.match(await call({ changes: [{ id: 70, reading: 115 }, { id: 71, reading: 170, date: d, allow_unusual: true }] }, "set_meter_readings"), /^DONE: 2 changes written and read back/);
    assert.match(forms.at(-1)!, /\n\| 2 \| meter 71 .*\| 170 on .*\n[^]*\nRow 2:\n   Previous reading: 100 on 2020-01-01\n   Usage: 70\n   UNUSUAL: usage 70 against an average of 20\n   Billing month\/year: March 2026\n/);
  } finally { await c.close(); f.server.close(); }
  const g = await fakeRm(), { c: c2, call: call2 } = await connect(g.url, ON, yes);
  try {
    assert.ok(!(await c2.listTools()).tools.some((t) => t.name === "set_meter_readings"));
    assert.equal(await call2({ changes: rows.slice(0, 2) }, "set_meter_readings"), "NOT RUN: set_meter_readings is not yet verified against Rent Manager and is switched off (RM_WRITE_UNPROVEN).");
    assert.equal(g.posts.length, 0);
  } finally { await c2.close(); g.server.close(); }
});

test("rm.ts: POST /UtilityMeterReadings only as one row of an existing meter with known scalar keys, no query string", async () => {
  const sent: string[] = [], rm = new RmClient({ baseUrl: "http://rm.test", allow: /^\/x$/, writes: true, fetchImpl: (async (u: string, i: RequestInit) => { sent.push(`${i.method} ${u}`); return new Response("[]"); }) as never });
  const row = { ...M70, UtilityMeterReadingID: 70, CurrentReading: 120, CurrentReadingDate: "2026-01-02T00:00:00" }, { UtilityMeterReadingID: _id, ...noId } = row; void _id;
  for (const [p, body] of [["/UtilityMeterReadings", [noId]], ["/UtilityMeterReadings", [{ ...row, UtilityMeterReadingID: 0 }]], ["/UtilityMeterReadings", [row, row]], ["/UtilityMeterReadings", row],
    ["/UtilityMeterReadings?saveOptions=PostReadings", [row]], ["/UtilityMeterReadings", [{ ...row, Surprise: 1 }]], ["/UtilityMeterReadings", [{ ...row, CreateDate: "2026-01-01T00:00:00" }]],
    ["/UtilityMeterReadings", [{ ...row, UtilityMeterLinkedReadings: [] }]], ["/UtilityMeterReadings", [{ ...row, Comments: null }]], ["/UtilityMeterReadings/70", [row]], ["/Utilities/PostUtilities", [row]],
    ["/UtilityMeterReadings/BeginMeterSwap", [row]]] as const)
    await assert.rejects(rm.write("POST", p, "t", body), RmError, `${p} ${JSON.stringify(body)}`);
  assert.equal(sent.length, 0);
  assert.equal((await rm.write("POST", "/UtilityMeterReadings", "t", [row])).status, 200);
  assert.deepEqual(sent, ["POST http://rm.test/UtilityMeterReadings"]);
});

// ---- post_charges (money batch; invented tenants, types and amounts)
const charges = (call: (a: Record<string, unknown>, n?: string) => Promise<string>, rows: Record<string, unknown>[]) => call({ changes: rows }, "post_charges");
const CH2 = [{ id: 20, charge_type: "late fee", amount: "10", comment: "first" }, { id: 20, charge_type: "7", amount: 20.5, comment: "second" }];

test("post_charges: one form with every charge and the total; the total typed again; each row its own POST, re-planned and read back (two rows of one tenant: each balance check from the balance right before it); DONE not undoable", async () => {
  const f = await fakeRm(), o = { typed: "$30.50" as unknown }, { c, call, forms, schemas, R } = await connect(f.url, MONEY, typing(o)), today = dayAt(0);
  try {
    const out = await charges(call, CH2);
    assert.match(out, new RegExp(`^DONE: 2 changes written and read back:\\n1\\. tenant 20 "T20" charge: added \\(id 7001\\): '10\\.00 Late Fee \\(type 5\\) on ${today}, unit 20, comment: \\[MCP test [0-9a-f]{12}\\] first'\\n2\\. tenant 20 "T20" charge: added \\(id 7002\\): '20\\.50 Pet Fee \\(type 7\\) .*'\\nThis server cannot undo or void what it wrote; to remove a row, reverse it in Rent Manager\\.$`));
    assert.match(forms[0], new RegExp(`^Rent Manager changes \\(2\\), please confirm all or none:\\n\\| # .*\\n\\|---.*\\n\\| 1 \\| tenant 20 "T20" \\(property 3\\) \\| charge \\| \\(nothing: a new entry\\) \\| 10\\.00 Late Fee \\(type 5\\) on ${today}.*\\.\\.\\. \\[1\\] \\|\\n\\| 2 \\| .*\\| 20\\.50 Pet Fee .*\\.\\.\\. \\[2\\] \\|\\n` +
      `Cells ending in \\.\\.\\. \\[n\\] are shortened; the full text of each:\\n\\[1\\] 10\\.00 Late Fee \\(type 5\\) on ${today}, unit 20, comment: \\[MCP test [0-9a-f]{12}\\] first\\n\\[2\\] 20\\.50 Pet Fee \\(type 7\\) .* second\\nTotal: 30\\.50\\nThey are written one at a time in this order; the first that fails stops the rest\\.\\nType the total again to confirm it\\. This server cannot undo it\\.$`));
    assert.deepEqual(schemas[0].properties.amount, { type: "string", title: "Type the total again", minLength: 1, maxLength: 12 });
    assert.deepEqual(schemas[0].required, ["confirm", "amount"]);
    const bodies = f.posts.map((x) => [x.path, JSON.parse(x.body as string)]), C = bodies.map(([, b]) => b[0].Comment);
    assert.deepEqual(bodies, [["POST /Tenants/20/Charges", [{ ChargeTypeID: 5, Amount: 10, TransactionDate: `${today}T00:00:00`, Comment: C[0], UnitID: 20, PropertyID: 3, AccountID: 20 }]],
      ["POST /Tenants/20/Charges", [{ ChargeTypeID: 7, Amount: 20.5, TransactionDate: `${today}T00:00:00`, Comment: C[1], UnitID: 20, PropertyID: 3, AccountID: 20 }]]]);
    assert.match(C[0], /^\[MCP test [0-9a-f]{12}\] first$/); assert.match(C[1], /^\[MCP test [0-9a-f]{12}\] second$/);
    assert.equal(f.chg.balance, 10000 + 3050);
    assert.deepEqual(logOf(R).map((l) => [l.action, l.result, l.row, l.of, "revert" in l]), [["post_charge", "written", 1, 2, false], ["post_charge", "written", 2, 2, false]]);
    assert.match(await call({}, "undo_last_write"), /^NOT RUN: a posted charge is not undone by this server/);
    assert.match(await charges(call, CH2), /^NOT RUN: row 1: tenant 20 "T20": already written: charge already there \(ChargeID 7001\)\. Leave this row out\. Nothing was proposed\.$/);
    assert.equal(f.posts.length, 2);
  } finally { await c.close(); f.server.close(); }
});

test("post_charges: a wrong total is NOT WRITTEN with nothing sent (every row logged declined); a total over RM_WRITE_MAX_TOTAL (default 1000) and duplicate rows are refused before the form", async () => {
  const f = await fakeRm(), o = { typed: "30.00" as unknown }, { c, call, forms, R } = await connect(f.url, MONEY + "RM_WRITE_MAX_AMOUNT=500\n", typing(o));
  try {
    for (const typed of ["30.00", "10", "", MISSING]) { o.typed = typed; assert.equal(await charges(call, CH2), "NOT WRITTEN: the total typed again did not match 30.50. Nothing was sent.", String(typed)); }
    assert.equal(f.posts.length, 0);
    assert.deepEqual(logOf(R).slice(0, 2).map((l) => [l.result, l.reason, l.row]), [["declined", "amount mismatch", 1], ["declined", "amount mismatch", 2]]);
    const n = forms.length;
    assert.equal(await charges(call, [{ ...CH2[0], amount: 400 }, { ...CH2[1], amount: 400 }, { ...CH2[0], amount: 300, comment: "third" }]), "NOT RUN: the total 1100.00 is above this test's limit of 1000.00 for one batch (RM_WRITE_MAX_TOTAL). Nothing was proposed.");
    assert.equal(await charges(call, [CH2[0], CH2[1], { ...CH2[0], charge_type: "5", amount: "10.00" }]), "NOT RUN: rows 1 and 3 are the same charge for tenant 20. Nothing was proposed.");
    assert.match(await charges(call, [CH2[0], { ...CH2[1], amount: 600 }]), /^NOT RUN: row 2: amount 600\.00 is above this test's limit of 500\.00/);
    assert.match(await charges(call, [CH2[0], { ...CH2[1], kind: "tenant" }]), /^NOT RUN: row 2: a row has id, charge_type, amount \(optional: unit, comment\)/);
    assert.equal(forms.length, n);
    assert.equal(f.posts.length, 0);
  } finally { await c.close(); f.server.close(); }
  const g = await fakeRm(), h = await connect(g.url, MONEY + "RM_WRITE_MAX_TOTAL=25\n", typing({ typed: "30.50" }));
  try { assert.equal(await charges(h.call, CH2), "NOT RUN: the total 30.50 is above this test's limit of 25.00 for one batch (RM_WRITE_MAX_TOTAL). Nothing was proposed."); assert.equal(g.posts.length, 0); }
  finally { await h.c.close(); g.server.close(); }
});

test("post_charges: row 2 refused (HTTP 500): row 1 posted, row 3 NOT SENT, PARTLY WRITTEN ending with the no-undo sentence; row 1 refused: NOT WRITTEN", async () => {
  const f = await fakeRm(), o = { typed: "60" as unknown }, { c, call, R } = await connect(f.url, MONEY, typing(o));
  try {
    f.chg.failAmount = 20;
    const out = await charges(call, [{ ...CH2[0] }, { ...CH2[0], amount: 20, comment: "two" }, { ...CH2[0], amount: 30, comment: "three" }]);
    assert.match(out, /^PARTLY WRITTEN: 1 of 3 changes written and read back; the first failure stopped the rest:\n1\. tenant 20 "T20" charge: written: added \(id 7001\): '10\.00 Late Fee .*'\n2\. tenant 20 "T20" charge: FAILED: Rent Manager answered HTTP 500; charge now reads '0 charges with marker [0-9a-f]{12}' .*\n3\. tenant 20 "T20" charge: NOT SENT\nThis server cannot undo or void what it wrote; to remove a row, reverse it in Rent Manager\.$/);
    assert.equal(f.posts.length, 2);
    assert.deepEqual(logOf(R).map((l) => [l.row, l.result]), [[1, "written"], [2, "failed"]]);
    o.typed = "50";
    assert.match(await charges(call, [{ ...CH2[0], amount: 20, comment: "again" }, { ...CH2[0], amount: 30, comment: "three" }]), /^NOT WRITTEN: 0 of 2 changes written .*\n1\. .*FAILED: Rent Manager answered HTTP 500.*\n2\. tenant 20 "T20" charge: NOT SENT$/);
    assert.equal(f.posts.length, 3);
  } finally { await c.close(); f.server.close(); }
});

test("post_charges: switched off without RM_WRITE_MONEY or RM_WRITE_UNPROVEN (not listed, NOT RUN, nothing sent)", async () => {
  const f = await fakeRm();
  for (const [env, why] of [[ON + "RM_WRITE_UNPROVEN=1\nRM_WRITE_CHARGE_TYPES=5,7\n", "posts money and is switched off (RM_WRITE_MONEY)"], [ON + "RM_WRITE_MONEY=1\nRM_WRITE_CHARGE_TYPES=5,7\n", "is not yet verified against Rent Manager and is switched off (RM_WRITE_UNPROVEN)"]]) {
    const { c, call } = await connect(f.url, env, typing({ typed: "30.50" }));
    try {
      assert.ok(!(await c.listTools()).tools.some((t) => t.name === "post_charges"));
      assert.equal(await charges(call, CH2), `NOT RUN: post_charges ${why}.`);
    } finally { await c.close(); }
  }
  assert.equal(f.posts.length, 0);
  f.server.close();
});

// ---- write_batch: mixed single-row tools, one form (invented records: units 20 and 22 and tenants 20 and 22 on property 3; 21 on property 4; tenant 23 past)
const ORDER = "They are written one at a time in this order; the first that fails stops the rest.", HEAD = ["#", "record", "change", "now", "new"], NEW = "(nothing: a new entry)";
const wb = (call: (a: Record<string, unknown>, n?: string) => Promise<string>, a: Record<string, unknown>) => call(a, "write_batch");
const it = (tool: string, args: Record<string, unknown>) => ({ tool, args });

test("table: a Markdown table readable as plain text; '|' escaped; a long cell cut with [n] and its full text listed once under the table", () => {
  const long = "General: " + "x".repeat(60), cut = `General: ${"x".repeat(31)}... [1]`;
  assert.equal(table(["#", "new"], [["1", "a|b"], ["2", long], ["3", long]]),
    `| # | ${"new".padEnd(47)} |\n|---|${"-".repeat(49)}|\n| 1 | ${"a\\|b".padEnd(47)} |\n| 2 | ${cut} |\n| 3 | ${cut} |\nCells ending in ... [n] are shortened; the full text of each:\n[1] ${long}`);
});

test("write_batch: notes, custom fields and a unit field mixed in ONE table form; written in order, read back, one log line per row with its own action; undone per row's action, not past a note", async () => {
  const f = await fakeRm(), { c, call, forms, R } = await connect(f.url, ON, yes);
  const items = [it("add_note", { kind: "unit", id: 20, category: "General", text: "Gutters Tuesday" }), it("add_note", { kind: "tenant", id: 20, category: "general", text: "Gutters Tuesday" }),
    it("set_custom_field", { kind: "unit", id: 22, field: "Pet", value: "dog" }), it("set_unit_field", { id: 20, field: "Bedrooms", value: "2" })];
  try {
    const t = (await c.listTools()).tools.find((x) => x.name === "write_batch");
    assert.deepEqual([(t?.inputSchema as any).required, (t?.inputSchema.properties as any).items.items.properties.tool.enum.includes("post_utility_readings")], [undefined, false]);
    assert.match(t!.description!, /Not in a batch: post_utility_readings, comment_utility_charges, set_meter_type and undo_last_write stay single.*One property per confirmation: never several properties or the whole portfolio/s);
    assert.equal(await wb(call, { items }), `DONE: 4 changes written and read back:\n1. unit 20 "T20" note: added (id 5001): 'Gutters Tuesday'\n2. tenant 20 "T20" note: added (id 5002): 'Gutters Tuesday'\n3. unit 22 "T22" field 'Pet': '' -> 'Dog'\n4. unit 20 "T20" bedrooms: '1' -> '2'`);
    assert.equal(forms[0], `Rent Manager changes (4), please confirm all or none:\n${table(HEAD, [["1", 'unit 20 "T20" (property 3)', "note", NEW, "General: Gutters Tuesday"], ["2", 'tenant 20 "T20" (property 3)', "note", NEW, "General: Gutters Tuesday"],
      ["3", 'unit 22 "T22" (property 3)', "field 'Pet'", "(empty)", "Dog"], ["4", 'unit 20 "T20" (property 3)', "bedrooms", "1", "2"]])}\n${ORDER}\nRow 4: the whole row is sent back as read, Rent Manager replaces the row.`);
    assert.deepEqual(f.posts.map((p) => p.path), ["POST /Units/20/HistoryNotes", "POST /Tenants/20/HistoryNotes", "/Units/22/UserDefinedValues", "POST /Units"]);
    assert.deepEqual(logOf(R).map((l) => [l.action, l.result, l.row, l.of]), [["add_note", "written", 1, 4], ["add_note", "written", 2, 4], ["set_custom_field", "written", 3, 4], ["set_unit_field", "written", 4, 4]]);
    assert.match(await call({}, "undo_last_write"), /^NOT RUN: a note can only be undone by deleting it/);
    assert.equal(await wb(call, { items: [items[0], items[2]] }), 'NOT RUN: row 1: unit 20 "T20": already written: note already there (HistoryID 5001). Leave this row out. Nothing was proposed.');
    // a batch without notes is undone whole, each row by its own action, newest first
    assert.match(await wb(call, { items: [it("set_custom_field", { kind: "unit", id: 22, field: "Pet", value: "cat" }), it("set_unit_field", { id: 20, field: "Bedrooms", value: "3" })] }), /^DONE: 2 changes/);
    assert.match(await call({}, "undo_last_write"), /^DONE: 2 changes written and read back:\n1\. unit 20 "T20" bedrooms: '3' -> '2'\n2\. unit 22 "T22" field 'Pet': 'Cat' -> 'Dog'$/);
  } finally { await c.close(); f.server.close(); }
});

test("write_batch refused whole before any form: an item another property, a bad item, an excluded or switched-off tool, the same note twice, the wrong count, both modes", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, ON, yes), note = it("add_note", { kind: "unit", id: 20, category: "General", text: "x" });
  try {
    assert.equal(await wb(call, { items: [note, it("set_custom_field", { kind: "unit", id: 21, field: "Pet", value: "Dog" })] }), "NOT RUN: row 2: unit 21 is on property 4, which is not a test property. Writes are limited to the properties listed in RM_WRITE_PROPERTIES. Nothing was proposed.");
    assert.match(await wb(call, { items: [note, it("set_custom_field", { kind: "unit", id: 22, field: "Pet", value: "Fish" })] }), /^NOT RUN: row 2: 'Fish' does not fit field 'Pet'/);
    assert.match(await wb(call, { items: [note, it("set_custom_field", { kind: "unit", id: 22, field: "Pet" })] }), /^NOT RUN: item 2: set_custom_field's args has exactly kind, id, field, value \(it has kind, id, field\)/);
    for (const tool of ["post_utility_readings", "comment_utility_charges", "set_meter_type", "undo_last_write", "set_custom_fields", "custom_fields", "submeter_statement"])
      assert.match(await wb(call, { items: [note, it(tool, {})] }), new RegExp(`^NOT RUN: item 2: ${tool} cannot be in a batch \\(it takes: set_custom_field, add_note, .*; post_utility_readings, comment_utility_charges, set_meter_type and undo_last_write stay single`));
    assert.equal(await wb(call, { items: [note, it("post_charge", { id: 20, charge_type: "5", amount: "1" })] }), "NOT RUN: item 2: post_charge posts money and is switched off (RM_WRITE_MONEY). Nothing was proposed.");
    assert.match(await wb(call, { items: [note, { ...note, confirm: true }] }), /^NOT RUN: item 2: an item is \{tool, args\}/);
    assert.match(await wb(call, { items: [note, note] }), /^NOT RUN: rows 1 and 2 are the same note for unit 20/);
    for (const items of [[note], [], Array(26).fill(note), "x"]) assert.match(await wb(call, { items }), /^NOT RUN: items must be a list of 2 to 25/);
    assert.match(await wb(call, { items: [note, note], property: 3 }), /^NOT RUN: write_batch takes either items, or property, all, tool and args \(not both; extra: property\)/);
    assert.deepEqual([forms.length, f.posts.length], [0, 0]);
  } finally { await c.close(); f.server.close(); }
});

test("write_batch: a failing item stops the rest (PARTLY WRITTEN names each row); a money item: the total of the amounts is typed again", async () => {
  const f = await fakeRm(), o = { typed: "15" as unknown }, { c, call, forms, schemas } = await connect(f.url, MONEY, typing(o));
  const note = it("add_note", { kind: "unit", id: 22, category: "General", text: "invented" });
  try {
    assert.match(await wb(call, { items: [it("add_note", { kind: "unit", id: 20, category: "General", text: "x" }), it("set_custom_field", { kind: "unit", id: 22, field: "Notes", value: "fail" }), note] }),
      /^PARTLY WRITTEN: 1 of 3 changes written and read back; the first failure stopped the rest:\n1\. unit 20 "T20" note: written: added \(id 5001\): 'x'\n2\. unit 22 "T22" field 'Notes': FAILED: Rent Manager answered HTTP 500.*\n3\. unit 22 "T22" note: NOT SENT$/);
    const items = [it("post_charge", { id: 20, charge_type: "late fee", amount: "10", comment: "first" }), it("credit_tenant", { id: 20, charge_type: "7", amount: "5", comment: "back" }), note];
    o.typed = "14";
    assert.equal(await wb(call, { items }), "NOT WRITTEN: the total typed again did not match 15.00. Nothing was sent.");
    assert.match(forms.at(-1)!, /\nTotal: 15\.00\nThey are written one at a time in this order; the first that fails stops the rest\.\nType the total again to confirm it\. This server cannot undo it\.$/);
    assert.deepEqual(schemas.at(-1).required, ["confirm", "amount"]);
    o.typed = "$15.00";
    assert.match(await wb(call, { items }), /^DONE: 3 changes written and read back:\n1\. tenant 20 "T20" charge: added .*\n2\. tenant 20 "T20" credit: added .*\n3\. unit 22 "T22" note: added .*\nThis server cannot undo or void what it wrote/);
    assert.deepEqual(f.posts.slice(-3).map((p) => p.path), ["POST /Tenants/20/Charges", "POST /Tenants/20/Credits", "POST /Units/22/HistoryNotes"]);
    assert.match(await wb(call, { items: [it("post_charge", { id: 20, charge_type: "5", amount: "400" }), it("post_charge", { id: 20, charge_type: "5", amount: "400.5" }), it("post_charge", { id: 20, charge_type: "5", amount: "300" })] }), /^NOT RUN: the total 1100\.50 is above this test's limit of 1000\.00/);
  } finally { await c.close(); f.server.close(); }
});

test("write_batch, whole property: every unit of property 3 (the list's filter not trusted), the long text listed once; a second run skips the notes already there", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, ON, yes), text = "Gutter cleaning on Tuesday 14 January, please move cars from the back lot";
  const all = { property: 3, all: "units", tool: "add_note", args: { category: "General", text } };
  f.lists.ignoreFilter = true;
  try {
    assert.match(await call({ kind: "unit", id: 20, category: "General", text }, "add_note"), /^DONE/);   // as if a first run stopped after unit 20
    assert.equal(await wb(call, all), `DONE: 1 changes written and read back:\n1. unit 22 "T22" note: added (id 5002): '${text}'\nAlready set, not written: unit 20 "T20" note already there (HistoryID 5001)`);
    assert.equal(forms[1], `Rent Manager changes (1), please confirm all or none:\n${table(HEAD, [["1", 'unit 22 "T22" (property 3)', "note", NEW, `General: ${text}`]])}\nAlready set, not written: unit 20 "T20" note already there (HistoryID 5001)\n${ORDER}`);
    assert.match(forms[1], /\.\.\. \[1\] \|\nCells ending in \.\.\. \[n\] are shortened; the full text of each:\n\[1\] General: Gutter cleaning .* back lot\n/);
    assert.equal(await wb(call, all), 'NO CHANGE: every row is already set. Already set, not written: unit 20 "T20" note already there (HistoryID 5001); unit 22 "T22" note already there (HistoryID 5002)');
    assert.deepEqual(f.posts.map((p) => p.path), ["POST /Units/20/HistoryNotes", "POST /Units/22/HistoryNotes"]);
  } finally { await c.close(); f.server.close(); }
});

test("write_batch, whole property: a lost answer on the first note stops the rest (MAY have been written); the run again finds that note and never sends it twice", async () => {
  const f = await fakeRm(), { c, call, R } = await connect(f.url, ON, yes), all = { property: 3, all: "units", tool: "add_note", args: { category: "General", text: "invented" } };
  try {
    f.notes.drop = true;
    assert.match(await wb(call, all), /^PARTLY WRITTEN: 0 of 2 changes written and read back; the first failure stopped the rest:\n1\. unit 20 "T20" note: FAILED: No answer from Rent Manager .*MAY have been written.*\n2\. unit 22 "T22" note: NOT SENT$/);
    f.notes.drop = false;
    assert.match(await wb(call, all), /^DONE: 1 changes written and read back:\n1\. unit 22 "T22" note: added .*\nAlready set, not written: unit 20 "T20" note already there \(HistoryID 5001\)$/);
    assert.deepEqual(f.posts.map((p) => p.path), ["POST /Units/20/HistoryNotes", "POST /Units/22/HistoryNotes"]);
    assert.deepEqual(logOf(R).map((l) => [l.id, l.result]), [[20, "no answer"], [22, "written"]]);
  } finally { await c.close(); f.server.close(); }
});

test("write_batch, whole property: a custom field on every current tenant of property 3 (past tenants and other properties left out), undone whole", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, ON, yes);
  f.lists.ignoreFilter = true;
  try {
    assert.match(await wb(call, { property: 3, all: "current_tenants", tool: "set_custom_field", args: { field: "Pet", value: "dog" } }), /^DONE: 2 changes written and read back:\n1\. tenant 20 "T20" field 'Pet': 'Cat' -> 'Dog'\n2\. tenant 22 "T22" field 'Pet': '' -> 'Dog'$/);
    assert.equal(forms[0], `Rent Manager changes (2), please confirm all or none:\n${table(HEAD, [["1", 'tenant 20 "T20" (property 3)', "field 'Pet'", "Cat", "Dog"], ["2", 'tenant 22 "T22" (property 3)', "field 'Pet'", "(empty)", "Dog"]])}\n${ORDER}`);
    assert.deepEqual(f.posts.map((p) => p.path), ["/Tenants/20/UserDefinedValues", "/Tenants/22/UserDefinedValues"]);
    assert.match(await call({}, "undo_last_write"), /^DONE: 2 changes written and read back:\n1\. tenant 22 .*'Dog' -> ''\n2\. tenant 20 .*'Dog' -> 'Cat'$/);
  } finally { await c.close(); f.server.close(); }
});

test("write_batch, whole property refused with nothing proposed: another or several properties, the portfolio, a bad all or tool, kind or id in args, missing args, more than 100 records", async () => {
  const f = await fakeRm(), { c, call, forms } = await connect(f.url, ON, yes), N = { all: "units", tool: "add_note", args: { category: "General", text: "x" } };
  try {
    assert.equal(await wb(call, { ...N, property: 4 }), "NOT RUN: property 4 is not a test property. Writes are limited to the properties listed in RM_WRITE_PROPERTIES (one property per confirmation).");
    for (const property of [[3, 4], "all", "3,4", 0]) assert.equal(await wb(call, { ...N, property }), "NOT RUN: property must be ONE PropertyID (a whole number): one property per confirmation. For several properties call write_batch once per property; the whole portfolio in one call is not offered.");
    assert.equal(await wb(call, { ...N, property: 3, all: "prospects" }), "NOT RUN: all must be units or current_tenants.");
    assert.equal(await wb(call, { ...N, property: 3, tool: "post_charge" }), "NOT RUN: with property, tool must be set_custom_field or add_note.");
    assert.match(await wb(call, { ...N, property: 3, args: { category: "General", text: "x", id: 20 } }), /^NOT RUN: with property, args has no kind or id/);
    assert.match(await wb(call, { ...N, property: 3, args: { category: "General" } }), /^NOT RUN: args for add_note has exactly kind, id, category, text \(it has kind, id, category\)/);
    assert.match(await wb(call, { property: 3, all: "units", tool: "add_note" }), /^NOT RUN: write_batch takes either items, or property, all, tool and args \(missing args\)/);
    f.lists.units = Array.from({ length: 101 }, (_, i) => ({ UnitID: 100 + i, PropertyID: 3 }));
    assert.equal(await wb(call, { ...N, property: 3 }), "NOT RUN: property 3 has 101 units; one confirmation takes at most 100. Use items (up to 25) for parts of it. Nothing was proposed.");
    f.lists.units = [{ UnitID: 21, PropertyID: 4 }]; f.lists.ignoreFilter = true;
    assert.equal(await wb(call, { ...N, property: 3 }), "NOT RUN: property 3 has no units (or this login cannot see them); nothing was proposed.");
    assert.deepEqual([forms.length, f.posts.length], [0, 0]);
  } finally { await c.close(); f.server.close(); }
});

test("batch form: a '|' in a record name or value is escaped in the table, so it cannot make a column", async () => {
  const f = await fakeRm(), { call, c, forms } = await connect(f.url, ON, yes);
  UN.get(f.server)!.rows.get(20).Name = "T20 | x | y";
  try {
    assert.match(await batch(call, [{ kind: "unit", id: 20, field: "Notes", value: "a | b" }, ROW3[2]]), /^DONE/);
    const row = forms[0].split("\n")[3];
    assert.match(row, /^\| 1 \| unit 20 "T20 \\\| x \\\| y" \(property 3\) \| field 'Notes' \| \(empty\) \| a \\\| b \|$/);
    assert.equal(row.replace(/\\\|/g, "").split("|").length, 7);   // 6 column bars: 5 cells
  } finally { await c.close(); f.server.close(); }
});
