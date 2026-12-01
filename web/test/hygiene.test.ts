// The publish gate's own detectors (planted hits and near misses, never echoing a private term), the public-tree builder, and the
// issue-draft scrubber. Ported from tests/test_hygiene.py (detector tests) and tests/test_issue_tools.py.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildPublicTree, fnmatch, gitTracked, scan } from "../src/hygiene.ts";
import { scrubCall, scrubText } from "../src/make_issue.ts";
import { parseJson, dumps, type Dict } from "../src/engine/py.ts";

const BIG = "$12" + ",345.67", HOST = "acme" + ".api.rentmanager.com";   // pieces: this file must pass the scan itself
const HOLDER = "Full" + "hand";   // built from pieces: the real blocklist may hold it
const tmp = () => mkdtempSync(path.join(tmpdir(), "rmhyg-")), U = "Users", H = "home", bs = "\\";
const files = (o: Record<string, string>) => new Map(Object.entries(o));

test("detectors: plants caught, placeholders and near misses pass, terms never echoed", () => {
  for (const t of [`C:${bs}${U}${bs}someone${bs}x`, `C:/${U}/someone/x`, `/${U}/someone/x`, `/${H}/someone/x`]) assert.equal(scan(files({ "f.txt": `see ${t}` })).length, 1, t);
  for (const t of [`C:${bs}${U}${bs}<name>${bs}x`, "~/Library/Application Support/Claude", `%APPDATA%${bs}Claude`, `/${U}/<name>/x`, "$HOME/x", "$9,999.99", "<company>.api.rentmanager.com"])
    assert.deepEqual(scan(files({ "f.txt": t })), [], t);
  assert.deepEqual(scan(files({ "a.md": `x\ntotal ${BIG}` })), [{ file: "a.md", line: 2, rule: "money figure" }]);
  assert.deepEqual(scan(files({ "a.md": `total ${BIG} hygiene: ` + "synthetic" })), []);
  assert.equal(scan(files({ "a.md": "Contact Zork Inc today" }), { blocklist: ["zork inc"] }).length, 1);
  assert.deepEqual(scan(files({ "a.md": "zorkish" }), { blocklist: ["zork"] }), []);
  assert.deepEqual(scan(files({ LICENSE: `${HOLDER} Funding` }), { blocklist: [HOLDER.toLowerCase()] }), []);
  assert.equal(scan(files({ "README.md": `${HOLDER} Funding` }), { blocklist: [HOLDER.toLowerCase()] }).length, 1);
  assert.doesNotMatch(JSON.stringify(scan(files({ "a.md": "zork at Oak Hill Lofts on acme" }), { blocklist: ["zork"], properties: ["Oak Hill Lofts"], company: "acme" })), /zork|Oak|acme/i);
  assert.equal(scan(files({ "a.md": `https://${HOST}` })).length, 1);
});

test("fnmatch like Python's; a broken git checkout never falls back to reading the folder", () => {
  assert.ok(fnmatch("web/src/engine/x.ts", "web/src/*.ts") && fnmatch("recipes/a.json", "recipes/[!b]*.json") && !fnmatch("README.md", "*.txt"));
  const d = tmp(); writeFileSync(path.join(d, ".git"), "gitdir: /nonexistent\n");
  assert.throws(() => gitTracked(d), /git ls-files failed/);
});

test("public tree: only manifest files, never secrets, refuses a non-empty folder, reports unmatched patterns", () => {
  const d = tmp(), w = (rel: string, t: string) => { mkdirSync(path.dirname(path.join(d, rel)), { recursive: true }); writeFileSync(path.join(d, rel), t); };
  for (const [rel, t] of Object.entries({ "tools/publish_manifest.txt": "# c\nREADME.md\nrecipes/*.json\n.env\nCLAUDE.local.md\nnope/*.md\n", "README.md": "hi\n", "recipes/a.json": "{}",
    "PROGRESS.md": "private\n", "CLAUDE.local.md": "private\n", "local/x.txt": "private", ".env": "RM_PASSWORD=x\n", "web/node_modules/m/README.md": "dep" })) w(rel, t);
  const out = path.join(d, "pub"), r = buildPublicTree(out, d);
  assert.deepEqual(r, { files: ["README.md", "recipes/a.json"], unmatched: [".env", "CLAUDE.local.md", "nope/*.md"] });
  for (const f of ["PROGRESS.md", "CLAUDE.local.md", ".env", "local"]) assert.ok(!existsSync(path.join(out, f)), f);
  assert.throws(() => buildPublicTree(out, d), /not empty/);
});

test("issue draft scrubber", () => {
  const T = ["acmeco", "jsmith-api", "Oakwood Heights"];
  const out = scrubText(`Tenant John Smith (jane.doe@example.com, 555-123-4567) owes $1,234.56 at Oakwood Heights, unit 4021, user jsmith-api on acmeco${HOST.slice(4)} path C:${bs}${U}${bs}bob${bs}x`, T);
  for (const bad of ["John", "Smith", "jane", "example.com", "555", "1,234", "Oakwood", "4021", "jsmith", "acmeco", "bob"]) assert.ok(!out.includes(bad), bad);
  assert.match(scrubText("ERROR: Per-record fan-out budget reached; use run_report on Rent Manager", T), /fan-out budget.*Rent Manager/);
  const c = scrubCall(parseJson(JSON.stringify({ tool: "query", secs: 1.5, isError: true, args: { resource: "Tenants", filters: "LastName,eq,Smith;PropertyID,in,(12,13)",
    term: "Oakwood Heights", params: { property: "Oakwood Heights" }, fields: "Name,Balance" }, error: "No tenant named Jane Roe at 555-222-3333" })) as Dict, T);
  const blob = dumps(c);
  for (const bad of ["Smith", "12,13", "Oakwood", "Jane", "Roe", "555"]) assert.ok(!blob.includes(bad), bad);
  assert.match(blob, /"resource": "Tenants".*"filters": "LastName,eq,<v>;PropertyID,in,<v>".*"fields": "Name,Balance"/);
});
