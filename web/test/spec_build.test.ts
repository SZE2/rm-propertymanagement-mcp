// The index builder on a two-file API structure: resources, sub-resources and their extra params, search weights, report params.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildIndex } from "../src/spec_build.ts";

test("buildIndex", async () => {
  const d = path.join(mkdtempSync(path.join(tmpdir(), "spec-")), "spec"), w = (f: string, v: unknown) => { mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); writeFileSync(path.join(d, f), JSON.stringify(v)); };
  w("controllers.json", ["Tenants"]);
  w("methods/Tenants.json", [{ Name: "Get", HasGet: true, HasSingleGet: true, HasMultiGet: true, GetReturnModel: "Tenant" },
    { Name: "Balance", HasGet: true, HasGetAll: false, SingleGetParameters: "id:Int32,asOfDate:DateTime", GetReturnModel: "Decimal" }, { Name: "Delete", HasGet: true }]);
  w("models/TenantModel.json", { fields: { TenantID: "Int32", Name: "String" }, embeds: [{ Name: "Leases" }, { Name: "Leases.Unit" }], filters: ["Name"] });
  w("reports.json", [{ ReportID: 7, Name: "Rent Roll" }]);
  w("reports/7.json", { ReportCategoryID: 2, ReportParameters: [{ ReportParameterID: "PropertyIDs", DisplayName: "Properties", IsHidden: false,
    ReportParameterValueSource: { DataType: "String", EntitySources: [{ ModelSource: "Property" }], AllowsMultipleValues: true } }] });
  await buildIndex(d, undefined, () => {});
  const i = JSON.parse(readFileSync(path.join(d, "index.json"), "utf8"));
  assert.deepEqual(i.resources.Tenants, { model: "Tenant", list: true, by_id: true, subs: { Balance: { model: "Decimal", by_id: true, all: false, multi: false, params: ["asOfDate"] } } });
  assert.deepEqual(i.docs.Tenants, { tenant: 5, id: 1, name: 1, leas: 1.5, balance: 2, tenants: 6 });
  assert.deepEqual(i.reports[0], { id: "7", name: "Rent Roll", category: 2, params: [{ key: "PropertyIDs", label: "Properties", type: "String", default: null, ids_of: "Property", multi: true }], terms: ["rent", "rentroll", "roll"] });
});
