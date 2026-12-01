// @ts-nocheck -- test data, not product code
// Fake Rent Manager for the engine tests (invented data): paging, x-total-results, out-of-memory answers, 204, single objects, errors.
import http from "node:http";
import { readFileSync } from "node:fs";
const REPORT_COLS = (() => { try { return JSON.parse(readFileSync(new URL("./golden/fake_reports.json", import.meta.url), "utf8")); } catch { return {}; } })();
const mk = (n, f) => Array.from({ length: n }, (_, i) => { const v = f(i + 1); return typeof v === "string" ? v : JSON.stringify(v); });
const addr = (Street, City = "Springfield", State = "IL", PostalCode = "62701") => ({ Street, City, State, PostalCode });
const PROPS = [
  [1, "Sample Court", "SC", true, "Alpha Holdings LLC", null, addr("123 Elm Street"), ["Pat Owner"]],
  [2, "Maple Commons", "MC", true, "Beta Partners LLC", "", addr("400 Main Street"), ["Alpha Holdings LLC"]],
  [3, "Cedar Row", "CR", true, "Gamma Realty LLC", null, null, []],
  [4, "Birch Place", "BP", true, "Delta LLC", null, addr("77 Oak Avenue"), []],
  [5, "Oak Court Apartments", "OCA", true, "Alpha Holdings LLC", null, addr("15 Pine St"), []],
  [6, "Alder", "ALD", true, "Epsilon LLC", null, addr("1 Alder Way"), []],
  [7, "Alder Commons", "ALC", true, "Zeta LLC", null, addr("2 Alder Way"), []],
  [8, "Old Mill", "OM", false, "Alpha Holdings LLC", null, addr("5 Mill Rd"), []],
  [9, "Riverside Lofts", "RL", true, "Theta Properties Inc", null, addr("910 Willow Rd"), ["Pat Owner", "Pat Owner", ""]],
  [10, "North Tower", "NT", true, null, null, addr("12 North St", null, null, null), []],
  [11, "Caf\u00e9 Plaza", "CP", true, "Iota LLC", null, addr("8 Rue St"), [{ DisplayName: "Kim Owner" }]],
  [12, "", "", true, null, null, null, []],
].map(([PropertyID, Name, ShortName, IsActive, BillingName1, BillingName2, PrimaryAddress, owners]) => JSON.stringify({ PropertyID, Name, ShortName, IsActive,
  BillingName1, BillingName2, PrimaryAddress, BillingAddress: PropertyID === 3 ? addr("9 Bill St") : null, CurrentOwners: owners.map((o) => (typeof o === "string" ? { Name: o } : o)) }));
const UNIT_STREETS = { 1: "15 Pine St #2", 3: "910 Willow Rd Apt ", 4: "500 Main St", 5: "15 Pine St Unit ", 9: "910 Willow Road", 2: null };
const unitAddr = (row) => { const u = JSON.parse(row), st = UNIT_STREETS[u.PropertyID];
  if (st === undefined || (st === null)) return JSON.stringify({ ...u, PrimaryAddress: null });
  return JSON.stringify({ ...u, PrimaryAddress: { Street: st.endsWith(" ") ? st + (u.UnitID % 5) + "B" : st, City: "Springfield", State: "IL" } }); };
