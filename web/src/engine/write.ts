// The write tools (branch write/udf, a limited test). They exist only when the context can write (RM_WRITE=1). One engine (runWrite)
// runs every write action; an action only says which records it takes, how to check the input, what it reads and what it sends. Rules:
// - a record is writable only when its property is listed in RM_WRITE_PROPERTIES (empty = nothing is writable); checked before any action code;
// - the input is checked against live definitions before anything is proposed;
// - a person confirms each change in a form (MCP elicitation). There is no argument that confirms: the model cannot approve itself;
// - the record is read again right before the write and read back after it; writes are never retried;
// - every attempt goes to local/write_log.jsonl, and a logged attempt makes an earlier approval of the same change stale.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { inputRequired, inputResponse, type InputRequiredResult } from "@modelcontextprotocol/server";
import type { Ctx } from "./context.ts";
import { NotRun, ToolError } from "./errors.ts";
import { accessReport } from "./access.ts";
import { METER_KEYS, RC_KEYS, RmError, SessionExpired, UNIT_KEYS } from "../rm.ts";

type Field = { UserDefinedFieldID: number; Name: string; FieldType: string; ComboList?: string; PrecisionValue?: number; IsRequired?: boolean };
type Json = Record<string, any>;
export type Target = { kind: string; coll: string; id: number; name: string; propertyId: number };
/** What an action may use: GETs, the clock and the RM_WRITE_* settings. Never rmWrite, the form answers, the log or the login. */
export type Reader = { get(path: string, params?: Record<string, string>): Promise<any>; now(): Date; setting(name: string): string | undefined };
/** One proposed change. old null = a new entry. items are the body rows without the parent key (the engine adds it).
 *  revert: the tool arguments that put old back (logged with a write; none = undo_last_write cannot undo it).
 *  marker: a new entry's marker (charges, credits): once any attempt of it was sent and logged, it is never proposed again.
 *  check gets the write's HTTP status (none: no answer); say: the reply's text instead of the engine's (a write that landed differently). */
export type Change = { what: string; old: string | null; new: string; items: Json[]; revert?: Json; note?: string; marker?: string;
  check(r: Reader, status?: number): Promise<{ ok: boolean; seen: string; ref?: number; say?: string }> };   // note: more lines for the form
export type Plan = { noop?: string; done?: string; changes: Change[] };   // noop/done may keep the one change: a batch lists it as already set
/** kinds: the kind argument's values and their collection ("tenant" -> "Tenants").
 *  collectionPost: the write goes to /{coll} itself (no per-record route) and replaces the record's whole row: the one item is that row as read, with the change. */
/** money: off unless RM_WRITE_MONEY=1. retype: the amount (canonical "12.50") the person must type again in the form; one row only; null = this change moves no amount (no field).
 *  noUndo: the DONE reply's last sentence for a money change without a revert. batch: a retype action that may run as a batch (the total is typed again).
 *  label: a model without Name: the fields the engine reads for the target (with PropertyID) and the record's name made from them. */
export type Action = { name: string; tool: Json; kinds: Record<string, string>; path: (coll: string, id: number) => string; parentKey: string; collectionPost?: true; unproven?: true;
  money?: true; retype?: (ch: Change) => string | null; noUndo?: (ch: Change) => string; batch?: true; label?: { fields: string; name(rec: Json): string };
  plan(r: Reader, t: Target, args: Json): Promise<Plan> };

const UDF_KINDS: Record<string, string> = { tenant: "Tenants", unit: "Units", property: "Properties", prospect: "Prospects" };
const NOTE_KINDS: Record<string, string> = { tenant: "Tenants", unit: "Units", property: "Properties", prospect: "Prospects" };
const NOTE_TYPE: Record<string, string> = { tenant: "TenantProspect", prospect: "TenantProspect", unit: "Unit", property: "Property" };
const kindProp = (k: Record<string, string>) => ({ type: "string", enum: Object.keys(k), description: Object.keys(k).join(", ") });

export const WRITE_INSTRUCTIONS = "\nWRITES (limited test, test property only): set_custom_field changes ONE custom field of one tenant, unit, property or prospect (call custom_fields first for the field's exact name and format). " +
  "add_note adds ONE history note to a tenant, unit, property or prospect (call note_categories first for a category it may use). " +
  "set_market_rent sets a unit's market rent from a date, today or later (call market_rent first for the unit's history). " +
  "set_unit_field changes ONE of a unit's Comment, Bedrooms, Bathrooms or SquareFootage. " +
  "set_custom_fields changes 2 to 25 custom fields of tenants, units, properties or prospects with one confirmation, written one at a time in order; a reply starting PARTLY WRITTEN means some rows were written and some not (it says which). " +
  "post_charge (only when money writes are switched on) posts ONE charge dated today to a tenant; the user confirms and types the amount again, and this server cannot undo it. " +
  "credit_tenant (money, like post_charge) gives ONE credit dated today to a tenant, lowering the balance; this server cannot undo it. " +
  "set_recurring_charge (money) adds a tenant's recurring charge (Frequency 1) from a future month's first day, changes its amount, or ends it (sets a To date; never deletes); add and amount ask for the amount again. " +
  "set_meter_reading enters or corrects ONE meter's current reading and date (call meters first for the id); set_meter_readings does 2 to 25 with one confirmation; nothing is posted or billed. " +
  "post_charges (money) posts 2 to 25 charges like post_charge in one form; the user types the total again; a reply starting PARTLY WRITTEN says which were posted. " +
  "undo_last_write puts back the value this server's last custom field, unit field, meter reading or recurring charge amount / end date write (or whole set_custom_fields batch) replaced (not notes, market rent, charges or credits). " +
  "The user confirms every write in a form; never say a write was made unless the reply starts with DONE (ALREADY WRITTEN: it was there before, nothing was sent).";
const READ_TOOLS = [
  { name: "custom_fields", title: "Custom fields and formats",
    description: "Rent Manager: list the custom (user-defined) fields of tenants, units, properties or prospects with the format each accepts (text, list choices, Yes/No, date, number). With id: also that record's current values. Read-only.",
    inputSchema: { type: "object", properties: { kind: kindProp(UDF_KINDS), id: { type: "integer", description: "TenantID, UnitID, PropertyID or ProspectID (optional): show its current values" }, contains: { type: "string", description: "only fields whose name contains this" } }, required: ["kind"] },
    annotations: { title: "Custom fields and formats", readOnlyHint: true, idempotentHint: true, openWorldHint: true } },
  { name: "note_categories", title: "Note categories",
    description: "Rent Manager: the active history note categories (id | name) that add_note may use, for one kind of record when kind is given. Read-only.",
    inputSchema: { type: "object", properties: { kind: kindProp(NOTE_KINDS) } },
    annotations: { title: "Note categories", readOnlyHint: true, idempotentHint: true, openWorldHint: true } },
  { name: "market_rent", title: "Market rent history",
    description: "Rent Manager: the market rent rows of one unit (from | to | amount | comment), oldest first; the row without a To date is the one in effect now and after. Read-only.",
    inputSchema: { type: "object", properties: { id: { type: "integer", description: "UnitID" } }, required: ["id"] },
    annotations: { title: "Market rent history", readOnlyHint: true, idempotentHint: true, openWorldHint: true } },
  { name: "meters", title: "Utility meters and readings",
    description: "Rent Manager: the utility meters of one property or one unit (give one of them): id | unit | utility | meter number | meter type | previous reading on date | current reading on date | billing month/year | pending / approval. set_meter_reading takes the id. Read-only.",
    inputSchema: { type: "object", properties: { property: { type: "integer", description: "PropertyID" }, unit: { type: "integer", description: "UnitID" } } },
    annotations: { title: "Utility meters and readings", readOnlyHint: true, idempotentHint: true, openWorldHint: true } },
  { name: "write_access", title: "What this login may change",
    description: "Rent Manager: what this login may change with this server, one line per write action (OK / MISSING / UNKNOWN), the exact privilege to enable in Rent Manager for each MISSING one, and which properties are writable. Call it when a write is refused (for example 'Insufficient privileges') or when the user asks what the login may do. Read-only.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "What this login may change", readOnlyHint: true, idempotentHint: true, openWorldHint: true } },
];

async function get(ctx: Ctx, p: string, params: Record<string, string> = {}): Promise<any> {
  const r = await ctx.rmGet!(p, params, {});
  if (r.status === 204) return null;
  if (r.status !== 200) throw new ToolError(`Rent Manager answered HTTP ${r.status} for ${p}`);
  return JSON.parse(r.text);
}
const choices = (f: Field) => (f.ComboList ?? "").split("|").map((s) => s.trim()).filter(Boolean);
const reader = (ctx: Ctx): Reader => ({ get: (p, params = {}) => get(ctx, p, params), now: () => ctx.now(), setting: (k) => (k.startsWith("RM_WRITE_") ? ctx.env[k] : undefined) });
const fields = async (r: Reader, coll: string): Promise<Field[]> => (await r.get(`/${coll}/UserDefinedFields`, { pageSize: "1000", ...(coll === "Prospects" ? { embeds: "ProspectUserDefinedFieldLink" } : {}) })) ?? [];
/** A prospect field linked to a tenant field with IsSynchronized changes tenants too (spec: ProspectUserDefinedFieldLinkModel). null = the link cannot be read.
 *  Seen live: no link = {}; a link may come without IsSynchronized (cannot be read, so refused). */
const links = (f: Json): any[] => { const l = f?.ProspectUserDefinedFieldLink; return (Array.isArray(l) ? l : [l]).filter((x) => !(x && typeof x === "object" && !Array.isArray(x) && !Object.keys(x).length)); };
const syncOf = (ls: any[]) => (ls.some((x) => typeof x?.IsSynchronized !== "boolean") ? null : ls.some((x) => x.IsSynchronized));
const synced = (f: Field) => syncOf(links(f));
/** The same link seen from the tenant side, per tenant field id. Tenant definitions do not show it (seen live: {} even on linked
 *  fields), so it is read from the prospect definitions. Unreadable definitions, or a link not naming its tenant field: null for all. */
async function tenantSync(r: Reader): Promise<(id: number) => boolean | null> {
  const all = await r.get("/Prospects/UserDefinedFields", { pageSize: "1000", embeds: "ProspectUserDefinedFieldLink" }).catch(() => null);
  const ls = Array.isArray(all) ? all.flatMap(links) : [null];
  return ls.some((x) => !Number.isInteger(x?.TenantUserDefinedFieldID)) ? () => null : (id) => syncOf(ls.filter((x) => x.TenantUserDefinedFieldID === id));
}
const other = (kind: string) => (kind === "prospect" ? "tenant" : "prospect");
const syncNote = (s: boolean | null, kind: string) => (s === false ? "" : s ? `synchronized with ${other(kind)}s: not writable` : `link to ${other(kind)} fields unreadable: not writable`);

/** What a field accepts, in words for the model and the person. */
export function formatOf(f: Field): string {
  switch (f.FieldType) {
    case "Text": return "any text";
    case "Dropdown": return `one of: ${choices(f).join(" | ")}`;
    case "YesNo": return "Yes or No";
    case "Date": return "a date (YYYY-MM-DD)";
    case "Numeric": return `a number${f.PrecisionValue !== undefined ? ` (up to ${f.PrecisionValue} decimals)` : ""}`;
    default: return `NOT WRITABLE by this tool (${f.FieldType})`;
  }
}
function formatLine(f: Field): string { return formatOf(f) + (f.IsRequired ? ", required" : "");
}

/** The value as Rent Manager stores it for this field type, or a ToolError naming the accepted format. '' always clears. */
export function normalize(f: Field, raw: string): string {
  const v = String(raw ?? "").trim(), bad = () => new NotRun(`'${v}' does not fit field '${f.Name.trim()}': it accepts ${formatOf(f)}.`);
  if (!["Text", "Dropdown", "YesNo", "Date", "Numeric"].includes(f.FieldType)) throw new NotRun(`Field '${f.Name.trim()}' is a ${f.FieldType} field; this tool cannot write that type.`);
  if (v === "") { if (f.IsRequired) throw new NotRun(`Field '${f.Name.trim()}' is required in Rent Manager and cannot be cleared.`); return ""; }
  switch (f.FieldType) {
    case "Dropdown": { const c = choices(f).find((x) => x.toLowerCase() === v.toLowerCase()); if (!c) throw bad(); return c; }
    case "YesNo": { const y = /^(yes|y|true)$/i.test(v), n = /^(no|n|false)$/i.test(v); if (!y && !n) throw bad(); return y ? "Yes" : "No"; }
    case "Date": {
      const m = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})$/.exec(v); if (!m) throw bad();   // also YYYY/M/D, the stored form (an undo writes it back)
      const [y, mo, d] = [Number(m[1]), Number(m[3]), Number(m[4])], t = new Date(Date.UTC(y, mo - 1, d));
      if (y < 1900 || y > 2200 || t.getUTCMonth() !== mo - 1 || t.getUTCDate() !== d) throw bad();
      return `${y}/${mo}/${d}`;   // the form Rent Manager stores (verified live on a unit)
    }
    case "Numeric": { if (!/^-?\d+(\.\d+)?$/.test(v) || (f.PrecisionValue !== undefined && (v.split(".")[1] ?? "").length > f.PrecisionValue)) throw bad(); return v; }
    default: return v;
  }
}

