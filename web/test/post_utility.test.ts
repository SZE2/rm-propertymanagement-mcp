// post_utility_readings (money, unproven) against an in-memory fake Rent Manager (invented data), and the MU-Plus preview evaluator.
// The POST goes through the real RmClient.write, so the rm.ts guard is exercised.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isInputRequiredResult } from "@modelcontextprotocol/server";
import { RmClient, RmError, writeScope } from "../src/rm.ts";
import { makeCtx } from "../src/engine/context.ts";
import { writeCall } from "../src/engine/write.ts";
import { dec, evalExpression, evaluate, NotEvaluable, q, rateBlend, roundQ, straight, summary } from "../src/engine/muplus.ts";

type J = Record<string, any>;
// meter type 7: E = C * RateBlend('energy') (rate 0.12 from 2026-11-15), Post = E + Rate('fee') (9.62), both rounded to 2.
// period 2026-11-12..2026-12-11 = 30 days, 27 of them on/after 2026-11-15. Unit 20: 500 used -> 54.00 + 9.62 = 63.62; unit 22: 100 -> 10.80 + 9.62 = 20.42.
const PREV = "2026-11-11T00:00:00", CUR = "2026-12-11T00:00:00";
const meter = (id: number, unit: number, prev: number, cur: number | null, more: J = {}) => ({ UtilityMeterReadingID: id, UtilityID: 2, PropertyID: 3, UnitID: unit, MeterNumber: `E-${unit}`, MeterTypeID: 7,
  UseDefaultMeterType: false, IsLowIncome: false, PreviousReading: prev, PreviousReadingDate: PREV, CurrentReading: cur, CurrentReadingDate: cur === null ? null : CUR, IsPending: false, ApprovalStatus: "NotSet",
  ServiceManagerIssueID: 0, ReadingType: "Standard", ReadingUoM: 7, ConcurrencyID: 1, ...more });

