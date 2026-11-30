// The table card's parser (synthetic text in the engine's format: names and amounts are made up).
import { test } from "node:test";
import assert from "node:assert/strict";
import { agingOf, agingParts, rankColumn, asStats, treeItems, treeOf, columnKind, formatCell, humanize, mainBlock, parseAnswer, parseCsv, parsePage, sortKey } from "../src/cards/parse.ts";

const ONE = `Delinquency at Sample Court as of 2026-11-01: 2 tenants owe $1,250.00.
Scope: property Sample Court (ID 9)
Tenant|TenantID|Unit|Balance|DaysLate
Pat Example|101|1A|1000.00|45
<img src=x onerror=alert(1)>|102|2B|250.00|12
TOTAL|||1250.00|
(0.8s, live)`;

test("one table: notes, header, rows, the engine's TOTAL row, footer", () => {
  const p = parseAnswer(ONE);
  assert.equal(p.blocks.length, 1);
  assert.deepEqual(p.blocks[0].notes, ["Delinquency at Sample Court as of 2026-11-01: 2 tenants owe $1,250.00.", "Scope: property Sample Court (ID 9)"]);
  assert.deepEqual(p.blocks[0].header, ["Tenant", "TenantID", "Unit", "Balance", "DaysLate"]);
  assert.equal(p.blocks[0].rows.length, 3);
  assert.equal(p.blocks[0].rows[1][0], "<img src=x onerror=alert(1)>", "kept as plain text (the card uses textContent)");
  assert.deepEqual(p.footer, ["(0.8s, live)"]);
});

test("bundle answers: one block per table, each with its own prose", () => {
  const p = parseAnswer("Snapshot of Sample Court\nVacancy\nUnit|Status\n1A|Vacant\n\nDelinquency\nTenant|Balance\nPat|10.00\nScope: x");
  assert.equal(p.blocks.length, 2);
  assert.deepEqual(p.blocks[0].notes, ["Snapshot of Sample Court", "Vacancy"]);
  assert.deepEqual(p.blocks[1].notes, ["Delinquency"]);
  assert.deepEqual(p.footer, ["Scope: x"]);
});

test("two tables back to back (different column counts) are two blocks", () => {
  const p = parseAnswer("Units:\nUnit|Status\n1A|Vacant\nTenant|Unit|Balance\nPat|1A|10.00\nSam|2B|5.00");
  assert.equal(p.blocks.length, 2);
  assert.deepEqual(p.blocks[1].header, ["Tenant", "Unit", "Balance"]);
  assert.equal(p.blocks[1].rows.length, 2);
});

test("partial answers carry the MORE counts; errors and empty answers have no table", () => {
  const m = parseAnswer("MORE: 40 of 178 rows shown; the rest is NOT in this reply.\nA|B\n1|2\nSee MORE above: read_result(...)");
  assert.deepEqual(m.more, { shown: 40, total: 178 });
  assert.deepEqual([...m.blocks[0].notes, ...m.footer], [], "the raw MORE lines are not repeated under the banner");
  assert.ok(parseAnswer("ERROR: Unknown recipe 'x'").error);
  assert.ok(parseAnswer("NOT RUN: Unknown field NoSuchField on Units").error);
  assert.equal(parseAnswer("No rows matched.\nScope: Units").blocks.length, 0);
});

test("sort keys: numbers (with commas, %, $) as numbers, the rest as text", () => {
  assert.equal(sortKey("1,234.50"), 1234.5); assert.equal(sortKey("12%"), 12); assert.equal(sortKey("-3"), -3);
  assert.equal(sortKey("Pat"), "pat"); assert.equal(sortKey(""), "");
});

test("v2: title, scope, period and the result id come from the assistant-facing prose", () => {
  const p = parseAnswer(["Parameters used: AsOfDate=2026-11-29; PropertyIDs=(9); SORTOPTIONS=blank (default)",
    "Report Delinquency (id 85): Grid1 has 42 row(s). Scope: Property: Sample Court (ID 9)", "Grid2:", "Detail|Value", "Tenants:|42", "Columns: Name, Balance",
    "Name|Balance", "A|1.00", "B|2.00", "MORE: 2 of 42 rows shown; the rest is NOT in this reply. read_result(result_id='Delinquency_20261129-101500', offset=2) pages it"].join("\n"));
  assert.equal(p.title, "Delinquency"); assert.equal(p.scope, "Sample Court (ID 9)"); assert.equal(p.period, "as of 2026-11-29");
  assert.equal(p.rid, "Delinquency_20261129-101500"); assert.equal(p.blocks[0].label, "Grid2");
  assert.equal(mainBlock(p.blocks), 1); assert.deepEqual(asStats(p.blocks[0]), [["Tenants", "42"]]);
  assert.equal(asStats(p.blocks[1]), null, "a real table is not a summary");
});

