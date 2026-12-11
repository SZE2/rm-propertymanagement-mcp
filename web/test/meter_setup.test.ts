// Meter setup (write branch, unproven): meter_types, add_meter and set_meter_type against an in-memory fake Rent Manager (invented data).
// Writes go through the real RmClient.write, so the rm.ts guard is exercised on every POST.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isInputRequiredResult } from "@modelcontextprotocol/server";
import { RmClient, RmError, writeScope } from "../src/rm.ts";
import { makeCtx } from "../src/engine/context.ts";
import { checkExpression, writeCall } from "../src/engine/write.ts";

type J = Record<string, any>;
const STAMP = { CreateDate: "2026-01-01T00:00:00", CreateUserID: 1, UpdateDate: "2026-01-01T00:00:00", UpdateUserID: 1 };
// type 7: MU-Plus, empty (in the list); type 8: MU-Plus, not in the list; type 1: standard
const PLUS0 = { Name: "Invented Plus", ShortName: "IP", IsMUPlus: true, DateRangeOptions: "DayAfterPreviousReadThroughCurrentRead", MinimumCharge: 0, IsPerDay: false, IsGraduated: false, ConversionFormula: "",
  IsRangeEqual: false, BaseRate: 0, BaseLine: 0, ExcessRate: 0, StatementPosition: "< Any >", Comments: "", UtilityTypeID: -1, DefaultUoM: -1, BillingUoM: -1, IsAutoConvertMeterUoMToBillingUoM: false, ConcurrencyID: 1, MetaTag: null, ...STAMP };

function fake() {
  const s = {
    units: new Map<number, J>([[20, { Name: "U20", PropertyID: 3 }], [21, { Name: "U21", PropertyID: 4 }], [22, { Name: "U22", PropertyID: 3 }]]),
    utilities: [{ UtilityID: 1, Name: "Electric", UtilityProperties: [{ UtilityPropertyID: 1, UtilityID: 1, PropertyID: 3 }] }, { UtilityID: 2, Name: "Water", UtilityProperties: [{ UtilityPropertyID: 2, UtilityID: 2, PropertyID: 4 }] }] as J[],
    types: [{ MeterTypeID: 1, Name: "Std", ShortName: "S", IsMUPlus: false }, { MeterTypeID: 7, Name: "Invented Plus", ShortName: "IP", IsMUPlus: true }, { MeterTypeID: 8, Name: "Other Plus", ShortName: "OP", IsMUPlus: true }] as J[],
    plus: new Map<number, J>([[7, { MeterTypeID: 7, ...PLUS0 }], [8, { MeterTypeID: 8, ...PLUS0, Name: "Other Plus" }]]),
    meters: [{ UtilityMeterReadingID: 50, UnitID: 22, UtilityID: 1, PropertyID: 3, MeterNumber: "E-22", MeterTypeID: 7, UseDefaultMeterType: false, PreviousReading: 5, PreviousReadingDate: "2026-01-01T00:00:00" }] as J[],
    vars: [] as J[], calcs: [] as J[], fields: [] as J[], hist: [] as J[], next: 900, posts: [] as { path: string; body: any }[],
    dropVar: 0,   // a server that removes that rate variable on every child POST
    rowDrops: false,   // a server whose POST /MeterTypesPlus (the whole row) also removes the type's rate variables
    copies: false,   // a server that ignores a child row's own id and adds a copy (an edit that creates)
    // like Rent Manager live (2026-12-11): a statement line sent at position o moves the other lines numbered o to n (n = how many there are) up by one
    renumber: true,
    ignoreOrder: false,   // a server that keeps an edited line's old number
  };
  const list = (rows: J[], q: Record<string, string>) => {
    const f = /^(\w+),eq,(.+)$/.exec(q.filters ?? ""), v = f && (/^\d+$/.test(f[2]) ? Number(f[2]) : f[2]);
    return rows.filter((x) => !f || x[f[1]] === v);
  };
  const getOne = (p: string, q: Record<string, string>): unknown => {
    let m: RegExpExecArray | null;
    if ((m = /^\/Units\/(\d+)$/.exec(p))) return s.units.get(Number(m[1])) ?? null;
    if ((m = /^\/Utilities\/(\d+)$/.exec(p))) return s.utilities.find((x) => x.UtilityID === Number(m![1])) ?? null;
    if ((m = /^\/MeterTypes\/(\d+)$/.exec(p))) return s.types.find((x) => x.MeterTypeID === Number(m![1])) ?? null;
    if ((m = /^\/MeterTypesPlus\/(\d+)$/.exec(p))) { const x = s.plus.get(Number(m[1])); return x ? (q.fields ? Object.fromEntries(q.fields.split(",").filter((k) => k in x).map((k) => [k, x[k]])) : x) : null; }
    if ((m = /^\/MeterTypesPlus\/(\d+)\/(\w+)$/.exec(p))) {
      const id = Number(m[1]), rows = m[2] === "MeterTypePlusRateVariables" ? s.vars : m[2] === "MeterTypePlusCalculations" ? s.calcs : s.fields;
      return rows.filter((x) => x.MeterTypeID === id).map((x) => (m![2] === "MeterTypePlusRateVariables" && !q.embeds ? { ...x, MeterTypePlusRates: undefined } : x));
    }
    if (p === "/UtilityMeterReadings") return list(s.meters, q);
    if (p === "/UtilityMeterReadingHistory") return list(s.hist, q);
    if (p === "/UtilityTypes") return [{ UtilityTypeID: 1, Name: "Water/Sewer" }, { UtilityTypeID: 3, Name: "Electric" }];
    if (p === "/UtilityUnitOfMeasures") return [{ UtilityUnitOfMeasureID: 1, Name: "Gallons" }, { UtilityUnitOfMeasureID: 7, Name: "Kilo-Watt Hour (kWh)" }];
    if (p === "/UtilityTypeUnitOfMeasures") return [{ UtilityTypeUnitOfMeasureID: 1, UtilityTypeID: 1, UtilityUnitOfMeasureID: 1 }, { UtilityTypeUnitOfMeasureID: 16, UtilityTypeID: 3, UtilityUnitOfMeasureID: 7 }];
    if (p === "/MeterTypes") return s.types;
    if (p === "/MeterTypesStandard") return [{ MeterTypeID: 1, FlatFee: 2.5, MinimumCharge: 0, UtilityTypeID: -1, DefaultUoM: -1, BillingUoM: -1 }];
    if (p === "/MeterTypeStandardCalculations") return [{ MeterTypeStandardCalculationID: 1, MeterTypeID: 1, Level: 9999999.99, Calculation: "C * 0" }];
    if (p === "/MeterTypeStandardVariables") return [];
    if ((m = /^\/MeterTypePlusRates\/(\d+)$/.exec(p))) return s.vars.flatMap((v) => v.MeterTypePlusRates).find((x: J) => x.MeterTypePlusRateID === Number(m![1])) ?? null;
    if (p === "/MeterTypesPlus") return [...s.plus.values()];
    if (p === "/MeterTypePlusRateVariables") return s.vars;
    if (p === "/MeterTypePlusCalculations") return s.calcs;
    if (p === "/MeterTypePlusStatementFields") return s.fields;
    throw new Error(`fake: no GET ${p}`);
  };
  const post = (p: string, body: J[]): unknown => {
    s.posts.push({ path: p, body });
    const it = body[0];
    if (p === "/UtilityMeterReadings") { const row = { UtilityMeterReadingID: ++s.next, ...it }; s.meters.push(row); return [row]; }
    if (p === "/MeterTypesPlus") { if (s.rowDrops) s.vars = []; s.plus.set(it.MeterTypeID, { ...it, ConcurrencyID: it.ConcurrencyID + 1, ...STAMP, UpdateDate: "2026-06-01T00:00:00" }); return [it]; }
    const rate = (x: J, vid: number) => ({ MeterTypePlusRateID: ++s.next, LowIncomeRate: null, Description: null, ...x, MeterTypePlusRateVariableID: vid, ...STAMP, ConcurrencyID: 1 });
    const rv = /^\/MeterTypePlusRateVariables\/(\d+)\/MeterTypePlusRates$/.exec(p);
    if (rv) {
      const v = s.vars.find((x) => x.MeterTypePlusRateVariableID === Number(rv[1]))!, old = v.MeterTypePlusRates.find((x: J) => x.MeterTypePlusRateID === it.MeterTypePlusRateID);
      if (old) Object.assign(old, it, { UpdateDate: "2026-12-11T09:00:00", ConcurrencyID: it.ConcurrencyID + 1 }); else v.MeterTypePlusRates.push(rate(it, v.MeterTypePlusRateVariableID));   // an edit, or added to the list
      return body;
    }
    const m = /^\/MeterTypesPlus\/(\d+)\/(\w+)$/.exec(p)!;
    if (m[2] === "MeterTypePlusRateVariables") {
      const rates = (it.MeterTypePlusRates as J[]).map((x) => rate(x, 0)), id = ++s.next;
      s.vars.push({ MeterTypePlusRateVariableID: id, MeterTypeID: it.MeterTypeID, Name: it.Name, MetaTag: null, MeterTypePlusRates: rates.map((x) => ({ ...x, MeterTypePlusRateVariableID: id })) });
      s.vars = s.vars.filter((x) => x.MeterTypePlusRateVariableID !== s.dropVar);
    } else if (m[2] === "MeterTypePlusCalculations") {
      const old = !s.copies && s.calcs.find((x) => x.MeterTypePlusCalculationID === it.MeterTypePlusCalculationID);
      if (old) Object.assign(old, it); else s.calcs.push({ Round: null, RoundingMethod: "Nearest", Description: null, MetaTag: null, ...it, MeterTypePlusCalculationID: ++s.next });
    } else {
      const old = !s.copies && s.fields.find((x) => x.MeterTypePlusStatementFieldID === it.MeterTypePlusStatementFieldID), rest = s.fields.filter((x) => x !== old && x.MeterTypeID === it.MeterTypeID);
      // an add: as seen live; a move (not seen live): the lines from the taken position up make room
      if (s.renumber && !old) for (const x of rest) if (x.SortOrder >= it.SortOrder && x.SortOrder <= rest.length) x.SortOrder++;
      if (s.renumber && old && rest.some((x) => x.SortOrder === it.SortOrder)) for (const x of rest) if (x.SortOrder >= it.SortOrder) x.SortOrder++;
      if (old) Object.assign(old, it, s.ignoreOrder ? { SortOrder: old.SortOrder } : {}); else s.fields.push({ Description: "", Title: "", MetaTag: null, ...it, MeterTypePlusStatementFieldID: ++s.next });
    }
    return body;
  };
  return { s, getOne, post };
}