function fake() {
  const s = {
    meters: [meter(60, 20, 1000, 1500), meter(61, 22, 200, 300), meter(62, 24, 50, null)] as J[],
    leases: [{ LeaseID: 1, TenantID: 100, UnitID: 20, PropertyID: 3, MoveInDate: "2025-01-01T00:00:00" }, { LeaseID: 2, TenantID: 101, UnitID: 22, PropertyID: 3, MoveInDate: "2025-06-01T00:00:00" },
      { LeaseID: 3, TenantID: 102, UnitID: 24, PropertyID: 3, MoveInDate: "2025-06-01T00:00:00" }] as J[],
    utilities: [{ UtilityID: 2, Name: "Test Electric", ChargeTypeID: 137, ReadingSourceUtilityID: -1, UtilityProperties: [{ UtilityPropertyID: 1, UtilityID: 2, PropertyID: 3 }] }, { UtilityID: 5, Name: "Other", ReadingSourceUtilityID: -1, UtilityProperties: [{ PropertyID: 3 }] }] as J[],
    type: { MeterTypeID: 7, IsMUPlus: true, DateRangeOptions: "DayAfterPreviousReadThroughCurrentRead", MinimumCharge: 0, IsPerDay: false, DefaultUoM: 7, BillingUoM: 7 } as J,
    vars: [{ MeterTypePlusRateVariableID: 1, MeterTypeID: 7, Name: "energy", MeterTypePlusRates: [{ MeterTypePlusRateID: 1, MeterTypePlusRateVariableID: 1, Date: "2026-11-15T00:00:00", StandardRate: 0.12, LowIncomeRate: null, Description: null }] },
      { MeterTypePlusRateVariableID: 2, MeterTypeID: 7, Name: "fee", MeterTypePlusRates: [{ MeterTypePlusRateID: 2, MeterTypePlusRateVariableID: 2, Date: "2026-01-01T00:00:00", StandardRate: 9.62, LowIncomeRate: null, Description: null }] }] as J[],
    calcs: [{ MeterTypePlusCalculationID: 1, MeterTypeID: 7, VariableName: "E", Calculation: "C * RateBlend('energy')", Round: 2, RoundingMethod: "Nearest", Description: null, SortOrder: 1 },
      { MeterTypePlusCalculationID: 2, MeterTypeID: 7, VariableName: "Post", Calculation: "E + Rate('fee')", Round: 2, RoundingMethod: "Nearest", Description: null, SortOrder: 2 }] as J[],
    hist: [] as J[], other: [] as J[], charges: [] as J[], balance: new Map<number, number>([[100, 0], [101, 1000], [102, 0]]), posts: [] as { path: string; body: any }[], next: 500,
    charge: new Map<number, number>([[20, 6362], [22, 2042], [24, 962]]),   // what the fake posts, cents per unit
    allUnits: false,   // a server that ignores UnitIDs and posts every unit with a new reading
    twice: 0,   // a unit the server posts two history rows for
    status: 200, drop: false,   // drop: the answer never comes (the posting is made anyway)
    refuse: false,   // a privilege refusal: HTTP 500, nothing posted
    bad400: false,   // a refused body: HTTP 400, nothing posted
    made500: false,   // seen live: HTTP 500 "Posting Rollback" privilege error, the posting made anyway
    noHist: false,   // a login that reads no posted readings (empty history)
    edits: [] as { path: string; body: any }[], edit: "ok" as "ok" | "amount" | "refuse" | "dup", code: undefined as number | undefined,   // POST /Tenants/{id}/Charges with a ChargeID
    fields: [] as J[],   // type 7's statement fields
    tx: [{ AccountID: 101, Amount: 10, TransactionDate: "2026-11-01T00:00:00", TransactionType: "Charge", Description: "Rent" },
      { AccountID: 100, Amount: 5, TransactionDate: "2026-11-20T00:00:00", TransactionType: "Charge", Description: "Rent" },
      { AccountID: 100, Amount: -5, TransactionDate: "2026-12-05T00:00:00", TransactionType: "Payment", Description: "Payment" }] as J[],
  };
  const list = (rows: J[], filters = "") => rows.filter((x) => filters.split(";").filter(Boolean).every((f) => {
    const m = /^(\w+),(eq|in|ge),(.+)$/.exec(f)!, v = m[3];
    return m[2] === "eq" ? String(x[m[1]]) === v : m[2] === "in" ? v.slice(1, -1).split(",").includes(String(x[m[1]])) : String(x[m[1]]) >= v;
  }));
  const get = (p: string, qs: Record<string, string>): unknown => {
    let m: RegExpExecArray | null;
    if ((m = /^\/Properties\/(\d+)$/.exec(p))) return [3, 4].includes(Number(m[1])) ? { PropertyID: Number(m[1]), Name: `P${m[1]}` } : null;
    if ((m = /^\/Utilities\/(\d+)$/.exec(p))) return s.utilities.find((x) => x.UtilityID === Number(m![1])) ?? null;
    if (p === "/Utilities") return s.utilities;
    if (p === "/UtilityMeterReadings") return list(s.meters, qs.filters);
    if (p === "/Leases") return list(s.leases, qs.filters);
    if (p === "/Tenants") return list([100, 101, 102].map((id) => ({ TenantID: id, Name: `T${id}` })), qs.filters);
    if (p === "/MeterTypesPlus/7") return s.type;
    if (p === "/MeterTypesPlus/7/MeterTypePlusRateVariables") return s.vars;
    if (p === "/MeterTypesPlus/7/MeterTypePlusCalculations") return s.calcs;
    if (p === "/MeterTypesPlus/7/MeterTypePlusStatementFields") return s.fields;
    if (p === "/UtilityUnitOfMeasures") return [{ UtilityUnitOfMeasureID: 7, Name: "Kilo-Watt Hour (kWh)" }];
    if ((m = /^\/Charges\/(\d+)$/.exec(p))) return s.charges.find((x) => x.ChargeID === Number(m![1])) ?? null;
    if (p === "/Units") return list([20, 22, 24].map((id) => ({ UnitID: id, Name: `U${id}` })), qs.filters);
    if ((m = /^\/Tenants\/(\d+)$/.exec(p))) return { TenantID: Number(m[1]), Name: `T${m[1]}`, TenantDisplayID: 9000 + Number(m[1]) };
    if ((m = /^\/Tenants\/(\d+)\/Transactions$/.exec(p))) return [...s.tx.filter((x) => x.AccountID === Number(m![1])),
      ...s.charges.filter((x) => x.AccountID === Number(m![1])).map((x) => ({ ID: x.ChargeID, TransactionDate: x.TransactionDate, TransactionType: "Charge", Description: "Electric", Amount: x.Amount }))];
    if (p === "/UtilityMeterReadingHistory") return s.noHist ? null : list(s.hist, qs.filters);
    if (p === "/UtilityReadingsHistories") return list(s.other, qs.filters);
    if ((m = /^\/Tenants\/(\d+)\/Charges$/.exec(p))) return s.charges.filter((x) => x.AccountID === Number(m![1]) && x.TransactionDate >= qs.filters.split(",")[2]);
    if ((m = /^\/Tenants\/(\d+)\/Balance$/.exec(p))) return (s.balance.get(Number(m[1])) ?? 0) / 100;
    throw new Error(`fake: no GET ${p}`);
  };
  const post = (p: string, b: J): unknown => {
    if (/^\/Tenants\/\d+\/Charges$/.test(p)) {   // an existing charge sent back with a new comment
      s.edits.push({ path: p, body: b });
      const row = b[0], c = s.charges.find((x) => x.ChargeID === row.ChargeID)!;
      s.code = 200;
      if (s.edit === "refuse") { s.code = 500; return { UserMessage: "Insufficient privileges. Required privilege: Customer transactions." }; }
      if (s.edit === "dup") { s.charges.push({ ...c, ...row, ChargeID: ++s.next }); s.balance.set(c.AccountID, (s.balance.get(c.AccountID) ?? 0) + Math.round(c.Amount * 100)); return [{ ...c, ChargeID: s.next }]; }
      Object.assign(c, { Comment: row.Comment, UpdateDate: "2026-12-11T10:00:00", ...(s.edit === "amount" ? { Amount: 1 } : {}) });
      return [c];
    }
    s.posts.push({ path: p, body: b });
    if (s.bad400) return { UserMessage: "invented: the model is not valid" };
    if (s.refuse) return { UserMessage: "Insufficient privileges. Required privilege: Post utility information." };
    const pid = ++s.next, units = s.allUnits ? s.meters.filter((x) => x.CurrentReading !== null && x.CurrentReading !== x.PreviousReading).map((x) => x.UnitID) : b.UnitIDs;
    for (const u of units) {
      const mt = s.meters.find((x) => x.UnitID === u)!, tid = s.leases.find((l) => l.UnitID === u)!.TenantID, amt = s.charge.get(u)!;
      for (let k = 0; k < (s.twice === u ? 2 : 1); k++) {
        const cid = ++s.next;
        // live 2026-12-11: the posting's memo is NOT the charge's comment (it is empty)
        s.charges.push({ ChargeID: cid, AccountID: tid, AccountType: "Customer", JobID: -1, Reference: "", Comment: "", Amount: amt / 100, TransactionDate: b.PostDate, TransactionType: "Charge", UnitID: u,
          PropertyID: 3, ChargeTypeID: 137, AmountAllocated: 0, DepositStatus: "NotSet", IsFullyAllocated: false, IsSecurityDepositPriorToGLStartDate: false, AccrualDebitID: 85, AccrualCreditID: 120,
          TenantBillID: -1, TenantCheckID: -1, CreateDate: "2026-12-11T09:00:00", CreateUserID: 1, UpdateDate: "2026-12-11T09:00:00", UpdateUserID: 1 });
        s.balance.set(tid, (s.balance.get(tid) ?? 0) + amt);
        s.hist.push({ UtilityMeterReadingHistoryID: ++s.next, UtilityID: 2, PropertyID: 3, UnitID: u, ChargeID: cid, ChargeAmount: amt / 100, PostingID: pid, AccountID: tid, PostDate: b.PostDate,
          MeterNumber: mt.MeterNumber, MeterTypeID: 7, IsLowIncome: false, PreviousReading: mt.PreviousReading, PreviousReadingDate: mt.PreviousReadingDate, CurrentReading: mt.CurrentReading, CurrentReadingDate: mt.CurrentReadingDate });
        s.other.push({ UtilityReadingsHistoryID: ++s.next, UtilityID: 2, AccountID: tid, ChargeID: cid, ChargeAmount: amt / 100, PostingID: pid });
      }
      Object.assign(mt, { PreviousReading: mt.CurrentReading, PreviousReadingDate: mt.CurrentReadingDate, ConcurrencyID: mt.ConcurrencyID + 1 });
    }
    if (s.made500) return { DeveloperMessage: "Insufficient privileges to On Posting Rollback", UserMessage: "Insufficient privileges. Required privilege: Posting Rollback." };
    return { PostingID: pid, PostingCount: units.length, Amount: 0, PostingType: "Utility" };
  };
  return { s, get, post };
}