const DATA = {
  "/Properties": PROPS,
  "/Owners": mk(3, (i) => JSON.stringify({ OwnerID: i, Name: ["Pat Owner", "Alpha Holdings LLC", null][i - 1] })),
  "/Units": mk(2345, (i) => `{"UnitID":${i},"Name":"U-${i}","Rent":${1200 + (i % 7) * 0.5}${i % 7 === 0 ? ".0" : ""},"PropertyID":${(i % 9) + 1}}`),
  "/Tenants": mk(1500, (i) => `{"TenantID":${i},"Name":"T${i}","Balance":${(i % 13) * 10.25},"Status":"${["Current", "Past", "Future"][i % 3]}"}`),
  "/Charges": mk(700, (i) => `{"ChargeID":${i},"Amount":${i}.0}`),
  "/Transactions": mk(1200, (i) => `{"ID":${i},"Date":"2026-01-${String((i % 28) + 1).padStart(2, "0")}T00:00:00"}`),
  "/RecurringCharges": mk(60, (i) => JSON.stringify({ RecurringChargeID: i, EntityType: "Tenant", EntityKeyID: (i % 12) + 1, UnitID: (i % 12) + 101,
    Amount: [1200.0, 350.5, 25, 900, 0.125][i % 5], FromDate: `202${4 + (i % 3)}-0${(i % 9) + 1}-01T00:00:00`, ToDate: i % 4 === 0 ? `2025-12-31T00:00:00` : null,
    ChargeType: { Name: ["RC", "HAP", "PET", "RC", "LATE"][i % 5], Description: ["Rent Charge", "HAP Payment", "Pet Rent", "Rent Charge", "Late Fee"][i % 5] } })),
  "/Tenants/7/Transactions": mk(40, (i) => JSON.stringify({ TransactionID: i, TransactionDate: `2026-0${(i % 9) + 1}-0${(i % 3) + 1}T00:00:00`, TransactionType: i % 4 === 0 ? "Payment" : "Charge",
    Description: ["Rent Charge", "Payment", "HAP Payment", "Late Fee"][i % 4], Amount: i % 4 === 0 ? -1200.0 : [1200.0, 0, 300, 50][i % 4], SubsidyID: i % 8 === 0 ? 3 : -1, UnitID: 101 })),
  "/Tenants/5/HistoryNotes": mk(3, (i) => `{"HistoryNoteID":${i},"Note":"n${i}","CreateDate":"2026-01-0${i}T00:00:00"}`),
  "/Tenants/6/HistoryNotes": mk(2, (i) => `{"HistoryNoteID":${10 + i},"Note":"m${i}","CreateDate":"2026-02-0${i}T00:00:00"}`),
  "/Leases": mk(30, (i) => JSON.stringify({ LeaseID: i, TenantID: i, UnitID: 100 + i, PropertyID: (i % 3) + 1, StartDate: `2025-0${(i % 9) + 1}-01T00:00:00`, EndDate: null, MoveInDate: null, MoveOutDate: i % 5 ? null : "2026-01-31T00:00:00" })),
  "/Payments": mk(25, (i) => JSON.stringify({ PaymentID: i, PropertyID: (i % 3) + 1, Amount: [500.0, 1200, 75.5][i % 3], PaymentType: ["Check", "ACH"][i % 2], TransactionDate: `2026-03-0${(i % 9) + 1}T00:00:00` })),
  "/Tenants/7/OpenReceivables": mk(6, (i) => JSON.stringify({ ChargeID: i, Amount: [100.0, 25.5, 1200][i % 3], AmountPaid: 0, Description: ["Rent Charge", "Late Fee"][i % 2], TransactionDate: `2026-0${i}-01T00:00:00` })),
  "/Tenants/8/Transactions": mk(5, (i) => JSON.stringify({ TransactionID: 100 + i, TransactionDate: `2026-0${i}-05T00:00:00`, TransactionType: i % 2 ? "Charge" : "Payment", Description: i % 2 ? "Rent Charge" : "Payment", Amount: i % 2 ? 900.0 : -900.0, SubsidyID: -1, UnitID: 102 })),
  "/LeaseTerms": mk(3, (i) => JSON.stringify({ LeaseTermID: i, Name: ["12 Months", "Month to Month", "6 Months"][i - 1], IsMonthToMonth: i === 2 })),
  "/HistoryCategories": mk(4, (i) => JSON.stringify({ HistoryCategoryID: i, Name: ["Lease", "Rider", "Notice", "Lease Addendum"][i - 1] })),
  "/Tenants/9/HistoryNotes": mk(4, (i) => JSON.stringify({ HistoryID: 50 + i, HistoryDate: `2026-0${i}-10T00:00:00`, Note: `note ${i}\nline|x`, HistoryCategory: { Name: ["Lease", "Notice"][i % 2] },
    Attachment: i === 4 ? { FileID: 0 } : { FileID: 900 + i, Name: `doc${i}`, Extension: [".txt", "pdf", ".PDF", "csv"][i - 1], Description: `d${i}`, CreateDate: `2026-0${i}-11T09:30:00` },
    HistoryAttachments: i === 2 ? [{ File: { FileID: 902, Name: "dup" } }, { File: { FileID: 950, Name: "extra", Extension: "bin", CreateDate: "2026-05-01T00:00:00" } }] : [] })),
  "/Tenants/10/HistoryNotes": [],
  "/LeaseRenewals": mk(3, (i) => JSON.stringify({ LeaseRenewalID: 70 + i, ParentLeaseID: i, UnitID: 100 + i, StartDate: `2025-0${i}-01T00:00:00`, EndDate: null,
    LeaseRenewalAttachments: i === 3 ? [] : [{ LeaseAttachmentType: "Lease", File: { FileID: 800 + i, Name: `lease${i}`, Extension: "pdf", CreateDate: `2025-0${i}-02T00:00:00` } }] })),
  "/Properties/3/PropertyFiles": mk(2, (i) => JSON.stringify({ PropertyFileID: i, PropertyID: 3, FileID: 700 + i, Title: `t${i}`, Description: i === 1 ? "" : "desc", FileSize: [0, 2048][i - 1], CreateDate: "2026-02-0" + i + "T00:00:00",
    PropertyFolder: { Name: "Insurance" }, File: i === 1 ? { FileID: 701, Extension: "docx" } : { FileID: 702, Name: "policy", Extension: "pdf" } })),
  "/Tenants/9/UserDefinedValues": mk(2, (i) => JSON.stringify({ UserDefinedValueID: i, Name: ["ID Scan", "W9"][i - 1], CreateDate: "2026-01-01T00:00:00", Attachment: i === 2 ? null : { FileID: 600, Name: "scan", Extension: "png" } })),
  "/Current/Locations": ['{"LocationID":1,"Name":"Main Office","FriendlyName":"Main","IsMainLocation":true}', '{"LocationID":2,"Name":"North Branch","FriendlyName":"","IsMainLocation":false}'],
  "/Bad": mk(30, (i) => `{"ID":${i}}`),
};
const OOM = '{"Message":"An error has occurred.","DeveloperMessage":"Exception of type System.OutOfMemoryException was thrown."}';
/** Starts it on a free port; returns { server, url }. */
export async function startFakeRm(): Promise<{ server: http.Server; url: string }> {
  const server = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x"), p = u.pathname, q = u.searchParams;
  const send = (s, b, h = {}) => { res.writeHead(s, { "content-type": "application/json", ...h }); res.end(b); };
  const rr = /^\/Reports\/(\d+)\/RunReport$/.exec(p);
  if (rr) {
    const opt = q.get("getOptions") || "";
    const RID = {"data": "5", "basis": "38", "doc": "7", "oom": "9", "noprop": "1", "empty": "10"}, id = rr[1], prm = q.get("parameters") || "";
    if (opt) {   // PDF: 5 streams it; 38 gives a same-host URL; 1 gives a foreign URL; others fail; 10 has no data
      const pdf = (n) => { res.writeHead(200, { "content-type": "application/pdf" }); res.end(Buffer.from("%PDF-1.4\n" + "x".repeat(n) + "\n%%EOF")); };
      if (id === RID.empty) return send(204, "");
      if (opt === "ReturnPDFStream") return id === RID.data ? pdf(3000 + prm.length) : send(400, '{"Message":"Stream not supported   for this\n report"}');
      if (id === RID.basis) return send(200, JSON.stringify(`http://${req.headers.host}/Reports/Files/doc.pdf?t=a+b&n=1`));
      if (id === RID.noprop) return send(200, '"https://files.example.com/x.pdf"');
      return send(500, '{"DeveloperMessage":"no pdf"}');
    }
    if (id === RID.doc) return send(500, '{"DeveloperMessage":"Report Workflow can not be returned as JSON."}');
    if (id === RID.oom) return send(500, '{"Message":"System.OutOfMemoryException"}');
    if (id === RID.empty) return send(204, "");
    const m = /Prop(?:erty|Owner)IDs,\(([\d,]+)\)/.exec(prm), only = m ? m[1].split(",").map(Number) : null;
    const cols = REPORT_COLS[id], NUM = /amount|rent|balance|owed|total|charge|collect|debit|credit|days|current|over|units|vacant|occupied|count|deposit|budget|actual|ytd|month|period|0|30|60|90/i;
    const rows = mk(18, (i) => cols ? Object.fromEntries(cols.map((c, j) => [c, c === "PropertyID" ? (i % 6) + 1 : c === "HideRow" ? i % 5 === 0 : /type|label|account.*type/i.test(c) ? ["Income", "Expense", "Asset"][i % 3]
      : NUM.test(c) ? [1200.0, 950.5, 0, 25, -40.25][(i + j) % 5] : `${c.slice(0, 3)}${i % 4}`])) : ({ PropertyID: (i % 6) + 1, Unit: `U${i}`, Rent: [1200.0, 950.5, 0, 25][i % 4], Balance: (i % 5) * 10.125, Tenant: i % 7 ? `T${i}` : null }))
      .map((r) => JSON.parse(r)).filter((r) => !only || only.includes(r.PropertyID));
    return send(200, JSON.stringify(cols ? { Grid1: rows, Grid2: rows.slice(0, 7), Note: "x" } : { Grid1: rows, Grid2: [{ Total: rows.length, Echo: prm.slice(0, 40) }], Note: "x" }));
  }
  if (p === "/Reports/Files/doc.pdf") { res.writeHead(200, { "content-type": "application/pdf" }); return res.end(Buffer.from("%PDF-1.7\n" + "y".repeat(5000) + (q.get("t") || ""))); }
  const hm = /^\/History\/(\d+)\/Attachments$/.exec(p);
  if (hm) { const id = Number(hm[1]); if (id === 59) return send(204, ""); const base = `http://${req.headers.host}/files/`;
    return send(200, JSON.stringify([{ FileID: 900 + id - 50, Name: `doc${id - 50}`, Extension: ["txt", "pdf", "PDF", "csv", "bin"][(id - 51) % 5], DownloadURL: id === 55 ? "" : base + ["a.txt", "b.pdf", "redir", "big.csv", "c.bin"][(id - 51) % 5] + "?sig=1" }])); }
  if (p === "/files/a.txt") return res.writeHead(200, { "content-type": "text/plain" }).end("hello caf\u00e9\n" + "x".repeat(30));
  if (p === "/files/b.pdf") return res.writeHead(200, { "content-type": "application/pdf" }).end("%PDF-1.4 fake");
  if (p === "/files/redir") return res.writeHead(302, { location: "/files/b.pdf" }).end();
  if (p === "/files/big.csv") return res.writeHead(200, { "content-type": "text/csv" }).end("a,b\n" + "1,2\n".repeat(6000));
  if (p === "/files/c.bin") return res.writeHead(200, { "content-type": "application/octet-stream" }).end(Buffer.from([0, 1, 2, 3, 255]));
  if (p === "/Authentication/AuthorizeUser" && req.method === "POST") return send(200, '"tok-fake-1"');
  if (p === "/Empty") return send(204, "");
  if (p === "/Tenants/7") return send(200, '{"TenantID":7,"Name":"T7","Balance":350.75}');
  if (p === "/Tenants/8") return send(200, '{"TenantID":8,"Name":"T8","Balance":0.0}');
  if (p === "/Units/5") return send(200, '{"UnitID":5,"Name":"U-5","Rent":1200.0}');
  if (p === "/Err") return send(400, '{"ModelState":{"filters":["bad filter a","bad filter b"],"x":"one"}}');
  if (p === "/Bad" && (q.get("orderingOptions") || q.get("embeds"))) return send(404, '{"DeveloperMessage":"The given key was not present in the dictionary."}');
  const rows = DATA[p];
  if (!rows) return send(404, '{"Message":"No HTTP resource"}');
  const size = Number(q.get("pageSize") || 1000), page = Number(q.get("pageNumber") || 1);
  if (p === "/Tenants" && size > 250) return send(500, OOM);
  if (p === "/Charges" && page >= 3 && size > 50) return send(500, OOM);
  let list = p === "/Units" && (q.get("embeds") || "").includes("PrimaryAddress") ? rows.map(unitAddr) : rows;
  if (q.get("orderingOptions") === "Name" && p === "/Units") list = [...rows].reverse();
  const slice = list.slice((page - 1) * size, page * size);
  if (!slice.length) return send(204, "");
  send(200, "[" + slice.join(",") + "]", { "x-total-results": String(rows.length) });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}