function findField(all: Field[], want: string): Field {
  const w = String(want).trim(), hit = /^\d+$/.test(w) ? all.filter((f) => f.UserDefinedFieldID === Number(w)) : all.filter((f) => f.Name.trim().toLowerCase() === w.toLowerCase());
  if (hit.length === 1) return hit[0];
  const near = all.filter((f) => f.Name.toLowerCase().includes(w.toLowerCase())).slice(0, 8).map((f) => `'${f.Name.trim()}' (${f.UserDefinedFieldID})`);
  throw new NotRun(hit.length ? `Several fields are named '${w}': use the UserDefinedFieldID (${hit.map((f) => f.UserDefinedFieldID).join(", ")}).` : `No custom field '${w}'.${near.length ? " Close: " + near.join(", ") : " Call custom_fields to list them."}`);
}

async function tCustomFields(ctx: Ctx, a: Json): Promise<string> {
  const coll = UDF_KINDS[a.kind]; if (!coll) throw new NotRun(`kind must be ${Object.keys(UDF_KINDS).join(", ")}`);
  const has = String(a.contains ?? "").toLowerCase(), all = (await fields(reader(ctx), coll)).filter((f) => f.Name.toLowerCase().includes(has));
  const cur = new Map<number, string>(), ts = a.kind === "tenant" ? await tenantSync(reader(ctx)) : undefined;
  const sy = (f: Field) => (a.kind === "prospect" ? synced(f) : ts ? ts(f.UserDefinedFieldID) : false);
  if (a.id !== undefined) for (const v of (await get(ctx, `/${coll}/${Number(a.id)}/UserDefinedValues`, { pageSize: "1000" })) ?? []) cur.set(v.UserDefinedFieldID, v.Value ?? "");
  return `Custom fields of ${a.kind} records (${all.length})${a.id !== undefined ? ` with the values of ${a.kind} ${a.id}` : ""}:\n` +
    all.map((f) => `${f.UserDefinedFieldID} | ${f.Name.trim()} | ${syncNote(sy(f), a.kind) || formatLine(f)}${a.id !== undefined ? ` | now: '${cur.get(f.UserDefinedFieldID) ?? ""}'` : ""}`).join("\n");
}

const logDir = (ctx: Ctx) => ctx.writeLog?.dir ?? path.join(ctx.dataDir, "local");   // hosted: the user's folder on the volume
const logFile = (ctx: Ctx) => path.join(logDir(ctx), "write_log.jsonl");
/** false = the line was not appended (the log must never block or fake a result, but the reply says so). */
function log(ctx: Ctx, rec: Json): boolean {
  try { mkdirSync(logDir(ctx), { recursive: true, mode: 0o700 }); appendFileSync(logFile(ctx), JSON.stringify({ ts: ctx.now().toISOString(), ...(ctx.writeLog ? { who: ctx.writeLog.who } : {}), ...rec }) + "\n", { mode: 0o600 }); return true; }
  catch { return false; }
}
function logLines(ctx: Ctx): Json[] {
  let t = "";
  try { t = readFileSync(logFile(ctx), "utf8"); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new NotRun(`local/write_log.jsonl cannot be read (${(e as Error).message}); nothing was written.`); }
  return t.split("\n").flatMap((l) => { try { const r = JSON.parse(l); return r && typeof r === "object" ? [r] : []; } catch { return []; } });
}
const SENT = ["written", "failed", "no answer"];
/** How often this exact change was sent before (written, failed or no answer). Part of the confirmation key: a replayed approval never sends twice. */
const attempts = (ctx: Ctx, base: string) => logLines(ctx).filter((r) => r.base === base && SENT.includes(r.result)).length;
const hash = (x: unknown, n: number) => createHash("sha256").update(JSON.stringify(x)).digest("hex").slice(0, n);
/** Text to whole cents by string logic (no floats): "12.5" -> 1250; more than 2 decimals, a sign (unless signed) or anything else -> null. */
const cents = (x: unknown, signed = false): number | null => {
  const m = /^(-?)(\d{1,12})(?:\.(\d{1,2}))?$/.exec(String(x ?? "").trim());
  return m && (signed || !m[1]) ? (m[1] ? -1 : 1) * (Number(m[2]) * 100 + Number((m[3] ?? "").padEnd(2, "0"))) : null;
};
const fromCents = (c: number) => `${c < 0 ? "-" : ""}${Math.floor(Math.abs(c) / 100)}.${String(Math.abs(c) % 100).padStart(2, "0")}`;
/** The amount a person typed again: spaces, "$" and thousands commas dropped ("1,00" has none), then "12.50" form; anything else null. */
const canon = (x: unknown) => { if (typeof x !== "string") return null; const c = cents(x.replace(/[\s$]/g, "").replace(/(?<=\d),(?=\d{3}(?:[,.]|$))/g, "")); return c === null ? null : fromCents(c); };
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const fits = (f: () => unknown, v: unknown) => { try { return f() === v; } catch { return false; } };   // v passes the action's own check unchanged
class Partly extends ToolError {}   // a batch stopped after its first failure: the reply starts PARTLY WRITTEN / NOT WRITTEN, not ERROR
const busy = new Set<string>();   // confirmation keys being written right now (a second identical call meanwhile is refused)

/** The body of a collection-level POST: the target's whole row. A row without the parent key would CREATE a record, and one naming
 *  another record or property would replace that one, so the shape is checked here, not trusted. */
function collectionBody(a: Action, ch: Change, t: Target): Json[] {
  const no = (why: string) => new ToolError(`${a.name}: ${why}; nothing was sent.`), it = ch.items[0];
  if (ch.items.length !== 1) throw no(`${ch.items.length} change items for a collection-level write (exactly one is allowed)`);
  if (!it || typeof it !== "object" || Array.isArray(it)) throw no("the change item is not a row");
  if (it[a.parentKey] !== t.id) throw no(`the row's ${a.parentKey} is not ${t.id}`);
  if (it.PropertyID !== t.propertyId) throw no(`the row's PropertyID is not ${t.propertyId}`);
  const bad = Object.keys(it).filter((k) => !(typeof it[k] === "string" || typeof it[k] === "boolean" || (typeof it[k] === "number" && Number.isFinite(it[k]))));
  if (bad.length) throw no(`the value of ${bad.join(", ")} is not text, a number or true/false`);
  return [it];
}

/** One write action, start to end: per row the target, allow-list and the action's plan; one form; per row one write, the read-back, the log.
 *  rows: one row (an object) or a batch (a list: one form, all or none, written in order, the first failure stops the rest).
 *  An undo passes expect (per row, the value the undone write left: anything else now means it was changed since), undoOf (that write's ts) and the form's title. */
