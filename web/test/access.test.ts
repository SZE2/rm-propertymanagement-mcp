// write_access / the doctor's write section: what the login may change, from invented privilege rows (GETs only).
import { test } from "node:test";
import assert from "node:assert/strict";
import { makeCtx } from "../src/engine/context.ts";
import { accessReport, writeAccess } from "../src/engine/access.ts";

const P = (Description: string, f: Record<string, boolean>, PrivilegeCategoryID = "G1") => ({ Description, PrivilegeCategoryID, ...f });
const EFF = [P(" units ", { IsView: true, IsAdd: true, IsEdit: true }), P("Customers", { IsView: true, IsAdd: true }, "CustomersProspects"), P("Import Charges", { IsView: true }),
  P("Allow to credit customers", { IsOn: true }), P("User defined fields", { IsView: true, IsEdit: true }), P("Odd Thing", { IsDelete: true })];
const OFFERED = [P("Import Charges", { IsOn: true }), P("Issues", { IsView: true, IsAdd: true })];

function ctx(over: Record<string, { status: number; body: unknown }> = {}, props = "3") {
  const calls: string[] = [];
  const answers: Record<string, { status: number; body: unknown }> = { "/Current/EffectiveUserPrivileges": { status: 200, body: EFF }, "/Privileges": { status: 200, body: OFFERED },
    "/Properties": { status: 200, body: [{ PropertyID: 3 }, { PropertyID: 9 }] }, ...over };
  const c = makeCtx({ root: "/nowhere", env: { RM_WRITE_PROPERTIES: props }, rmGet: async (p) => { calls.push(p); const a = answers[p]; return { status: a.status, headers: new Headers(), text: JSON.stringify(a.body) }; } });
  return { c, calls };
}

test("OK / MISSING / UNKNOWN per action, enable wording, risky extras", async () => {
  const { c, calls } = ctx(), out = await accessReport(c);
  assert.match(out, /^OK +unit custom fields \(available, proven\): " units ": Edit/m);                       // matched trimmed, case-insensitive
  assert.match(out, /^MISSING tenant custom fields .*: enable "Customers": Edit \(admin screen: Tenants \/ Prospects > Tenants\) \(privilege group CustomersProspects\)$/m);
  assert.match(out, /^UNKNOWN add a note to a tenant .*"Customer History \/ Notes" is not in this login's privilege list/m);   // absent = UNKNOWN, not MISSING
  assert.match(out, /^UNKNOWN payments \(planned\): no Rent Manager privilege known/m);
  assert.match(out, /^UNKNOWN post a charge \(available, proven\) \(not yet verified live\): privilege "Customer transactions" is not in this login's privilege list \(admin screen: Receivables > Tenant transactions\) \(named by Rent Manager when it refused a live charge/m);   // learned from a refusal; the API does not list it
  assert.match(out, /^UNKNOWN recurring charges \(available\) \(not yet verified live\): the program's privilege is 'Recurring charges': Add \/ Edit/m);
  assert.match(out, /^UNKNOWN import charges .*reports "Import Charges" as View, but it only has an On setting/m);
  assert.match(out, /^OK +credit a tenant/m);
  assert.match(out, /^OK +properties: this login reaches 2 properties: 3 \(writable\), 9$/m);
  assert.match(out, /To enable in Rent Manager:\n- enable "Customers": Edit \(admin screen: Tenants \/ Prospects > Tenants\) \(privilege group CustomersProspects\)\n/);   // listed once for two actions
  assert.match(out, /More than this server needs \(consider turning off\):\n- "User defined fields": Edit \(privilege group G1\)\n- "Odd Thing": Delete \(privilege group G1\)$/);
  assert.deepEqual(calls.sort(), ["/Current/EffectiveUserPrivileges", "/Privileges", "/Properties"]);
});

test("a flag the privilege does not have in Rent Manager is UNKNOWN (the table may be wrong)", async () => {
  const { c } = ctx({ "/Privileges": { status: 200, body: [P("Customers", { IsView: true, IsAdd: true })] } });
  assert.match(await accessReport(c), /^UNKNOWN tenant custom fields .*"Customers" has no Edit setting/m);
});

test("privileges endpoint refused: says why, every action UNKNOWN, nothing to enable", async () => {
  const { c } = ctx({ "/Current/EffectiveUserPrivileges": { status: 500, body: { UserMessage: "Insufficient privileges. Required privilege: X." } } });
  const r = await writeAccess(c), out = await accessReport(c);
  assert.match(out, /^UNKNOWN the login's privileges could not be read \(\/Current\/EffectiveUserPrivileges: HTTP 500: Insufficient privileges\. Required privilege: X\.\)/m);
  assert.ok(!r.lines.some((l) => l.state === "OK" && !/properties/.test(l.text)) && !r.lines.some((l) => l.state === "MISSING"));
  assert.deepEqual([r.enable, r.extra], [[], []]);
});

test("no writable property: empty list, or a listed property the login does not reach", async () => {
  assert.match(await accessReport(ctx({}, "").c), /^MISSING nothing is writable: RM_WRITE_PROPERTIES in \.env is empty/m);
  const r = await writeAccess(ctx({}, "5").c);
  assert.ok(r.lines.some((l) => l.state === "MISSING" && /nothing is writable: none of RM_WRITE_PROPERTIES \(5\)/.test(l.text)));
  assert.match(await accessReport(ctx({ "/Properties": { status: 401, body: {} } }).c), /^UNKNOWN properties could not be read \(\/Properties: HTTP 401\)/m);
});

test("admin screen names follow the API name where known; none is guessed for the others", async () => {
  const out = await accessReport(ctx().c);
  assert.match(out, /^OK +unit custom fields \(available, proven\): " units ": Edit \(admin screen: Properties \/ Units > Units\) \(writes work/m);
  assert.match(out, /^OK +credit a tenant \(available, expected\) \(not yet verified live\): "Allow to credit customers": On \(admin screen: Receivables > Allow to credit tenants\) \(probably also "Customer transactions": Add/m);
  assert.match(out, /^OK +unit market rent .*: " units ": Edit \(admin screen: Properties \/ Units > Units\) \(not enough: a live POST was refused \(HTTP 403\).*'Modify market rent' \(admin screen: Recurring Charges \/ Market Rent > Modify market rent\)/m);
  assert.match(out, /^UNKNOWN import charges .*"Import Charges" as View/m);
  assert.doesNotMatch(out, /Import Charges.*admin screen/);
  const blind = await accessReport(ctx({ "/Current/EffectiveUserPrivileges": { status: 500, body: {} } }).c);
  assert.match(blind, /^UNKNOWN add a note to a tenant .*needs "Customer History \/ Notes": Add \(admin screen: History > Tenant History \/ Notes\)$/m);
  assert.match(blind, /^UNKNOWN add a note to a property .*needs "Property History \/ Notes": Add \(admin screen: History > Property History \/ Notes\)$/m);
  assert.match(blind, /^UNKNOWN create a service issue .*needs "Issues": Add \(admin screen: Service Manager > Issues\)$/m);
  assert.match(blind, /^UNKNOWN prospect custom fields \(available, proven\): needs "Prospects": Edit \(admin screen: Tenants \/ Prospects > Prospects\)$/m);
});
