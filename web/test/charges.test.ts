// Charge-type families: answers recorded from the original engine (default classifier, and with golden/charge_types.json).
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { golden, WEB } from "./helpers.ts";
import { classifyChargeType, chargeFamily, loadChargeFamilies } from "../src/engine/charges.ts";

test("classifyChargeType and chargeFamily match the recorded answers", () => {
  for (const [c, want] of golden("classify_charge_type.json")) assert.equal(classifyChargeType(...(c as [unknown, unknown])), want, JSON.stringify(c));
  const fam = loadChargeFamilies(path.join(WEB, "test", "golden", "charge_types.json"));
  assert.ok(fam);
  for (const [c, want] of golden("charge_family.json")) assert.equal(chargeFamily(fam, ...(c as [unknown, unknown])), want, JSON.stringify(c));
  assert.equal(loadChargeFamilies(path.join(WEB, "no-such-file.json")), null);
});