export async function runWrite(ctx: Ctx, a: Action, rows: Json[] | Json, responses: Record<string, unknown> | undefined, o: { expect?: string[]; undoOf?: string; title?: string } = {}): Promise<string | InputRequiredResult> {
  if (!ctx.rmWrite) throw new NotRun("writes are off (RM_WRITE is not 1).");
  if (Array.isArray(rows) && a.retype && !a.batch) throw new NotRun(`${a.name} writes one row at a time (the amount is typed again for each).`);
  const write = ctx.rmWrite, many = Array.isArray(rows), r = reader(ctx), all: { args: Json; t: Target; ch: Change; head: string; skip?: string }[] = [];
  for (const [i, args] of (many ? rows : [rows]).entries()) {
    try {
      const coll = a.kinds[args.kind], id = Number(args.id);
      if (!coll || !Number.isInteger(id) || id < 1) throw new NotRun(`kind must be ${Object.keys(a.kinds).join(", ")}; id the record's id (a whole number)`);
      const rec = await get(ctx, `/${coll}/${id}`, { fields: a.label ? `${a.label.fields},PropertyID` : "Name,PropertyID" });
      if (!rec) throw new NotRun(`No ${args.kind} ${id} (or this login cannot see it).`);
      const t: Target = { kind: args.kind, coll, id, name: a.label ? a.label.name(rec) : String(rec.Name ?? ""), propertyId: Number(rec.PropertyID) || 0 };
      const allowed = new Set(String(ctx.env.RM_WRITE_PROPERTIES ?? "").split(",").map((s) => s.trim()).filter(Boolean));
      if (!t.propertyId || !allowed.has(String(t.propertyId))) throw new NotRun(`${t.kind} ${id} is on property ${t.propertyId || "(none)"}, which is not a test property. Writes are limited to the properties listed in RM_WRITE_PROPERTIES.`);
      const plan = await a.plan(r, t, args), head = `${t.kind} ${id} ${many ? JSON.stringify(t.name) : `"${t.name}"`}`;   // read right before the write on the confirmed call; a batch escapes the name (see one())
      if (!many && plan.noop) return `NO CHANGE: ${head}: ${plan.noop}`;
      if (!many && plan.done) return `ALREADY WRITTEN: ${head}: ${plan.done}`;
      if (!plan.changes.length && plan.done) throw new NotRun(`${head}: already written: ${plan.done} Leave this row out`);   // a batch row with nothing to list (a charge found by its marker)
      if (plan.changes.length !== 1) throw new ToolError(`${a.name} proposed ${plan.changes.length} changes; one is supported`);
      // any sent attempt of this marked entry, whatever its read-back said, blocks it (a privilege refusal that left nothing is flagged refused)
      const mk = plan.changes[0].marker, sent = mk === undefined ? undefined : logLines(ctx).filter((l) => l.marker === mk && l.result !== "declined" && !l.refused).at(-1);
      if (sent) throw new NotRun(`this same ${plan.changes[0].what} was sent before (${sent.ts}, result ${sent.result}, id ${sent.ref ?? "unknown"}). Check the tenant's ledger in Rent Manager; to post another, change the comment.`);
      all.push({ args, t, ch: plan.changes[0], head, skip: plan.noop ?? plan.done });
    } catch (e) { throw many && e instanceof NotRun ? new NotRun(`row ${i + 1}: ${e.message.replace(/\.$/, "")}. Nothing was proposed.`) : e; }
  }
  // a new entry (old null) is the same only when everything it writes is (two charges of one tenant are fine, the identical one twice is not)
  const same = (x: (typeof all)[0]) => JSON.stringify([x.t.coll, x.t.id, x.ch.what, x.ch.old === null ? x.ch.new : ""]);
  all.forEach((x, j) => { const i = all.findIndex((y) => same(y) === same(x)); if (i < j) throw new NotRun(x.ch.old === null ? `rows ${i + 1} and ${j + 1} are the same ${x.ch.what} for ${x.t.kind} ${x.t.id}. Nothing was proposed.` : `rows ${i + 1} and ${j + 1} change the same field (${x.t.kind} ${x.t.id} ${x.ch.what}). Nothing was proposed.`); });
  all.forEach(({ t, ch }, i) => { if (o.expect && ch.old !== o.expect[i]) throw new NotRun(`${t.kind} ${t.id} ${ch.what} now reads '${ch.old}', not '${o.expect[i]}' as the write of ${o.undoOf} left it: it was changed since. Nothing was undone.`); });
  // a value or name with a line break (or other control character) is shown quoted, so it cannot look like more rows of the form
  const go = all.filter((x) => !x.skip), one = (v: string) => (many && /[\x00-\x1f\x7f]/.test(v) ? JSON.stringify(v) : v);
  const sets = all.filter((x) => x.skip).map((x) => `${x.t.kind} ${x.t.id} ${one(x.ch.what)} is '${one(String(x.ch.old))}'`), already = sets.length ? `Already set, not written: ${sets.join("; ")}` : "";
  if (!go.length) return `NO CHANGE: every row is already set. ${already}`;
  // a money batch: the person types the TOTAL again (whole cents), and the total has its own limit
  const sum = go.reduce((s, x) => { const v = a.retype?.(x.ch); return v == null ? s : (s ?? 0) + (cents(v) ?? NaN); }, null as number | null);
  if (many && sum !== null) {
    const max = cents(ctx.env.RM_WRITE_MAX_TOTAL ?? "1000");
    if (max === null) throw new NotRun("RM_WRITE_MAX_TOTAL in .env is not an amount (e.g. 1000).");
    if (!(sum <= max)) throw new NotRun(`the total ${fromCents(sum)} is above this test's limit of ${fromCents(max)} for one batch (RM_WRITE_MAX_TOTAL). Nothing was proposed.`);
  }
  const sig = many ? [a.name, go.map((x) => [x.t.coll, x.t.id, x.ch.what, x.ch.old, x.ch.new])] : [a.name, go[0].t.coll, go[0].t.id, [[go[0].ch.what, go[0].ch.old, go[0].ch.new]]], base = hash(sig, 16);
  // No await from here to busy.add: the key (with the attempt count) and the in-flight check are one step. undoOf: an undo's approval fits nothing else.
  const key = "confirm_" + hash([...sig, attempts(ctx, base), ...(o.undoOf ? [o.undoOf] : [])], 16), ans = inputResponse(responses, key);
  const again = many ? (sum === null ? null : fromCents(sum)) : a.retype?.(go[0].ch) ?? null, last = go.every((x) => x.ch.revert) ? "" : " This server cannot undo it.", what = many ? "total" : "amount";
  const now = (v: string | null) => (v === null ? "(nothing: a new entry)" : v === "" ? "(empty)" : one(v)), next = (v: string) => (v === "" ? "(empty: clear the field)" : one(v));
  if (ans.kind !== "elicit")
    return inputRequired({ inputRequests: { [key]: inputRequired.elicit({
      message: `${o.title ? o.title + "\n" : ""}` + (many ? `Rent Manager changes (${go.length}), please confirm all or none:\n` +
        go.map((x, i) => `${i + 1}. ${x.head} (property ${x.t.propertyId}): ${one(x.ch.what)}: ${now(x.ch.old)} -> ${next(x.ch.new)}${x.ch.note ? `\n   ${x.ch.note.replace(/\n/g, "\n   ")}` : ""}`).join("\n")
        + (already ? `\n${already}` : "") + (again !== null ? `\nTotal: ${again}` : "") + "\nThey are written one at a time in this order; the first that fails stops the rest."
        : `Rent Manager change, please confirm:\n${go[0].head} (property ${go[0].t.propertyId})\n${cap(go[0].ch.what)}\nNow: ${now(go[0].ch.old)}\nNew: ${next(go[0].ch.new)}`) + (a.collectionPost ? `\nThe whole ${go[0].t.kind} row is sent back as read (${Object.keys(go[0].ch.items[0] ?? {}).length} fields), Rent Manager replaces the row.` : "")
        + (!many && go[0].ch.note ? `\n${go[0].ch.note}` : "") + (again !== null ? `\nType the ${what} again to confirm it.${last}` : ""),
      // the retyped amount has no default: only the person can fill it (the SDK does not check the answer: runWrite does)
      requestedSchema: { type: "object", properties: { confirm: { type: "boolean", title: many ? `Write these ${go.length} changes to Rent Manager` : "Write this change to Rent Manager", default: false },
        ...(again !== null ? { amount: { type: "string", title: `Type the ${what} again`, minLength: 1, maxLength: 12 } } : {}) }, required: again !== null ? ["confirm", "amount"] : ["confirm"] } }) } });
  const W = go.map(({ args, t, ch, head }, i) => ({ args, t, ch, head, entry: { key, base, action: a.name, kind: t.kind, id: t.id, what: ch.what, old: ch.old, new: ch.new, ...(ch.revert ? { revert: ch.revert } : {}), ...(ch.marker ? { marker: ch.marker } : {}),
    ...(o.undoOf ? { undoOf: o.undoOf } : {}), ...(many ? { batch: key, row: i + 1, of: go.length } : {}) } }));
  if (ans.action !== "accept" || (ans.content as Json | undefined)?.confirm !== true) {
    for (const w of W) log(ctx, { ...w.entry, result: "declined" });
    return many ? `NOT WRITTEN: the user did not confirm. Nothing was sent; the ${W.length} changes were not made.` : `NOT WRITTEN: the user did not confirm. Nothing was sent; ${W[0].head} ${W[0].ch.what} is unchanged.`;
  }
  if (again !== null && canon((ans.content as Json).amount) !== again) {
    for (const w of W) log(ctx, { ...w.entry, result: "declined", reason: "amount mismatch" });
    return `NOT WRITTEN: the ${what} typed again did not match ${again}. Nothing was sent.`;
  }
  if (busy.has(key)) throw new NotRun("this same change is being written right now; nothing more was sent.");
  busy.add(key);
  try {
    const P = W.map(({ t }) => {
      const p = a.path(t.coll, t.id);
      if (a.collectionPost ? p !== `/${t.coll}` : !p.startsWith(`/${t.coll}/${t.id}/`)) throw new ToolError(`${a.name}: write path ${p} is not ${a.collectionPost ? `/${t.coll}` : `under /${t.coll}/${t.id}/`}; nothing was sent.`);
      return p;
    });
    /** One POST, its answer, the read-back, one log line. Returns, never throws, once the POST was sent: a batch reports every row. */
    const put = async (w: (typeof W)[0], ch: Change, p: string): Promise<{ ok: boolean; text: string; seen?: string; ref?: number; logged: boolean }> => {
      const body = a.collectionPost ? collectionBody(a, ch, w.t) : ch.items.map((i) => ({ ...i, [a.parentKey]: w.t.id }));
      let res: { status: number; text: string };
      try { res = await write(p, body); }
      catch (e) {
        // rm.ts refused it before it left (writes off, unlisted path, the /Units row guard, sign-in): not an attempt, so no log line
        if (e instanceof SessionExpired) throw new ToolError(`NOT WRITTEN: ${e.message} (Rent Manager answered HTTP 401; nothing was written).`);
        if (e instanceof RmError) throw new ToolError(`NOT SENT: ${e.message.replace(/(; nothing was sent)?\.?$/, "")}. Nothing was sent.`);
        // no answer (timeout, network): the write may still have landed. Never retried; say what Rent Manager shows now.
        const cc = await ch.check(r).catch(() => undefined), seen = cc?.seen, s = seen === undefined ? "unknown (could not read it back)" : `'${seen}'`;
        return { ok: false, seen, ref: cc?.ref, logged: log(ctx, { ...w.entry, after: s, ref: cc?.ref, result: "no answer" }), text: `${cc?.say ? cc.say + " " : ""}No answer from Rent Manager (${(e as Error).name}); the change MAY have been written. ${cap(one(ch.what))} now reads ${s} (wanted '${ch.new}'). Check it before trying again.` };
      }
      if (a.collectionPost && res.status >= 200 && res.status < 300) {   // the answer names the saved row: any other row means the POST went somewhere else
        let got: unknown = null; try { got = JSON.parse(res.text); } catch { /* empty or not JSON: the read-back decides */ }
        const rows: any[] | null = Array.isArray(got) ? got : got && typeof got === "object" ? [got] : null;
        if (rows && !(rows.length === 1 && rows[0]?.[a.parentKey] === w.t.id)) {
          const after = "UNEXPECTED: Rent Manager returned a different record (possible create)";
          return { ok: false, logged: log(ctx, { ...w.entry, after, status: res.status, result: "failed" }), text: `${after}. ${a.name} sent one change for ${w.t.kind} ${w.t.id}; check Rent Manager before trying again.` };
        }
      }
      // a read-back that fails is logged too: unlogged, a replayed approval could send the change again
      const c: { ok: boolean; seen?: string; ref?: number; say?: string; err?: string } = await ch.check(r, res.status).catch((e) => ({ ok: false, err: (e as Error).message })), ok = res.status >= 200 && res.status < 300 && c.ok;
      // a privilege refusal that left nothing behind (read back, no new entry) does not block sending the same marked entry again
      const refused = !!ch.marker && res.status >= 400 && /Insufficient privileges/i.test(res.text) && c.seen !== undefined && c.ref === undefined;
      const logged = log(ctx, { ...w.entry, after: c.seen ?? "unknown (could not read it back)", ref: c.ref, status: res.status, result: ok ? "written" : "failed", ...(refused ? { refused: true } : {}) });
      return { ok, seen: c.seen, ref: c.ref, logged, text: c.say ?? (c.seen === undefined ? `Rent Manager answered HTTP ${res.status}; ${one(ch.what)} could not be read back (${c.err}). Check it before trying again.`
        : `Rent Manager answered HTTP ${res.status}; ${one(ch.what)} now reads '${c.seen}' (wanted '${ch.new}'). ${res.text.slice(0, 300)}`) };
    };
    if (!many) {
      const { ch, head } = W[0], c = await put(W[0], ch, P[0]);
      if (!c.ok) throw new ToolError(c.text);
      return (ch.old === null ? `DONE: ${head} ${ch.what} added (confirmed by the user, read back from Rent Manager; id ${c.ref}).`
        : `DONE: ${head} ${ch.what} changed from '${ch.old}' to '${c.seen}' (confirmed by the user, read back from Rent Manager).`) +
        (c.logged ? "" : " WARNING: the write happened, but local/write_log.jsonl did not record it, so undo_last_write will not know about it.") +
        (a.money && !ch.revert ? ` ${a.noUndo?.(ch) ?? "This server cannot undo or void it; to remove it, reverse it in Rent Manager."}` : "");
    }
    const tail = a.money && W.some((w) => !w.ch.revert) ? "\nThis server cannot undo or void what it wrote; to remove a row, reverse it in Rent Manager." : "";
    const out: [boolean, string, string][] = [];
    let stop = false, maybe = false;
    for (const [i, w] of W.entries()) {
      const tag = `${i + 1}. ${w.head} ${one(w.ch.what)}`, was = w.ch.old === null ? null : one(w.ch.old);   // null: a new entry
      if (stop) { out.push([false, tag, was === null ? "NOT SENT" : `NOT SENT (still '${was}')`]); continue; }
      // re-read right before this row's write: the plan again, so the body is built from what Rent Manager holds now
      const fresh = await a.plan(r, w.t, w.args).then((p) => p.changes[0], (e) => (e as Error).message);
      if (typeof fresh === "string" || !fresh || fresh.old !== w.ch.old || fresh.new !== w.ch.new || fresh.what !== w.ch.what) {
        out.push([false, tag, `NOT SENT: ${typeof fresh === "string" ? fresh : !fresh ? "it can no longer be proposed (already written?)" : fresh.old !== w.ch.old ? `it now reads '${one(String(fresh.old))}', not '${was}' as the form showed`
          : `it would now write '${one(fresh.new)}', not '${one(w.ch.new)}' as the form showed`}`]); stop = true; continue;
      }
      const c: { ok: boolean; text: string; seen?: string; ref?: number; logged: boolean } = await put(w, fresh, P[i]).catch((e) => ({ ok: false, text: (e as Error).message, seen: w.ch.old ?? "", logged: true }));   // thrown only before anything was sent
      if (c.ok) out.push([true, tag, `${was === null ? `added (id ${c.ref}): '${one(String(c.seen))}'` : `'${was}' -> '${one(String(c.seen))}'`}${c.logged ? "" : " (WARNING: local/write_log.jsonl did not record it, so undo_last_write will not know about it)"}`]);
      // a new entry may be there when the read-back found one (ref) or could not look
      else { out.push([false, tag, `FAILED: ${c.text}`]); maybe = was === null ? c.ref !== undefined || c.seen === undefined : c.seen !== w.ch.old; }
      stop = !c.ok || !c.logged;
    }
    const n = out.filter(([ok]) => ok).length;
    if (n === W.length) return `DONE: ${n} changes written and read back:\n${out.map(([, t, s]) => `${t}: ${s}`).join("\n")}${already ? `\n${already}` : ""}${tail}`;
    throw new Partly(`${n || maybe ? "PARTLY WRITTEN" : "NOT WRITTEN"}: ${n} of ${W.length} changes written and read back; the first failure stopped the rest:\n` +
      out.map(([ok, t, s]) => `${t}: ${ok ? "written: " : ""}${s}`).join("\n") + (n || maybe ? tail : ""));
  } finally { busy.delete(key); }
}

const setCustomField: Action = {
  name: "set_custom_field", kinds: UDF_KINDS, path: (c, id) => `/${c}/${id}/UserDefinedValues`, parentKey: "ParentID",
  tool: { title: "Set a custom field (asks the user to confirm)",
    description: "Rent Manager WRITE: add, change or clear ONE custom field value of one tenant, unit, property or prospect. The value is checked against the field's format, then the user is shown old and new value in a form and must confirm; nothing is written without that. value='' clears the field.",
    inputSchema: { type: "object", properties: { kind: kindProp(UDF_KINDS), id: { type: "integer", description: "TenantID, UnitID, PropertyID or ProspectID (find it with resolve or query)" },
      field: { type: "string", description: "the field's exact name or its UserDefinedFieldID (see custom_fields)" }, value: { type: "string", description: "the new value; '' clears. Dates YYYY-MM-DD, Yes/No fields Yes or No, list fields one of the listed choices." } }, required: ["kind", "id", "field", "value"] },
    annotations: { title: "Set a custom field", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } },
  async plan(r, t, a) {
    const f = findField(await fields(r, t.coll), a.field), name = f.Name.trim();
    // a synchronized pair changes both sides (the other side's record may be on any property); unit and property fields have no link
    const s = t.kind === "prospect" ? synced(f) : t.kind === "tenant" ? (await tenantSync(r))(f.UserDefinedFieldID) : false, o = other(t.kind);
    if (s !== false) throw new NotRun(s ? `field '${name}' is kept synchronized with a ${o} field; changing it would also change ${o}s. Not supported.`
      : `field '${name}': whether it is kept synchronized with a ${o} field cannot be read; changing it might also change ${o}s. Not supported.`);
    const value = normalize(f, a.value);
    // the row is picked by field id here, not by trusting the filter: a wrong row would show and overwrite another field
    const read = async () => (((await r.get(`/${t.coll}/${t.id}/UserDefinedValues`, { filters: `UserDefinedFieldID,eq,${f.UserDefinedFieldID}`, pageSize: "1000" })) ?? []) as Json[]).find((v) => v.UserDefinedFieldID === f.UserDefinedFieldID);
    const now = await read(), old = String(now?.Value ?? "");
    // Body shape and clearing with '' verified live (docs/WRITE-TEST.md).
    const changes: Change[] = [{ what: `field '${name}'`, old, new: value, items: [{ ...(now?.UserDefinedValueID ? { UserDefinedValueID: now.UserDefinedValueID } : {}), UserDefinedFieldID: f.UserDefinedFieldID, Value: value }],
      ...(fits(() => normalize(f, old), old) ? { revert: { kind: t.kind, id: t.id, field: String(f.UserDefinedFieldID), value: old } } : {}),
      check: async () => { const v = String((await read())?.Value ?? ""); return { ok: v === value, seen: v }; } }];
    return old === value ? { noop: `'${name}' is already '${old}'.`, changes } : { changes };   // a batch names the row (its form, the duplicate check), so the change stays
  },
};