test("v2: readable headers and column kinds; cells formatted for people", () => {
  assert.equal(humanize("CustomersCustomerDisplayID"), "Customer Display ID");
  assert.equal(humanize("UnitTypesName"), "Unit Type");
  assert.equal(humanize("RentAmount"), "Rent Amount");
  assert.equal(humanize("isprospect"), "Isprospect");
  assert.equal(columnKind("RentAmount", ["1250.00", "-3.5", ""]), "money");
  assert.equal(columnKind("TenantID", ["101", "102"]), "id");
  assert.equal(columnKind("UnitsName", ["101", "102"]), "text", "a unit named 101 is a name");
  assert.equal(columnKind("DaysLate", ["45", "3"]), "number");
  assert.equal(columnKind("MoveInDate", ["2026-01-05T00:00:00", "2026-02-01"]), "date");
  assert.equal(columnKind("IsActive", ["True", "false"]), "bool");
  assert.equal(columnKind("Pct", ["12%", "0.5 %"]), "percent");
  assert.equal(formatCell("money", "1250.5"), "$1,250.50");
  assert.equal(formatCell("money", "(5.00)"), "-$5.00");
  assert.equal(formatCell("date", "2026-11-29T00:00:00"), "Nov 29, 2026");
  assert.equal(formatCell("bool", "True"), "Yes");
  assert.equal(formatCell("number", "15626"), "15,626");
  assert.equal(formatCell("id", "15626"), "15626");
  assert.equal(sortKey("(5.00)"), -5);
});

test("v2: read_result pages (CSV with quotes and newlines) for the card's own fetch", () => {
  assert.deepEqual(parseCsv('a,b\n"x, y","say ""hi"""\n"two\nlines",3'), [["a", "b"], ["x, y", 'say "hi"'], ["two\nlines", "3"]]);
  const pg = parsePage("Result R_1: rows 1-2 of 3 as CSV (saved 2026-11-29 10:00:00; the saved result, not re-queried):\nName,Balance\nA,1.00\nB,2.00\nEND OF PAGE rows 1-2 of 3. Next: read_result(result_id='R_1', offset=2)");
  assert.deepEqual(pg, { header: ["Name", "Balance"], rows: [["A", "1.00"], ["B", "2.00"]], next: 2 });
  assert.equal(parsePage("Result R_1: rows 3-3 of 3 as CSV (saved x):\nName\nC\nEND OF PAGE rows 3-3 of 3. All 3 rows delivered.")?.next, null);
  assert.equal(parsePage("ERROR: nope"), null);
});

test("financial statements: indentation, a section per account type, a heading when the parent changes; helpers hidden", () => {
  const h = ["GLAccountName", "GLAccountTypeName", "Amount", "Percent", "IndentationLevel", "Parent"];
  const t = treeOf(h)!;
  assert.deepEqual([...t.helpers].sort(), [1, 4, 5]);
  const items = treeItems(t, [["Rent", "Income", "10.00", "90%", "2", "Operating Income"], ["Late Fees", "Income", "1.00", "10%", "2", "Operating Income"],
    ["Repairs", "Expense", "4.00", "40%", "3", "Maintenance"], ["Taxes", "Expense", "6.00", "60%", "1", ""]]);
  assert.deepEqual(items.map((i) => (i.kind === "row" ? `row:${i.row[0]}@${i.level}` : `${i.kind}:${i.label}@${i.level}`)),
    ["section:Income@0", "group:Operating Income@1", "row:Rent@2", "row:Late Fees@2", "section:Expense@0", "group:Maintenance@2", "row:Repairs@3", "row:Taxes@1"]);
  assert.equal(treeOf(["Name", "Balance"]), null, "ordinary tables are not trees");
});

test("titles: a report or recipe name, never a line written for the assistant", () => {
  assert.equal(parseAnswer("Recipe profit_and_loss. \nIn your answer, tell the user the basis.\nA|B\n1|2").title, "Profit and loss");
  assert.equal(parseAnswer("Parameters used: start=2026-10-01; end=2026-10-31\nA|B\n1|2").title, undefined);
  assert.equal(parseAnswer("GET /Tenants/5/Charges?filters=x\nA|B\n1|2").title, undefined);
});

test("aged receivables: buckets in age order with readable names; credits count as 0 in the bar", () => {
  const h = ["Property", "Tenant", "Unit", "Total", "0_30", "31_60", "61_90", "over_90"];
  const a = agingOf(h)!;
  assert.deepEqual(a, { buckets: [4, 5, 6, 7], total: 3 });
  assert.deepEqual(agingParts(a, ["P", "T", "1", "300", "100", "-50", "", "250.00"]), [100, 0, 0, 250]);
  assert.deepEqual(["0_30", "31_60", "61_90", "over_90", "LessThan30", "GreaterThan90"].map(humanize), ["0–30 days", "31–60 days", "61–90 days", "Over 90 days", "0–30 days", "Over 90 days"]);
  assert.equal(agingOf(["Tenant", "Total", "0_30"]), null, "one bucket is not an aging table");
});

test("occupancy and ranking lists: percent columns, '% occupied' headers, one amount column = bars, the Answer line", () => {
  assert.equal(humanize("pct_occupied"), "% occupied");
  assert.equal(columnKind("pct_occupied", ["86.7", "100", "0"]), "percent");
  assert.equal(formatCell("percent", "86.666"), "86.7%");
  assert.equal(rankColumn(["property", "count"], ["text", "number"], 5), 1);
  assert.equal(rankColumn(["property", "PropertyID", "count"], ["text", "id", "number"], 5), 2, "IDs do not count");
  assert.equal(rankColumn(["property", "units", "vacant"], ["text", "number", "number"], 5), -1, "two amounts: no single ranking");
  assert.equal(rankColumn(["property", "count"], ["text", "number"], 2), -1, "too short to rank");
  assert.equal(parseAnswer("Answer: 681 of 5,122 units are vacant.\nRecipe occupancy_summary. \nA|B\n1|2").answer, "681 of 5,122 units are vacant.");
});