const ENV = { RM_WRITE: "1", RM_WRITE_PROPERTIES: "3", RM_WRITE_METER_TYPES: "7", RM_WRITE_UNPROVEN: "1" };
function setup(env: Record<string, string> = ENV) {
  const f = fake(), R = mkdtempSync(path.join(tmpdir(), "rmm-"));
  const rm = new RmClient({ baseUrl: "http://rm.test", allow: /^\/x$/, writes: true, scope: writeScope(env), fetchImpl: (async (u: string, i: RequestInit) => new Response(JSON.stringify(f.post(new URL(u).pathname, JSON.parse(String(i.body)))))) as never });
  const ctx = makeCtx({ root: R, env, now: () => new Date(2026, 11, 11, 9),
    rmGet: async (p, params) => { const b = f.getOne(p, params as Record<string, string>); return b === null ? { status: 204, headers: new Headers(), text: "" } : { status: 200, headers: new Headers(), text: JSON.stringify(b) }; },
    rmWrite: (p, body) => rm.write("POST", p, "tok", body) });
  const forms: string[] = [];
  /** One tool call; a form is answered with yes (or no) and the call made again with that answer. */
  const call = async (name: string, args: J, yes = true): Promise<string> => {
    const r1 = await writeCall(ctx, name, args, undefined);
    if (!isInputRequiredResult(r1)) return (r1 as { content: { text: string }[] }).content[0].text;
    const key = Object.keys((r1 as { inputRequests: object }).inputRequests)[0];
    forms.push(JSON.parse(JSON.stringify(r1)).inputRequests[key].params.message);
    const r2 = await writeCall(ctx, name, args, { [key]: yes ? { action: "accept", content: { confirm: true } } : { action: "decline" } });
    return (r2 as { content: { text: string }[] }).content[0].text;
  };
  const log = () => { try { return readFileSync(path.join(R, "local", "write_log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)); } catch { return []; } };
  return { f, s: f.s, call, forms, log };
}
const M = { id: 20, utility: 1, meter_number: "E-20", meter_type: 7, previous_reading: "1234.5", previous_date: "2026-11-30" };

test("add_meter: the form names the unit, utility and meter; one POST of the fixed keys to /UtilityMeterReadings; read back; DONE; again: ALREADY WRITTEN; undo refused", async () => {
  const { s, call, forms, log } = setup();
  assert.equal(await call("add_meter", M), "DONE: unit 20 \"U20\" meter for utility 'Electric' added (confirmed by the user, read back from Rent Manager; id 901).");
  assert.deepEqual(s.posts, [{ path: "/UtilityMeterReadings", body: [{ UtilityID: 1, PropertyID: 3, MeterNumber: "E-20", MeterTypeID: 7, UseDefaultMeterType: false, PreviousReading: 1234.5, PreviousReadingDate: "2026-11-30T00:00:00", UnitID: 20 }] }]);
  assert.equal(forms[0], "Rent Manager change, please confirm:\nunit 20 \"U20\" (property 3)\nMeter for utility 'Electric'\nNow: (nothing: a new entry)\nNew: meter E-20, type 'Invented Plus' (7), previous reading 1234.5 on 2026-11-30\n" +
    "The unit gets meter type 7 itself (not the property's default type).\nA meter cannot be removed through Rent Manager's API, and this server does not remove it.");
  assert.equal(await call("add_meter", M), "ALREADY WRITTEN: unit 20 \"U20\": the meter is there (UtilityMeterReadingID 901).");
  assert.deepEqual(log().map((l) => [l.action, l.result, l.ref]), [["add_meter", "written", 901]]);
  assert.match(await call("undo_last_write", {}), /^NOT RUN: a meter cannot be removed through Rent Manager's API/);
  assert.equal(s.posts.length, 1);
});

test("add_meter: refused before any form with nothing sent", async () => {
  const { s, call, forms } = setup();
  for (const [a, re] of [[{ ...M, id: 21 }, /is on property 4, which is not a test property/], [{ ...M, utility: 2 }, /utility 'Water' \(2\) is not linked to property 3/], [{ ...M, utility: 5 }, /No utility 5/],
    [{ ...M, id: 22, meter_number: "E-99" }, /unit 22 already has a meter for utility 'Electric' \(UtilityMeterReadingID 50, meter E-22\)/], [{ ...M, meter_number: "e-22" }, /meter number 'e-22' is already used \(UtilityMeterReadingID 50, unit 22\)/],
    [{ ...M, meter_number: "A,B" }, /meter number 'A,B' is not accepted/], [{ ...M, previous_reading: "-1" }, /previous reading '-1' is not accepted/], [{ ...M, previous_reading: "1.23456" }, /is not accepted/],
    [{ ...M, previous_date: "2026-12-12" }, /not in the future/], [{ ...M, meter_type: 99 }, /No meter type 99/], [{ ...M, confirm: true }, /add_meter takes only .* \(not confirm\)/]] as const) {
    const out = await call("add_meter", a);
    assert.match(out, /^NOT RUN: /, JSON.stringify(a) + out); assert.match(out, re, out);
  }
  assert.equal(forms.length, 0); assert.equal(s.posts.length, 0);
  const off = setup({ RM_WRITE: "1", RM_WRITE_PROPERTIES: "3" });   // unproven: off without RM_WRITE_UNPROVEN
  assert.match(await off.call("add_meter", M), /^NOT RUN: add_meter is not yet verified against Rent Manager and is switched off/);
});

test("rm.ts: a new meter row only with the fixed keys, an explicit type, on a listed property", async () => {
  const sent: string[] = [], rm = new RmClient({ baseUrl: "http://rm.test", allow: /^\/x$/, writes: true, scope: { properties: ["3"], meterTypes: [] }, fetchImpl: (async (u: string) => { sent.push(u); return new Response("[]"); }) as never });
  const row = { UtilityID: 1, PropertyID: 3, UnitID: 20, MeterNumber: "E-20", MeterTypeID: 7, UseDefaultMeterType: false, PreviousReading: 1, PreviousReadingDate: "2026-11-30T00:00:00" };
  for (const b of [{ ...row, PropertyID: 4 }, { ...row, UseDefaultMeterType: true }, { ...row, CurrentReading: 5 }, { ...row, MeterNumber: " " }, { ...row, MeterTypeID: 0 }, { ...row, PreviousReading: -1 }, (({ PreviousReadingDate: _, ...x }) => x)(row)])
    await assert.rejects(rm.write("POST", "/UtilityMeterReadings", "t", [b]), RmError, JSON.stringify(b));
  await assert.rejects(rm.write("POST", "/UtilityMeterReadings", "t", [row, row]), RmError);
  assert.equal(sent.length, 0);
  assert.equal((await rm.write("POST", "/UtilityMeterReadings", "t", [row])).status, 200);
  assert.equal(sent.length, 1);
});

// the intended first live run, with invented names and numbers
const T = { id: 7 };
test("set_meter_type: units, three rate variables (5 decimals survive), three calculation rows ending in Post, a statement field; each one form, one POST, read back; meter_types shows it", async () => {
  const { s, call, forms, log } = setup();
  assert.equal(await call("set_meter_type", { ...T, part: "uom", utility_type: "electric", uom: "Kilo-Watt Hour (kWh)" }),
    "DONE: meter_type 7 \"Invented Plus\" utility type and units changed from '(not set)' to 'utility type 3, meter unit 7, billing unit 7' (confirmed by the user, read back from Rent Manager).");
  const { CreateDate: _a, CreateUserID: _b, UpdateDate: _c, UpdateUserID: _d, MetaTag: _e, ...row } = PLUS0;
  assert.deepEqual(s.posts[0], { path: "/MeterTypesPlus", body: [{ MeterTypeID: 7, ...row, UtilityTypeID: 3, DefaultUoM: 7, BillingUoM: 7 }] });
  assert.match(forms[0], /^Rent Manager change, please confirm:\nmeter_type 7 "Invented Plus" \(meter type 7\)\nUtility type and units\nNow: \(not set\)\nNew: utility type 3, meter unit 7, billing unit 7 \(Electric, Kilo-Watt Hour \(kWh\) read and billed\)\nThe whole meter_type row is sent back as read/);
  for (const [v, rate] of [["energy", "0.12345"], ["delivery", "0.04321"], ["fee", "4.5"]])
    assert.match(await call("set_meter_type", { ...T, part: "rate_variable", variable: v, date: "2026-12-01", rate }), new RegExp(`^DONE: meter_type 7 "Invented Plus" rate variable '${v}' added .*id \\d+\\)\\.$`));
  assert.deepEqual(s.posts[1].body, [{ Name: "energy", MeterTypePlusRates: [{ Date: "2026-12-01T00:00:00", StandardRate: 0.12345 }], MeterTypeID: 7 }]);
  assert.equal(s.vars[0].MeterTypePlusRates[0].StandardRate, 0.12345);   // 5 decimals sent as a number and read back equal
  assert.match(forms[2], /Rate variables now \(1\):\n  energy: from 2026-12-01: 0\.12345\n/);
  for (const [result, expression] of [["Charge1", "C * RateBlend('energy')"], ["Charge2", "C*RateBlend('Delivery')"], ["Post", "Charge1 + Charge2 + Rate('fee')"]])
    assert.match(await call("set_meter_type", { ...T, part: "calculation", result, expression, ...(result === "Post" ? { round: 2 } : {}) }), /^DONE: .* calculation row \d added/);
  assert.deepEqual(s.posts.slice(4).map((p) => p.body[0]), [{ VariableName: "Charge1", Calculation: "C * RateBlend('energy')", SortOrder: 1, MeterTypeID: 7 }, { VariableName: "Charge2", Calculation: "C*RateBlend('Delivery')", SortOrder: 2, MeterTypeID: 7 },
    { VariableName: "Post", Calculation: "Charge1 + Charge2 + Rate('fee')", SortOrder: 3, Round: 2, RoundingMethod: "Nearest", MeterTypeID: 7 }]);
  assert.match(await call("set_meter_type", { ...T, part: "statement_field", value: "charge1", title: "Energy" }), /^NOT RUN: title 'Energy' is rate variable 'energy''s name \(ignoring case\).* use a different title, e\.g\. with a category prefix/);
  assert.match(await call("set_meter_type", { ...T, part: "statement_field", value: "charge1", title: "Supply - Energy" }), /^DONE: .* statement field 1 added/);
  assert.deepEqual(s.posts.at(-1)!.body, [{ Description: "", Title: "Supply - Energy", Value: "Charge1", SortOrder: 1, MeterTypeID: 7 }]);
  assert.equal(log().filter((l) => l.result === "written").length, 8);
  const mt = await call("meter_types", { id: 7 });
  assert.equal(mt, "Meter types (1), id | name | short name | kind; set_meter_type may change: 7:\n7 | Invented Plus | IP | MU-Plus\n  utility type Electric, meter unit Kilo-Watt Hour (kWh), billing unit Kilo-Watt Hour (kWh); date range DayAfterPreviousReadThroughCurrentRead\n" +
    "  rate variable 902 energy: from 2026-12-01: 0.12345\n  rate variable 904 delivery: from 2026-12-01: 0.04321\n  rate variable 906 fee: from 2026-12-01: 4.5\n" +
    "  calculation 1. Charge1 = C * RateBlend('energy')\n  calculation 2. Charge2 = C*RateBlend('Delivery')\n  calculation 3. Post = Charge1 + Charge2 + Rate('fee') (round 2 Nearest)\n  statement field 1.  | Supply - Energy | Charge1");
  assert.match(await call("meter_types", {}), /\n1 \| Std \| S \| Standard\n  utility type \(not set\), meter unit \(not set\), billing unit \(not set\); flat charge 2\.5, minimum charge 0\n  calculation up to 9999999\.99: C \* 0\n/);
  // once rows exist the units are not set again; rows are not added after Post (before it: see the insert test)
  assert.match(await call("set_meter_type", { ...T, part: "uom", utility_type: "3", uom: "7" }), /^NO CHANGE: /);
  s.plus.get(7)!.UtilityTypeID = -1;
  assert.match(await call("set_meter_type", { ...T, part: "uom", utility_type: "3", uom: "7" }), /^NOT RUN: meter type 7 already has 3 rate variables, 3 calculation rows and 1 statement fields/);
  assert.match(await call("set_meter_type", { ...T, part: "calculation", result: "Extra", expression: "1", order: 4 }), /^NOT RUN: Post is the last row \(3\); a new row goes at 3 or before/);
  assert.equal(s.posts.length, 8);
});

test("set_meter_type rate: a current rate, then a later-dated one (the first of next month) on the same variable; only the new rate row is posted under the variable; earlier, same date, unknown variable refused; posted history limits it", async () => {
  const { s, call, forms } = setup();
  await call("set_meter_type", { ...T, part: "rate_variable", variable: "energy", date: "2026-12-01", rate: "0.1" });
  const v = s.vars[0], vid = v.MeterTypePlusRateVariableID;
  assert.match(await call("set_meter_type", { ...T, part: "rate", variable: "ENERGY", date: "2027-01-01", rate: "0.11111", low_income_rate: "0.05" }), /^DONE: meter_type 7 "Invented Plus" rate of 'energy' from 2027-01-01 added/);
  assert.deepEqual(s.posts[1], { path: `/MeterTypePlusRateVariables/${vid}/MeterTypePlusRates`, body: [{ MeterTypePlusRateVariableID: vid, Date: "2027-01-01T00:00:00", StandardRate: 0.11111, LowIncomeRate: 0.05 }] });
  assert.equal(v.MeterTypePlusRates.length, 2);
  assert.match(forms[1], /\nNew: from 2027-01-01: 0\.11111, low income 0\.05\n.*Only the new rate row is sent; its 1 dated rates are not sent, edited or deleted/s);
  for (const [a, re] of [[{ date: "2026-11-01", rate: 1 }, /latest rate is from 2027-01-01; a date before it is refused/], [{ date: "2027-01-01", rate: 1 }, /already has a rate from 2027-01-01 .* or correct that row with edit: \d+ while no reading is posted/],
    [{ date: "2027-02-01", rate: "0.123456" }, /up to 5 decimals/], [{ variable: "nope", date: "2027-02-01", rate: 1 }, /no rate variable 'nope'/]] as const) {
    const out = await call("set_meter_type", { ...T, part: "rate", variable: "energy", ...a });
    assert.match(out, re, out);
  }
  assert.match(await call("set_meter_type", { ...T, part: "rate", variable: "energy", date: "2027-01-01", rate: "0.11111", low_income_rate: "0.05" }), /^ALREADY WRITTEN: /);
  // posted readings up to 2027-02-15: a rate inside the billed period is refused, a later one allowed; every other part refused
  s.hist.push({ UtilityMeterReadingHistoryID: 1, MeterTypeID: 7, CurrentReadingDate: "2027-02-15T00:00:00" });
  assert.match(await call("set_meter_type", { ...T, part: "rate", variable: "energy", date: "2027-02-01", rate: 1 }), /readings posted up to 2027-02-15; a rate from 2027-02-01 would fall in a billed period/);
  assert.match(await call("set_meter_type", { ...T, part: "rate_variable", variable: "x", date: "2027-03-01", rate: 1 }), /^NOT RUN: meter type 7 has 1 posted readings/);
  assert.match(await call("set_meter_type", { ...T, part: "rate", variable: "energy", date: "2027-03-01", rate: 1 }), /^DONE: /);
  assert.equal(s.posts.length, 3);
});

test("set_meter_type: refused before any form: type not listed / standard / list empty / unproven off, bad part, names, expressions, order, statement value", async () => {
  const { s, call, forms } = setup();
  await call("set_meter_type", { ...T, part: "rate_variable", variable: "energy", date: "2026-12-01", rate: "0.1" });
  await call("set_meter_type", { ...T, part: "calculation", result: "Charge1", expression: "C * RateBlend('energy')" });
  const n = s.posts.length, f0 = forms.length;
  for (const [a, re] of [[{ id: 8, part: "rate_variable", variable: "x", date: "2026-12-01", rate: 1 }, /meter_type 8 is meter type 8, which is not listed in RM_WRITE_METER_TYPES/],
    [{ id: 1, part: "uom", utility_type: "3", uom: "7" }, /No meter_type 1 \(or this login cannot see it\)/], [{ ...T, part: "delete" }, /part must be uom, rate_variable, rate, calculation, statement_field/],
    [{ ...T, part: "uom", utility_type: "Water/Sewer", uom: "kwh" }, /no unit of measure 'kwh'/], [{ ...T, part: "uom", utility_type: "1", uom: "7" }, /unit 'Kilo-Watt Hour \(kWh\)' is not a unit of utility type 'Water\/Sewer'/],
    [{ ...T, part: "rate_variable", variable: "Energy", date: "2026-12-01", rate: 1 }, /already has a rate variable 'energy'; add a dated rate to it with part rate/],
    [{ ...T, part: "rate_variable", variable: "charge1", date: "2026-12-01", rate: 1 }, /already the result name of a calculation row/], [{ ...T, part: "rate_variable", variable: "Post", date: "2026-12-01", rate: 1 }, /not C or Post/],
    [{ ...T, part: "rate_variable", variable: "1x", date: "2026-12-01", rate: 1 }, /variable name '1x' is not accepted/], [{ ...T, part: "rate_variable", variable: "x", date: "2026-13-01", rate: 1 }, /is not a date/],
    [{ ...T, part: "rate_variable", variable: "x", date: "2026-12-01", rate: 1, order: 2 }, /part rate_variable takes only .* \(not order\)/],
    [{ ...T, part: "calculation", result: "Post", expression: "C * RateBlend(energy)" }, /RateBlend takes the rate variable's name in single quotes/], [{ ...T, part: "calculation", result: "Post", expression: "C * Rate('nope')" }, /no rate variable 'nope'/],
    [{ ...T, part: "calculation", result: "Post", expression: "Charge9 + 1" }, /'Charge9' is not C or the result of an earlier row/], [{ ...T, part: "calculation", result: "Post", expression: "Max(C, 1)" }, /'Max' is not C or the result/],
    [{ ...T, part: "calculation", result: "Post", expression: "C * ; 1" }, /';' is not allowed/], [{ ...T, part: "calculation", result: "Post", expression: "(C * 2" }, /incomplete/], [{ ...T, part: "calculation", result: "Post", expression: "C 2" }, /where an operator/],
    [{ ...T, part: "calculation", result: "Post", expression: "C", order: 1 }, /Post must stay the last row \(after this change Charge1 would come after it\)/],
    [{ ...T, part: "calculation", result: "Post", expression: "C", order: 0 }, /order 0 is not accepted: a whole number from 1 to 9999/], [{ ...T, part: "calculation", result: "charge1", expression: "C" }, /'charge1' is already a result name/],
    [{ ...T, part: "calculation", result: "Energy", expression: "C" }, /result name 'Energy' is a case-insensitive clash with rate variable 'energy'; choose a different result name/],
    [{ ...T, part: "calculation", result: "Post", expression: "C", round: 9 }, /round is the number of decimals/], [{ ...T, part: "calculation", result: "Post", expression: "C", rounding: "Up" }, /goes with round/],
    [{ ...T, part: "statement_field", value: "nothing" }, /value 'nothing' is not C or a calculation result/]] as const) {
    const out = await call("set_meter_type", a);
    assert.match(out, /^NOT RUN: /, out); assert.match(out, re, out);
  }
  assert.equal(s.posts.length, n); assert.equal(forms.length, f0);
  for (const env of [{ ...ENV, RM_WRITE_METER_TYPES: "" }, { ...ENV, RM_WRITE_UNPROVEN: "" }]) {
    const o = setup(env), out = await o.call("set_meter_type", { ...T, part: "rate_variable", variable: "x", date: "2026-12-01", rate: 1 });
    assert.match(out, /^NOT RUN: .*(not listed in RM_WRITE_METER_TYPES \(empty: every meter type write is refused\)|switched off \(RM_WRITE_UNPROVEN\))/, out);
    assert.equal(o.s.posts.length, 0);
  }
  assert.equal((await setup().call("set_meter_type", { ...T, part: "rate_variable", variable: "x", date: "2026-12-01", rate: 1 }, false)), "NOT WRITTEN: the user did not confirm. Nothing was sent; meter_type 7 \"Invented Plus\" rate variable 'x' is unchanged.");
});

test("set_meter_type: a POST that also removed another rate variable is an ERROR naming it (logged failed)", async () => {
  const { s, call, log } = setup();
  await call("set_meter_type", { ...T, part: "rate_variable", variable: "a", date: "2026-12-01", rate: 1 });
  s.dropVar = s.vars[0].MeterTypePlusRateVariableID;
  const out = await call("set_meter_type", { ...T, part: "rate_variable", variable: "b", date: "2026-12-01", rate: 2 });
  assert.match(out, /^ERROR: Rent Manager answered HTTP 200; rate variable 'b' now reads 'b: from 2026-12-01: 2; REMOVED: vars \d+'/, out);
  assert.equal(log().at(-1).result, "failed");
});

test("rm.ts: meter type writes only for listed types, one row of known keys, a new rate variable with its one rate, a new rate row alone under its variable", async () => {
  const sent: string[] = [], rm = new RmClient({ baseUrl: "http://rm.test", allow: /^\/x$/, writes: true, scope: { properties: [], meterTypes: ["7"] }, fetchImpl: (async (u: string) => { sent.push(u); return new Response("[]"); }) as never });
  const v = { Name: "a", MeterTypeID: 7, MeterTypePlusRates: [{ Date: "2026-12-01T00:00:00", StandardRate: 1 }] }, old = { MeterTypePlusRateID: 5, Date: "2026-11-01T00:00:00", StandardRate: 1 }, rt = { MeterTypePlusRateVariableID: 4, Date: "2027-01-01T00:00:00", StandardRate: 0.12345 };
  const bad: [string, unknown][] = [["/MeterTypesPlus/8/MeterTypePlusRateVariables", [{ ...v, MeterTypeID: 8 }]], ["/MeterTypesPlus/7/MeterTypePlusRateVariables", [{ ...v, MeterTypeID: 8 }]],
    ["/MeterTypesPlus/7/MeterTypePlusRateVariables", [{ ...v, MeterTypePlusRates: [] }]], ["/MeterTypesPlus/7/MeterTypePlusRateVariables", [{ ...v, MeterTypePlusRates: [...v.MeterTypePlusRates, ...v.MeterTypePlusRates] }]],
    ["/MeterTypesPlus/7/MeterTypePlusRateVariables", [{ ...v, MeterTypePlusRates: [old, ...v.MeterTypePlusRates] }]],   // a new variable carries only its new rate
    ["/MeterTypesPlus/7/MeterTypePlusRateVariables", [{ ...v, MeterTypePlusRateVariableID: 4 }]],   // an existing variable is not posted again
    ["/MeterTypePlusRateVariables/4/MeterTypePlusRates", [old]], ["/MeterTypePlusRateVariables/4/MeterTypePlusRates", [{ ...rt, MeterTypePlusRateVariableID: 5 }]],
    ["/MeterTypePlusRateVariables/4/MeterTypePlusRates", [rt, rt]], ["/MeterTypePlusRateVariables/4/MeterTypePlusRates", [{ ...rt, StandardRate: "1" }]], ["/MeterTypePlusRateVariables/4/MeterTypePlusRates", [{ ...rt, ConcurrencyID: 1 }]],
    ["/MeterTypePlusRateVariables/4/MeterTypePlusRates", [{ Date: rt.Date }]],
    ["/MeterTypesPlus/7/MeterTypePlusRateVariables", [{ ...v, Surprise: 1 }]], ["/MeterTypesPlus/7/MeterTypePlusRateVariables", [v, v]],
    ["/MeterTypesPlus/7/MeterTypePlusCalculations", [{ MeterTypeID: 7, MeterTypePlusCalculationID: 0, VariableName: "Post", Calculation: "C" }]],   // an edit's own id is positive
    ["/MeterTypesPlus/7/MeterTypePlusCalculations", [{ MeterTypeID: 7, MeterTypePlusCalculationID: "3", VariableName: "Post", Calculation: "C" }]],
    ["/MeterTypesPlus/7/MeterTypePlusCalculations", [{ MeterTypeID: 7, MeterTypePlusCalculationID: 3, VariableName: "Post" }, { MeterTypeID: 7, MeterTypePlusCalculationID: 4, VariableName: "X" }]],   // one row
    ["/MeterTypesPlus/7/MeterTypePlusStatementFields", [{ MeterTypeID: 7, MeterTypePlusCalculationID: 3, Title: "x" }]],   // another list's id
    ["/MeterTypesPlus/8/MeterTypePlusStatementFields", [{ MeterTypeID: 8, MeterTypePlusStatementFieldID: 3, Title: "x" }]],
    ["/MeterTypePlusRateVariables/4/MeterTypePlusRates", [{ ...old, MeterTypePlusRateVariableID: 4, ...STAMP }]],   // an existing rate: every stamp, ConcurrencyID too
    ["/MeterTypePlusRateVariables/4/MeterTypePlusRates", [{ ...old, MeterTypePlusRateVariableID: 5, ...STAMP, ConcurrencyID: 1 }]],
    ["/MeterTypePlusRateVariables/4/MeterTypePlusRates", [{ ...old, ...STAMP, ConcurrencyID: 1 }]],   // an existing rate names its variable ["/MeterTypesPlus/7/MeterTypePlusStatementFields", [{ MeterTypeID: 7, Value: { x: 1 } }]],
    ["/MeterTypesPlus", [{ MeterTypeID: 8, Name: "x" }]], ["/MeterTypesPlus", [{ MeterTypeID: 7, Name: "x", MeterTypePlusCalculations: [] }]], ["/MeterTypesPlus", [{ MeterTypeID: 7 }]],
    ["/MeterTypesPlus/7/MeterTypePlusRates", [v]], ["/MeterTypePlusRates", [v.MeterTypePlusRates[0]]], ["/MeterTypesStandard", [{ MeterTypeID: 7, Name: "x" }]]];
  for (const [p, b] of bad) await assert.rejects(rm.write("POST", p, "t", b), RmError, `${p} ${JSON.stringify(b)}`);
  assert.equal(sent.length, 0);
  for (const [p, b] of [["/MeterTypesPlus/7/MeterTypePlusRateVariables", [v]], ["/MeterTypePlusRateVariables/4/MeterTypePlusRates", [rt]],
    ["/MeterTypesPlus/7/MeterTypePlusCalculations", [{ MeterTypeID: 7, VariableName: "Post", Calculation: "C", SortOrder: 1, Round: null }]], ["/MeterTypesPlus", [{ MeterTypeID: 7, Name: "x", DefaultUoM: 7 }]],
    ["/MeterTypesPlus/7/MeterTypePlusCalculations", [{ MeterTypeID: 7, MeterTypePlusCalculationID: 3, VariableName: "Post", Calculation: "C", SortOrder: 2 }]],
    ["/MeterTypesPlus/7/MeterTypePlusStatementFields", [{ MeterTypeID: 7, MeterTypePlusStatementFieldID: 3, Title: "x", Value: "Post", SortOrder: 1 }]],
    ["/MeterTypePlusRateVariables/4/MeterTypePlusRates", [{ ...old, MeterTypePlusRateVariableID: 4, ...STAMP, ConcurrencyID: 1 }]]] as const)
    await rm.write("POST", p, "t", b);
  assert.equal(sent.length, 7);
});

test("checkExpression: the allowed grammar", () => {
  assert.equal(checkExpression("  (C * 7.48052) /  100 ", [], []), "(C * 7.48052) / 100");
  assert.equal(checkExpression("-C + RateBlend ( 'Energy' )", ["energy"], []), "-C + RateBlend ( 'Energy' )");
  assert.equal(checkExpression("a1 * (b - 2)", [], ["A1", "b"]), "a1 * (b - 2)");
  for (const e of ["", "C +", "C )", "()", "C ** 2", "Rate('x')", "C $ 2", "C * Rate(\"energy\")", "If(C, 1, 2)"]) assert.throws(() => checkExpression(e, ["energy"], []), /./, e);
});

test("set_meter_type comment: replaces the comment with the whole row as read (children present, checked after); form Now/New; undo puts it back; allowed after posting; a save that dropped rows is an ERROR", async () => {
  const { s, call, forms, log } = setup();
  await call("set_meter_type", { ...T, part: "rate_variable", variable: "energy", date: "2026-12-01", rate: "0.1" });
  s.hist.push({ UtilityMeterReadingHistoryID: 1, MeterTypeID: 7, CurrentReadingDate: "2026-12-05T00:00:00" });
  const text = "Rates: https://example.com/tariff\nFee: https://example.com/fees";
  assert.equal(await call("set_meter_type", { ...T, part: "comment", comment: text }), `DONE: meter_type 7 "Invented Plus" comment changed from '' to '${text}' (confirmed by the user, read back from Rent Manager).`);
  assert.equal(s.posts[1].path, "/MeterTypesPlus");
  assert.equal(s.posts[1].body[0].Comments, text);
  assert.equal(s.posts[1].body[0].UtilityTypeID, -1);   // every other field as read
  assert.match(forms[1], /\nComment\nNow: \(empty\)\nNew: Rates: https:\/\/example\.com\/tariff\nFee: .*\nRate variables now \(1\):\n  energy: .*Whether these rows survive/s);
  assert.equal(await call("set_meter_type", { ...T, part: "comment", comment: text }), `NO CHANGE: meter_type 7 "Invented Plus": the comment is already '${text}'.`);
  assert.match(await call("undo_last_write", {}), /^DONE: meter_type 7 "Invented Plus" comment changed from 'Rates: .*' to ''/s);
  assert.match(forms.at(-1)!, /^Undo of the write made /);
  assert.equal(s.plus.get(7)!.Comments, "");
  assert.match(await call("set_meter_type", { ...T, part: "comment", comment: "x".repeat(1001) }), /^NOT RUN: the comment is not accepted: up to 1000 characters/);
  s.rowDrops = true;
  assert.match(await call("set_meter_type", { ...T, part: "comment", comment: "new" }), /^ERROR: Rent Manager answered HTTP 200; comment now reads 'new; REMOVED: vars \d+'/);
  assert.deepEqual(log().map((l) => l.result), ["written", "written", "written", "failed"]);
});

// an invented type shaped like the live one: rate variables a, b, c; rows A, B, Post; two statement lines
function shaped() {
  const o = setup(), { s } = o;
  s.vars = ["a", "b", "c"].map((n, i) => ({ MeterTypePlusRateVariableID: 10 + i, MeterTypeID: 7, Name: n, MetaTag: null,
    MeterTypePlusRates: [{ MeterTypePlusRateID: 20 + i, MeterTypePlusRateVariableID: 10 + i, Date: "2026-05-01T00:00:00", StandardRate: 0.01 * (i + 1), LowIncomeRate: null, Description: null, ...STAMP, ConcurrencyID: 1 }] }));
  s.calcs = [["A", "C * RateBlend('a')"], ["B", "C * RateBlend('b')"], ["Post", "A + B"]].map(([n, e], i) => ({ MeterTypePlusCalculationID: 30 + i, MeterTypeID: 7, VariableName: n, Calculation: e, Round: 2, RoundingMethod: "Nearest", Description: "", SortOrder: i + 1, MetaTag: null }));
  s.fields = [["Line A", "A"], ["Line B", "B"]].map(([t, v], i) => ({ MeterTypePlusStatementFieldID: 40 + i, MeterTypeID: 7, Description: "", Title: t, Value: v, SortOrder: i + 1, MetaTag: null }));
  return o;
}
const calc = (n: string) => (s: J) => s.calcs.find((x: J) => x.VariableName === n);

test("set_meter_type edits: retitle a line (undo puts it back), insert two subtotals before Post (Post moves up, each step in the form), Post's expression; bodies carry the row's id", async () => {
  const { s, call, forms, log } = shaped();
  // (a) retitle: one row with its id, every field as read but Title
  assert.equal(await call("set_meter_type", { ...T, part: "statement_field", edit: "40", title: "Group - Line A" }), "DONE: meter_type 7 \"Invented Plus\" statement field 40 changed from '1.  | Line A | A' to '1.  | Group - Line A | A' (confirmed by the user, read back from Rent Manager).\nStatement lines now: 1. Group - Line A; 2. Line B");
  assert.deepEqual(s.posts[0], { path: "/MeterTypesPlus/7/MeterTypePlusStatementFields", body: [{ MeterTypePlusStatementFieldID: 40, MeterTypeID: 7, Description: "", Title: "Group - Line A", Value: "A", SortOrder: 1 }] });
  assert.match(forms[0], /\nStatement field 40\nNow: 1\.  \| Line A \| A\nNew: 1\.  \| Group - Line A \| A\n.*Only this row is sent, with its id/s);
  assert.match(await call("undo_last_write", {}), /^DONE: .* statement field 40 changed from '1\.  \| Group - Line A \| A' to '1\.  \| Line A \| A'/);
  assert.equal(await call("set_meter_type", { ...T, part: "statement_field", edit: "line a", title: "Line A" }), "NO CHANGE: meter_type 7 \"Invented Plus\": statement field 40 is already 1.  | Line A | A.");
  // (b) a subtotal before Post: Post (3) moves to 4 first, then the new row at 3; one form lists both
  const n = s.posts.length;
  assert.match(await call("set_meter_type", { ...T, part: "calculation", result: "Sub1", expression: "A + B" }), /^DONE: 2 changes written and read back:\n1\. .*calculation row 32 position \(moved up for the new row\): '3\. Post = A \+ B \(round 2 Nearest\)' -> '4\. Post = A \+ B \(round 2 Nearest\)'\n2\. .*calculation row 3: added \(id \d+\)/);
  assert.match(forms.at(-1)!, /^Rent Manager changes \(2\), please confirm all or none:\n\| # .*\n\|---.*\n\| 1 \| .*calculation row 32 position.*\| 3\. Post = A \+ B .*\| 4\. Post = A \+ B .*\n\| 2 \| .*calculation row 3 +\| \(nothing: a new entry\) +\| 3\. Sub1 = A \+ B .*\n.*First this row moves up by one .*: Post\./s);
  assert.deepEqual(s.posts.slice(n).map((p) => p.body[0]), [{ MeterTypePlusCalculationID: 32, MeterTypeID: 7, VariableName: "Post", Calculation: "A + B", Round: 2, RoundingMethod: "Nearest", Description: "", SortOrder: 4 },
    { VariableName: "Sub1", Calculation: "A + B", SortOrder: 3, MeterTypeID: 7 }]);
  await call("set_meter_type", { ...T, part: "calculation", result: "Sub2", expression: "C * RateBlend('c')" });
  assert.deepEqual(s.calcs.map((x) => `${x.SortOrder} ${x.VariableName}`).sort(), ["1 A", "2 B", "3 Sub1", "4 Sub2", "5 Post"]);
  // (c) Post's expression
  assert.match(await call("set_meter_type", { ...T, part: "calculation", edit: "post", expression: "Sub1 + Sub2" }), /^DONE: .* calculation row 32 'Post' changed from '5\. Post = A \+ B \(round 2 Nearest\)' to '5\. Post = Sub1 \+ Sub2 \(round 2 Nearest\)'/);
  assert.deepEqual(s.posts.at(-1)!.body, [{ MeterTypePlusCalculationID: 32, MeterTypeID: 7, VariableName: "Post", Calculation: "Sub1 + Sub2", Round: 2, RoundingMethod: "Nearest", Description: "", SortOrder: 5 }]);
  assert.equal(log().filter((l) => l.result === "written").length, 7);   // retitle, its undo, 2 + 2 insert steps, Post
  assert.match(await call("undo_last_write", {}), /^DONE: .* changed from '5\. Post = Sub1 \+ Sub2 .*' to '5\. Post = A \+ B/);
});

test("set_meter_type edits: every row re-checked in the new order; renames, taken positions, rows after Post refused; an insert stopped half-way continues", async () => {
  const { s, call, forms } = shaped();
  for (const [a, re] of [[{ part: "calculation", edit: "A", expression: "B + 1" }, /row 1 A would not be valid: 'B' is not C or the result of an earlier row/],
    [{ part: "calculation", edit: "Post", order: 0 }, /order 0 is not accepted/], [{ part: "calculation", edit: "B", order: 9 }, /Post must stay the last row \(after this change B would come after it\)/],
    [{ part: "calculation", edit: "A", order: 2 }, /position 2 is taken by calculation row 31 B; an existing row moves only to a free position \(e\.g\. 4\)/],
    [{ part: "calculation", edit: "A", result: "Alpha" }, /renaming a result \('A' to 'Alpha'\) is not done here/], [{ part: "calculation", edit: "Nope", round: 1 }, /no calculation row 'Nope' \(rows: 30 A, 31 B, 32 Post\)/],
    [{ part: "calculation", edit: "A", rounding: "Sideways" }, /rounding is Nearest, Down or Up/], [{ part: "calculation", edit: "A", expression: "Rate('zz')" }, /no rate variable 'zz'/],
    [{ part: "calculation", result: "Late", expression: "1", order: 4 }, /Post is the last row \(3\)/], [{ part: "calculation", result: "First", expression: "A", order: 1 }, /row 2 A would not be valid|'A' is not C or the result of an earlier row/],
    [{ part: "rate_variable", edit: "a", variable: "z" }, /renaming a rate variable is not done here/],
    [{ part: "statement_field", edit: "Line A", title: "B" }, /title 'B' is rate variable 'b''s name \(ignoring case\)/],
    [{ part: "calculation", result: "PublicBenefitsSubtotal", expression: "A" }, /result name 'PublicBenefitsSubtotal' has 22 characters; Rent Manager keeps at most 20 .* e\.g\. 'PublicBenefitsSubtot'/],
    [{ part: "statement_field", edit: "40", value: "Z" }, /value 'Z' is not C or a calculation result/], [{ part: "statement_field", edit: "99" }, /no statement fields '99' \(there are: 40 Line A, 41 Line B\)/]] as const) {
    const out = await call("set_meter_type", { ...T, ...a });
    assert.match(out, /^NOT RUN: /, out); assert.match(out, re, out);
  }
  assert.equal(s.posts.length, 0); assert.equal(forms.length, 0);
  // moves to a free position are fine; a row placed between keeps the order valid
  assert.match(await call("set_meter_type", { ...T, part: "statement_field", edit: "41", order: 5 }), /^DONE: .* '2\.  \| Line B \| B' to '5\.  \| Line B \| B'/);
  // a line added at 1: only that line is sent; Rent Manager moves Line A (1..2) itself, Line B (5) stays; the order is read back
  const p0 = s.posts.length;
  assert.equal(await call("set_meter_type", { ...T, part: "statement_field", value: "Post", title: "Total", order: 1 }), "DONE: meter_type 7 \"Invented Plus\" statement field 1 added (confirmed by the user, read back from Rent Manager; id 901).\nStatement lines now: 1. Total; 2. Line A; 5. Line B");
  assert.deepEqual(s.posts.slice(p0).map((p) => p.body), [[{ Description: "", Title: "Total", Value: "Post", SortOrder: 1, MeterTypeID: 7 }]]);
  assert.match(forms.at(-1)!, /Only this line is sent; the line at 1 and the ones after it are renumbered by Rent Manager itself \(seen live\)\. The lines are not numbered 1 to n now/);
  assert.match(await call("undo_last_write", {}), /^NOT RUN: only a meter type's comment and a single edited row are undone here; an added row, a moved statement line, or an insert that renumbered rows, is not/);
  // an insert stopped after Post moved: the same call again only adds the row in the gap
  calc("Post")(s).SortOrder = 4;
  const n = s.posts.length;
  assert.match(await call("set_meter_type", { ...T, part: "calculation", result: "Sub", expression: "A" }), /^DONE: .* calculation row 3 added/);
  assert.equal(s.posts.length, n + 1);
});

test("set_meter_type rate edit: the rate row as read (stamps, ConcurrencyID) under its variable; undo; refused once readings are posted; a server that adds a copy is an ERROR", async () => {
  const { s, call, log } = shaped();
  assert.equal(await call("set_meter_type", { ...T, part: "rate", variable: "a", edit: "2026-05-01", rate: "-0.01911" }), "DONE: meter_type 7 \"Invented Plus\" rate 20 of 'a' changed from 'from 2026-05-01: 0.01' to 'from 2026-05-01: -0.01911' (confirmed by the user, read back from Rent Manager).");
  assert.deepEqual(s.posts[0], { path: "/MeterTypePlusRateVariables/10/MeterTypePlusRates", body: [{ MeterTypePlusRateID: 20, MeterTypePlusRateVariableID: 10, Date: "2026-05-01T00:00:00", StandardRate: -0.01911, ...STAMP, ConcurrencyID: 1 }] });
  assert.match(await call("set_meter_type", { ...T, part: "rate", variable: "b", edit: "21", date: "2026-05-01" }), /^NO CHANGE: /);
  assert.match(await call("set_meter_type", { ...T, part: "rate", variable: "b", edit: "99", rate: 1 }), /^NOT RUN: 'b' has no rate '99' \(its rates: 21 from 2026-05-01: 0\.02\)/);
  assert.match(await call("undo_last_write", {}), /^DONE: .* rate 20 of 'a' changed from 'from 2026-05-01: -0\.01911' to 'from 2026-05-01: 0\.01'/);
  s.copies = true;
  assert.match(await call("set_meter_type", { ...T, part: "calculation", edit: "A", description: "energy" }), /^ERROR: Rent Manager answered HTTP 200; calculation row 30 'A' now reads '1\. A = C \* RateBlend\('a'\) \(round 2 Nearest\); ALSO CHANGED: calcs 30; 1 new calcs'/);
  assert.equal(log().at(-1).result, "failed");
  s.hist.push({ UtilityMeterReadingHistoryID: 1, MeterTypeID: 7, CurrentReadingDate: "2026-06-01T00:00:00" });
  assert.match(await call("set_meter_type", { ...T, part: "rate", variable: "a", edit: "20", rate: 1 }), /^NOT RUN: meter type 7 has 1 posted readings; a dated rate is not edited once readings are posted/);
  assert.match(await call("set_meter_type", { ...T, part: "calculation", edit: "A", round: 3 }), /^NOT RUN: meter type 7 has 1 posted readings/);
});

test("set_meter_type steps: an insert in the middle moves every row up to the gap, highest first; a first step that fails stops the rest (PARTLY/NOT WRITTEN); a calculation moves to a free position", async () => {
  const { s, call, forms } = shaped();
  assert.match(await call("set_meter_type", { ...T, part: "calculation", result: "Mid", expression: "A * 2", order: 2 }), /^DONE: 3 changes written/);
  assert.deepEqual(s.posts.map((p) => [p.body[0].VariableName, p.body[0].SortOrder]), [["Post", 4], ["B", 3], ["Mid", 2]]);
  assert.match(forms[0], /^Rent Manager changes \(3\).*\n\| 1 \| .*calculation row 32 position.*\n\| 2 \| .*calculation row 31 position.*\n\| 3 \| .*calculation row 2 +\| \(nothing: a new entry\) +\| 2\. Mid = A \* 2 .*\n.*these rows move up by one .*: Post, B\./s);
  assert.match(await call("set_meter_type", { ...T, part: "calculation", edit: "Mid", order: 9 }), /^NOT RUN: Post must stay the last row/);
  calc("Post")(s).SortOrder = 10;
  assert.match(await call("set_meter_type", { ...T, part: "calculation", edit: "Mid", order: 9 }), /^DONE: .* calculation row \d+ 'Mid' changed from '2\. Mid = A \* 2' to '9\. Mid = A \* 2'/);
  s.copies = true;
  const n = s.posts.length, out = await call("set_meter_type", { ...T, part: "statement_field", edit: "41", title: "Second" });
  assert.match(out, /^ERROR: .*statement field 41 now reads .*1 new fields/, out);
  assert.equal(s.posts.length, n + 1);
});

test("set_meter_type statement lines: a move to a taken position sends one row (Rent Manager makes room), no undo for a move; a renumbering that leaves two lines on one number, or none at all, is an ERROR naming the order", async () => {
  const { s, call, forms } = shaped();
  assert.equal(await call("set_meter_type", { ...T, part: "statement_field", edit: "41", order: 1 }), "DONE: meter_type 7 \"Invented Plus\" statement field 41 changed from '2.  | Line B | B' to '1.  | Line B | B' (confirmed by the user, read back from Rent Manager).\nStatement lines now: 1. Line B; 2. Line A");
  assert.deepEqual(s.posts.map((p) => p.body), [[{ MeterTypePlusStatementFieldID: 41, MeterTypeID: 7, Description: "", Title: "Line B", Value: "B", SortOrder: 1 }]]);
  assert.match(forms[0], /Only this line is sent; the line at 1 and the ones after it are renumbered by Rent Manager itself/);
  assert.match(await call("undo_last_write", {}), /^NOT RUN: only a meter type's comment and a single edited row are undone here; an added row, a moved statement line/);
  // a move down to a taken position: the line holds the number sent, the others keep their order
  const d = shaped();
  d.s.fields.push({ MeterTypePlusStatementFieldID: 42, MeterTypeID: 7, Description: "", Title: "Line C", Value: "Post", SortOrder: 3, MetaTag: null });
  assert.match(await d.call("set_meter_type", { ...T, part: "statement_field", edit: "40", order: 3 }), /^DONE: .*'1\.  \| Line A \| A' to '3\.  \| Line A \| A'.*\nStatement lines now: 2\. Line B; 3\. Line A; 4\. Line C$/s);
  // a server that ignores the number sent: the line is not where it was sent
  const e = shaped();
  e.s.ignoreOrder = true;
  assert.match(await e.call("set_meter_type", { ...T, part: "statement_field", edit: "40", order: 5 }), /^ERROR: .*ORDER: the line is at 1, not 5/);
  // added at the end: nothing to renumber
  assert.match(await call("set_meter_type", { ...T, part: "statement_field", value: "Post", title: "Total" }), /^DONE: .* statement field 3 added .*\nStatement lines now: 1\. Line B; 2\. Line A; 3\. Total$/);
  // numbers with a gap (lines at 2 and 3): Rent Manager's renumbering (positions 1 to 2) leaves two lines on 3, as seen live
  const g = shaped();
  g.s.fields.forEach((f: J) => f.SortOrder++);
  assert.match(await g.call("set_meter_type", { ...T, part: "statement_field", value: "A", title: "First", order: 1 }), /^ERROR: .*statement field 1 now reads '1\.  \| First \| A; ORDER UNCLEAR: two lines now share a position number; Statement lines now: 1\. First; 3\. Line A; 3\. Line B'/);
  assert.match(await g.call("set_meter_type", { ...T, part: "statement_field", edit: "40", title: "X" }), /^NOT RUN: two statement lines of meter type 7 share position 3; .*Fix the order in the program/);
  // a server that renumbers nothing: the new line and the old one share position 1
  const z = shaped();
  z.s.renumber = false;
  assert.match(await z.call("set_meter_type", { ...T, part: "statement_field", value: "A", title: "First", order: 1 }), /^ERROR: .*ORDER UNCLEAR/);
  // a move to a free position with no renumbering
  const w = shaped();
  w.s.renumber = false;
  assert.match(await w.call("set_meter_type", { ...T, part: "statement_field", edit: "40", order: 3 }), /^DONE: .*'1\.  \| Line A \| A' to '3\.  \| Line A \| A'.*\nStatement lines now: 2\. Line B; 3\. Line A$/s);
});

test("set_meter_type rate edit: a new date re-sorts the variable's rates and reads back; another rate's date refused", async () => {
  const { s, call } = shaped();
  await call("set_meter_type", { ...T, part: "rate", variable: "a", date: "2026-08-01", rate: "0.5" });
  assert.match(await call("set_meter_type", { ...T, part: "rate", variable: "a", edit: "20", date: "2026-08-01" }), /^NOT RUN: 'a' already has another rate from 2026-08-01/);
  assert.equal(await call("set_meter_type", { ...T, part: "rate", variable: "a", edit: "20", date: "2026-09-01" }), "DONE: meter_type 7 \"Invented Plus\" rate 20 of 'a' changed from 'from 2026-05-01: 0.01' to 'from 2026-09-01: 0.01' (confirmed by the user, read back from Rent Manager).");
  assert.equal(s.posts.at(-1)!.body[0].Date, "2026-09-01T00:00:00");
});