const categories = async (r: Reader): Promise<Json[]> => (await r.get("/HistoryCategories", { embeds: "HistoryCategoryTypes", pageSize: "1000" })) ?? [];
// embedded rows {HistoryCategoryTypeID, HistoryCategoryID, HistoryCategoryType: "All"|"Unit"|...} (seen live)
const typesOf = (c: Json): string[] => (Array.isArray(c.HistoryCategoryTypes) ? c.HistoryCategoryTypes : []).map((x: any) => x?.HistoryCategoryType).filter((x: unknown): x is string => typeof x === "string");
// such a category (live: a "show on the portal" one) may put the note in front of tenants
const portal = (c: Json) => /\b(twa|portal|tenant web)\b/i.test(String(c.Name ?? ""));
/** A category with no type info is accepted: Rent Manager refuses the note if it does not fit. */
const fitsKind = (c: Json, kind: string) => { const ty = typesOf(c).map((x) => x.trim().toLowerCase()); return !ty.length || ty.includes("all") || ty.includes(NOTE_TYPE[kind].toLowerCase()); };
const localTime = (d: Date) => { const p = (n: number) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; };

const addNote: Action = {
  name: "add_note", kinds: NOTE_KINDS, path: (c, id) => `/${c}/${id}/HistoryNotes`, parentKey: "ParentID",
  tool: { title: "Add a history note (asks the user to confirm)",
    description: "Rent Manager WRITE: add ONE history note to one tenant, unit, property or prospect. The category must be active and fit the record (see note_categories). The user is shown the record, category and text in a form and must confirm; nothing is written without that. The same note is never added twice.",
    inputSchema: { type: "object", properties: { kind: kindProp(NOTE_KINDS), id: { type: "integer", description: "TenantID, UnitID, PropertyID or ProspectID (find it with resolve or query)" },
      category: { type: "string", description: "the note category's exact name or HistoryCategoryID (see note_categories)" }, text: { type: "string", description: "the note, up to 2000 characters; line breaks allowed" } }, required: ["kind", "id", "category", "text"] },
    annotations: { title: "Add a history note", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } },
  async plan(r, t, a) {
    const all = await categories(r), w = String(a.category ?? "").trim();
    const hit = /^\d+$/.test(w) ? all.filter((c) => c.HistoryCategoryID === Number(w)) : all.filter((c) => String(c.Name ?? "").trim().toLowerCase() === w.toLowerCase());
    if (hit.length !== 1) throw new NotRun(hit.length ? `Several note categories are named '${w}': use the id (${hit.map((c) => c.HistoryCategoryID).join(", ")}).` : `No note category '${w}'. Call note_categories to list them.`);
    const cat = hit[0], cn = String(cat.Name ?? "").trim();
    if (cat.IsActive !== true) throw new NotRun(`Note category '${cn}' is not active.`);
    if (portal(cat)) throw new NotRun(`notes in category '${cn}' may be visible to tenants in the web portal; this tool does not write them`);
    if (!fitsKind(cat, t.kind)) throw new NotRun(`Note category '${cn}' is not for ${t.kind} notes (it is for: ${typesOf(cat).join(", ")}). Call note_categories with kind=${t.kind}.`);
    const text = String(a.text ?? "").trim();
    if (!text) throw new NotRun("The note text is empty.");
    if (text.length > 2000) throw new NotRun(`The note text has ${text.length} characters; at most 2000.`);
    if (/[\x00-\x09\x0b-\x1f\x7f]/.test(text)) throw new NotRun("The note text has control characters; only line breaks are allowed.");
    // the marker makes the note findable: the same note (record, category, text) is recognised and never added twice
    const m = hash([t.coll, t.id, cat.HistoryCategoryID, text], 12);
    const list = async () => ((await r.get(`/${t.coll}/${t.id}/HistoryNotes`, { filters: `Note,ct,${m}`, pageSize: "1000" })) ?? []) as Json[];
    const mine = (rows: Json[]) => rows.filter((n) => String(n.Note ?? "").includes(m));   // matched here: the filter is not trusted
    const rows = await list();
    if (rows.length >= 1000) throw new NotRun(`${t.kind} ${t.id} has too many notes to check for this one; nothing was written.`);
    const dup = mine(rows)[0];
    if (dup) return { done: `note already there (HistoryID ${dup.HistoryID}).`, changes: [] };
    // fixed fields only: no follow-up task, attachment, file, owner statement, payments tab, PO comment, pin or lock
    return { changes: [{ what: "note", old: null, new: `${cn}: ${text}`, items: [{ HistoryCategoryID: cat.HistoryCategoryID, Note: `${text}\n[MCP test ${m}]`, HistoryDate: localTime(r.now()) }],
      check: async () => {
        const n = mine(await list()).filter((x) => x.HistoryCategoryID === cat.HistoryCategoryID);
        return { ok: n.length === 1, seen: n.length === 1 ? String(n[0].Note).split("\n")[0] : `${n.length} notes with marker ${m}`, ref: n[0]?.HistoryID };
      } }] };
  },
};

const day = (x: unknown) => String(x ?? "").slice(0, 10), money = (x: unknown) => String(Number(x)), isOpen = (x: Json) => !x.ToDate;
const isDay = (s: string) => { const m = /^(\d{4})-(\d\d)-(\d\d)$/.exec(s); return !!m && new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toISOString().slice(0, 10) === s; };
const dayBefore = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 864e5).toISOString().slice(0, 10);
// live: the POST was refused (HTTP 403) "User does not have access to view market rent information." while this login's GET worked;
// whether a login that may not view it gets 403 or an empty 204 on the GET is not known, so an empty answer says both
const MR_PRIV = "this login may not view market rent (Rent Manager privilege 'Modify market rent', admin screen: Recurring Charges / Market Rent > Modify market rent)";
const rents = async (r: Reader, id: number): Promise<Json[]> => (((await r.get(`/Units/${id}/MarketRent`, { pageSize: "1000" }).catch((e) => { throw /HTTP 403 /.test(e.message) ? new NotRun(`unit ${id}: ${MR_PRIV}.`) : e; })) ?? []) as Json[]).sort((x, y) => day(x.FromDate).localeCompare(day(y.FromDate)));
/** The entry in effect on day d: "valid from its From date until the date of the next entry". */
const inEffect = (rows: Json[], d: string) => rows.filter((x) => day(x.FromDate) <= d).at(-1);
// one format for Now / New / read-back, so everything written is in the form
const show = (amount: unknown, comment: string) => money(amount) + (comment ? ` (comment: ${comment})` : ""), rentOf = (x: Json) => show(x.Amount, String(x.Comment ?? "").trim());

