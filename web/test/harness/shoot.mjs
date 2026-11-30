// Screenshots of the table card through the harness host (synthetic data only). Usage: node test/harness/shoot.mjs <out dir>
import { build } from "esbuild";
import { chromium } from "playwright";
import { mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const here = path.dirname(fileURLToPath(import.meta.url)), out = process.argv[2] ?? "/tmp/card-shots";
mkdirSync(out, { recursive: true });
const host = (await build({ entryPoints: [path.join(here, "host.ts")], bundle: true, format: "iife", write: false, logLevel: "error" })).outputFiles[0].text;
const card = readFileSync(path.join(here, "../../src/cards/dist/table-v3.html"), "utf8");
const rows = [["Pat Example", "101", "1A", "1250.00", "45"], ["Sam Sample", "102", "2B", "310.50", "12"], ["Lee Placeholder", "103", "3C", "2875.25", "92"],
  ["Kim Demo", "104", "4D", "95.00", "3"], ["Alex Testcase", "105", "5E", "640.00", "31"]];
const ONE = `Delinquency at Sample Court as of 2026-11-01: 5 tenants owe $5,170.75; 2 are over 30 days late.\nScope: property Sample Court (ID 9)\n` +
  `Tenant|TenantID|Unit|Balance|DaysLate\n${rows.map((r) => r.join("|")).join("\n")}\nTOTAL|||5170.75|\n(0.8s, live)`;
const MORE = `MORE: 5 of 178 rows shown; the rest is NOT in this reply. read_result(result_id='x', offset=5) pages it.\n` + ONE;
const XSS = ONE.replace("Pat Example", "<img src=x onerror=alert(1)>");
const ERR = "ERROR: Unknown recipe 'no_such_recipe'. Did you mean: delinquency, delinquency_by_property?";
// shaped like the engine's run_report answer (synthetic names): parameter lists for the assistant, a small summary grid, then
// a sample of the main grid with a MORE line; the card pages the rest through read_result
const people = Array.from({ length: 42 }, (_, i) => [`Tenant ${String.fromCharCode(65 + (i % 26))}${i}`, `Sample Court`, String(1000 + i), `${100 + i}`,
  (i * 137.25 % 4000).toFixed(2), (i % 3 ? 0 : 55).toFixed(2), i % 4 ? "False" : "True", `2026-${String(1 + (i % 11)).padStart(2, "0")}-15T00:00:00`, String(5 + (i * 7) % 120)]);
const H = "EntitiesName|PropertiesName|CustomersCustomerDisplayID|UnitsName|RentAmount|OtherAmount|isprospect|ChargesTransactionDate|DaysLate";
const REPORT = ["Parameters used: AsOfDate=2026-11-29; IncludeProspects=True; PropertyIDs=(9); SORTOPTIONS=blank (default)",
  "In your answer, tell the user the period and property scope these results use.",
  "Report Delinquency (id 85): Grid1 has 42 row(s). Scope: Property: Sample Court (ID 9)",
  "IMPORTANT: AsOfDate sets the period the numbers cover: set it to what the user asked for and tell the user the period you used.",
  "- AsOfDate (date YYYY-MM-DD). Default today when not set.", "Other grids: Grid2(3 rows) (pass grid=...)", "Grid2:",
  "ReportSummaryDetail|ReportSummaryValue", "Tenants:|42", "Percent Delinquent:|0.69%", "Delinquent Amount:|57,813.50",
  "Columns: " + H.split("|").join(", "), H, ...people.slice(0, 8).map((r) => r.join("|")),
  "MORE: 8 of 42 rows shown; the rest is NOT in this reply. read_result(result_id='Delinquency_20261129-101500', offset=8) pages it (any client)",
  "See MORE above: read_result(result_id='Delinquency_20261129-101500', offset=8)", "(2.1s, live)"].join("\n");
const csvRow = (r) => r.map((c) => (/[",\n]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(",");
const page = (from, to, next) => `Result Delinquency_20261129-101500: rows ${from + 1}-${to} of 42 as CSV (saved 2026-11-29 10:15:00; the saved result, not re-queried):\n` +
  [H.split("|"), ...people.slice(from, to).map((r) => r.map((c) => c.replace(/T00:00:00$/, "")))].map(csvRow).join("\n") +
  `\nEND OF PAGE rows ${from + 1}-${to} of 42. ` + (next ? `Next: read_result(result_id='Delinquency_20261129-101500', offset=${to})` : "All 42 rows delivered.");
const PAGES = { "0": page(0, 30, true), "30": page(30, 42, false) };
const PNL = ["MORE: 0 of 0 rows shown", "Parameters used: property=all (default); start=2026-10-01; end=2026-10-31; basis=(default)",
  "In your answer, tell the user the basis, period and property scope these results use.", "Recipe profit_and_loss. ",
  "Report ProfitLoss (id 43): Grid1 has 12 row(s); where HideRow,eq,False. Scope: all properties", "Basis: Cash (Rent Manager default)",
  "GLAccountName|GLAccountTypeName|Amount|Percent|IndentationLevel|Parent",
  "Rent Income|Income|-48250.00|91.20 %|2|Operating Income", "Late Fees|Income|-1850.00|3.50 %|2|Operating Income", "Laundry|Income|-2800.00|5.30 %|2|Other Income",
  "Repairs - Plumbing|Expense|4120.50|18.10 %|3|Repairs & Maintenance", "Repairs - Electrical|Expense|2210.00|9.70 %|3|Repairs & Maintenance",
  "Landscaping|Expense|900.00|3.90 %|2|Operating Expenses", "Utilities - Water|Expense|6400.00|28.10 %|2|Operating Expenses",
  "Insurance|Expense|5100.00|22.40 %|1|", "Property Tax|Expense|4050.00|17.80 %|1|", "(1.4s, live)"].slice(1).join("\n");
const AGED = ["Parameters used: property=all (default); as_of=2026-11-29", "Recipe aged_receivables. ",
  "Report AgedReceivables (id 12): Grid1 has 6 row(s); grouped by Property,Tenant,Unit. Scope: all properties",
  "Property|Tenant|Unit|Total|0_30|31_60|61_90|over_90",
  "Sample Court|Tenant A|1A|4250.00|850.00|850.00|850.00|1700.00", "Sample Court|Tenant B|2B|1900.00|950.00|950.00|0.00|0.00",
  "Oak Row|Tenant C|3|1210.50|1210.50|0.00|0.00|0.00", "Oak Row|Tenant D|7|880.00|0.00|0.00|0.00|880.00",
  "Elm Place|Tenant E|12|-150.00|-150.00|0.00|0.00|0.00", "Elm Place|Tenant F|4|2400.00|600.00|600.00|600.00|600.00",
  "TOTAL|||10490.50|3460.50|2400.00|1450.00|3180.00", "(0.9s, live)"].join("\n");
const OCC = ["Parameters used: property=all (default); as_of=2026-11-29", "In your answer, tell the user the date and scope.",
  "Answer: 61 of 412 units are vacant (14.8%) across 5 properties as of 2026-11-29.", "Recipe occupancy_summary. ",
  "property|PropertyID|totalUnits|vacantUnits|occupiedUnits|pct_vacant|pct_occupied|offlineUnits",
  "Sample Court|9|120|6|114|5.0|95.0|0", "Oak Row|12|80|22|58|27.5|72.5|2", "Elm Place|15|64|3|61|4.7|95.3|0",
  "Birch Yard|21|100|25|75|25.0|75.0|1", "Cedar Gate|30|48|5|43|10.4|89.6|0", "(4.2s, live)"].join("\n");
const RANK = ["Answer: 61 physically vacant units in 5 properties.", "Recipe vacancy_by_property. ", "property|count",
  "Birch Yard|25", "Oak Row|22", "Sample Court|6", "Cedar Gate|5", "Elm Place|3", "(1.1s, live)"].join("\n");
const b = await chromium.launch();
const results = [];
async function shot(name, text, isError, theme, width, act, pages) {
  const page = await b.newPage({ viewport: { width, height: 700 } });
  let dialogs = 0; page.on("dialog", (d) => { dialogs++; d.dismiss(); });
  await page.setContent(`<!doctype html><html><body style="margin:0"><iframe id="card" style="width:100%;border:0;height:600px"></iframe><script>${host}</script></body></html>`);
  await page.evaluate(([c, t, e, th, pg]) => window.startCard(c, t, e, th, pg), [card, text, isError, theme, pages]);
  const f = page.frameLocator("#card");
  await (isError ? f.locator("pre") : f.locator("table").first()).waitFor({ timeout: 10000 });
  if (act) await act(f);
  await page.waitForTimeout(150);
  await page.screenshot({ path: path.join(out, `${name}.png`), fullPage: true });
  const imgs = await f.locator("img").count();
  results.push({ name, dialogs, imgs, rows: isError ? 0 : await f.locator("tbody tr").count() });
  await page.close();
}
for (const theme of ["light", "dark"]) for (const width of [720, 400]) await shot(`table-${theme}-${width}`, ONE, false, theme, width);
await shot("sorted-by-balance-desc", ONE, false, "light", 720, async (f) => { const h = f.getByRole("button", { name: "Balance" }); await h.click(); await h.click(); });
await shot("filtered-sam", ONE, false, "light", 720, async (f) => { await f.getByRole("searchbox", { name: "Filter rows" }).fill("sam"); });
await shot("partial-banner", MORE, false, "light", 720);
await shot("error", ERR, true, "light", 720);
await shot("aged-light-720", AGED, false, "light", 720);
await shot("aged-dark-400", AGED, false, "dark", 400);
await shot("occ-light-720", OCC, false, "light", 720);
await shot("occ-dark-400", OCC, false, "dark", 400);
await shot("rank-light-720", RANK, false, "light", 720);
await shot("pnl-light-720", PNL, false, "light", 720);
await shot("pnl-dark-400", PNL, false, "dark", 400);
await shot("report-light-720", REPORT, false, "light", 720, async (f) => { await f.locator("tbody tr").nth(20).waitFor({ timeout: 5000 }); }, PAGES);
await shot("report-dark-400", REPORT, false, "dark", 400, async (f) => { await f.locator("tbody tr").nth(20).waitFor({ timeout: 5000 }); }, PAGES);
await shot("report-no-pages", REPORT, false, "light", 720, async () => {}, {});
await shot("report-details-open", REPORT, false, "light", 720, async (f) => { await f.locator("summary").first().click(); await f.locator("summary").last().click(); }, PAGES);
await shot("xss-cell", XSS, false, "light", 720);
await b.close();
console.log(JSON.stringify(results));