const ENV = { RM_WRITE: "1", RM_WRITE_PROPERTIES: "3", RM_WRITE_UTILITIES: "2", RM_WRITE_UNPROVEN: "1", RM_WRITE_MONEY: "1" };
function setup(env: Record<string, string> = ENV) {
  const f = fake(), R = mkdtempSync(path.join(tmpdir(), "rmp-"));
  const rm = new RmClient({ baseUrl: "http://rm.test", allow: /^\/x$/, writes: true, scope: writeScope(env), fetchImpl: (async (u: string, i: RequestInit) => {
    const out = f.post(new URL(u).pathname, JSON.parse(String(i.body)));
    if (f.s.drop) throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    const st = f.s.code ?? (f.s.refuse || f.s.made500 ? 500 : f.s.bad400 ? 400 : f.s.status); f.s.code = undefined;
    return new Response(JSON.stringify(out), { status: st });
  }) as never });
  const ctx = makeCtx({ root: R, env, now: () => new Date(2026, 11, 11, 9),
    rmGet: async (p, params) => { const b = f.get(p, params as Record<string, string>); return b === null ? { status: 204, headers: new Headers(), text: "" } : { status: 200, headers: new Headers(), text: JSON.stringify(b) }; },
    rmWrite: (p, body) => rm.write("POST", p, "tok", body) });
  const forms: string[] = [];
  /** One call; the form is answered with yes and the typed amount (default: the total it names). */
  const call = async (args: J, amount?: string, tool = "post_utility_readings"): Promise<string> => {
    const r1 = await writeCall(ctx, tool, args, undefined);
    if (!isInputRequiredResult(r1)) return (r1 as { content: { text: string }[] }).content[0].text;
    const key = Object.keys((r1 as { inputRequests: object }).inputRequests)[0], msg = JSON.parse(JSON.stringify(r1)).inputRequests[key].params.message as string;
    forms.push(msg);
    const r2 = await writeCall(ctx, tool, args, { [key]: { action: "accept", content: { confirm: true, ...(tool === "post_utility_readings" ? { amount: amount ?? /expected total (\S+):/.exec(msg)![1] } : {}) } } });
    return (r2 as { content: { text: string }[] }).content[0].text;
  };
  const log = () => { try { return readFileSync(path.join(R, "local", "write_log.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)); } catch { return []; } };
  const undo = async () => ((await writeCall(ctx, "undo_last_write", {}, undefined)) as { content: { text: string }[] }).content[0].text;
  const read = async (args: J) => ((await writeCall(ctx, "submeter_statement", args, undefined)) as { content: { text: string }[] }).content[0].text;
  return { s: f.s, call, forms, log, undo, read, R };
}
const A = { property: 3, utility: 2 };

test("post_utility_readings: form per unit with the exact preview and total; ONE body of fixed keys; the total typed again; read back; DONE names the posting and each charge; never proposed again", async () => {
  const { s, call, forms, log, undo } = setup();
  const out = await call({ ...A, memo: "Nov electric" });
  assert.match(out, /^DONE: property 3 "P3" posting of utility 'Test Electric' \(2\) added \(confirmed by the user, read back from Rent Manager; id 501\)\. This server cannot roll a posting back; that is done in Rent Manager\.\nunit 20 tenant 100: charge \d+ 63\.62\nunit 22 tenant 101: charge \d+ 20\.42\n\/UtilityReadingsHistories: 2 new rows/, out);
  assert.equal(s.posts.length, 1);
  const b = s.posts[0].body;
  assert.equal(s.posts[0].path, "/Utilities/PostUtilities");
  assert.deepEqual({ ...b, Memo: b.Memo.replace(/[0-9a-f]{12}/, "M") }, { PropertyIDs: [3], UtilityIDs: [2], UnitIDs: [20, 22], PostDate: "2026-12-11T00:00:00", UseCurrentReadingDate: false, PostZeroCharge: false,
    CreateInvoice: false, PostMoveOutReadingsOnly: false, Memo: "Nov electric [MCP test M]" });
  assert.match(forms[0], /^Rent Manager change, please confirm:\nproperty 3 "P3" \(property 3\)\nPosting of utility 'Test Electric' \(2\)\nNow: \(nothing: a new entry\)\nNew: 2 charges dated 2026-12-11, expected total 84\.04:\n/);
  assert.match(forms[0], /\nunit 20 "T100" \(tenant 100\): 1000 on 2026-11-11 -> 1500 on 2026-12-11, consumption 500, expected charge 63\.62\nunit 22 "T101" \(tenant 101\): 200 on 2026-11-11 -> 300 on 2026-12-11, consumption 100, expected charge 20\.42\n/);
  assert.match(forms[0], /invoices NOT created, zero charges NOT posted.*\nMemo sent with the posting: 'Nov electric \[MCP test [0-9a-f]{12}\]' \(where Rent Manager shows it is not known; not in the charge's comment\)\..*\nThis server cannot roll a posting back; that is done in Rent Manager\.\nType the amount again to confirm it\. This server cannot undo it\.$/s);
  assert.deepEqual(log().map((l) => [l.action, l.result, l.ref]), [["post_utility_readings", "written", 501], ["comment_utility_charges", "written", 502], ["comment_utility_charges", "written", 505]]);
  // posted: the readings moved to previous, so there is nothing left; the logged marker also blocks the same readings
  assert.match(await call(A), /^NOT RUN: nothing to post/);
  assert.match(await call({ ...A, units: [24] }), /^NOT RUN: unit 24's meter 62 has no current reading newer/);
  assert.equal(await undo(), "NOT RUN: a charge comment is not undone by this server; change it in Rent Manager if needed.");   // the last write: a comment
  assert.equal(s.posts.length, 1);
  // each new charge's comment: shown in the same form before posting, set after the read-back (the row sent back whole, only Comment new)
  const m = /\[MCP test ([0-9a-f]{12})\]/.exec(b.Memo)![1];
  const c20 = `[MCP test ${m}] 500 kWh (1000 on 2026-11-11 to 1500 on 2026-12-11) x 0.108/kWh + 9.62 fixed = 63.62`, c22 = `[MCP test ${m}] 100 kWh (200 on 2026-11-11 to 300 on 2026-12-11) x 0.108/kWh + 9.62 fixed = 20.42`;
  assert.ok(forms[0].includes(`each new charge's comment is set (a second write per charge, unproven; a failure there leaves the posting as it is):\n  unit 20: ${c20}\n  unit 22: ${c22}\n`), forms[0]);
  assert.ok(out.includes(`\nComment of charge 502 set (read back): '${c20}'\nComment of charge 505 set (read back): '${c22}'`), out);
  assert.deepEqual(s.charges.map((x) => [x.ChargeID, x.Comment, x.Amount]), [[502, c20, 63.62], [505, c22, 20.42]]);
  assert.deepEqual(s.edits.map((e) => e.path), ["/Tenants/100/Charges", "/Tenants/101/Charges"]);
  assert.deepEqual(Object.keys(s.edits[0].body[0]).sort(), ["AccountID", "AccountType", "AccrualCreditID", "AccrualDebitID", "Amount", "AmountAllocated", "ChargeID", "ChargeTypeID", "Comment", "DepositStatus",
    "IsFullyAllocated", "IsSecurityDepositPriorToGLStartDate", "JobID", "PropertyID", "Reference", "TenantBillID", "TenantCheckID", "TransactionDate", "TransactionType", "UnitID"]);
  assert.deepEqual([s.balance.get(100), s.balance.get(101)], [6362, 1000 + 2042]);
});

test("post_utility_readings: a comment edit that is refused, changes the amount or makes a second charge is 'POSTED; comment not set', never a re-post; comment_utility_charges sets it later", async () => {
  const t = setup();
  t.s.edit = "refuse";
  const out = await t.call(A);
  assert.match(out, /^DONE: .*\nPOSTED; comment not set: comment of charge 502: Rent Manager answered HTTP 500; it reads ''\. .*Customer transactions.*\nPOSTED; comment not sent: comment of charge 505 \(stopped/s, out);
  assert.deepEqual(t.log().map((l) => [l.action, l.result]), [["post_utility_readings", "written"], ["comment_utility_charges", "failed"]]);
  assert.equal(t.s.posts.length, 1);
  // later, on its own: one form for both charges, written in order and read back; then nothing left to do
  t.s.edit = "ok";
  const later = await t.call({ property: 3, utility: 2, posting: 501 }, undefined, "comment_utility_charges");
  assert.match(t.forms.at(-1)!, /Rent Manager changes \(2\), please confirm all or none:\n\| # .*\n\|---.*\n\| 1 \| property 3 "P3" \(property 3\) \| comment of charge 502 \| \(empty\) \| \[MCP test [0-9a-f]{12}\] 500 kWh .*\.\.\. \[1\] \|\n\| 2 \| .*comment of charge 505 .*\n[^]*\n\[1\] \[MCP test [0-9a-f]{12}\] 500 kWh \(1000 on 2026-11-11 to 1500 on 2026-12-11\) x 0\.108\/kWh \+ 9\.62 fixed = 63\.62\n/);
  assert.match(later, /^DONE: 2 changes written and read back:\n1\. .*comment of charge 502: '' -> '\[MCP test/s, later);
  assert.match(await t.call({ property: 3, utility: 2, posting: 501 }, undefined, "comment_utility_charges"), /^ALREADY WRITTEN: .*every charge of posting 501 on property 3 already has its comment/);
  assert.match(await t.call({ property: 3, utility: 5, posting: 501 }, undefined, "comment_utility_charges"), /^NOT RUN: utility 5 is not in RM_WRITE_UTILITIES/);
  assert.match(await t.call({ property: 3, utility: 2, posting: 999 }, undefined, "comment_utility_charges"), /^NOT RUN: posting 999 has no posted reading/);
  for (const mode of ["amount", "dup"] as const) {
    const u = setup();
    u.s.edit = mode;
    const o = await u.call(A);
    assert.match(o, mode === "amount" ? /^DONE: .*\nPOSTED; comment not set: comment of charge 502: Rent Manager answered HTTP 200; it reads '\[MCP test [^']*; ALSO CHANGED: Amount'\. CHECK THAT CHARGE IN RENT MANAGER\./s
      : /^DONE: .*\nPOSTED; comment not set: comment of charge 502: .*the tenant's charges from 2026-12-11 on are not the same as before \(a new charge\?\); the tenant's balance changed.*CHECK THAT CHARGE IN RENT MANAGER\./s, o);
    assert.equal(u.s.posts.length, 1);
    assert.equal(u.s.edits.length, 1);   // the first comment that went wrong stopped the second
    assert.match(o, /\nPOSTED; comment not sent: comment of charge 505 \(stopped after the failure above\)$/);
  }
  // a comment someone already wrote is never replaced
  const w = setup();
  w.s.edit = "refuse";
  await w.call(A);
  w.s.charges[0].Comment = "by hand"; w.s.edit = "ok";
  assert.match(await w.call({ property: 3, utility: 2, posting: 501 }, undefined, "comment_utility_charges"), /^NOT RUN: charge 502 already has a comment \('by hand'\); it is not replaced/);
});

test("submeter_statement: one PDF per tenant: summary from the transactions tied to the balance, the month's activity, the itemised posted reading grouped by category, rows not on the statement shown as Other; a changed type is flagged", async () => {
  const t = setup();
  await t.call(A);
  t.s.fields = [{ MeterTypePlusStatementFieldID: 1, MeterTypeID: 7, Description: "", Title: "Energy - Usage charge with a long title that has to wrap on a phone screen", Value: "[Format(E,\"Currency\")]", SortOrder: 1 },
    { MeterTypePlusStatementFieldID: 2, MeterTypeID: 7, Description: "", Title: "Unmatched", Value: "text only", SortOrder: 2 },
    { MeterTypePlusStatementFieldID: 3, MeterTypeID: 7, Description: "", Title: "Total", Value: "[Format(POST,\"Currency\")]", SortOrder: 3 }];
  const out = await t.read({ property: 3, utility: 2 });
  assert.match(out, /^Submeter statements, Test Electric \(2\), property 3, 2026-12 \(2026-12-01 to 2026-12-31\): 2 PDFs, one per tenant \(read-only; nothing was sent\)\.\n/);
  assert.match(out, /\nunit U20 tenant 100: balance due \$63\.62; transactions add up to Rent Manager's balance \$63\.62; unit 20: statement lines miss \$9\.62 \(other\); shown as 'Other'; unit 20: statement lines not shown \(their value names no single result, or a total\): 'Unmatched', 'Total'; unit 20 charge 502: itemised total equals the posted charge \$63\.62\nFile: /);
  assert.match(out, /\nunit U22 tenant 101: balance due \$30\.42; /);
  const files = [...out.matchAll(/^File: (.+)$/gm)].map((x) => x[1]);
  assert.equal(files.length, 2);
  const pdf = readFileSync(files[0], "latin1");
  assert.ok(pdf.startsWith("%PDF-1.4") && pdf.trimEnd().endsWith("%%EOF"));
  for (const s of ["(Statement)", "(Account 9100)", "(Previous balance)", "($5.00)", "(Payments and credits)", "(-$5.00)", "(Balance due)", "($63.62)", "(Energy)", "(Subtotal)", "(0.108)", "(500 kWh)", "(Other)", "(1000 on 2026-11-11)", "(energy: 0.12 from 2026-11-15)"])
    assert.ok(pdf.includes(s), s);
  // the long title is wrapped, never one line wider than its column
  assert.ok(pdf.includes("(Usage charge with a long title that has to)") || /\(Usage charge with a long[^)]*\) Tj ET\n[^\n]*\((wrap|on|phone)/.test(pdf), "wrapped");
  // the type changed since posting: the bill says so
  t.s.vars[0].MeterTypePlusRates[0].StandardRate = 0.2;
  assert.match(await t.read({ property: 3, utility: 2, units: [20] }), /unit 20 charge 502: posted 63\.62, computed 99\.62: DIFFERS/);
  // the balance does not tie: said in the reply and on the statement
  t.s.balance.set(100, 1);
  const o2 = await t.read({ property: 3, utility: 2, units: [20] });
  assert.match(o2, /transactions DO NOT add up to Rent Manager's balance/);
  assert.ok(readFileSync(/File: (.+)/.exec(o2)![1], "latin1").includes("could not be checked against Rent Manager's balance"));
  assert.match(await t.read({ property: 3, utility: 2, month: "2026-11" }), /^NOT RUN: no posted reading of utility 2 on property 3 in 2026-11/);
  assert.match(await t.read({ property: 3, utility: 2, month: "Dec" }), /^NOT RUN: month is YYYY-MM/);
});

test("rm.ts: an existing charge goes out only whole, of the tenant in the path, on a listed property, with a marked one-line comment", async () => {
  const sent: string[] = [], rm = new RmClient({ baseUrl: "http://rm.test", allow: /^\/x$/, writes: true, scope: { properties: ["3"], meterTypes: [], utilities: ["2"] },
    fetchImpl: (async (u: string) => { sent.push(u); return new Response("{}"); }) as never });
  const ok = { ChargeID: 9, AccountID: 100, Amount: 63.62, ChargeTypeID: 137, PropertyID: 3, UnitID: 20, TransactionDate: "2026-12-11T00:00:00", Comment: "[MCP test 0123456789ab] 500 kWh, charge 63.62" };
  for (const body of [{ ...ok, Comment: "no marker" }, { ...ok, Comment: "[MCP test 0123456789ab] two\nlines" }, { ...ok, AccountID: 101 }, { ...ok, PropertyID: 4 }, { ...ok, Surprise: 1 },
    { ...ok, ChargeID: 0 }, { ...ok, Amount: -1 }, { ...ok, Allocations: [] }, { ...ok, CreateDate: "x" }])
    await assert.rejects(rm.write("POST", "/Tenants/100/Charges", "t", [body]), RmError, JSON.stringify(body));
  await assert.rejects(rm.write("POST", "/Tenants/100/Credits", "t", [ok]), RmError);   // never an existing credit
  assert.equal(sent.length, 0);
  assert.equal((await rm.write("POST", "/Tenants/100/Charges", "t", [ok])).status, 200);
});

test("muplus: the comment line: rate total and fixed part when the type is a straight line in C; the usage part named when lines round apart; else usage and charge", () => {
  const v = (name: string, rate: number) => ({ name, rates: [{ date: "2026-01-01", rate }] }), o = { from: "0 on 2026-11-30", to: "500 on 2026-12-01", uom: "kWh" };
  const r = (n: string, c: string, i: number, round = true) => ({ VariableName: n, Calculation: c, SortOrder: i, ...(round ? { Round: 2, RoundingMethod: "Nearest" } : {}) });
  // two rates ending on a half cent each (one negative) and a fee: 500 x 0.10301 = 51.505 -> 51.51, 500 x -0.02003 = -10.015 -> -10.02; rate total 0.08298 x 500 = 41.49, rows give 41.49
  const rows = [r("A", "C * Rate('a')", 1), r("B", "C * Rate('b')", 2), r("F", "Rate('f')", 3), r("Post", "A + B + F", 4)], vars = [v("a", 0.10301), v("b", -0.02003), v("f", 5)];
  assert.equal(summary(rows, vars, q(500n), "2026-11-30", "2026-12-01", o), "500 kWh (0 on 2026-11-30 to 500 on 2026-12-01) x 0.08298/kWh + 5.00 fixed = 46.49");
  // 3 rows of 0.00333 x 500 = 1.665 -> 1.67 each: 5.01, while 0.00999 x 500 = 4.995 -> 5.00
  const r3 = [r("A", "C * 0.00333", 1), r("B", "C * 0.00333", 2), r("D", "C * 0.00333", 3), r("Post", "A + B + D", 4)];
  assert.equal(summary(r3, [], q(500n), "2026-11-30", "2026-12-01", o), "500 kWh (0 on 2026-11-30 to 500 on 2026-12-01) x 0.00999/kWh (5.01, lines rounded separately) = 5.01");
  assert.equal(summary([r("Post", "C * C / 1000", 1)], [], q(500n), "2026-11-30", "2026-12-01", o), "500 kWh (0 on 2026-11-30 to 500 on 2026-12-01), charge 250.00");
  assert.equal(summary([r("Post", "1000 / C", 1)], [], q(500n), "2026-11-30", "2026-12-01", o), "500 kWh (0 on 2026-11-30 to 500 on 2026-12-01), charge 2.00");
  assert.deepEqual(straight(rows, vars, q(500n), "2026-11-30", "2026-12-01")?.get("f"), { rate: q(0n), fixed: q(5n) });
});

test("post_utility_readings: the typed total must match; declined sends nothing", async () => {
  const { s, call, log } = setup();
  assert.match(await call(A, "84.05"), /^NOT WRITTEN: the amount typed again did not match 84\.04/);
  assert.match(await call(A, "$84.04"), /^DONE: /);
  assert.equal(s.posts.length, 1);
  assert.deepEqual(log().map((l) => l.result), ["declined", "written", "written", "written"]);
});

test("post_utility_readings: refusals before any form, nothing sent", async () => {
  const cases: [J, RegExp, ((s: J) => void)?, Record<string, string>?][] = [
    [{ ...A, property: 4 }, /is on property 4, which is not a test property/],
    [{ ...A, utility: 5 }, /utility 5 is not in RM_WRITE_UTILITIES \(2\)/],
    [A, /set RM_WRITE_UTILITIES in \.env/, undefined, { ...ENV, RM_WRITE_UTILITIES: "" }],
    [A, /posts money and is switched off \(RM_WRITE_MONEY\)/, undefined, { ...ENV, RM_WRITE_MONEY: "" }],
    [{ ...A, confirm: true }, /takes only property, utility, units and memo \(not confirm\)/],
    [{ ...A, units: [20, 20] }, /units is a list of 1 to 25 different UnitIDs/], [{ ...A, units: [] }, /units is a list/],
    [{ ...A, memo: "x".repeat(61) }, /memo is not accepted/],
    [A, /not linked to property 3/, (s) => { s.utilities[0].UtilityProperties = []; }],
    [A, /takes its readings from utility 9/, (s) => { s.utilities[0].ReadingSourceUtilityID = 9; }],
    [A, /utility 5 takes its readings from 'Test Electric'/, (s) => { s.utilities[1].ReadingSourceUtilityID = 2; }],
    [A, /nothing to post/, (s) => { s.meters.forEach((x: J) => { x.CurrentReading = null; }); }],
    [{ ...A, units: [21] }, /unit 21 has no meter for utility 'Test Electric' on property 3/],
    [A, /unit 20's meter 60 is pending/, (s) => { s.meters[0].IsPending = true; }],
    [A, /unit 20's meter 60 is in approval/, (s) => { s.meters[0].ApprovalStatus = "Pending"; }],
    [A, /linked to service issue 4/, (s) => { s.meters[0].ServiceManagerIssueID = 4; }],
    [A, /a Estimate reading/, (s) => { s.meters[0].ReadingType = "Estimate"; }],
    [A, /unit 20 has 2 meters/, (s) => { s.meters.push(meter(63, 20, 1, 2)); }],
    [A, /unit 22 has no current tenant; what Rent Manager does with a vacant unit's reading is not known/, (s) => { s.leases[1].MoveOutDate = "2026-12-01T00:00:00"; }],
    [A, /unit 20: a lease began or ended during the reading period \(2026-11-12 to 2026-12-11\)/, (s) => { s.leases[0].MoveInDate = "2026-11-20T00:00:00"; }],
    [A, /unit 20: a lease began or ended/, (s) => { s.leases.push({ LeaseID: 9, TenantID: 102, UnitID: 20, MoveInDate: "2024-01-01T00:00:00", MoveOutDate: "2026-11-15T00:00:00" }); }],
    [A, /unit 20: Rent Manager computes the amount, and this server cannot preview it exactly \(the meter uses the property's default meter type/, (s) => { s.meters[0].UseDefaultMeterType = true; }],
    [A, /cannot preview it exactly \(the meter is low income/, (s) => { s.meters[0].IsLowIncome = true; }],
    [A, /cannot preview it exactly \(meter type 7's date range is CurrentMonth\)/, (s) => { s.type.DateRangeOptions = "CurrentMonth"; }],
    [A, /cannot preview it exactly \(meter type 7 has a minimum charge/, (s) => { s.type.MinimumCharge = 5; }],
    [A, /cannot preview it exactly \(meter type 7 is not an MU-Plus type/, (s) => { s.type.IsMUPlus = false; }],
    [A, /cannot preview it exactly \(row E rounds 'Up'/, (s) => { s.calcs[0].RoundingMethod = "Up"; }],
    [A, /cannot preview it exactly \(the expression 'Tax\(E\)' uses a function this server does not know \(Tax\)\)/, (s) => { s.calcs[1].Calculation = "Tax(E)"; }],
    [A, /cannot preview it exactly \(the Post row is not rounded to cents/, (s) => { s.calcs[1].Round = null; s.calcs[0].Round = null; s.vars[0].MeterTypePlusRates[0].StandardRate = 0.12345; }],
    [A, /unit 20: the expected charge is 0\.00; zero and negative charges are not posted here/, (s) => { s.calcs[1].Calculation = "E * 0"; }],
    [A, /tenant 100 is the current tenant of more than one unit/, (s) => { s.leases[1].TenantID = 100; }],
    [A, /the expected total 84\.04 is above this test's limit of 50\.00/, undefined, { ...ENV, RM_WRITE_MAX_TOTAL: "50" }],
  ];
  for (const [a, re, change, env] of cases) {
    const { s, call, forms } = setup(env);
    change?.(s);
    const out = await call(a);
    assert.match(out, /^NOT RUN: /, `${JSON.stringify(a)} ${out}`); assert.match(out, re, out);
    assert.equal(forms.length, 0); assert.equal(s.posts.length, 0);
  }
});

test("post_utility_readings: units limits the scope; units left out are named in the form; a server that posts them anyway is an ERROR (ALSO POSTED)", async () => {
  const { s, call, forms, log } = setup();
  s.charge.set(22, 2042);
  const out = await call({ ...A, units: [20] });
  assert.match(forms[0], /Units with a new reading that are left out: 22 \(they are not posted; the read-back reports any other unit posted\)/);
  assert.match(out, /^DONE: /);
  assert.deepEqual(s.posts[0].body.UnitIDs, [20]);
  const t = setup();
  t.s.allUnits = true;
  const o2 = await t.call({ ...A, units: [20] });
  assert.match(o2, /^ERROR: POSTED, BUT NOT AS EXPECTED: ALSO POSTED: unit 22 \(property 3\)\. posting 501: 2 posted readings, charged 84\.04\..*Do NOT post again/s, o2);
  assert.equal(t.log().at(-1).result, "failed");
  assert.match(await t.call({ ...A, units: [20] }), /^NOT RUN: (nothing to post|unit 20's meter 60 has no current reading)/);
  void log;
});

test("post_utility_readings: a charge one cent off the preview is reported as POSTED, BUT the amount differs, with both numbers; an extra history row is reported", async () => {
  const { s, call, log } = setup();
  s.charge.set(22, 2043);
  const out = await call(A);
  assert.match(out, /^ERROR: POSTED, BUT the amount differs from the preview: unit 22: preview 20\.42, charged 20\.43\. posting 501: 2 posted readings, charged 84\.05\./, out);
  assert.equal(log().at(-1).result, "failed");
  const t = setup();
  t.s.twice = 22;
  assert.match(await t.call(A), /^ERROR: POSTED, BUT NOT AS EXPECTED: unit 22: 2 new posted readings; tenant 101: new charges today \d+, \d+, the posted reading names charge \d+/);
});

test("post_utility_readings: no answer: never retried, the posting is read back and reported; the same readings are not proposed again", async () => {
  const { s, call, log } = setup();
  s.drop = true;
  const out = await call(A);
  assert.match(out, /^ERROR: No answer from Rent Manager \(TimeoutError\); the change MAY have been written\. Posting of utility 'Test Electric' \(2\) now reads 'posting 501: 2 posted readings, charged 84\.04'/, out);
  assert.equal(s.posts.length, 1);
  assert.deepEqual(log().map((l) => [l.result, l.ref]), [["no answer", 501]]);
  // the same readings back on the meters (a rollback in Rent Manager): the logged attempt still blocks them
  s.meters[0].PreviousReading = 1000; s.meters[0].PreviousReadingDate = PREV; s.meters[1].PreviousReading = 200; s.meters[1].PreviousReadingDate = PREV;
  assert.match(await call(A), /^NOT RUN: this same posting of utility 'Test Electric' \(2\) was sent before \(.*result no answer, id 501\)\. Check the posting in Rent Manager; the same readings are never sent again\./);
});

test("post_utility_readings: a privilege refusal (HTTP 500) that posted nothing is an ERROR saying so; it does not block a later try", async () => {
  const { s, call, log } = setup();
  s.refuse = true;
  assert.match(await call(A), /^ERROR: Rent Manager answered HTTP 500; posting of utility 'Test Electric' \(2\) now reads 'nothing posted \(no posted reading, meter, charge or balance changed\)'.*Insufficient privileges/s);
  assert.deepEqual(log().map((l) => [l.result, l.refused]), [["failed", true]]);
  s.refuse = false;
  assert.match(await call(A), /^DONE: /);
});

test("post_utility_readings: an error answer (HTTP 500 Posting Rollback) with the posting read back exactly as previewed is DONE, saying POSTED and quoting the error; logged written, never proposed again", async () => {
  const { s, call, log } = setup();
  s.made500 = true;
  const out = await call(A);
  assert.match(out, /^DONE: property 3 "P3" posting of utility 'Test Electric' \(2\) added \(confirmed by the user, read back from Rent Manager; id 501\)\. This server cannot roll a posting back; that is done in Rent Manager\.\nPOSTED, although Rent Manager answered HTTP 500 \(an error\): "Insufficient privileges\. Required privilege: Posting Rollback\."\.\nunit 20 tenant 100: charge \d+ 63\.62\nunit 22 tenant 101: charge \d+ 20\.42\n/, out);
  assert.deepEqual(log().map((l) => [l.result, l.ref, l.status, l.refused]), [["written", 501, 500, undefined], ["written", 502, 200, undefined], ["written", 505, 200, undefined]]);
  s.meters[0].PreviousReading = 1000; s.meters[0].PreviousReadingDate = PREV; s.meters[1].PreviousReading = 200; s.meters[1].PreviousReadingDate = PREV;
  assert.match(await call(A), /^NOT RUN: this same posting of utility 'Test Electric' \(2\) was sent before \(.*result written, id 501\)/);
  assert.equal(s.posts.length, 1);
  // the same error answer with an amount off the preview stays an ERROR (POSTED, BUT ...)
  const t = setup();
  t.s.made500 = true; t.s.charge.set(22, 2043);
  assert.match(await t.call(A), /^ERROR: POSTED, BUT the amount differs from the preview: unit 22: preview 20\.42, charged 20\.43\./);
  assert.equal(t.log().at(-1).result, "failed");
});

test("post_utility_readings: a refused body (HTTP 400) proven to have left nothing does not block a corrected try; history unreadable but a posting made is POSTED (probably), never 'nothing posted'", async () => {
  const { s, call, log } = setup();
  s.bad400 = true;
  assert.match(await call(A), /^ERROR: Rent Manager answered HTTP 400; .* now reads 'nothing posted \(no posted reading, meter, charge or balance changed\)'/);
  assert.deepEqual(log().map((l) => [l.result, l.refused]), [["failed", true]]);
  s.bad400 = false; s.noHist = true;
  const out = await call(A);
  assert.match(out, /^ERROR: POSTED \(probably\), BUT the posted readings could not be read: posting 501; meter 60's previous reading is now 1500 on 2026-12-11; tenant 100 has new charges today \(\d+: 63\.62\); tenant 100's balance changed/, out);
  assert.equal(log().at(-1).refused, undefined);
  s.noHist = false;
  assert.match(await call(A), /^NOT RUN: (nothing to post|this same posting)/);
  assert.equal(s.posts.length, 2);
});

test("rm.ts: POST /Utilities/PostUtilities only as one posting of a listed property and utility, 1 to 25 units, the four flags false, no query string", async () => {
  const sent: string[] = [], rm = new RmClient({ baseUrl: "http://rm.test", allow: /^\/x$/, writes: true, scope: { properties: ["3"], meterTypes: [], utilities: ["2"] },
    fetchImpl: (async (u: string) => { sent.push(u); return new Response("{}"); }) as never });
  const ok = { PropertyIDs: [3], UtilityIDs: [2], UnitIDs: [20, 22], PostDate: "2026-12-11T00:00:00", UseCurrentReadingDate: false, PostZeroCharge: false, CreateInvoice: false, PostMoveOutReadingsOnly: false, Memo: "x" };
  for (const [p, body] of [["/Utilities/PostUtilities", { ...ok, PropertyIDs: [3, 4] }], ["/Utilities/PostUtilities", { ...ok, PropertyIDs: [4] }], ["/Utilities/PostUtilities", { ...ok, UtilityIDs: [5] }],
    ["/Utilities/PostUtilities", { ...ok, UtilityIDs: [2, 5] }], ["/Utilities/PostUtilities", { ...ok, CreateInvoice: true }], ["/Utilities/PostUtilities", { ...ok, PostZeroCharge: true }],
    ["/Utilities/PostUtilities", { ...ok, UseCurrentReadingDate: true }], ["/Utilities/PostUtilities", { ...ok, PostMoveOutReadingsOnly: undefined }], ["/Utilities/PostUtilities", { ...ok, UnitIDs: [] }],
    ["/Utilities/PostUtilities", { ...ok, UnitIDs: Array.from({ length: 26 }, (_, i) => i + 1) }], ["/Utilities/PostUtilities", { ...ok, UnitIDs: [20, 20] }], ["/Utilities/PostUtilities", { ...ok, Surprise: 1 }],
    ["/Utilities/PostUtilities", { ...ok, Memo: ["x"] }], ["/Utilities/PostUtilities", [ok]], ["/Utilities/PostUtilities?saveOptions=1", ok], ["/Postings/RollbackPosting", ok]] as const)
    await assert.rejects(rm.write("POST", p, "t", body), RmError, `${p} ${JSON.stringify(body)}`);
  const none = new RmClient({ baseUrl: "http://rm.test", allow: /^\/x$/, writes: true, scope: { properties: ["3"], meterTypes: [] }, fetchImpl: (async () => new Response("{}")) as never });
  await assert.rejects(none.write("POST", "/Utilities/PostUtilities", "t", ok), RmError);   // no utility list: refused
  assert.equal(sent.length, 0);
  assert.equal((await rm.write("POST", "/Utilities/PostUtilities", "t", ok)).status, 200);
  assert.deepEqual(sent, ["http://rm.test/Utilities/PostUtilities"]);
});

test("muplus: RateBlend weights the period's days (before the first rate = 0); C*RateBlend = 500*rate*11/30; Round Nearest, a half away from zero; unknown names refused", () => {
  const v = { name: "x", rates: [{ date: "2026-12-01", rate: 0.12345 }] };
  // 2026-11-12..2026-12-11 = 30 days, 11 of them on/after 2026-12-01
  assert.deepEqual(rateBlend(v, "2026-11-11", "2026-12-11"), q(12345n * 11n, 100000n * 30n));
  assert.deepEqual(evalExpression("C * RateBlend('X')", new Map([["c", q(500n)]]), [v], "2026-11-11", "2026-12-11"), dec("22.6325"));
  assert.deepEqual(roundQ(dec("12.345"), 2), dec("12.35")); assert.deepEqual(roundQ(dec("-1.005"), 2), dec("-1.01")); assert.deepEqual(roundQ(dec("10.154"), 2), dec("10.15"));
  // rows unrounded unless Round is set; earlier results by name (any case); a minus sign; parentheses; Rate = the latest rate on or before the current reading
  const rows = [{ VariableName: "A", Calculation: "C * 0.333", SortOrder: 1 }, { VariableName: "Post", Calculation: "-(-a) * 3 + Rate('x')", Round: 2, RoundingMethod: "Nearest", SortOrder: 2 }];
  assert.equal(evaluate(rows, [v], q(10n), "2026-11-11", "2026-12-11"), 999 + 12);
  assert.throws(() => evaluate(rows, [v], q(10n), "2026-11-01", "2026-11-30"), /Rate\('x'\) with no rate on or before 2026-11-30/);
  assert.throws(() => evaluate([{ VariableName: "Post", Calculation: "B + 1", Round: 2, RoundingMethod: "Nearest" }], [], q(1n), "2026-11-11", "2026-12-11"), (e) => e instanceof NotEvaluable && /names 'B'/.test(e.message));
  assert.throws(() => evaluate([{ VariableName: "Total", Calculation: "1" }], [], q(1n), "2026-11-11", "2026-12-11"), /not Post/);
  assert.throws(() => evaluate([{ VariableName: "Post", Calculation: "1 / (C - 1)", Round: 2, RoundingMethod: "Nearest" }], [], q(1n), "2026-11-11", "2026-12-11"), /division by zero/);
  assert.throws(() => evaluate([{ VariableName: "Post", Calculation: "1 +", Round: 2, RoundingMethod: "Nearest" }], [], q(1n), "2026-11-11", "2026-12-11"), NotEvaluable);
});