const setMarketRent: Action = {
  unproven: true,   // not yet run against Rent Manager: offered only with RM_WRITE_UNPROVEN=1 (the supervised first test)
  name: "set_market_rent", kinds: { unit: "Units" }, path: (c, id) => `/${c}/${id}/MarketRent`, parentKey: "UnitID",
  tool: { title: "Set a unit's market rent (asks the user to confirm)",
    description: "Rent Manager WRITE: set the market rent of ONE unit from a date (today or later). A date after the unit's latest entry adds a new entry; the latest entry's own date changes that entry; an earlier date is refused. The user is shown the amount in effect on that date and the new amount in a form and must confirm; nothing is written without that. See market_rent for the unit's entries.",
    inputSchema: { type: "object", properties: { id: { type: "integer", description: "UnitID (find it with resolve or query)" },
      amount: { type: ["number", "string"], description: "the market rent amount, e.g. 1250 or 1250.50: more than 0, at most 100000, up to 2 decimals" },
      from: { type: "string", description: "the date it takes effect, YYYY-MM-DD, today or later" }, comment: { type: "string", description: "optional, one line, up to 200 characters" } }, required: ["id", "amount", "from"] },
    annotations: { title: "Set a unit's market rent", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
  async plan(r, t, a) {
    const v = String(a.amount ?? "").trim(), amt = Number(v);
    if (!/^\d+(\.\d{1,2})?$/.test(v) || !(amt > 0) || amt > 100000) throw new NotRun(`amount '${v}' is not accepted: a number above 0 and at most 100000 with up to 2 decimals (e.g. 1250 or 1250.50).`);
    const from = String(a.from ?? "").trim();
    if (!isDay(from)) throw new NotRun(`from '${from}' is not a date (YYYY-MM-DD).`);
    if (from < localTime(r.now()).slice(0, 10)) throw new NotRun("a past From date is refused (it changes vacancy-loss reports).");
    const comment = a.comment === undefined ? undefined : String(a.comment).trim();
    if (comment !== undefined && comment.length > 200) throw new NotRun(`The comment has ${comment.length} characters; at most 200.`);
    if (comment && /[\x00-\x1f\x7f]/.test(comment)) throw new NotRun("The comment has control characters or line breaks; one line only.");
    const rows = await rents(r, t.id), latest = rows.at(-1), prior = rows.find(isOpen), was = inEffect(rows, from);
    if (latest && from < day(latest.FromDate)) throw new NotRun(`unit ${t.id} has a market rent entry from ${day(latest.FromDate)}; a From date before the latest entry is refused (no inserting into history).`);
    const edit = latest && from === day(latest.FromDate) ? latest : undefined, keep = comment ?? (edit ? String(edit.Comment ?? "") : undefined);
    const want = (keep ?? "").trim(), shown = show(amt, want);
    if (edit && rentOf(edit) === shown) return { noop: `market rent from ${from} is already ${shown}.`, changes: [] };
    const FromDate = `${from}T00:00:00`, closes = !edit && prior;
    return { changes: [{ what: `market rent from ${from}`, old: was ? rentOf(was) : "", new: shown,
      items: [edit ? { MarketRentID: edit.MarketRentID, Amount: amt, FromDate, Comment: keep } : { Amount: amt, FromDate, ...(comment !== undefined ? { Comment: comment } : {}) }],
      check: async () => {
        const now = await rents(r, t.id), hit = now.filter((x) => day(x.FromDate) === from), open = now.filter(isOpen).length, cur = inEffect(now, from);
        // Open question until a live write: does Rent Manager end the earlier entry itself? If not, the fix is a second item closing it in the same POST.
        const closed = !closes || day(now.find((x) => x.MarketRentID === prior?.MarketRentID)?.ToDate) === dayBefore(from);
        const ok = hit.length === 1 && rentOf(hit[0]) === shown && open === 1 && closed;
        return { ok, seen: (cur ? rentOf(cur) : "") + (ok ? "" : !closed ? `; the entry from ${day(prior?.FromDate)} was left open` : `; ${hit.length} entries from ${from}, ${open} without a To date`), ref: hit[0]?.MarketRentID };
      } }] };
  },
};

type UnitField = { label: string; format: string; parse(raw: string): string | number; show(v: unknown): string };
// these three are not nullable in the spec (live: an empty one reads 0); absent = 0
const num = (v: unknown) => String(Number(v ?? 0));
const whole = (label: string, max: number) => (raw: string) => { const v = String(raw ?? "").trim(); if (!/^\d{1,7}$/.test(v) || Number(v) > max) throw new NotRun(`${label} '${v}' is not accepted: a whole number 0 to ${max}.`); return Number(v); };
// Hand-written: only these fields may be changed. Rent Manager has no per-unit route, so every write is POST /Units (collectionPost).
const UNIT_FIELDS: Record<string, UnitField> = {
  Comment: { label: "unit comment", format: "text up to 1000 characters, line breaks allowed; '' clears",
    parse(raw) {
      const v = String(raw ?? "").trim();
      if (v.length > 1000) throw new NotRun(`The comment has ${v.length} characters; at most 1000.`);
      if (/[\x00-\x09\x0b-\x1f\x7f]/.test(v)) throw new NotRun("The comment has control characters; only line breaks are allowed.");
      return v;
    }, show: (v) => String(v ?? "") },
  Bedrooms: { label: "bedrooms", format: "a whole number 0 to 20", parse: whole("bedrooms", 20), show: num },
  Bathrooms: { label: "bathrooms", format: "a number 0 to 20 in steps of 0.5 (e.g. 1.5)",
    parse(raw) { const v = String(raw ?? "").trim(), n = Number(v); if (!/^\d{1,2}(\.\d+)?$/.test(v) || n > 20 || !Number.isInteger(n * 2)) throw new NotRun(`bathrooms '${v}' is not accepted: a number 0 to 20 in steps of 0.5 (e.g. 1.5).`); return n; }, show: num },
  SquareFootage: { label: "square footage", format: "a whole number 0 to 1000000", parse: whole("square footage", 1000000), show: num },
};
// Set by Rent Manager on every save (spec UnitModel has no read-only flags for fields; these are its Create/Update stamps): never sent, not compared.
const SERVER_KEYS = ["CreateDate", "CreateUserID", "UpdateDate", "UpdateUserID"];
// Look server-set (vacancy, the last listing feed run): never sent, but compared after the write, so a change is reported.
// Rent Manager renumbers SortOrder (a global position) by itself, unrelated to our write (live 2026-12-11): sent back as read, not compared.
const NOT_COMPARED = ["SortOrder"];
const NOT_SENT = ["IsVacant", "LastSuccessfulOnlineListingsPosting"];
// live: a GET without fields leaves out defaults (0, -1, false, NotSet); named in fields they come back, so they are sent back as read
const UNIT_READ = [...UNIT_KEYS, ...NOT_SENT, ...SERVER_KEYS].join(",");
// live: POST /Units replaces the whole row (a key left out is cleared) and refuses a row without these ("A valid unit is required.")
const UNIT_REQUIRED = ["Name", "PropertyID", "UnitTypeID"];
// The child records a whole-row POST might also save (the spec's embeds with CanBeSaved, top level). Never sent; read before and after.
const UNIT_EMBEDS = ["Addresses", "HistoryNotes", "HistorySystemNotes", "Images", "MarketRent", "RecurringCharges", "UnitAmenities", "UnitDefaultSecurityDeposits", "UnitProhibitedRVTypes", "UnitStatuses", "UserDefinedValues"];
const RC_EMBEDS = ["CreditAllocations", "RecurringChargeExceptions"], METER_EMBEDS = ["UtilityMeterLinkedReadings", "UtilityReadingFileMap"];
type Kids = Record<string, string[] | null>;
/** One GET of the record with its child embeds (live on units: every embed named in fields comes back whole, [] when none): per embed its rows'
 *  JSON, sorted. A single embed (UtilityReadingFileMap) is null or {} when none; anything else (missing, not a list or object) is null = unreadable. */
async function children(r: Reader, p: string, idKey: string, embeds: string[]): Promise<Kids> {
  const x = ((await r.get(p, { embeds: embeds.join(","), fields: [idKey, ...embeds].join(",") })) ?? {}) as Json;
  return Object.fromEntries(embeds.map((e) => { const v = x[e], rows = Array.isArray(v) ? v : v === null ? [] : v && typeof v === "object" ? (Object.keys(v).length ? [v] : []) : null; return [e, rows && rows.map((y) => JSON.stringify(y)).sort()]; }));
}
/** "<Embed> (n rows -> m rows)" per child list that differs or became unreadable; grows: a list that may only gain rows (Rent Manager's own change log). */
const kidsDiff = (a: Kids, b: Kids, grows = "") => Object.keys(a).filter((e) => !a[e] || !b[e] || (e === grows ? !a[e]!.every((s) => b[e]!.includes(s)) : JSON.stringify(a[e]) !== JSON.stringify(b[e])))
  .map((e) => `${e} (${a[e]?.length ?? "unreadable"} rows -> ${b[e]?.length ?? "unreadable"} rows)`);
/** Refuse a row with any child record (or one that cannot be read): whether children survive the row being sent back is not proven. */
const noKids = (k: Kids, what: string) => { const has = Object.keys(k).filter((e) => k[e]?.length !== 0);
  if (has.length) throw new NotRun(`${what} has ${has.map((e) => (k[e] ? `${k[e]!.length} ${e}` : `${e} that cannot be read`)).join(" and ")}; whether they survive the row being sent back is not proven, so it is not changed here.`); };

const setUnitField: Action = {
  name: "set_unit_field", kinds: { unit: "Units" }, path: (c) => `/${c}`, parentKey: "UnitID", collectionPost: true,
  tool: { title: "Set a unit field (asks the user to confirm)",
    description: `Rent Manager WRITE: change ONE field of one unit: ${Object.entries(UNIT_FIELDS).map(([k, f]) => `${k} (${f.format})`).join("; ")}. Rent Manager replaces the whole unit row, so the row is read right before the write and sent back as read with the one change. The user is shown the current and new value in a form and must confirm; nothing is written without that. After the write the whole row and its child records (addresses, notes, custom fields...) are read back: any other change is reported as an error.`,
    inputSchema: { type: "object", properties: { id: { type: "integer", description: "UnitID (find it with resolve or query)" },
      field: { type: "string", enum: Object.keys(UNIT_FIELDS), description: Object.keys(UNIT_FIELDS).join(", ") }, value: { type: "string", description: "the new value (see the formats above)" } }, required: ["id", "field", "value"] },
    annotations: { title: "Set a unit field", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } },
  async plan(r, t, a) {
    const key = String(a.field ?? ""), f = Object.hasOwn(UNIT_FIELDS, key) ? UNIT_FIELDS[key] : undefined;
    if (!f) throw new NotRun(`field '${key}' cannot be changed by this tool; it changes only: ${Object.keys(UNIT_FIELDS).join(", ")}.`);
    // every scalar field by name, no embeds: it is the body and the snapshot; the confirmed call reads it again (the plan runs again)
    const v = f.parse(a.value), want = f.show(v), read = async (): Promise<Json> => (await r.get(`/${t.coll}/${t.id}`, { fields: UNIT_READ })) ?? {};
    const snap = await read(), old = f.show(snap[key]);
    // a field not proven to survive a row replace (unknown, or nested) is never sent back
    const odd = Object.keys(snap).filter((k) => !UNIT_READ.split(",").includes(k) || (snap[k] !== null && typeof snap[k] === "object"));
    if (odd.length) throw new NotRun(`unit ${t.id} has a field this server does not know (${odd.join(", ")}); not written`);
    if (old === want) return { noop: `${f.label} is already '${old}'.`, changes: [] };
    const miss = UNIT_REQUIRED.filter((k) => !(typeof snap[k] === "string" ? snap[k].trim() : Number.isInteger(snap[k]) && snap[k] > 0));
    if (miss.length) throw new NotRun(`unit ${t.id}: ${miss.join(", ")} could not be read; Rent Manager requires them with the change. Nothing was proposed.`);
    if (snap.PropertyID !== t.propertyId) throw new NotRun(`unit ${t.id} reads PropertyID ${snap.PropertyID}, not ${t.propertyId}. Nothing was proposed.`);
    // the unit's child records (never sent) must read the same after; Rent Manager may log the edit as a new system note
    const kids = () => children(r, `/${t.coll}/${t.id}`, "UnitID", UNIT_EMBEDS), k0 = await kids(), lost = UNIT_EMBEDS.filter((e) => !k0[e]);
    if (lost.length) throw new NotRun(`unit ${t.id}: its ${lost.join(", ")} could not be read, so the write could not be checked after. Nothing was proposed.`);
    // gap: a change made in Rent Manager by someone else between this read and the POST (the same second) could be overwritten
    // a key read as null (or not returned) is left out; it is cleared to null by the replace, which the read-back checks
    const row = Object.fromEntries(Object.entries({ ...snap, [key]: v }).filter(([k, x]) => x !== null && UNIT_KEYS.includes(k)));
    return { changes: [{ what: f.label, old, new: want, items: [row], ...(fits(() => f.show(f.parse(old)), old) ? { revert: { id: t.id, field: key, value: old } } : {}),
      check: async () => {
        // every key before and after (null and not returned are the same), except the changed one and the server's stamps
        const now = await read(), seen = f.show(now[key]);
        const diff = [...new Set([...Object.keys(snap), ...Object.keys(now)])].filter((k) => k !== key && !SERVER_KEYS.includes(k) && !NOT_COMPARED.includes(k) && JSON.stringify(now[k] ?? null) !== JSON.stringify(snap[k] ?? null))
          .concat(kidsDiff(k0, await kids(), "HistorySystemNotes"));
        return { ok: seen === want && !diff.length, seen: seen + (diff.length ? `; ALSO CHANGED: ${diff.join(", ")}` : "") };
      } }] };
  },
};

// The money checks post_charge, credit_tenant and set_recurring_charge share (one place, so the limits cannot drift apart).
/** The amount in cents: above 0, up to 2 decimals, at most RM_WRITE_MAX_AMOUNT (default 500). */
function amountOf(r: Reader, x: unknown): number {
  const raw = String(x ?? "").trim(), amt = cents(raw), max = cents(r.setting("RM_WRITE_MAX_AMOUNT") ?? "500");
  if (amt === null || amt <= 0) throw new NotRun(`amount '${raw}' is not accepted: a number above 0 with up to 2 decimals (e.g. 25 or 25.50).`);
  if (max === null) throw new NotRun("RM_WRITE_MAX_AMOUNT in .env is not an amount (e.g. 500).");
  if (amt > max) throw new NotRun(`amount ${fromCents(amt)} is above this test's limit of ${fromCents(max)} (RM_WRITE_MAX_AMOUNT).`);
  return amt;
}
/** A charge type by exact name (any case) or ChargeTypeID: listed in RM_WRITE_CHARGE_TYPES and active. */
async function typeOf(r: Reader, x: unknown): Promise<{ tid: number; tn: string }> {
  const ok = String(r.setting("RM_WRITE_CHARGE_TYPES") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!ok.length) throw new NotRun("set RM_WRITE_CHARGE_TYPES in .env to the charge type ids this test may post");
  // fields named: a GET without them leaves out false values (IsActive)
  const types = ((await r.get("/ChargeTypes", { fields: "ChargeTypeID,Name,IsActive", pageSize: "1000" })) ?? []) as Json[], w = String(x ?? "").trim();
  const hit = /^\d+$/.test(w) ? types.filter((y) => y.ChargeTypeID === Number(w)) : types.filter((y) => String(y.Name ?? "").trim().toLowerCase() === w.toLowerCase());
  if (hit.length !== 1) throw new NotRun(hit.length ? `Several charge types are named '${w}': use the ChargeTypeID (${hit.map((y) => y.ChargeTypeID).join(", ")}).` : `No charge type '${w}'.`);
  const ty = hit[0], tid = ty.ChargeTypeID as number, tn = String(ty.Name ?? "").trim();
  if (!ok.includes(String(tid))) throw new NotRun(`charge type '${tn}' (${tid}) is not in RM_WRITE_CHARGE_TYPES; this test may post only charge types ${ok.join(", ")}.`);
  if (ty.IsActive !== true) throw new NotRun(`charge type '${tn}' (${tid}) is not active.`);
  return { tid, tn };
}
/** A UnitID on one of the tenant's leases, on the tenant's (allow-listed) property; left out: the tenant's only current lease unit. */
async function unitOf(r: Reader, t: Target, x: unknown, today: string): Promise<number> {
  const leases = ((await r.get(`/Tenants/${t.id}/Leases`, { fields: "LeaseID,UnitID,PropertyID,MoveOutDate", pageSize: "1000" })) ?? []) as Json[];
  let unit = Number(x);
  if (x === undefined) {   // current = no move-out date, or one today or later
    const cur = [...new Set(leases.filter((l) => !l.MoveOutDate || day(l.MoveOutDate) >= today).map((l) => l.UnitID))];
    if (cur.length !== 1) throw new NotRun(`tenant ${t.id} has ${cur.length} current lease units${cur.length ? ` (${cur.join(", ")})` : ""}; give unit (a UnitID on one of the tenant's leases).`);
    unit = cur[0];
  }
  const on = leases.filter((l) => l.UnitID === unit);
  if (!Number.isInteger(unit) || !on.length) throw new NotRun(`unit ${x ?? unit} is not on any lease of tenant ${t.id}.`);
  if (on.some((l) => l.PropertyID !== t.propertyId)) throw new NotRun(`unit ${unit} is on property ${on.map((l) => l.PropertyID).join(", ")}, not the tenant's property ${t.propertyId}.`);
  return unit;
}
const amountText = (x: unknown) => { const c = cents(String(x)); return c === null ? String(x) : fromCents(c); };

const CHARGE_ARGS = ["kind", "id", "charge_type", "amount", "unit", "comment"];   // kind: added by writeCall (one-kind tool)
/** post_charge and credit_tenant: ONE transaction of a tenant dated today, found again by the marker in its comment; the balance must move by sign * amount. */
function transaction(o: { name: string; seg: "Charges" | "Credits"; idKey: string; noun: string; sign: 1 | -1; note?: string; tool: Json }): Action {
  return {
    unproven: true, money: true,   // money: also needs RM_WRITE_MONEY=1; unproven until a supervised live write
    name: o.name, kinds: { tenant: "Tenants" }, path: (c, id) => `/${c}/${id}/${o.seg}`, parentKey: "AccountID",
    retype: (ch) => fromCents(cents(String(ch.items[0]?.Amount)) ?? NaN), tool: o.tool,
    async plan(r, t, a) {
      const extra = Object.keys(a).filter((k) => !CHARGE_ARGS.includes(k));
      if (extra.length) throw new NotRun(`${o.name} takes only id, charge_type, amount, unit and comment (not ${extra.join(", ")}); the user confirms and types the amount in a form.`);
      const amt = amountOf(r, a.amount), { tid, tn } = await typeOf(r, a.charge_type), today = localTime(r.now()).slice(0, 10), unit = await unitOf(r, t, a.unit, today);
      const note = a.comment === undefined ? "" : String(a.comment).trim();
      if (note.length > 100) throw new NotRun(`The comment has ${note.length} characters; at most 100.`);
      if (/[\x00-\x1f\x7f]/.test(note)) throw new NotRun("The comment has control characters or line breaks; one line only.");
      // the marker makes it findable: the same transaction (kind, tenant, unit, type, amount, day, comment) is recognised and never posted twice
      // the marker first: a comment Rent Manager cuts short (its limit is not known) keeps it
      const m = hash([o.seg, t.id, unit, tid, amt, today, note], 12), Comment = `[MCP test ${m}]${note ? " " + note : ""}`, F = `${o.idKey},ChargeTypeID,Amount,TransactionDate,UnitID,Comment`;
      const list = async () => ((await r.get(`/Tenants/${t.id}/${o.seg}`, { filters: `Comment,ct,${m}`, fields: F, pageSize: "1000" })) ?? []) as Json[];
      // every transaction of the tenant dated today (not by marker): a new one without the marker is still seen
      const todays = async () => { const x = ((await r.get(`/Tenants/${t.id}/${o.seg}`, { filters: `TransactionDate,ge,${today}`, fields: F, pageSize: "1000" })) ?? []) as Json[];
        if (x.length >= 1000) throw new NotRun(`tenant ${t.id} has too many ${o.noun}s from today on to check; nothing was written.`);
        return x.filter((y) => day(y.TransactionDate) === today); };
      const mine = (rows: Json[]) => rows.filter((x) => String(x.Comment ?? "").includes(m));   // matched here: the filter is not trusted
      const rows = await list();
      if (rows.length >= 1000) throw new NotRun(`tenant ${t.id} has too many ${o.noun}s to check for this one; nothing was written.`);
      const dup = mine(rows)[0];
      if (dup) return { done: `${o.noun} already there (${o.idKey} ${dup[o.idKey]}).`, changes: [] };
      const balance = async () => cents(String(await r.get(`/Tenants/${t.id}/Balance`)), true), before = await balance();   // a bare decimal (live: 0 for a tenant with none)
      if (before === null) throw new NotRun(`tenant ${t.id}'s balance cannot be read, so the ${o.noun} could not be checked after; nothing was proposed.`);
      const shown = (x: Json, c: number | null) => `${c === null ? String(x.Amount) : fromCents(c)} ${tn} (type ${x.ChargeTypeID}) on ${day(x.TransactionDate)}, unit ${x.UnitID}, comment: ${x.Comment}`;
      // the amount is sent positive for a credit too (every credit read live has a positive Amount); never allocations
      const item = { ChargeTypeID: tid, Amount: amt / 100, TransactionDate: `${today}T00:00:00`, Comment, UnitID: unit, PropertyID: t.propertyId }, move = o.sign * amt;
      const known = new Set((await todays()).map((y) => y[o.idKey]));
      return { changes: [{ what: o.noun, old: null, new: shown(item, amt), items: [item], marker: m, ...(o.note ? { note: o.note } : {}),
        check: async (_r, status) => {
          const fresh = (await todays()).filter((y) => !known.has(y[o.idKey])), n = mine(await list()), ids = fresh.map((y) => y[o.idKey]).join(", ");
          if (fresh.length > 1) return { ok: false, seen: `${fresh.length} new ${o.noun}s (${ids})`, ref: fresh[0][o.idKey], say: `WRITTEN BUT NOT AS EXPECTED: ${fresh.length} new ${o.noun}s exist (${ids}). Do NOT post again; check them in Rent Manager.` };
          const x = fresh[0] ?? (n.length === 1 ? n[0] : undefined);   // the one new row, else the one marked row
          if (!x) return { ok: false, seen: `${n.length} ${o.noun}s with marker ${m}`, ref: n[0]?.[o.idKey] };
          const after = await balance(), c = cents(String(x.Amount)), moved = after === null ? null : after - before;
          const diff = [!String(x.Comment ?? "").includes(m) && `the marker ${m} is not in its comment`, c !== amt && `amount ${x.Amount}`, x.ChargeTypeID !== tid && `charge type ${x.ChargeTypeID}`, day(x.TransactionDate) !== today && `date ${day(x.TransactionDate)}`, x.UnitID !== unit && `unit ${x.UnitID}`,
            moved === null ? "the balance after cannot be read" : moved !== move && `the balance moved by ${fromCents(moved)}, not ${fromCents(move)}`].filter(Boolean);
          const why = [...diff, ...(status !== undefined && (status < 200 || status >= 300) ? [`Rent Manager answered HTTP ${status}`] : [])];
          return { ok: !diff.length, seen: shown(x, c) + (diff.length ? `; DIFFERS: ${diff.join("; ")}` : ""), ref: x[o.idKey],
            ...(fresh.length && why.length ? { say: `WRITTEN BUT NOT AS EXPECTED: a new ${o.noun} ${x[o.idKey]} exists (${why.join("; ")}). Do NOT post it again; check it in Rent Manager.` } : {}) };
        } }] };
    },
  };
}
const txProps = { id: { type: "integer", description: "TenantID (find it with resolve or query)" },
  charge_type: { type: "string", description: "the charge type's exact name or ChargeTypeID" }, amount: { type: ["number", "string"], description: "e.g. 25 or 25.50: above 0, up to 2 decimals" },
  unit: { type: "integer", description: "UnitID on one of the tenant's leases (optional when the tenant has exactly one current lease unit)" }, comment: { type: "string", description: "optional, one line, up to 100 characters" } };
const postCharge: Action = { batch: true, ...transaction({ name: "post_charge", seg: "Charges", idKey: "ChargeID", noun: "charge", sign: 1,
  tool: { title: "Post a charge to a tenant (asks the user to confirm and type the amount again)",
    description: "Rent Manager WRITE (money): post ONE charge to one tenant, dated today (no other date). charge_type: the charge type's exact name or ChargeTypeID; it must be active and listed in this server's RM_WRITE_CHARGE_TYPES. amount: above 0, up to 2 decimals, at most RM_WRITE_MAX_AMOUNT (default 500). unit: a UnitID on one of the tenant's leases (may be left out when the tenant has exactly one current lease unit). The user is shown the tenant, charge type, amount, date, unit and comment in a form, must confirm AND type the amount again; nothing is written without that. The comment gets a marker [MCP test <code>] that shows in the tenant's ledger, so the identical charge (same tenant, unit, type, amount and comment) cannot be posted twice on the same day. This server cannot undo or void a charge: it is reversed in Rent Manager.",
    inputSchema: { type: "object", properties: txProps, required: ["id", "charge_type", "amount"], additionalProperties: false },
    annotations: { title: "Post a charge to a tenant", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } } }) };
const creditTenant = transaction({ name: "credit_tenant", seg: "Credits", idKey: "CreditID", noun: "credit", sign: -1, note: "Rent Manager applies a credit to the tenant's oldest open charge.",
  tool: { title: "Credit a tenant (asks the user to confirm and type the amount again)",
    description: "Rent Manager WRITE (money): give ONE credit to one tenant, dated today (no other date); it lowers the tenant's balance by the amount, and Rent Manager applies it to the tenant's oldest open charge. Same arguments and limits as post_charge: charge_type listed in RM_WRITE_CHARGE_TYPES and active; amount above 0 (a positive number), up to 2 decimals, at most RM_WRITE_MAX_AMOUNT (default 500); unit on one of the tenant's leases. The user is shown the tenant, charge type, amount, date, unit and comment in a form, must confirm AND type the amount again; nothing is written without that. The comment gets a marker [MCP test <code>], so the identical credit cannot be given twice on the same day. This server cannot undo or void a credit: it is reversed in Rent Manager.",
    inputSchema: { type: "object", properties: txProps, required: ["id", "charge_type", "amount"], additionalProperties: false },
    annotations: { title: "Credit a tenant", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } } });

// Read every scalar field by name (a GET without fields leaves out defaults, as for units): the list read is both the body source and the snapshot.
const RC_READ = [...RC_KEYS, ...SERVER_KEYS].join(",");
const RC_MODES: Record<string, string[]> = { add: ["charge_type", "amount", "unit", "from", "to"], amount: ["recurring_charge_id", "amount"], end: ["recurring_charge_id", "to"] };
const END = " end date";   // the end mode's change: no amount moves, so nothing is typed again
// compared after the write: a date by its day, an amount in cents, anything else as JSON (null and not returned are the same)
const rcNorm = (k: string, v: unknown) => (v == null ? null : /Date$/.test(k) ? day(v) : k === "Amount" ? cents(String(v), true) ?? String(v) : JSON.stringify(v));
const setRecurringCharge: Action = {
  unproven: true, money: true,
  name: "set_recurring_charge", kinds: { tenant: "Tenants" }, path: (c, id) => `/${c}/${id}/RecurringCharges`, parentKey: "EntityKeyID",
  retype: (ch) => (ch.what.endsWith(END) ? null : fromCents(cents(String(ch.items[0]?.Amount)) ?? NaN)),
  noUndo: (ch) => (ch.old === null ? "This server does not remove it (that is a delete): end it with set_recurring_charge mode end, or remove it in Rent Manager. It posts charges from its From date until it ends."
    : `This server cannot undo it${ch.what.endsWith(END) ? " (the row had no end date before)" : ""}; change it again with set_recurring_charge, or in Rent Manager.`),
  tool: { title: "Add, change or end a tenant's recurring charge (asks the user to confirm)",
    description: "Rent Manager WRITE (money): ONE recurring charge (Frequency 1) of one tenant. mode add: a new row (charge_type, amount, unit as for post_charge; from = the first day of a month after this one, YYYY-MM-DD; optional to, YYYY-MM-DD, not before from); it posts that charge from its From date until it ends. mode amount: recurring_charge_id and the new amount. mode end: recurring_charge_id and to (YYYY-MM-DD, today or later, not before its From date): the last date it runs; a recurring charge is never deleted. Only the tenant's own Frequency 1 rows that are not calculated or CAM; amount and end send the whole row back as read with the one change; every other row of the tenant must read the same after. The user is shown the row and old and new value in a form and must confirm; for add and amount the user also types the amount again. Nothing is written without that.",
    inputSchema: { type: "object", properties: { id: { type: "integer", description: "TenantID (find it with resolve or query)" }, mode: { type: "string", enum: Object.keys(RC_MODES), description: "add, amount or end" },
      recurring_charge_id: { type: "integer", description: "amount and end: the RecurringChargeID (query Tenants/<id>/RecurringCharges)" },
      charge_type: { type: "string", description: "add: the charge type's exact name or ChargeTypeID" }, amount: { type: ["number", "string"], description: "add and amount: e.g. 25 or 25.50: above 0, up to 2 decimals" },
      unit: { type: "integer", description: "add: UnitID on one of the tenant's leases (optional when the tenant has exactly one current lease unit)" },
      from: { type: "string", description: "add: YYYY-MM-DD, the first day of a month after this one" }, to: { type: "string", description: "add (optional) and end: YYYY-MM-DD, the last date it runs" } },
      required: ["id", "mode"], additionalProperties: false },
    annotations: { title: "Set a tenant's recurring charge", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } },
  async plan(r, t, a) {
    const mode = String(a.mode ?? ""), args = Object.hasOwn(RC_MODES, mode) ? RC_MODES[mode] : undefined;
    if (!args) throw new NotRun(`mode must be ${Object.keys(RC_MODES).join(", ")}.`);
    const extra = Object.keys(a).filter((k) => !["kind", "id", "mode", ...args].includes(k));
    if (extra.length) throw new NotRun(`set_recurring_charge mode ${mode} takes only id, mode, ${args.join(", ")} (not ${extra.join(", ")}); the user confirms in a form.`);
    const today = localTime(r.now()).slice(0, 10), list = async () => ((await r.get(`/Tenants/${t.id}/RecurringCharges`, { fields: RC_READ, pageSize: "1000" })) ?? []) as Json[];
    const snap = await list();
    if (snap.length >= 1000) throw new NotRun(`tenant ${t.id} has too many recurring charges to check; nothing was written.`);
    // a field not proven to survive the write (unknown, or nested) is never sent back
    const odd = [...new Set(snap.flatMap((x) => Object.keys(x).filter((k) => !RC_READ.split(",").includes(k) || (x[k] !== null && typeof x[k] === "object"))))];
    if (odd.length) throw new NotRun(`tenant ${t.id}'s recurring charges have a field this server does not know (${odd.join(", ")}); not written`);
    const desc = (x: Json, tn: string) => `recurring charge ${x.RecurringChargeID ?? "(new)"}: ${tn} (type ${x.ChargeTypeID}), unit ${x.UnitID}, amount ${amountText(x.Amount)}, from ${day(x.FromDate)}, to ${day(x.ToDate) || "(no end)"}`;
    let row: Json | undefined, set: Json, tn: string, ch: Omit<Change, "check" | "items">, kids: (() => Promise<Kids>) | undefined, k0: Kids = {};
    if (mode === "add") {
      const amt = amountOf(r, a.amount), ty = await typeOf(r, a.charge_type), unit = await unitOf(r, t, a.unit, today), from = String(a.from ?? "").trim(), to = a.to === undefined ? "" : String(a.to).trim();
      const n = r.now(), next = localTime(new Date(n.getFullYear(), n.getMonth() + 1, 1)).slice(0, 10);
      if (!isDay(from) || !from.endsWith("-01") || from < next) throw new NotRun(`from '${from}' is not accepted: the first day of a month after this one (${next} or a later month's first day), YYYY-MM-DD.`);
      if (to && (!isDay(to) || to < from)) throw new NotRun(`to '${to}' is not accepted: a date (YYYY-MM-DD) not before from ${from}.`);
      const dup = snap.find((x) => x.ChargeTypeID === ty.tid && x.UnitID === unit && day(x.FromDate) === from && cents(String(x.Amount)) === amt);
      if (dup) return { done: `recurring charge already there (RecurringChargeID ${dup.RecurringChargeID}).`, changes: [] };
      // the keys a tenant's own row carries (seen live), nothing else; no marker: the Comment is copied onto every charge it posts
      set = { EntityType: "Tenant", UnitID: unit, Frequency: 1, ChargeTypeID: ty.tid, Amount: amt / 100, FromDate: `${from}T00:00:00`, ...(to ? { ToDate: `${to}T00:00:00` } : {}), Comment: "" };
      tn = ty.tn;
      ch = { what: "recurring charge", old: null, new: desc(set, tn), note: `Mode: add (Frequency 1, as the tenant's existing rows). It posts this charge from ${from}${to ? ` to ${to}` : " until it is ended"}.` };
    } else {
      const id = Number(a.recurring_charge_id);
      row = snap.find((x) => x.RecurringChargeID === id);
      if (!Number.isInteger(id) || !row) throw new NotRun(`tenant ${t.id} has no recurring charge ${a.recurring_charge_id}.`);
      const why = row.EntityType !== "Tenant" || row.EntityKeyID !== t.id ? `inherited from ${row.EntityType} ${row.EntityKeyID}` : row.IsCalculated !== false ? "calculated"
        : String(row.Calculation ?? "") !== "" ? "calculated (it has a calculation)" : Number(row.CamRecurringChargeID ?? -1) > 0 ? "a CAM charge" : row.Frequency !== 1 ? `of frequency ${row.Frequency} (only 1 is supported)` : "";
      if (why) throw new NotRun(`recurring charge ${id} is ${why}; this tool changes only the tenant's own plain recurring charges.`);
      if (row.ToDate && day(row.ToDate) < today) throw new NotRun(`recurring charge ${id} ended on ${day(row.ToDate)}; an ended recurring charge is not changed.`);
      kids = () => children(r, `/RecurringCharges/${id}`, "RecurringChargeID", RC_EMBEDS);
      noKids(k0 = await kids(), `recurring charge ${id}`);
      tn = (await typeOf(r, String(row.ChargeTypeID))).tn;
      if (mode === "amount") {
        const amt = amountOf(r, a.amount), old = amountText(row.Amount);
        if (cents(String(row.Amount)) === amt) return { noop: `recurring charge ${id} is already ${old}.`, changes: [] };
        set = { Amount: amt / 100 };
        ch = { what: `recurring charge ${id} amount`, old, new: fromCents(amt), ...(cents(old) !== null && cents(old)! > 0 ? { revert: { mode, recurring_charge_id: id, amount: old } } : {}) };
      } else {
        const to = String(a.to ?? "").trim(), old = day(row.ToDate);
        if (!isDay(to) || to < today || to < day(row.FromDate)) throw new NotRun(`to '${to}' is not accepted: a date (YYYY-MM-DD), today or later and not before its From date ${day(row.FromDate)}.`);
        if (old === to) return { noop: `recurring charge ${id} already ends on ${to}.`, changes: [] };
        set = { ToDate: `${to}T00:00:00` };
        // an empty old To date (no end) cannot be given back through mode end: no revert then
        ch = { what: `recurring charge ${id}${END}`, old, new: to, ...(old && old >= today ? { revert: { mode, recurring_charge_id: id, to: old } } : {}) };
      }
    }
    // whole row as read with the one change (like set_unit_field); a key read as null is left out; the server's stamps are never sent
    const item = Object.fromEntries(Object.entries({ ...row, ...set }).filter(([k, x]) => x !== null && RC_KEYS.includes(k)));
    const sent: Json = { ...item, EntityKeyID: t.id }, tid = row?.RecurringChargeID;
    const note = `${ch.note ?? `Mode: ${mode}. ${desc(row!, tn)}.`}${row ? `\nThe whole row is sent back as read (${Object.keys(sent).length} fields).` : ""}${mode === "end" && !ch.revert ? "\nThis server cannot undo it (the row has no end date now)." : ""}`;
    return { changes: [{ ...ch, note, items: [item],
      check: async () => {
        // every other row identical in every field (a list POST might replace or drop siblings: not proven), the target as sent, no row more or less
        const now = await list(), was = new Map(snap.map((x) => [x.RecurringChargeID, x])), bad: string[] = [];
        for (const x of snap) {
          if (x.RecurringChargeID === tid) continue;
          const y = now.find((z) => z.RecurringChargeID === x.RecurringChargeID);
          if (!y) { bad.push(`REMOVED: ${x.RecurringChargeID}`); continue; }
          const d = [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((k) => !SERVER_KEYS.includes(k) && JSON.stringify(x[k] ?? null) !== JSON.stringify(y[k] ?? null));
          if (d.length) bad.push(`ALSO CHANGED: recurring charge ${x.RecurringChargeID} (${d.join(", ")})`);
        }
        const added = now.filter((z) => !was.has(z.RecurringChargeID)), hit = mode === "add" ? (added.length === 1 ? added[0] : undefined) : now.find((z) => z.RecurringChargeID === tid);
        if (mode === "add" ? added.length !== 1 : added.length) bad.push(`${added.length} new rows${added.length ? ` (${added.map((z) => z.RecurringChargeID).join(", ")})` : ""}`);
        if (hit) {
          const keys = mode === "add" ? Object.keys(sent) : [...new Set([...Object.keys(sent), ...Object.keys(row!), ...Object.keys(hit)])].filter((k) => !SERVER_KEYS.includes(k));
          const want = mode === "add" ? sent : { ...row, ...set }, d = keys.filter((k) => rcNorm(k, want[k]) !== rcNorm(k, hit[k]));
          if (d.length) bad.push(`DIFFERS from what was sent: ${d.join(", ")}`);
        } else if (mode !== "add") bad.push(`REMOVED: ${tid}`);
        if (kids) bad.push(...kidsDiff(k0, await kids()).map((s) => `ALSO CHANGED: ${s}`));
        const seen = !hit ? "(not found)" : mode === "add" ? desc(hit, tn) : mode === "amount" ? amountText(hit.Amount) : day(hit.ToDate);
        return { ok: !bad.length, seen: seen + (bad.length ? `; ${bad.join("; ")}` : ""), ref: hit?.RecurringChargeID };
      } }] };
  },
};

// A meter = one row of /UtilityMeterReadings; like a unit it is changed only by POSTing the whole row to the collection (a row without its id would create a meter).
const METER_READ = [...METER_KEYS, ...SERVER_KEYS].join(",");
const METER_ARGS = ["kind", "id", "reading", "date", "allow_unusual"];   // kind: added by writeCall
const q4 = (x: unknown) => Math.round(Number(x) * 1e4), r4 = (n: number) => String(n / 1e4);   // readings have up to 4 decimals: compared as whole numbers
const readingOf = (v: unknown, d: unknown) => (v == null ? "" : `${r4(q4(v))} on ${day(d)}`);   // one format for Now, New, the read-back and the undo's expect
const NO_METERS = "a meter is set up in the program: Services > Meter Readings (pick the utility and property, enter a meter number and previous reading for the unit)";
const setMeterReading: Action = {
  unproven: true, name: "set_meter_reading", kinds: { meter: "UtilityMeterReadings" }, path: (c) => `/${c}`, parentKey: "UtilityMeterReadingID", collectionPost: true,
  label: { fields: "MeterNumber,UnitID", name: (x) => `meter ${String(x.MeterNumber ?? "").trim()} (unit ${x.UnitID})` },
  tool: { title: "Enter or correct a meter reading (asks the user to confirm)",
    description: "Rent Manager WRITE: set the current reading and its date of ONE utility meter (see meters for the ids). Only the current reading and date change; the whole meter row is read right before the write and sent back as read. The reading may not be below the previous reading (a meter that rolled over is done in the program); the date must be after the previous reading's date and not in the future. A usage more than 3 times the average of the last posted readings is refused unless allow_unusual is true (only after the user said the reading is right). The user is shown the meter, old and new reading, previous reading and usage in a form and must confirm; nothing is written without that. Nothing is posted or billed: posting readings is done in the program.",
    inputSchema: { type: "object", properties: { id: { type: "integer", description: "UtilityMeterReadingID (see meters)" }, reading: { type: ["number", "string"], description: "the current reading, 0 or more, up to 4 decimals" },
      date: { type: "string", description: "the reading's date, YYYY-MM-DD (default today): after the previous reading's date, not in the future" }, allow_unusual: { type: "boolean", description: "true only after the user confirmed an unusual usage is right" } },
      required: ["id", "reading"], additionalProperties: false },
    annotations: { title: "Enter a meter reading", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } },
  async plan(r, t, a) {
    const extra = Object.keys(a).filter((k) => !METER_ARGS.includes(k));
    if (extra.length) throw new NotRun(`set_meter_reading takes only id, reading, date and allow_unusual (not ${extra.join(", ")}); the user confirms in a form.`);
    const raw = String(a.reading ?? "").trim(), today = localTime(r.now()).slice(0, 10), date = a.date === undefined ? today : String(a.date).trim();
    if (!/^\d{1,9}(\.\d{1,4})?$/.test(raw)) throw new NotRun(`reading '${raw}' is not accepted: a number, 0 or more, with up to 4 decimals.`);
    if (!isDay(date)) throw new NotRun(`date '${date}' is not a date (YYYY-MM-DD).`);
    if (date > today) throw new NotRun(`date ${date} is in the future.`);
    if (a.allow_unusual !== undefined && typeof a.allow_unusual !== "boolean") throw new NotRun("allow_unusual is true or false.");
    const read = async (): Promise<Json> => (await r.get(`/${t.coll}/${t.id}`, { fields: METER_READ })) ?? {}, snap = await read();
    // a field not proven to survive a row replace (unknown, or nested) is never sent back
    const odd = Object.keys(snap).filter((k) => !METER_READ.split(",").includes(k) || (snap[k] !== null && typeof snap[k] === "object"));
    if (odd.length) throw new NotRun(`meter ${t.id} has a field this server does not know (${odd.join(", ")}); not written`);
    if (snap.UtilityMeterReadingID !== t.id || snap.PropertyID !== t.propertyId) throw new NotRun(`meter ${t.id} reads id ${snap.UtilityMeterReadingID} on property ${snap.PropertyID}, not ${t.id} on ${t.propertyId}. Nothing was proposed.`);
    // enums come back as names; a value not read is refused too (spec enums eMeterApprovalStatus, eUtilityReadingsTypes)
    const why = snap.IsPending !== false ? "pending (IsPending)" : snap.ApprovalStatus !== "NotSet" ? `in approval (ApprovalStatus ${snap.ApprovalStatus})`
      : Number(snap.ServiceManagerIssueID ?? 0) > 0 ? `linked to service issue ${snap.ServiceManagerIssueID} (a meter swap)` : !["NotSet", "Standard"].includes(snap.ReadingType) ? `a ${snap.ReadingType} reading (only standard readings)` : "";
    if (why) throw new NotRun(`meter ${t.id} is ${why}; this tool changes only plain readings. Do it in the program.`);
    const kids = () => children(r, `/${t.coll}/${t.id}`, "UtilityMeterReadingID", METER_EMBEDS), k0 = await kids();
    noKids(k0, `meter ${t.id}`);
    if (snap.PreviousReading == null) throw new NotRun(`meter ${t.id} has no previous reading; ${NO_METERS}.`);
    const v = q4(raw), prev = q4(snap.PreviousReading), pd = day(snap.PreviousReadingDate);
    if (v < prev) throw new NotRun(`reading ${r4(v)} is below the previous reading ${r4(prev)}; a meter that rolled over is not supported here: enter it in the program.`);
    if (date <= pd) throw new NotRun(`date ${date} is not after the previous reading's date ${pd}.`);
    const old = readingOf(snap.CurrentReading, snap.CurrentReadingDate), want = readingOf(raw, date);
    // posted readings of this unit and utility (the history has no meter id: spec UtilityMeterReadingHistoryModel links by UnitID and UtilityID)
    const hist = async () => (((await r.get("/UtilityMeterReadingHistory", { filters: `UnitID,eq,${snap.UnitID};UtilityID,eq,${snap.UtilityID}`, fields: "UtilityMeterReadingHistoryID,UnitID,UtilityID,Consumption,CurrentReadingDate", pageSize: "1000" })) ?? []) as Json[])
      .filter((x) => x.UnitID === snap.UnitID && x.UtilityID === snap.UtilityID);
    const h0 = await hist();
    if (h0.length >= 1000) throw new NotRun(`meter ${t.id} has too many posted readings to check; nothing was written.`);
    const last = [...h0].sort((x, y) => String(y.CurrentReadingDate ?? "").localeCompare(String(x.CurrentReadingDate ?? ""))).slice(0, 3);
    const use = v - prev, avg = last.length ? Math.round(last.reduce((s, x) => s + q4(x.Consumption), 0) / last.length) : 0, unusual = last.length > 0 && use > 3 * avg;
    if (unusual && a.allow_unusual !== true && old !== want) throw new NotRun(`usage ${r4(use)} is more than 3 times the average of the last ${last.length} posted readings (${r4(avg)}). Check the reading; only if the user confirms it is right, call again with allow_unusual: true.`);
    const row = Object.fromEntries(Object.entries({ ...snap, CurrentReading: v / 1e4, CurrentReadingDate: `${date}T00:00:00` }).filter(([k, x]) => x !== null && METER_KEYS.includes(k)));
    const note = [`Previous reading: ${r4(prev)} on ${pd}`, `Usage: ${r4(use)}`, unusual ? `UNUSUAL: usage ${r4(use)} against an average of ${r4(avg)}` : last.length ? `Average usage of the last ${last.length} posted readings: ${r4(avg)}` : "No posted history to compare the usage with.",
      `Billing month/year: ${snap.BillingMonth} ${snap.BillingYear}`].join("\n");
    // putting back an empty reading is not proven, so only a reading that had a value is undoable
    const changes: Change[] = [{ what: "current reading", old, new: want, items: [row], note, ...(old ? { revert: { id: t.id, reading: r4(q4(snap.CurrentReading)), date: day(snap.CurrentReadingDate), allow_unusual: true } } : {}),
      check: async () => {
        // every key before and after except the two sent and the server's stamps; the posted history must not grow (nothing posted)
        const now = await read(), seen = readingOf(now.CurrentReading, now.CurrentReadingDate), h = (await hist()).length;
        const diff = [...new Set([...Object.keys(snap), ...Object.keys(now)])].filter((k) => !["CurrentReading", "CurrentReadingDate", ...SERVER_KEYS].includes(k) && JSON.stringify(now[k] ?? null) !== JSON.stringify(snap[k] ?? null));
        const kd = kidsDiff(k0, await kids()), bad = [...(diff.length || kd.length ? [`ALSO CHANGED: ${[...diff, ...kd].join(", ")}`] : []), ...(h !== h0.length ? [`POSTED: ${h} posted readings, ${h0.length} before`] : [])];
        return { ok: seen === want && !bad.length, seen: seen + (bad.length ? `; ${bad.join("; ")}` : "") };
      } }];
    return old === want ? { noop: `the current reading is already ${want}.`, changes } : { changes };
  },
};

export const ACTIONS: Action[] = [setCustomField, addNote, setMarketRent, setUnitField, postCharge, creditTenant, setRecurringCharge, setMeterReading];
const UNDO_TOOL = { name: "undo_last_write", title: "Undo the last write (asks the user to confirm)",
  description: "Rent Manager WRITE: put back the value that this server's last custom field or unit field write replaced, only if the record still shows what that write left. kind and id (both) limit it to that record's last write. The user is shown old and new value in a form and must confirm. A meter reading is put back only when it had a value. An undo is not undone again; notes, market rent, charges, credits and added recurring charges are not undone (a recurring charge's amount or end date is).",
  inputSchema: { type: "object", properties: { kind: kindProp(UDF_KINDS), id: { type: "integer", description: "TenantID, UnitID, PropertyID or ProspectID (with kind)" } }, additionalProperties: false },
  annotations: { title: "Undo the last write", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } };
/** A batch tool: 2 to 25 rows of one action's arguments, one form (runWrite's batch path). */
const batchTool = (name: string, act: Action, title: string, short: string, description: string) => ({ name, act, title, description,
  inputSchema: { type: "object", properties: { changes: { type: "array", minItems: 2, maxItems: 25, items: { ...act.tool.inputSchema, additionalProperties: false } } }, required: ["changes"], additionalProperties: false },
  annotations: { title: short, readOnlyHint: false, destructiveHint: true, idempotentHint: act.tool.annotations.idempotentHint, openWorldHint: true } });
const BATCHES = [batchTool("set_custom_fields", setCustomField, "Set several custom fields (asks the user to confirm)", "Set several custom fields",
  "Rent Manager WRITE: change 2 to 25 custom field values of tenants, units, properties or prospects with ONE confirmation. Each row is checked like set_custom_field; one form shows every row's record, old and new value, and the user confirms all or none. Rows are written one at a time in order and read back; the first that fails stops the rest. A row already at its value is not written."),
  batchTool("set_meter_readings", setMeterReading, "Enter several meter readings (asks the user to confirm)", "Enter several meter readings",
    "Rent Manager WRITE: set the current reading and date of 2 to 25 utility meters with ONE confirmation. Each row is checked like set_meter_reading; one form shows every meter's old and new reading, previous reading and usage, and the user confirms all or none. Rows are written one at a time in order and read back; the first that fails stops the rest. Nothing is posted or billed."),
  batchTool("post_charges", postCharge, "Post several charges (asks the user to confirm and type the total again)", "Post several charges",
    "Rent Manager WRITE (money): post 2 to 25 charges dated today, each row like post_charge (id = TenantID, charge_type, amount, optional unit and comment). One form shows every charge and the total; the user confirms all or none AND types the total again. The total is at most RM_WRITE_MAX_TOTAL (default 1000). Rows are written one at a time in order, each re-read and read back (the tenant's balance must move by its amount); the first that fails stops the rest. The same charge twice in one batch is refused. This server cannot undo or void a charge.")];
export const WRITE_TOOLS: Json[] = [...READ_TOOLS, ...ACTIONS.map((a) => ({ name: a.name, ...a.tool })), ...BATCHES.map(({ act, ...t }) => t), UNDO_TOOL];
/** An unproven action (or its batch tool) is neither listed nor run unless RM_WRITE_UNPROVEN=1, a money action unless RM_WRITE_MONEY=1. */
const offWhy = (ctx: Ctx, name: string) => { const a = ACTIONS.find((x) => x.name === name) ?? BATCHES.find((x) => x.name === name)?.act;
  return a?.money && ctx.env.RM_WRITE_MONEY !== "1" ? `${name} posts money and is switched off (RM_WRITE_MONEY).`
    : a?.unproven && ctx.env.RM_WRITE_UNPROVEN !== "1" ? `${name} is not yet verified against Rent Manager and is switched off (RM_WRITE_UNPROVEN).` : ""; };
export const switchedOff = (ctx: Ctx, name: string) => !!offWhy(ctx, name);

/** A batch tool: the arguments are checked here (the server does not check them against the schema), then one runWrite over the rows. */
async function tBatch(ctx: Ctx, b: (typeof BATCHES)[0], a: Json, responses: Record<string, unknown> | undefined) {
  const extra = Object.keys(a).filter((k) => k !== "changes"), rows = a.changes, act = b.act, only = Object.keys(act.kinds).length === 1 ? Object.keys(act.kinds)[0] : undefined;
  const keys = Object.keys(act.tool.inputSchema.properties), req: string[] = act.tool.inputSchema.required, opt = keys.filter((k) => !req.includes(k));
  if (extra.length) throw new NotRun(`${b.name} takes only changes (not ${extra.join(", ")}); the user confirms in a form.`);
  if (!Array.isArray(rows) || rows.length < 2 || rows.length > 25) throw new NotRun(`changes must be a list of 2 to 25 rows${Array.isArray(rows) ? ` (it has ${rows.length})` : ""}; for one change use ${act.name}.`);
  rows.forEach((x, i) => {
    const ks = x && typeof x === "object" && !Array.isArray(x) ? Object.keys(x) : [];
    if (!req.every((k) => ks.includes(k)) || !ks.every((k) => keys.includes(k))) throw new NotRun(`row ${i + 1}: a row has ${opt.length ? "" : "exactly "}${req.join(", ")}${opt.length ? ` (optional: ${opt.join(", ")})` : ""} (it has ${ks.join(", ") || "none"}); the user confirms in a form. Nothing was proposed.`);
  });
  return runWrite(ctx, act, only ? rows.map((x) => ({ kind: only, ...x })) : rows, responses);   // a one-kind tool's rows have no kind argument
}

/** The last logged write (of one record with kind and id) put back through runWrite, only while the record still shows what it left. */
async function undoLast(ctx: Ctx, a: Json, responses: Record<string, unknown> | undefined) {
  const extra = Object.keys(a).filter((k) => k !== "kind" && k !== "id");
  if (extra.length) throw new NotRun(`undo_last_write takes only kind and id (not ${extra.join(", ")}); the user confirms in a form.`);
  if ((a.kind === undefined) !== (a.id === undefined)) throw new NotRun("give both kind and id, or neither.");
  const lines = logLines(ctx), L = lines.filter((r) => SENT.includes(r.result) && (a.kind === undefined || (r.kind === a.kind && r.id === Number(a.id)))).at(-1);
  if (!L) throw new NotRun("nothing this server wrote can be undone");
  const an = L.action ?? "an unknown action";   // a line from before the action was logged
  if (L.batch === undefined && L.result !== "written") throw new NotRun(`the last write (${L.ts}, ${an} ${L.kind} ${L.id}) ended '${L.result}': its outcome is not known, so it is not undone. Read the record and set it by hand.`);
  // a batch is undone whole: every row of it written (rows not sent have no line), in one form, newest first
  const B = L.batch === undefined ? [L] : lines.filter((r) => r.batch === L.batch && SENT.includes(r.result)).reverse();
  if (L.batch !== undefined && a.kind !== undefined) throw new NotRun(`that write was one row of a batch of ${L.of} changes (${L.ts}); a batch is undone whole, by undo_last_write without kind and id while it is the last write.`);
  if (B.length !== (L.of ?? 1) || B.some((r) => r.result !== "written")) throw new NotRun(`the last write (${L.ts}) was a batch of ${L.of} changes that was not completely written (its reply named each row's old value); it is not undone. Read the records and set them by hand.`);
  if (L.undoOf) throw new NotRun(`the last write was itself an undo; set the value again with ${an}`);
  const act = ACTIONS.find((x) => x.name === L.action);
  if (!act || B.some((r) => !r.revert || typeof r.after !== "string" || typeof r.ts !== "string")) throw new NotRun(L.action === "add_note" ? "a note can only be undone by deleting it, which this server never does. Add a correcting note, or remove it in Rent Manager yourself."
    : L.action === "set_market_rent" ? "market rent is not undone by this tool: undoing an added entry means deleting it. Use set_market_rent with a new From date, or correct it in Rent Manager."
    : L.action === "post_charge" ? "a posted charge is not undone by this server (voiding is never done here). Reverse it in Rent Manager."
    : L.action === "credit_tenant" ? "a credit is not undone by this server (voiding is never done here). Reverse it in Rent Manager."
    : L.action === "set_meter_reading" ? "that meter reading cannot be undone here: the reading was empty before, and putting back an empty reading is not proven. Correct it in Rent Manager."
    : L.action === "set_recurring_charge" ? "that recurring charge write cannot be undone here: an added row would have to be deleted (never done here; end it with set_recurring_charge mode end), and an old value that this tool cannot set (an empty end date, an amount of 0) cannot be given back. Correct it in Rent Manager."
    : "that write was logged without undo information");
  if (switchedOff(ctx, act.name)) throw new NotRun(offWhy(ctx, act.name));
  const rows = B.map((r) => ({ ...r.revert, kind: r.kind, id: r.id }));
  return runWrite(ctx, act, L.batch === undefined ? rows[0] : rows, responses, { expect: B.map((r) => r.after), undoOf: L.ts, title: `Undo of the write made ${L.ts}` });
}

async function tNoteCategories(ctx: Ctx, a: Json): Promise<string> {
  if (a.kind !== undefined && !NOTE_TYPE[a.kind]) throw new NotRun(`kind must be ${Object.keys(NOTE_KINDS).join(", ")}`);
  const all = (await categories(reader(ctx))).filter((c) => c.IsActive === true && !portal(c) && (a.kind === undefined || fitsKind(c, a.kind)));
  return `Active note categories${a.kind !== undefined ? ` for ${a.kind} notes` : ""} (${all.length}), id | name:\n` + all.map((c) => `${c.HistoryCategoryID} | ${String(c.Name ?? "").trim()}`).join("\n");
}

async function tMeters(ctx: Ctx, a: Json): Promise<string> {
  const [k, w] = a.unit !== undefined ? (["UnitID", "unit"] as const) : (["PropertyID", "property"] as const), id = Number(a[w]);
  if ((a.unit === undefined) === (a.property === undefined) || !Number.isInteger(id) || id < 1) throw new NotRun("give property (a PropertyID) or unit (a UnitID), one of them");
  const rows = (((await reader(ctx).get("/UtilityMeterReadings", { filters: `${k},eq,${id}`, fields: METER_READ, pageSize: "1000" })) ?? []) as Json[]).filter((x) => x[k] === id);
  return !rows.length ? `No meters on ${w} ${id}; ${NO_METERS}.` : `Meters of ${w} ${id} (${rows.length}), id | unit | utility | meter number | meter type | previous | current | billing month/year | pending / approval:\n` +
    rows.map((x) => [x.UtilityMeterReadingID, x.UnitID, x.UtilityID, String(x.MeterNumber ?? "").trim(), x.UseDefaultMeterType ? "default" : x.MeterTypeID, readingOf(x.PreviousReading, x.PreviousReadingDate) || "(none)",
      readingOf(x.CurrentReading, x.CurrentReadingDate) || "(none)", `${x.BillingMonth} ${x.BillingYear}`, `${x.IsPending ? "pending" : "not pending"} / ${x.ApprovalStatus}`].join(" | ")).join("\n");
}

async function tMarketRent(ctx: Ctx, a: Json): Promise<string> {
  const id = Number(a.id); if (!Number.isInteger(id) || id < 1) throw new NotRun("id must be a UnitID (a whole number)");
  const rows = await rents(reader(ctx), id);
  return !rows.length ? `Unit ${id} has no market rent entries, or ${MR_PRIV}.` : `Market rent of unit ${id} (${rows.length}), from | to | amount | comment:\n` +
    rows.map((x) => `${day(x.FromDate)} | ${day(x.ToDate)} | ${money(x.Amount)} | ${String(x.Comment ?? "").trim()}`).join("\n");
}

/** tools/call for a write tool: a text result, or the SDK's input-required result that shows the confirmation form. */
export async function writeCall(ctx: Ctx, name: string, args: Json, responses: Record<string, unknown> | undefined) {
  try {
    if (switchedOff(ctx, name)) throw new NotRun(offWhy(ctx, name));
    const act = ACTIONS.find((a) => a.name === name), only = act && Object.keys(act.kinds).length === 1 ? Object.keys(act.kinds)[0] : undefined;
    const out = name === "custom_fields" ? await tCustomFields(ctx, args) : name === "note_categories" ? await tNoteCategories(ctx, args)
      : name === "market_rent" ? await tMarketRent(ctx, args) : name === "write_access" ? await accessReport(ctx) : name === "undo_last_write" ? await undoLast(ctx, args, responses)
      : BATCHES.some((b) => b.name === name) ? await tBatch(ctx, BATCHES.find((b) => b.name === name)!, args, responses) : name === "meters" ? await tMeters(ctx, args)
      : act ? await runWrite(ctx, act, only ? { kind: only, ...args } : args, responses) : `NOT RUN: no write tool ${name}`;   // a one-kind tool has no kind argument
    return typeof out === "string" ? { content: [{ type: "text", text: out }], isError: false } : out;
  } catch (e) {
    if (e instanceof NotRun) return { content: [{ type: "text", text: `NOT RUN: ${e.message}` }], isError: false };
    return { content: [{ type: "text", text: e instanceof Partly ? e.message : `ERROR: ${(e as Error).message}` }], isError: true };
  }
}
