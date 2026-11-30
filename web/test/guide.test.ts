// Company guides: served only to users of that company AND location (they name PropertyIDs); everyone else gets the stub.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { companyGuide, GUIDE_STUB } from "../src/guide.ts";

const root = mkdtempSync(path.join(tmpdir(), "rmguide-"));
mkdirSync(path.join(root, "examplecompany", "1"), { recursive: true });
writeFileSync(path.join(root, "examplecompany", "1", "property-names.md"), "---\nname: property-names\n---\n\n# Names\n'The Tower' = PropertyID 7.\n");
writeFileSync(path.join(root, "examplecompany", "1", "notes.txt"), "not a guide");
mkdirSync(path.join(root, "othercompany", "default"), { recursive: true });

test("the right company and location get their guide, frontmatter stripped", () => {
  const t = companyGuide(root, "ExampleCompany", "1");
  assert.match(t, /'The Tower' = PropertyID 7/);
  assert.match(t, /# Topic: property-names/);
  assert.doesNotMatch(t, /^name:/m);
  assert.doesNotMatch(t, /not a guide/);
  assert.match(companyGuide(root, "examplecompany", "1", "property-names"), /PropertyID 7/);
  assert.match(companyGuide(root, "examplecompany", "1", "nope"), /No topic 'nope'\. Topics: property-names/);
});

test("other companies, other locations, empty folders and odd input get the stub, never another company's guide", () => {
  for (const [co, loc] of [["othercompany", ""], ["examplecompany", "2"], ["examplecompany", ""], ["nosuch", "1"], ["../examplecompany", "1"],
    ["examplecompany", "../1"], [undefined, "1"], ["examplecompany/1", ""]] as [string | undefined, string][])
    assert.equal(companyGuide(root, co, loc), GUIDE_STUB, `${co} ${loc}`);
  assert.doesNotMatch(GUIDE_STUB, /PropertyID \d/, "the stub holds no company data");
});
