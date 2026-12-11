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
import { dec, evaluate, evaluateRows, exact, fmt, NotEvaluable, q, straight, summary, type Q, type Var } from "./muplus.ts";
import { statementPdf, type Detail } from "./statement_pdf.ts";
import { saveBytes } from "./pdf.ts";
import { fileHint, fileLines } from "./deliver.ts";
import { CHARGE_COMMENT, CHARGE_EDIT_KEYS, METER_KEYS, PLUS_CHILD_KEYS, PLUS_KEYS, RATE_KEYS, RATE_STAMPS, RC_KEYS, RmError, SessionExpired, UNIT_KEYS } from "../rm.ts";

type Field = { UserDefinedFieldID: number; Name: string; FieldType: string; ComboList?: string; PrecisionValue?: number; IsRequired?: boolean };
type Json = Record<string, any>;
export type Target = { kind: string; coll: string; id: number; name: string; propertyId: number; scope: string };   // scope: "property 3" (or "meter type 2"), shown in the form
/** What an action may use: GETs, the clock and the RM_WRITE_* settings. Never rmWrite, the form answers, the log or the login. */
export type Reader = { get(path: string, params?: Record<string, string>): Promise<any>; now(): Date; setting(name: string): string | undefined };
/** One proposed change. old null = a new entry. items are the body rows without the parent key (the engine adds it).
 *  revert: the tool arguments that put old back (logged with a write; none = undo_last_write cannot undo it).
 *  marker: a new entry's marker (charges, credits): once any attempt of it was sent and logged, it is never proposed again.
 *  check gets the write's HTTP status and answer (none: no answer); nothing: the read-back proved nothing landed (an error answer then does not block a retry); say: the reply's text instead of the engine's (a write that landed differently).
 *  route: the write goes to this route, not under the target (a child of a row the plan read as the target's; it must match the action's route);
 *  its items are sent as they are, without the parent key. */
export type Change = { what: string; old: string | null; new: string; items: Json[]; revert?: Json; note?: string; marker?: string; route?: string;
  /** after: changes made once this one read back as made (a posting's charge comments), each sent once, read back and logged; a string: one not proposed, and why. */
  after?: () => Promise<(Change | string | null)[]>;
  check(r: Reader, status?: number, text?: string): Promise<{ ok: boolean; seen: string; ref?: number; say?: string; more?: string; nothing?: true; made?: true }> };   // note: more lines for the form; text: the write's answer; more: lines after DONE; made: the read-back proves it written even after an error answer
export type Plan = { noop?: string; done?: string; changes: Change[] };   // noop/done may keep the one change: a batch lists it as already set
/** kinds: the kind argument's values and their collection ("tenant" -> "Tenants").
 *  collectionPost: the write goes to /{coll} itself (no per-record route) and replaces the record's whole row: the one item is that row as read, with the change. */
/** money: off unless RM_WRITE_MONEY=1. retype: the amount (canonical "12.50") the person must type again in the form; one row only; null = this change moves no amount (no field).
 *  noUndo: the DONE reply's last sentence for a money change without a revert. batch: a retype action that may run as a batch (the total is typed again).
 *  label: a model without Name: the fields the engine reads for the target (with PropertyID) and the record's name made from them. */
export type Action = { name: string; tool: Json; kinds: Record<string, string>; path: (coll: string, id: number) => string; parentKey: string; collectionPost?: true; unproven?: true;
  money?: true; retype?: (ch: Change) => string | null; noUndo?: (ch: Change) => string; batch?: true; label?: { fields: string; name(rec: Json): string };
  /** scope: the allow-list is not the property: the record's key field must be listed in that setting (meter types are company-wide; propertyId is then 0).
   *  createIn: the one new row (its parentKey = the target, its PropertyID = the target's) is POSTed to this collection, not under the target. */
  scope?: { key: string; setting: string; noun: string }; createIn?: string; route?: RegExp;
  /** single: a route change is sent as its one item (an object), not as a list (a workflow endpoint that takes one model). */
  single?: true;
  /** steps: a single call's plan may hold several changes, written in order as one confirmed batch; the plan must be resumable (re-planned before
   *  each write, its first change is the next one still to do). */
  steps?: true;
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
  "write_batch makes 2 to 25 changes with ONE confirmation: items [{tool, args}] naming single-row write tools (set_custom_field, add_note, set_market_rent, set_unit_field, post_charge, credit_tenant, set_recurring_charge, set_meter_reading, add_meter) and their arguments, mixed tools allowed; whenever the user asks for several changes in one request, collect them into one write_batch (guide: skill://batch-or-single/SKILL.md), never one confirmation per change, and never add changes the user did not ask for. " +
  "write_batch also takes, instead of items, property (ONE writable PropertyID), all ('units' or 'current_tenants'), tool (set_custom_field or add_note) and args for the same change on every such record (at most 100); one property per confirmation, never several or the whole portfolio. post_utility_readings, comment_utility_charges, set_meter_type and undo_last_write are never batched. " +
  "post_charge (only when money writes are switched on) posts ONE charge dated today to a tenant; the user confirms and types the amount again, and this server cannot undo it. " +
  "credit_tenant (money, like post_charge) gives ONE credit dated today to a tenant, lowering the balance; this server cannot undo it. " +
  "set_recurring_charge (money) adds a tenant's recurring charge (Frequency 1) from a future month's first day, changes its amount, or ends it (sets a To date; never deletes); add and amount ask for the amount again. " +
  "meter_types lists meter types and their setup. add_meter puts ONE meter on a unit (utility, meter number, meter type, previous reading); it cannot be removed. " +
  "set_meter_type adds or edits ONE part of an MU-Plus meter type (part uom, rate_variable, rate, calculation or statement_field; with edit: an existing row; nothing is deleted) or sets its comment (part comment). " +
  "set_meter_reading enters or corrects ONE meter's current reading and date (call meters first for the id); set_meter_readings does 2 to 25 with one confirmation; nothing is posted or billed. " +
  "post_charges (money) posts 2 to 25 charges like post_charge in one form; the user types the total again; a reply starting PARTLY WRITTEN says which were posted. " +
  "post_utility_readings (money) posts the entered readings of one listed utility at one property as charges dated today (one posting; the user types the expected total again; this server cannot roll it back); then it sets each new charge's comment to a one-line summary (a 'POSTED; comment not set' line: posted, never post again; comment_utility_charges sets it later). " +
  "submeter_statement (read-only) makes a tenant statement PDF per tenant for a month with the itemised utility detail. " +
  "undo_last_write puts back the value this server's last custom field, unit field, meter reading or recurring charge amount / end date write (or a whole set_custom_fields or write_batch batch whose rows are all undoable) replaced (not notes, market rent, charges or credits). " +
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
  { name: "meter_types", title: "Meter types and their setup",
    description: "Rent Manager: the utility meter types (id | name | short name | Standard or MU-Plus) with their setup: units of measure; a standard type's calculation, variables, flat and minimum charge; an MU-Plus type's rate variables with every dated rate, calculation rows and statement fields. With id: that type only. Read-only.",
    inputSchema: { type: "object", properties: { id: { type: "integer", description: "MeterTypeID (optional)" } } },
    annotations: { title: "Meter types and their setup", readOnlyHint: true, idempotentHint: true, openWorldHint: true } },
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
/** Definitions (field lists, note categories) read once per write call: a batch of 100 rows plans each row up to three times. */
const DEFS = /^\/(\w+\/UserDefinedFields|HistoryCategories)$/;
const once = (r: Reader): Reader => { const m = new Map<string, Promise<any>>(), get: Reader["get"] = (p, params = {}) => { if (!DEFS.test(p)) return r.get(p, params); const k = p + JSON.stringify(params); if (!m.has(k)) m.set(k, r.get(p, params)); return m.get(k)!; }; return { ...r, get }; };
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
  if (!a.scope && it.PropertyID !== t.propertyId) throw no(`the row's PropertyID is not ${t.propertyId}`);
  const bad = Object.keys(it).filter((k) => !(typeof it[k] === "string" || typeof it[k] === "boolean" || (typeof it[k] === "number" && Number.isFinite(it[k]))));
  if (bad.length) throw no(`the value of ${bad.join(", ")} is not text, a number or true/false`);
  return [it];
}

const CELL = 48;
/** A batch form's rows as a Markdown table that still reads as plain text: cells padded, "|" escaped (a value cannot make a column).
 *  A cell longer than CELL is cut and marked [n]; each distinct full text is listed once under the table, so nothing is cut silently. */
export function table(head: string[], rows: string[][]): string {
  const full: string[] = [], esc = (s: string) => s.replace(/\|/g, "\\|");
  const cell = (v: string) => { if (v.length <= CELL) return esc(v); const n = (full.indexOf(v) + 1) || full.push(v); return `${esc(v.slice(0, CELL - 8))}... [${n}]`; };
  const body = rows.map((r) => r.map(cell)), w = head.map((h, j) => Math.max(h.length, ...body.map((r) => r[j].length)));
  const line = (r: string[]) => `| ${r.map((c, j) => c.padEnd(w[j])).join(" | ")} |`;
  return [line(head), `|${w.map((n) => "-".repeat(n + 2)).join("|")}|`, ...body.map(line)].join("\n") +
    (full.length ? `\nCells ending in ... [n] are shortened; the full text of each:\n${full.map((v, i) => `[${i + 1}] ${v}`).join("\n")}` : "");
}

/** One write action, start to end: per row the target, allow-list and the action's plan; one form; per row one write, the read-back, the log.
 *  rows: one row (an object) or a batch (a list: one form, all or none, written in order, the first failure stops the rest).
 *  An undo passes expect (per row, the value the undone write left: anything else now means it was changed since), undoOf (that write's ts) and the form's title. */
export async function runWrite(ctx: Ctx, a: Action, rows: Json[] | Json, responses: Record<string, unknown> | undefined, o: { expect?: string[]; undoOf?: string; title?: string; skipDone?: true; acts?: Action[] } = {}): Promise<string | InputRequiredResult> {
  if (!ctx.rmWrite) throw new NotRun("writes are off (RM_WRITE is not 1).");
  if (Array.isArray(rows) && !o.acts && a.retype && !a.batch) throw new NotRun(`${a.name} writes one row at a time (the amount is typed again for each).`);
  const write = ctx.rmWrite, r = once(reader(ctx)), all: { args: Json; t: Target; ch: Change; head: string; act: Action; skip?: string }[] = [], there: string[] = [];   // there: skipDone rows found already written
  let many = Array.isArray(rows);
  for (const [i, args] of (Array.isArray(rows) ? rows : [rows]).entries()) {
    const A = o.acts?.[i] ?? a;   // write_batch: each row its own action
    try {
      const coll = A.kinds[args.kind], id = Number(args.id);
      if (!coll || !Number.isInteger(id) || id < 1) throw new NotRun(`kind must be ${Object.keys(A.kinds).join(", ")}; id the record's id (a whole number)`);
      const sc = A.scope ?? { key: "PropertyID", setting: "RM_WRITE_PROPERTIES", noun: "property" };
      const rec = await get(ctx, `/${coll}/${id}`, { fields: `${A.label ? A.label.fields : "Name"},${sc.key}` });
      if (!rec) throw new NotRun(`No ${args.kind} ${id} (or this login cannot see it).`);
      const sid = Number(rec[sc.key]) || 0, t: Target = { kind: args.kind, coll, id, name: A.label ? A.label.name(rec) : String(rec.Name ?? ""), propertyId: A.scope ? 0 : sid, scope: `${sc.noun} ${sid}` };
      const allowed = new Set(String(ctx.env[sc.setting] ?? "").split(",").map((s) => s.trim()).filter(Boolean));
      if (A.scope && (!sid || !allowed.has(String(sid)))) throw new NotRun(`${t.kind} ${id} is ${sc.noun} ${sid || "(none)"}, which is not listed in ${sc.setting} (empty: every ${sc.noun} write is refused).`);
      if (!sid || !allowed.has(String(sid))) throw new NotRun(`${t.kind} ${id} is on property ${sid || "(none)"}, which is not a test property. Writes are limited to the properties listed in RM_WRITE_PROPERTIES.`);
      const plan = await A.plan(r, t, args), head = `${t.kind} ${id} ${many ? JSON.stringify(t.name) : `"${t.name}"`}`;   // read right before the write on the confirmed call; a batch escapes the name (see one())
      if (!many && plan.noop) return `NO CHANGE: ${head}: ${plan.noop}`;
      if (!many && plan.done) return `ALREADY WRITTEN: ${head}: ${plan.done}`;
      // a batch row with nothing to list (a charge or note found by its marker); a whole-property batch names it instead, so it can be run again after a partial write
      if (!plan.changes.length && plan.done) { if (o.skipDone && many) { there.push(`${head} ${plan.done.replace(/\.$/, "")}`); continue; } throw new NotRun(`${head}: already written: ${plan.done} Leave this row out`); }
      if (plan.changes.length !== 1 && !(A.steps && !many && plan.changes.length > 1)) throw new ToolError(`${A.name} proposed ${plan.changes.length} changes; one is supported`);
      // any sent attempt of this marked entry, whatever its read-back said, blocks it (a privilege refusal that left nothing is flagged refused)
      const mk = plan.changes[0].marker, sent = mk === undefined ? undefined : logLines(ctx).filter((l) => l.marker === mk && l.result !== "declined" && !l.refused).at(-1);
      if (sent) throw new NotRun(`this same ${plan.changes[0].what} was sent before (${sent.ts}, result ${sent.result}, id ${sent.ref ?? "unknown"}). ${A.single ? "Check the posting in Rent Manager; the same readings are never sent again." : "Check the tenant's ledger in Rent Manager; to post another, change the comment."}`);
      for (const ch of plan.changes) all.push({ args, t, ch, head, act: A, skip: plan.noop ?? plan.done });
    } catch (e) { throw many && e instanceof NotRun ? new NotRun(`row ${i + 1}: ${e.message.replace(/\.$/, "")}. Nothing was proposed.`) : e; }
  }
  many ||= all.length > 1;   // a steps plan is written like a batch: one form, in order, each step re-planned and read back
  // a new entry (old null) is the same only when everything it writes is (two charges of one tenant are fine, the identical one twice is not)
  const same = (x: (typeof all)[0]) => JSON.stringify([x.t.coll, x.t.id, x.ch.what, x.ch.old === null ? x.ch.new : ""]);
  all.forEach((x, j) => { const i = all.findIndex((y) => same(y) === same(x)); if (i < j) throw new NotRun(x.ch.old === null ? `rows ${i + 1} and ${j + 1} are the same ${x.ch.what} for ${x.t.kind} ${x.t.id}. Nothing was proposed.` : `rows ${i + 1} and ${j + 1} change the same field (${x.t.kind} ${x.t.id} ${x.ch.what}). Nothing was proposed.`); });
  all.forEach(({ t, ch }, i) => { if (o.expect && ch.old !== o.expect[i]) throw new NotRun(`${t.kind} ${t.id} ${ch.what} now reads '${ch.old}', not '${o.expect[i]}' as the write of ${o.undoOf} left it: it was changed since. Nothing was undone.`); });
  // a value or name with a line break (or other control character) is shown quoted, so it cannot look like more rows of the form
  const go = all.filter((x) => !x.skip), one = (v: string) => (many && /[\x00-\x1f\x7f]/.test(v) ? JSON.stringify(v) : v);
  const sets = [...all.filter((x) => x.skip).map((x) => `${x.t.kind} ${x.t.id} ${one(x.ch.what)} is '${one(String(x.ch.old))}'`), ...there], already = sets.length ? `Already set, not written: ${sets.join("; ")}` : "";
  if (!go.length) return `NO CHANGE: every row is already set. ${already}`;
  // a money batch: the person types the TOTAL again (whole cents), and the total has its own limit
  const sum = go.reduce((s, x) => { const v = x.act.retype?.(x.ch); return v == null ? s : (s ?? 0) + (cents(v) ?? NaN); }, null as number | null);
  if (many && sum !== null) {
    const max = cents(ctx.env.RM_WRITE_MAX_TOTAL ?? "1000");
    if (max === null) throw new NotRun("RM_WRITE_MAX_TOTAL in .env is not an amount (e.g. 1000).");
    if (!(sum <= max)) throw new NotRun(`the total ${fromCents(sum)} is above this test's limit of ${fromCents(max)} for one batch (RM_WRITE_MAX_TOTAL). Nothing was proposed.`);
  }
  const sig = many ? [a.name, go.map((x) => [...(o.acts ? [x.act.name] : []), x.t.coll, x.t.id, x.ch.what, x.ch.old, x.ch.new])] : [a.name, go[0].t.coll, go[0].t.id, [[go[0].ch.what, go[0].ch.old, go[0].ch.new]]], base = hash(sig, 16);
  // No await from here to busy.add: the key (with the attempt count) and the in-flight check are one step. undoOf: an undo's approval fits nothing else.
  const key = "confirm_" + hash([...sig, attempts(ctx, base), ...(o.undoOf ? [o.undoOf] : [])], 16), ans = inputResponse(responses, key);
  const again = many ? (sum === null ? null : fromCents(sum)) : a.retype?.(go[0].ch) ?? null, last = go.every((x) => x.ch.revert) ? "" : " This server cannot undo it.", what = many ? "total" : "amount";
  const now = (v: string | null) => (v === null ? "(nothing: a new entry)" : v === "" ? "(empty)" : one(v)), next = (v: string) => (v === "" ? "(empty: clear the field)" : one(v));
  if (ans.kind !== "elicit")
    return inputRequired({ inputRequests: { [key]: inputRequired.elicit({
      message: `${o.title ? o.title + "\n" : ""}` + (many ? `Rent Manager changes (${go.length}), please confirm all or none:\n` +
        table(["#", "record", "change", "now", "new"], go.map((x, i) => [String(i + 1), `${x.head} (${x.t.scope})`, one(x.ch.what), now(x.ch.old), next(x.ch.new)]))
        + go.map((x, i) => (x.ch.note ? `\nRow ${i + 1}:\n   ${x.ch.note.replace(/\n/g, "\n   ")}` : "")).join("")
        + (already ? `\n${already}` : "") + (again !== null ? `\nTotal: ${again}` : "") + "\nThey are written one at a time in this order; the first that fails stops the rest."
        : `Rent Manager change, please confirm:\n${go[0].head} (${go[0].t.scope})\n${cap(go[0].ch.what)}\nNow: ${now(go[0].ch.old)}\nNew: ${next(go[0].ch.new)}`) + (a.collectionPost && !o.acts ? `\nThe whole ${go[0].t.kind} row is sent back as read (${Object.keys(go[0].ch.items[0] ?? {}).length} fields), Rent Manager replaces the row.` : "")
        + (o.acts && go.some((x) => x.act.collectionPost) ? `\nRow${go.filter((x) => x.act.collectionPost).length > 1 ? "s" : ""} ${go.flatMap((x, i) => (x.act.collectionPost ? [i + 1] : [])).join(", ")}: the whole row is sent back as read, Rent Manager replaces the row.` : "")
        + (!many && go[0].ch.note ? `\n${go[0].ch.note}` : "") + (again !== null ? `\nType the ${what} again to confirm it.${last}` : ""),
      // the retyped amount has no default: only the person can fill it (the SDK does not check the answer: runWrite does)
      requestedSchema: { type: "object", properties: { confirm: { type: "boolean", title: many ? `Write these ${go.length} changes to Rent Manager` : "Write this change to Rent Manager", default: false },
        ...(again !== null ? { amount: { type: "string", title: `Type the ${what} again`, minLength: 1, maxLength: 12 } } : {}) }, required: again !== null ? ["confirm", "amount"] : ["confirm"] } }) } });
  const W = go.map(({ args, t, ch, head, act }, i) => ({ args, t, ch, head, act, entry: { key, base, action: act.name, kind: t.kind, id: t.id, what: ch.what, old: ch.old, new: ch.new, ...(ch.revert ? { revert: ch.revert } : {}), ...(ch.marker ? { marker: ch.marker } : {}),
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
    const P = W.map(({ t, ch, act: a }) => {
      if (ch.route !== undefined) { if (!a.route?.test(ch.route)) throw new ToolError(`${a.name}: write path ${ch.route} is not one this action writes to; nothing was sent.`); return ch.route; }
      const p = a.path(t.coll, t.id);
      const want = a.createIn ?? (a.collectionPost ? `/${t.coll}` : undefined);
      if (want ? p !== want : !p.startsWith(`/${t.coll}/${t.id}/`)) throw new ToolError(`${a.name}: write path ${p} is not ${want ?? `under /${t.coll}/${t.id}/`}; nothing was sent.`);
      return p;
    });
    /** One POST, its answer, the read-back, one log line. Returns, never throws, once the POST was sent: a batch reports every row. */
    const put = async (w: (typeof W)[0], ch: Change, p: string): Promise<{ ok: boolean; text: string; seen?: string; ref?: number; more?: string; logged: boolean }> => {
      const a = w.act, body = a.collectionPost || a.createIn ? collectionBody(a, ch, w.t) : ch.route !== undefined ? (a.single ? ch.items[0] : ch.items) : ch.items.map((i) => ({ ...i, [a.parentKey]: w.t.id }));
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
      if ((a.collectionPost || a.createIn) && res.status >= 200 && res.status < 300) {   // the answer names the saved row: any other row means the POST went somewhere else
        let got: unknown = null; try { got = JSON.parse(res.text); } catch { /* empty or not JSON: the read-back decides */ }
        const rows: any[] | null = Array.isArray(got) ? got : got && typeof got === "object" ? [got] : null;
        if (rows && !(rows.length === 1 && rows[0]?.[a.parentKey] === w.t.id)) {
          const after = "UNEXPECTED: Rent Manager returned a different record (possible create)";
          return { ok: false, logged: log(ctx, { ...w.entry, after, status: res.status, result: "failed" }), text: `${after}. ${a.name} sent one change for ${w.t.kind} ${w.t.id}; check Rent Manager before trying again.` };
        }
      }
      // a read-back that fails is logged too: unlogged, a replayed approval could send the change again
      const c: { ok: boolean; seen?: string; ref?: number; say?: string; more?: string; nothing?: true; made?: true; err?: string } = await ch.check(r, res.status, res.text).catch((e) => ({ ok: false, err: (e as Error).message })), ok = ((res.status >= 200 && res.status < 300) || c.made === true) && c.ok;
      // a privilege refusal that left nothing behind (read back, no new entry) does not block sending the same marked entry again
      const refused = !!ch.marker && res.status >= 400 && !c.made && ((/Insufficient privileges/i.test(res.text) && c.seen !== undefined && c.ref === undefined) || c.nothing === true);
      const logged = log(ctx, { ...w.entry, after: c.seen ?? "unknown (could not read it back)", ref: c.ref, status: res.status, result: ok ? "written" : "failed", ...(refused ? { refused: true } : {}) });
      return { ok, seen: c.seen, ref: c.ref, more: c.more, logged, text: c.say ?? (c.seen === undefined ? `Rent Manager answered HTTP ${res.status}; ${one(ch.what)} could not be read back (${c.err}). Check it before trying again.`
        : `Rent Manager answered HTTP ${res.status}; ${one(ch.what)} now reads '${c.seen}' (wanted '${ch.new}'). ${res.text.slice(0, 300)}`) };
    };
    if (!many) {
      const { ch, head } = W[0], c = await put(W[0], ch, P[0]);
      if (!c.ok) throw new ToolError(c.text);
      return (ch.old === null ? `DONE: ${head} ${ch.what} added (confirmed by the user, read back from Rent Manager; id ${c.ref}).`
        : `DONE: ${head} ${ch.what} changed from '${ch.old}' to '${c.seen}' (confirmed by the user, read back from Rent Manager).`) +
        (c.logged ? "" : " WARNING: the write happened, but local/write_log.jsonl did not record it, so undo_last_write will not know about it.") +
        (a.money && !ch.revert ? ` ${a.noUndo?.(ch) ?? "This server cannot undo or void it; to remove it, reverse it in Rent Manager."}` : "") + (c.more ? `\n${c.more}` : "") + (ch.after ? await followUps(ctx, ch.after) : "");
    }
    const tail = W.some((w) => w.act.money && !w.ch.revert) ? "\nThis server cannot undo or void what it wrote; to remove a row, reverse it in Rent Manager." : "";
    const out: [boolean, string, string][] = [];
    let stop = false, maybe = false;
    for (const [i, w] of W.entries()) {
      const tag = `${i + 1}. ${w.head} ${one(w.ch.what)}`, was = w.ch.old === null ? null : one(w.ch.old);   // null: a new entry
      if (stop) { out.push([false, tag, was === null ? "NOT SENT" : `NOT SENT (still '${was}')`]); continue; }
      // re-read right before this row's write: the plan again, so the body is built from what Rent Manager holds now
      const fresh = await w.act.plan(r, w.t, w.args).then((p) => p.changes[0], (e) => (e as Error).message);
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

/** A confirmed write's follow-up changes (a posting's charge comments), after it read back as made: each sent once (never retried), read back,
 *  logged as comment_utility_charges. Never throws: the main write is done and logged, so whatever happens here is a line of the reply. */
async function followUps(ctx: Ctx, after: () => Promise<(Change | string | null)[]>): Promise<string> {
  const r = reader(ctx), out: string[] = [];
  let list: (Change | string | null)[];
  try { list = await after(); } catch (e) { return `\nPOSTED; comments not set: ${(e as Error).message}`; }
  let stop = false;   // the first comment that is not a clean write stops the rest (a whole-row edit that misbehaves hits one charge, not all)
  for (const f of list) {
    if (f === null) continue;   // already that text
    if (stop) { out.push(`POSTED; comment not sent: ${typeof f === "string" ? f : f.what} (stopped after the failure above)`); continue; }
    if (typeof f === "string") { out.push(`POSTED; comment not set: ${f}`); continue; }
    const tid = Number(/^\/Tenants\/(\d+)\/Charges$/.exec(f.route ?? "")?.[1]), e = { action: "comment_utility_charges", kind: "tenant", id: tid, what: f.what, old: f.old, new: f.new };
    if (!tid) { out.push(`POSTED; comment not set: ${f.what}: write path ${f.route} is not a tenant's charges`); continue; }
    let res: { status: number; text: string };
    try { res = await ctx.rmWrite!(f.route!, f.items); }
    catch (err) {
      stop = true;
      if (err instanceof RmError) { out.push(`POSTED; comment not set: ${f.what}: ${err.message}`); continue; }   // refused before it left: not an attempt
      const c = await f.check(r).catch(() => undefined);
      log(ctx, { ...e, after: c?.seen ?? "unknown (could not read it back)", result: "no answer" });
      out.push(`POSTED; comment not set (no answer from Rent Manager; it MAY be set): ${f.what} now reads '${c?.seen ?? "unknown"}'`); continue;
    }
    const c = await f.check(r, res.status, res.text).catch((x) => ({ ok: false, seen: `unknown (could not read it back: ${(x as Error).message})` }));
    const ok = res.status >= 200 && res.status < 300 && c.ok;
    log(ctx, { ...e, after: c.seen, ref: (c as { ref?: number }).ref, status: res.status, result: ok ? "written" : "failed" });
    stop = !ok;
    out.push(ok ? `${cap(f.what)} set (read back): '${c.seen}'` : `POSTED; comment not set: ${f.what}: Rent Manager answered HTTP ${res.status}; it reads '${c.seen}'.${/ALSO CHANGED|not the same|balance changed/.test(String(c.seen)) ? " CHECK THAT CHARGE IN RENT MANAGER." : ""} ${res.text.slice(0, 300)}`.trim());
  }
  return out.length ? `\n${out.join("\n")}` : "";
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
// Rent Manager raises ConcurrencyID on every save (live 2026-12-11, a meter reading): sent back as read, never compared after a write.
const SAVE_STAMP = ["ConcurrencyID"];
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
        const diff = [...new Set([...Object.keys(snap), ...Object.keys(now)])].filter((k) => k !== key && !SERVER_KEYS.includes(k) && !NOT_COMPARED.includes(k) && !SAVE_STAMP.includes(k) && JSON.stringify(now[k] ?? null) !== JSON.stringify(snap[k] ?? null))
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
          const d = [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((k) => !SERVER_KEYS.includes(k) && !SAVE_STAMP.includes(k) && JSON.stringify(x[k] ?? null) !== JSON.stringify(y[k] ?? null));
          if (d.length) bad.push(`ALSO CHANGED: recurring charge ${x.RecurringChargeID} (${d.join(", ")})`);
        }
        const added = now.filter((z) => !was.has(z.RecurringChargeID)), hit = mode === "add" ? (added.length === 1 ? added[0] : undefined) : now.find((z) => z.RecurringChargeID === tid);
        if (mode === "add" ? added.length !== 1 : added.length) bad.push(`${added.length} new rows${added.length ? ` (${added.map((z) => z.RecurringChargeID).join(", ")})` : ""}`);
        if (hit) {
          const keys = mode === "add" ? Object.keys(sent) : [...new Set([...Object.keys(sent), ...Object.keys(row!), ...Object.keys(hit)])].filter((k) => !SERVER_KEYS.includes(k) && !SAVE_STAMP.includes(k));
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
/** Why a meter row is not a plain reading ("" = it is). Enums come back as names; a value not read counts too (spec enums eMeterApprovalStatus, eUtilityReadingsTypes). */
const meterWhy = (x: Json) => x.IsPending !== false ? "pending (IsPending)" : x.ApprovalStatus !== "NotSet" ? `in approval (ApprovalStatus ${x.ApprovalStatus})`
  : Number(x.ServiceManagerIssueID ?? 0) > 0 ? `linked to service issue ${x.ServiceManagerIssueID} (a meter swap)` : !["NotSet", "Standard"].includes(x.ReadingType) ? `a ${x.ReadingType} reading (only standard readings)` : "";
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
    const why = meterWhy(snap);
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
        const diff = [...new Set([...Object.keys(snap), ...Object.keys(now)])].filter((k) => !["CurrentReading", "CurrentReadingDate", ...SERVER_KEYS, ...SAVE_STAMP].includes(k) && JSON.stringify(now[k] ?? null) !== JSON.stringify(snap[k] ?? null));
        const kd = kidsDiff(k0, await kids()), bad = [...(diff.length || kd.length ? [`ALSO CHANGED: ${[...diff, ...kd].join(", ")}`] : []), ...(h !== h0.length ? [`POSTED: ${h} posted readings, ${h0.length} before`] : [])];
        return { ok: seen === want && !bad.length, seen: seen + (bad.length ? `; ${bad.join("; ")}` : "") };
      } }];
    return old === want ? { noop: `the current reading is already ${want}.`, changes } : { changes };
  },
};

// ---- meter setup (unproven). A meter on a unit is a new row of /UtilityMeterReadings; an MU-Plus meter type is company-wide, so its writes are
// allowed by RM_WRITE_METER_TYPES (not the property list). Only new rows are added: nothing existing is edited or deleted (one exception: the type's
// units of measure, set once on a type that has no rows yet, by sending its whole row back like set_unit_field).
const NEW_METER_ARGS = ["kind", "id", "utility", "meter_number", "meter_type", "previous_reading", "previous_date"];
const addMeter: Action = {
  unproven: true, name: "add_meter", kinds: { unit: "Units" }, path: () => "/UtilityMeterReadings", parentKey: "UnitID", createIn: "/UtilityMeterReadings",
  tool: { title: "Put a meter on a unit (asks the user to confirm)",
    description: "Rent Manager WRITE: add ONE utility meter to one unit: the utility (it must be linked to the unit's property), the meter number (unique across all meters), the meter type (given explicitly; the unit then does not use the default type) and the previous reading and its date. Refused when the unit already has a meter for that utility. The user is shown the meter in a form and must confirm; nothing is written without that. A meter cannot be removed through the API or by this server. Nothing is billed: readings are entered with set_meter_reading and posted in the program.",
    inputSchema: { type: "object", properties: { id: { type: "integer", description: "UnitID" }, utility: { type: "integer", description: "UtilityID (query Utilities)" },
      meter_number: { type: "string", description: "the meter's number or serial, up to 30 letters, digits, spaces, . _ / -" }, meter_type: { type: "integer", description: "MeterTypeID (see meter_types)" },
      previous_reading: { type: ["number", "string"], description: "the last reading, 0 or more, up to 4 decimals" }, previous_date: { type: "string", description: "its date, YYYY-MM-DD, not in the future" } },
      required: ["id", "utility", "meter_number", "meter_type", "previous_reading", "previous_date"], additionalProperties: false },
    annotations: { title: "Put a meter on a unit", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } },
  async plan(r, t, a) {
    const extra = Object.keys(a).filter((k) => !NEW_METER_ARGS.includes(k));
    if (extra.length) throw new NotRun(`add_meter takes only id, utility, meter_number, meter_type, previous_reading and previous_date (not ${extra.join(", ")}); the user confirms in a form.`);
    const uid = Number(a.utility), mtid = Number(a.meter_type), num = String(a.meter_number ?? "").trim(), raw = String(a.previous_reading ?? "").trim(), pd = String(a.previous_date ?? "").trim();
    if (!Number.isInteger(uid) || uid < 1 || !Number.isInteger(mtid) || mtid < 1) throw new NotRun("utility and meter_type are ids (whole numbers).");
    // no comma or semicolon: the number goes into a filter
    if (!/^[A-Za-z0-9][A-Za-z0-9 ._/-]{0,29}$/.test(num)) throw new NotRun(`meter number '${num}' is not accepted: up to 30 letters, digits, spaces, . _ / - (starting with a letter or digit).`);
    if (!/^\d{1,9}(\.\d{1,4})?$/.test(raw)) throw new NotRun(`previous reading '${raw}' is not accepted: a number, 0 or more, with up to 4 decimals.`);
    if (!isDay(pd) || pd > localTime(r.now()).slice(0, 10)) throw new NotRun(`previous date '${pd}' is not accepted: a date (YYYY-MM-DD), not in the future.`);
    const ut = (await r.get(`/Utilities/${uid}`, { fields: "UtilityID,Name,UtilityProperties", embeds: "UtilityProperties" })) as Json | null;
    if (!ut) throw new NotRun(`No utility ${uid} (or this login cannot see it).`);
    const un = String(ut.Name ?? "").trim();
    if (!(Array.isArray(ut.UtilityProperties) ? ut.UtilityProperties : []).some((x: Json) => x?.PropertyID === t.propertyId)) throw new NotRun(`utility '${un}' (${uid}) is not linked to property ${t.propertyId}; link it in the program (Services > Utilities > Properties) first.`);
    const mt = (await r.get(`/MeterTypes/${mtid}`, { fields: "MeterTypeID,Name,IsMUPlus" })) as Json | null;
    if (!mt || mt.MeterTypeID !== mtid) throw new NotRun(`No meter type ${mtid} (see meter_types).`);
    const mine = async () => (((await r.get("/UtilityMeterReadings", { filters: `UnitID,eq,${t.id}`, fields: "UtilityMeterReadingID,UnitID,UtilityID,MeterNumber,MeterTypeID,UseDefaultMeterType,PreviousReading,PreviousReadingDate,PropertyID", pageSize: "1000" })) ?? []) as Json[])
      .filter((x) => x.UnitID === t.id && x.UtilityID === uid);
    const has = await mine(), want = `meter ${num}, type '${String(mt.Name ?? "").trim()}' (${mtid}), previous reading ${r4(q4(raw))} on ${pd}`;
    const same = (x: Json) => String(x.MeterNumber ?? "").trim() === num && x.MeterTypeID === mtid && x.UseDefaultMeterType === false && q4(x.PreviousReading) === q4(raw) && day(x.PreviousReadingDate) === pd;
    if (has.length === 1 && same(has[0])) return { done: `the meter is there (UtilityMeterReadingID ${has[0].UtilityMeterReadingID}).`, changes: [] };
    if (has.length) throw new NotRun(`unit ${t.id} already has a meter for utility '${un}' (UtilityMeterReadingID ${has.map((x) => x.UtilityMeterReadingID).join(", ")}, meter ${has.map((x) => String(x.MeterNumber ?? "").trim()).join(", ")}); this tool does not change or replace meters.`);
    // every meter's number, compared here without case (whether Rent Manager's eq filter ignores case is not known)
    const every = ((await r.get("/UtilityMeterReadings", { fields: "UtilityMeterReadingID,MeterNumber,UnitID", pageSize: "1000" })) ?? []) as Json[];
    if (every.length >= 1000) throw new NotRun("there are too many meters to check the meter number is unique; nothing was proposed.");
    const dup = every.filter((x) => ci(x.MeterNumber) === ci(num));
    if (dup.length) throw new NotRun(`meter number '${num}' is already used (UtilityMeterReadingID ${dup[0].UtilityMeterReadingID}, unit ${dup[0].UnitID}); Rent Manager wants it unique across all units and utilities.`);
    const item = { UtilityID: uid, PropertyID: t.propertyId, MeterNumber: num, MeterTypeID: mtid, UseDefaultMeterType: false, PreviousReading: q4(raw) / 1e4, PreviousReadingDate: `${pd}T00:00:00`, UnitID: t.id };
    return { changes: [{ what: `meter for utility '${un}'`, old: null, new: want, items: [item],
      note: `The unit gets meter type ${mtid} itself (not the property's default type).\nA meter cannot be removed through Rent Manager's API, and this server does not remove it.`,
      check: async () => {
        const now = await mine(), x = now.length === 1 ? now[0] : undefined;
        return { ok: !!x && same(x), seen: x ? `meter ${String(x.MeterNumber ?? "").trim()}, type ${x.MeterTypeID}${x.UseDefaultMeterType ? " (default)" : ""}, previous reading ${readingOf(x.PreviousReading, x.PreviousReadingDate)}` : `${now.length} meters of this unit for the utility`, ref: x?.UtilityMeterReadingID };
      } }] };
  },
};

const PLUS_READ = [...PLUS_KEYS, ...SERVER_KEYS].join(","), PLUS_LISTS = ["MeterTypePlusRateVariables", "MeterTypePlusCalculations", "MeterTypePlusStatementFields"];
const CALC_KEYS = ["MeterTypePlusCalculationID", ...PLUS_CHILD_KEYS.MeterTypePlusCalculations], FIELD_KEYS = ["MeterTypePlusStatementFieldID", ...PLUS_CHILD_KEYS.MeterTypePlusStatementFields];
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,29}$/, ci = (x: unknown) => String(x ?? "").trim().toLowerCase();
const q5 = (x: unknown) => Math.round(Number(x) * 1e5), r5 = (n: number) => String(n / 1e5);   // rates: up to 5 decimals, compared as whole numbers
const keep = (x: Json, keys: string[]) => Object.fromEntries(keys.map((k) => [k, x[k] ?? null]));
type PlusSnap = { vars: Json[]; calcs: Json[]; fields: Json[] };
/** Every child row of an MU-Plus type, reduced to its model's own fields (the server's stamps left out): the snapshot every part compares after. */
async function plusSnap(r: Reader, id: number): Promise<PlusSnap> {
  const list = async (seg: string, fields: string, embeds?: string) => {
    const x = (((await r.get(`/MeterTypesPlus/${id}/${seg}`, { fields, pageSize: "1000", ...(embeds ? { embeds } : {}) })) ?? []) as Json[]).filter((y) => y.MeterTypeID === id);
    if (x.length >= 1000) throw new NotRun(`meter type ${id} has too many ${seg} to check; nothing was written.`);
    return x;
  };
  const vars = await list("MeterTypePlusRateVariables", "MeterTypePlusRateVariableID,MeterTypeID,Name,MeterTypePlusRates", "MeterTypePlusRates");
  if (vars.some((v) => !Array.isArray(v.MeterTypePlusRates))) throw new NotRun(`meter type ${id}: the dated rates of its rate variables could not be read; nothing was proposed.`);
  return { vars: vars.map((v) => ({ MeterTypePlusRateVariableID: v.MeterTypePlusRateVariableID, Name: v.Name, MeterTypePlusRates: v.MeterTypePlusRates.map((x: Json) => keep(x, RATE_KEYS)).sort((x: Json, y: Json) => day(x.Date).localeCompare(day(y.Date))) })),
    calcs: (await list("MeterTypePlusCalculations", CALC_KEYS.join(","))).map((x) => keep(x, CALC_KEYS)).sort((x, y) => x.SortOrder - y.SortOrder),
    fields: (await list("MeterTypePlusStatementFields", FIELD_KEYS.join(","))).map((x) => keep(x, FIELD_KEYS)).sort((x, y) => x.SortOrder - y.SortOrder) };
}
/** What changed between two snapshots: rows gone or changed (a rate variable named in grows may only gain rate rows), and the rows added per list. */
function plusDiff(a: PlusSnap, b: PlusSnap, grows?: number) {
  const bad: string[] = [], added: Record<string, Json[]> = {}, ids: Record<string, string> = { vars: "MeterTypePlusRateVariableID", calcs: "MeterTypePlusCalculationID", fields: "MeterTypePlusStatementFieldID" };
  for (const l of ["vars", "calcs", "fields"] as const) {
    const k = ids[l];
    for (const x of a[l]) {
      const y = b[l].find((z) => z[k] === x[k]);
      if (!y) { bad.push(`REMOVED: ${l} ${x[k]}`); continue; }
      const same = l === "vars" && x[k] === grows ? x.Name === y.Name && x.MeterTypePlusRates.every((q: Json) => y.MeterTypePlusRates.some((w: Json) => JSON.stringify(w) === JSON.stringify(q)))
        : JSON.stringify(x) === JSON.stringify(y);
      if (!same) bad.push(`ALSO CHANGED: ${l} ${x[k]}`);
    }
    added[l] = b[l].filter((z) => !a[l].some((x) => x[k] === z[k]));
  }
  return { bad, added };
}
const rateShow = (x: Json) => `from ${day(x.Date)}: ${r5(q5(x.StandardRate))}${x.LowIncomeRate == null ? "" : `, low income ${r5(q5(x.LowIncomeRate))}`}${x.Description ? ` (${String(x.Description).trim()})` : ""}`;
const plusNow = (s: PlusSnap) => [`Rate variables now (${s.vars.length}):${s.vars.map((v) => `\n  ${v.Name}: ${v.MeterTypePlusRates.map(rateShow).join("; ") || "(no dated rate)"}`).join("")}`,
  `Calculation rows now (${s.calcs.length}):${s.calcs.map((c) => `\n  ${c.SortOrder}. ${c.VariableName} = ${c.Calculation}${c.Round == null ? "" : ` (round ${c.Round} ${c.RoundingMethod})`}`).join("")}`,
  `Statement fields now (${s.fields.length}):${s.fields.map((f) => `\n  ${f.SortOrder}. ${f.Description ?? ""} | ${f.Title ?? ""} | ${f.Value ?? ""}`).join("")}`].join("\n");
/** A rate as text: up to 5 decimals (the help names no limit; Rent Manager's StandardRate is a decimal), a minus allowed (a discount). */
const rateOf = (x: unknown, what: string) => { const v = String(x ?? "").trim(); if (!/^-?\d{1,7}(\.\d{1,5})?$/.test(v)) throw new NotRun(`${what} '${v}' is not accepted: a number with up to 5 decimals (e.g. 0.12345).`); return Number(v); };
const text = (x: unknown, what: string, max: number) => { const v = String(x ?? "").trim(); if (v.length > max || /[\x00-\x1f\x7f]/.test(v)) throw new NotRun(`${what} is not accepted: one line, up to ${max} characters.`); return v; };
/** A calculation's expression, checked against a small grammar: numbers, C, + - * / ( ), Rate('x') / RateBlend('x') of an existing rate variable,
 *  and the result names of earlier rows. Anything else (another function, an unknown name) is refused. */
export function checkExpression(e: string, rates: string[], results: string[]): string {
  const v = e.trim(), re = /\s+|(\d+(?:\.\d+)?)|(Rate|RateBlend)\s*\(\s*'([^']*)'\s*\)|([A-Za-z][A-Za-z0-9_]*)|([-+*/()])|(.)/gi, R = rates.map(ci), N = results.map(ci);
  if (!v || v.length > 500) throw new NotRun("the expression is empty or longer than 500 characters.");
  let want = "operand", depth = 0;
  for (const m of v.matchAll(re)) {
    if (m[0].trim() === "") continue;
    if (m[6] !== undefined) throw new NotRun(`'${m[6]}' is not allowed in an expression (allowed: numbers, C, + - * / ( ), Rate('name'), RateBlend('name'), earlier results).`);
    if (m[4] !== undefined && /^rate(blend)?$/i.test(m[4])) throw new NotRun(`${m[4]} takes the rate variable's name in single quotes: ${m[4]}('name').`);
    if (m[3] !== undefined && !R.includes(ci(m[3]))) throw new NotRun(`${m[2]}('${m[3]}'): no rate variable '${m[3]}' on this meter type (it has: ${rates.join(", ") || "none"}).`);
    if (m[4] !== undefined && ci(m[4]) !== "c" && !N.includes(ci(m[4]))) throw new NotRun(`'${m[4]}' is not C or the result of an earlier row (earlier results: ${results.join(", ") || "none"}).`);
    const t = m[5];
    if (want === "operand") {
      if (t === "(") depth++;
      else if (t === "-") continue;   // a minus sign
      else if (t) throw new NotRun(`the expression has '${t}' where a number, name or '(' belongs.`);
      else want = "operator";
    } else if (t === ")") { if (--depth < 0) throw new NotRun("the expression's parentheses do not match."); }
    else if (t && t !== "(") want = "operand";
    else throw new NotRun(`the expression has '${m[0].trim()}' where an operator (+ - * /) belongs.`);
  }
  if (want !== "operator" || depth) throw new NotRun("the expression is incomplete (it ends in an operator, or its parentheses do not match).");
  return v.replace(/\s+/g, " ");
}
/** Posted readings of this meter type (history has MeterTypeID). An empty answer may also mean this login cannot read them: the form says so. */
async function posted(r: Reader, id: number): Promise<Json[]> {
  const x = (((await r.get("/UtilityMeterReadingHistory", { filters: `MeterTypeID,eq,${id}`, fields: "UtilityMeterReadingHistoryID,MeterTypeID,CurrentReadingDate", pageSize: "1000" })) ?? []) as Json[]).filter((y) => y.MeterTypeID === id);
  if (x.length >= 1000) throw new NotRun(`meter type ${id} has too many posted readings to check; nothing was written.`);
  return x;
}
const POSTED0 = "Posted readings of this meter type: none read (this login may also be unable to read them; if readings were posted, check in Rent Manager).";
const PARTS: Record<string, string[]> = { uom: ["utility_type", "uom"], rate_variable: ["variable", "date", "rate", "low_income_rate", "description"], rate: ["variable", "edit", "date", "rate", "low_income_rate", "description"],
  calculation: ["edit", "result", "expression", "order", "round", "rounding", "description"], statement_field: ["edit", "value", "order", "title", "description"], comment: ["comment"] };
const at = (rows: Json[], o: number) => rows.some((y) => y.SortOrder === o), lastOrder = (rows: Json[]) => rows.reduce((m, y) => Math.max(m, Number(y.SortOrder) || 0), 0);
const orderOf = (x: unknown) => { const o = Number(x); if (!Number.isInteger(o) || o < 1 || o > 9999) throw new NotRun(`order ${x} is not accepted: a whole number from 1 to 9999.`); return o; };
/** A new row's position: order, or after the last row (with a Post row: the free slot just below Post, else Post's own). The rows from an occupied
 *  slot up to the next gap move up by one, the highest first, each its own step: a stop half-way leaves a gap, and the same call again continues. */
function slot(rows: Json[], x: unknown, post?: Json) {
  const p = post?.SortOrder, o = orderOf(x !== undefined ? x : p ? (p > 1 && !at(rows, p - 1) ? p - 1 : p) : lastOrder(rows) + 1), up: Json[] = [];
  for (let k = o; at(rows, k); k++) up.unshift(rows.find((y) => y.SortOrder === k)!);
  return { o, up };
}
/** An existing calculation row moves only to a free position (a swap would need a duplicate or a temporary slot). */
const moveTo = (rows: Json[], x: unknown, cur: Json, name: (y: Json) => string) => {
  const o = orderOf(x), there = rows.find((y) => y !== cur && y.SortOrder === o);
  if (there) throw new NotRun(`position ${o} is taken by ${name(there)}; an existing row moves only to a free position (e.g. ${lastOrder(rows) + 1}): move that one away first.`);
  return o;
};
/** Every calculation row in its (new) order: Post last, each expression naming only rate variables and EARLIER results. */
function checkCalcs(rows: Json[], rates: string[]) {
  const all = [...rows].sort((x, y) => x.SortOrder - y.SortOrder), done: string[] = [];
  all.forEach((x, i) => {
    if (ci(x.VariableName) === "post" && i < all.length - 1) throw new NotRun(`Post must stay the last row (after this change ${all[i + 1].VariableName} would come after it).`);
    try { checkExpression(String(x.Calculation ?? ""), rates, done); } catch (e) { throw new NotRun(`after this change row ${x.SortOrder} ${x.VariableName} would not be valid: ${(e as Error).message.replace(/\.$/, "")}.`); }
    done.push(String(x.VariableName));
  });
}
const sendable = (x: Json) => Object.fromEntries(Object.entries(x).filter(([, v]) => v !== null));   // a row as read, its empty (null) keys left out
/** undo_last_write's arguments for an edit: the old value of each argument given; none when an old value cannot be given back (empty). */
const revertOf = (part: string, edit: string, a: Json, old: Json, more: Json = {}) => {
  const ks = Object.keys(old).filter((k) => a[k] !== undefined);
  return ks.some((k) => old[k] == null) ? {} : { revert: { part, edit, ...more, ...Object.fromEntries(ks.map((k) => [k, old[k]])) } };
};
const EDIT_NOTE = "Only this row is sent, with its id and every field as read but the changed ones. That Rent Manager saves it as an update of that row is not proven: if it adds a copy instead, the read-back says so, and this server cannot delete it.";
/** Moving rows up for an insert: one step per row (an edit of its SortOrder), highest first. */
const shiftSteps = (r: Reader, t: Target, s: PlusSnap, list: "calcs" | "fields", idKey: string, up: Json[], show: (x: Json) => string, noun: string): Change[] =>
  up.map((x) => { const want = { ...x, SortOrder: x.SortOrder + 1 };
    return { what: `${noun} ${x[idKey]} position (moved up for the new row)`, old: show(x), new: show(want), items: [sendable(want)], check: editCheck(r, t, s, list, idKey, want, show) }; });
const byName = async (r: Reader, p: string, idKey: string, x: unknown, what: string): Promise<Json> => {
  const all = ((await r.get(p, { pageSize: "1000" })) ?? []) as Json[], w = String(x ?? "").trim(), hit = /^\d+$/.test(w) ? all.filter((y) => y[idKey] === Number(w)) : all.filter((y) => ci(y.Name) === ci(w));
  if (hit.length !== 1) throw new NotRun(`${hit.length ? "several" : "no"} ${what} '${w}' (there are: ${all.map((y) => `${y[idKey]} ${String(y.Name ?? "").trim()}`).join(", ")}).`);
  return hit[0];
};

/** set_meter_type: one part of an MU-Plus type in RM_WRITE_METER_TYPES. Each part is its own Action (route and body differ); the tool picks one by part. */
const plusPart = (part: string, o: { path: Action["path"]; collectionPost?: true; route?: RegExp; steps?: true; plan: (r: Reader, t: Target, a: Json, s: PlusSnap, done: Json[]) => Promise<Plan> }): Action => ({
  unproven: true, name: "set_meter_type", kinds: { meter_type: "MeterTypesPlus" }, parentKey: "MeterTypeID", scope: { key: "MeterTypeID", setting: "RM_WRITE_METER_TYPES", noun: "meter type" },
  path: o.path, ...(o.collectionPost ? { collectionPost: true } : {}), ...(o.route ? { route: o.route } : {}), ...(o.steps ? { steps: true } : {}), tool: {},
  async plan(r, t, a) {
    // a rate variable is not renamed: posting the variable row without its rates has an unknown effect on them, with them was refused live (HTTP 500)
    if (part === "rate_variable" && a.edit !== undefined) throw new NotRun("renaming a rate variable is not done here (it may also be used by name in calculation rows). Rename it in the program (Services > Meter Types), or add a new variable.");
    const extra = Object.keys(a).filter((k) => !["kind", "id", "part", ...PARTS[part]].includes(k));
    if (extra.length) throw new NotRun(`set_meter_type part ${part} takes only id, part, ${PARTS[part].join(", ")} (not ${extra.join(", ")}); the user confirms in a form.`);
    const s = await plusSnap(r, t.id), done = await posted(r, t.id);
    // a posted type: only a new dated rate after the last posted reading, and the comment (posted charges keep their stored amount: history ChargeAmount)
    if (done.length && !["rate", "comment"].includes(part)) throw new NotRun(`meter type ${t.id} has ${done.length} posted readings; its setup is not changed here once it has billed (a new dated rate with part rate, and the comment, are allowed).`);
    return o.plan(r, t, a, s, done);
  },
});
const plusCheck = (r: Reader, t: Target, s0: PlusSnap, list: "vars" | "calcs" | "fields", grows: number | undefined, match: (x: Json) => boolean, show: (x: Json) => string, id: string) => async () => {
  const s1 = await plusSnap(r, t.id), { bad, added } = plusDiff(s0, s1, grows);
  for (const l of ["vars", "calcs", "fields"] as const) if (l !== list || grows !== undefined ? added[l].length : added[l].length !== 1) bad.push(`${added[l].length} new ${l}`);
  const x = grows !== undefined ? s1.vars.find((v) => v.MeterTypePlusRateVariableID === grows) : added[list][0], ok = !!x && match(x) && !bad.length;
  return { ok, seen: (x ? show(x) : "(not found)") + (bad.length ? `; ${bad.join("; ")}` : ""), ref: x?.[id] };
};
/** Read-back of an edit (one row sent with its id): that row now reads as want, every other row of the type is unchanged, nothing added or removed. */
const editCheck = (r: Reader, t: Target, s0: PlusSnap, list: "vars" | "calcs" | "fields", idKey: string, want: Json, show: (x: Json) => string) => async () => {
  const s1 = await plusSnap(r, t.id), { bad, added } = plusDiff({ ...s0, [list]: s0[list].map((x) => (x[idKey] === want[idKey] ? want : x)) }, s1);
  for (const l of ["vars", "calcs", "fields"] as const) if (added[l].length) bad.push(`${added[l].length} new ${l}`);
  const x = s1[list].find((y) => y[idKey] === want[idKey]);
  return { ok: !!x && !bad.length, seen: (x ? show(x) : "(not found)") + (bad.length ? `; ${bad.join("; ")}` : ""), ref: want[idKey] };
};
const FID = "MeterTypePlusStatementFieldID";
/** Read-back of a statement line sent alone (new, or an edit with its id). Rent Manager may renumber the other lines, so their numbers are not
 *  compared: their content and their order among themselves must be unchanged; an added line sits just before the line that held the first
 *  position at or after the one sent, an edited one holds the number sent; no two lines share a number; and nothing else of the type changed. more: the lines in their order now. */
const fieldCheck = (r: Reader, t: Target, s0: PlusSnap, want: Json) => async () => {
  const s1 = await plusSnap(r, t.id), { bad, added } = plusDiff({ ...s0, fields: [] }, { ...s1, fields: [] }), edit = want[FID] !== undefined;
  for (const l of ["vars", "calcs"] as const) if (added[l].length) bad.push(`${added[l].length} new ${l}`);
  const fresh = s1.fields.filter((z) => !s0.fields.some((x) => x[FID] === z[FID])), x = edit ? s1.fields.find((y) => y[FID] === want[FID]) : fresh.length === 1 ? fresh[0] : undefined;
  if (fresh.length !== (edit ? 0 : 1)) bad.push(`${fresh.length} new fields`);
  const others = s0.fields.filter((f) => f[FID] !== want[FID]), body = (f: Json) => JSON.stringify([f.Description ?? null, f.Title ?? null, f.Value ?? null]);
  for (const f of others) { const g = s1.fields.find((y) => y[FID] === f[FID]); if (!g) bad.push(`REMOVED: fields ${f[FID]}`); else if (body(g) !== body(f)) bad.push(`ALSO CHANGED: fields ${f[FID]}`); }
  if (s1.fields.some((f, i) => i > 0 && f.SortOrder === s1.fields[i - 1].SortOrder)) bad.push("ORDER UNCLEAR: two lines now share a position number");
  else if (x && edit) {
    // an edit: the line holds the number sent and the others keep their order among themselves (how Rent Manager makes room is seen only for adds)
    if (x.SortOrder !== want.SortOrder) bad.push(`ORDER: the line is at ${x.SortOrder}, not ${want.SortOrder}`);
    if (JSON.stringify(s1.fields.filter((f) => f[FID] !== x[FID]).map((f) => f[FID])) !== JSON.stringify(others.map((f) => f[FID]))) bad.push("ORDER: the other lines changed their order");
  } else if (x) {
    // an add (seen live): it sits just before the line that held the first position at or after the one sent
    const ids = others.map((f) => f[FID]), at = others.findIndex((f) => f.SortOrder >= want.SortOrder);
    ids.splice(at < 0 ? ids.length : at, 0, x[FID]);
    if (JSON.stringify(s1.fields.map((f) => f[FID])) !== JSON.stringify(ids)) bad.push("ORDER: the lines are not in the order wanted");
  }
  const lines = `Statement lines now: ${s1.fields.map((f) => `${f.SortOrder}. ${f.Title ?? ""}`).join("; ")}`;
  return { ok: !!x && body(x) === body(want) && !bad.length, seen: (x ? fieldShow(x) : "(not found)") + (bad.length ? `; ${bad.join("; ")}; ${lines}` : ""), ref: x?.[FID], more: lines };
};
const calcShow = (x: Json) => `${x.SortOrder}. ${x.VariableName} = ${x.Calculation}${x.Round == null ? "" : ` (round ${x.Round} ${x.RoundingMethod})`}${x.Description ? ` [${String(x.Description).trim()}]` : ""}`;
const fieldShow = (x: Json) => `${x.SortOrder}. ${x.Description ?? ""} | ${x.Title ?? ""} | ${x.Value ?? ""}`;
/** An existing calculation row (by id or result name): expression, round, rounding, description, position. Not its result name: later rows and statement
 *  fields refer to it by name. Every row is checked again in the new order. */
function calcEdit(r: Reader, t: Target, a: Json, s: PlusSnap): Plan {
  const e = String(a.edit).trim(), cur = s.calcs.find((c) => String(c.MeterTypePlusCalculationID) === e || ci(c.VariableName) === ci(e)), rates = s.vars.map((v) => v.Name);
  if (!cur) throw new NotRun(`meter type ${t.id} has no calculation row '${e}' (rows: ${s.calcs.map((c) => `${c.MeterTypePlusCalculationID} ${c.VariableName}`).join(", ") || "none"}).`);
  if (a.result !== undefined && ci(a.result) !== ci(cur.VariableName)) throw new NotRun(`renaming a result ('${cur.VariableName}' to '${String(a.result).trim()}') is not done here: later rows and statement fields refer to it by name. Add a row with the new name instead.`);
  const round = a.round === undefined ? cur.Round : Number(a.round), how = a.rounding === undefined ? cur.RoundingMethod ?? (a.round !== undefined ? "Nearest" : null) : ["Nearest", "Down", "Up"].find((x) => ci(x) === ci(a.rounding));
  if (a.round !== undefined && !(Number.isInteger(round) && round >= 0 && round <= 6)) throw new NotRun("round is the number of decimals to round to, 0 to 6.");
  if (a.rounding !== undefined && (!how || round == null)) throw new NotRun("rounding is Nearest, Down or Up, and goes with round.");
  const want = { ...cur, ...(a.expression !== undefined ? { Calculation: checkExpression(String(a.expression), rates, s.calcs.map((c) => c.VariableName)) } : {}), Round: round, RoundingMethod: how,
    ...(a.description !== undefined ? { Description: text(a.description, "description", 100) } : {}), ...(a.order !== undefined ? { SortOrder: moveTo(s.calcs, a.order, cur, (y) => `calculation row ${y.MeterTypePlusCalculationID} ${y.VariableName}`) } : {}) };
  if (JSON.stringify(want) === JSON.stringify(cur)) return { noop: `calculation row ${cur.MeterTypePlusCalculationID} is already ${calcShow(cur)}.`, changes: [] };
  checkCalcs(s.calcs.map((x) => (x === cur ? want : x)), rates);
  return { changes: [{ what: `calculation row ${cur.MeterTypePlusCalculationID} '${cur.VariableName}'`, old: calcShow(cur), new: calcShow(want), items: [sendable(want)], note: `${plusNow(s)}\n${POSTED0}\nEvery row was checked again in the new order.\n${EDIT_NOTE}`,
    ...revertOf("calculation", String(cur.MeterTypePlusCalculationID), a, { expression: cur.Calculation, round: cur.Round, rounding: cur.RoundingMethod, description: cur.Description ?? "", order: cur.SortOrder }),
    check: editCheck(r, t, s, "calcs", "MeterTypePlusCalculationID", want, calcShow) }] };
}
/** An existing dated rate (by id or date): its value, low-income value, description or date, only while no reading of the type is posted (billed history
 *  must stay explainable). Sent as read, stamps and ConcurrencyID included (live: a rate without UpdateDate was refused, HTTP 500 "The update date is not set"). */
async function rateEdit(r: Reader, t: Target, a: Json, s: PlusSnap, done: Json[], v: Json): Promise<Plan> {
  if (done.length) throw new NotRun(`meter type ${t.id} has ${done.length} posted readings; a dated rate is not edited once readings are posted (the billed history must stay explainable). Add a new dated rate instead (part rate without edit).`);
  const e = String(a.edit).trim(), cur = v.MeterTypePlusRates.find((x: Json) => String(x.MeterTypePlusRateID) === e || day(x.Date) === e), rid = cur?.MeterTypePlusRateID;
  if (!cur) throw new NotRun(`'${v.Name}' has no rate '${e}' (its rates: ${v.MeterTypePlusRates.map((x: Json) => `${x.MeterTypePlusRateID} ${rateShow(x)}`).join("; ") || "none"}).`);
  const KEYS = [...RATE_KEYS, ...RATE_STAMPS], raw = ((await r.get(`/MeterTypePlusRates/${rid}`, { fields: KEYS.join(",") })) ?? {}) as Json;
  if (raw.MeterTypePlusRateID !== rid || raw.MeterTypePlusRateVariableID !== v.MeterTypePlusRateVariableID || RATE_STAMPS.some((k) => raw[k] == null)) throw new NotRun(`rate ${rid} could not be read with its stamps; nothing was proposed.`);
  const date = a.date === undefined ? undefined : String(a.date).trim();
  if (date !== undefined && !isDay(date)) throw new NotRun(`date '${date}' is not a date (YYYY-MM-DD).`);
  if (date !== undefined && v.MeterTypePlusRates.some((x: Json) => x !== cur && day(x.Date) === date)) throw new NotRun(`'${v.Name}' already has another rate from ${date}.`);
  const chg = { ...(date !== undefined ? { Date: `${date}T00:00:00` } : {}), ...(a.rate !== undefined ? { StandardRate: rateOf(a.rate, "rate") } : {}),
    ...(a.low_income_rate !== undefined ? { LowIncomeRate: rateOf(a.low_income_rate, "low_income_rate") } : {}), ...(a.description !== undefined ? { Description: text(a.description, "description", 100) } : {}) };
  const want = keep({ ...cur, ...chg }, RATE_KEYS);
  if (JSON.stringify(want) === JSON.stringify(cur)) return { noop: `'${v.Name}''s rate ${rid} is already ${rateShow(cur)}.`, changes: [] };
  const wantVar = { ...v, MeterTypePlusRates: v.MeterTypePlusRates.map((x: Json) => (x === cur ? want : x)).sort((x: Json, y: Json) => day(x.Date).localeCompare(day(y.Date))) };
  const show = (x: Json) => { const y = x.MeterTypePlusRates.find((q: Json) => q.MeterTypePlusRateID === rid); return y ? rateShow(y) : "(rate not found)"; };
  return { changes: [{ what: `rate ${rid} of '${v.Name}'`, old: rateShow(cur), new: rateShow(want), route: `/MeterTypePlusRateVariables/${v.MeterTypePlusRateVariableID}/MeterTypePlusRates`,
    items: [sendable(Object.fromEntries(KEYS.map((k) => [k, k in chg ? (chg as Json)[k] : raw[k] ?? null])))], note: `${plusNow(s)}\n${POSTED0}\n${EDIT_NOTE}`,
    ...revertOf("rate", String(rid), a, { date: day(cur.Date), rate: r5(q5(cur.StandardRate)), low_income_rate: cur.LowIncomeRate == null ? null : r5(q5(cur.LowIncomeRate)), description: cur.Description ?? "" }, { variable: v.Name }),
    check: editCheck(r, t, s, "vars", "MeterTypePlusRateVariableID", wantVar, show) }] };
}
const PART_ACTIONS: Record<string, Action> = {
  uom: plusPart("uom", { path: (c) => `/${c}`, collectionPost: true, async plan(r, t, a, s) {
    const ut = await byName(r, "/UtilityTypes", "UtilityTypeID", a.utility_type, "utility type"), uom = await byName(r, "/UtilityUnitOfMeasures", "UtilityUnitOfMeasureID", a.uom, "unit of measure");
    const links = ((await r.get("/UtilityTypeUnitOfMeasures", { pageSize: "1000" })) ?? []) as Json[], un = String(uom.Name ?? "").trim(), tn = String(ut.Name ?? "").trim();
    if (!links.some((x) => x.UtilityTypeID === ut.UtilityTypeID && x.UtilityUnitOfMeasureID === uom.UtilityUnitOfMeasureID)) throw new NotRun(`unit '${un}' is not a unit of utility type '${tn}' in Rent Manager.`);
    const read = async (): Promise<Json> => (await r.get(`/${t.coll}/${t.id}`, { fields: PLUS_READ })) ?? {}, snap = await read();
    const odd = Object.keys(snap).filter((k) => !PLUS_READ.split(",").includes(k) || (snap[k] !== null && typeof snap[k] === "object"));
    if (odd.length) throw new NotRun(`meter type ${t.id} has a field this server does not know (${odd.join(", ")}); not written`);
    if (snap.MeterTypeID !== t.id || snap.IsMUPlus !== true || !String(snap.Name ?? "").trim()) throw new NotRun(`meter type ${t.id} does not read as an MU-Plus type with a name; nothing was proposed.`);
    // DefaultUoM / BillingUoM / ReadingUoM hold UtilityUnitOfMeasureIDs (UtilityUnitOfMeasureConversions pairs them so: Gallons -> 100 Gallons is 0.01)
    const cur = [snap.UtilityTypeID, snap.DefaultUoM, snap.BillingUoM], want = [ut.UtilityTypeID, uom.UtilityUnitOfMeasureID, uom.UtilityUnitOfMeasureID];
    const showU = (x: unknown[]) => (x.every((y) => Number(y) > 0) ? `utility type ${x[0]}, meter unit ${x[1]}, billing unit ${x[2]}` : x.some((y) => Number(y) > 0) ? `partly set (${x.join(", ")})` : "(not set)");
    if (JSON.stringify(cur) === JSON.stringify(want)) return { noop: `the units are already ${tn} / ${un}.`, changes: [] };
    // the row is sent back whole: whether its rate variables, calculations and statement fields survive that is not proven, so only a type without them
    const n = s.vars.length + s.calcs.length + s.fields.length;
    if (n) throw new NotRun(`meter type ${t.id} already has ${s.vars.length} rate variables, ${s.calcs.length} calculation rows and ${s.fields.length} statement fields; its whole row is sent back to set the units, and whether those survive is not proven. Set the units in the program.`);
    if (cur.some((y) => Number(y) > 0)) throw new NotRun(`meter type ${t.id} already has units set (${showU(cur)}); this tool only sets them on a type without them.`);
    const row = Object.fromEntries(Object.entries({ ...snap, UtilityTypeID: want[0], DefaultUoM: want[1], BillingUoM: want[2] }).filter(([k, x]) => x !== null && PLUS_KEYS.includes(k)));
    return { changes: [{ what: "utility type and units", old: showU(cur), new: `${showU(want)} (${tn}, ${un} read and billed)`, items: [row], note: POSTED0,
      check: async () => {
        const now = await read(), got = [now.UtilityTypeID, now.DefaultUoM, now.BillingUoM], s1 = await plusSnap(r, t.id);
        const diff = [...new Set([...Object.keys(snap), ...Object.keys(now)])].filter((k) => !["UtilityTypeID", "DefaultUoM", "BillingUoM", "ConcurrencyID", ...SERVER_KEYS].includes(k) && JSON.stringify(now[k] ?? null) !== JSON.stringify(snap[k] ?? null));
        const kids = s1.vars.length + s1.calcs.length + s1.fields.length, bad = [...(diff.length ? [`ALSO CHANGED: ${diff.join(", ")}`] : []), ...(kids ? [`${kids} child rows appeared`] : [])];
        return { ok: JSON.stringify(got) === JSON.stringify(want) && !bad.length, seen: `${showU(got)}${bad.length ? `; ${bad.join("; ")}` : ""}` };
      } }] };
  } }),
  // the type's Comments (e.g. where the rates are published): the whole row sent back as read with that one change, like uom; it may replace a comment
  comment: plusPart("comment", { path: (c) => `/${c}`, collectionPost: true, async plan(r, t, a, s) {
    const v = String(a.comment ?? "").trim().replace(/\r\n?/g, "\n");
    if (v.length > 1000 || /[\x00-\x09\x0b-\x1f\x7f]/.test(v)) throw new NotRun(`the comment is not accepted: up to 1000 characters, line breaks allowed (it has ${v.length}).`);
    const read = async (): Promise<Json> => (await r.get(`/${t.coll}/${t.id}`, { fields: PLUS_READ })) ?? {}, snap = await read(), norm = (x: unknown) => String(x ?? "").replace(/\r\n?/g, "\n").trim();
    const odd = Object.keys(snap).filter((k) => !PLUS_READ.split(",").includes(k) || (snap[k] !== null && typeof snap[k] === "object"));
    if (odd.length) throw new NotRun(`meter type ${t.id} has a field this server does not know (${odd.join(", ")}); not written`);
    if (snap.MeterTypeID !== t.id || snap.IsMUPlus !== true || !String(snap.Name ?? "").trim()) throw new NotRun(`meter type ${t.id} does not read as an MU-Plus type with a name; nothing was proposed.`);
    const old = norm(snap.Comments);
    if (old === v) return { noop: `the comment is already '${old}'.`, changes: [] };
    const row = Object.fromEntries(Object.entries({ ...snap, Comments: v }).filter(([k, x]) => x !== null && PLUS_KEYS.includes(k)));
    const kids = s.vars.length + s.calcs.length + s.fields.length;
    return { changes: [{ what: "comment", old, new: v, items: [row], revert: { id: t.id, part: "comment", comment: old },
      note: kids ? `${plusNow(s)}\nWhether these rows survive the type's row being sent back is not proven: they are read again after the write and any change is an error.` : POSTED0,
      check: async () => {
        const now = await read(), s1 = await plusSnap(r, t.id), { bad, added } = plusDiff(s, s1);
        const diff = [...new Set([...Object.keys(snap), ...Object.keys(now)])].filter((k) => !["Comments", "ConcurrencyID", ...SERVER_KEYS].includes(k) && JSON.stringify(now[k] ?? null) !== JSON.stringify(snap[k] ?? null));
        const all = [...(diff.length ? [`ALSO CHANGED: ${diff.join(", ")}`] : []), ...bad, ...Object.entries(added).filter(([, x]) => x.length).map(([l, x]) => `${x.length} new ${l}`)];
        return { ok: norm(now.Comments) === v && !all.length, seen: norm(now.Comments) + (all.length ? `; ${all.join("; ")}` : "") };
      } }] };
  } }),
  rate_variable: plusPart("rate_variable", { path: (c, id) => `/${c}/${id}/MeterTypePlusRateVariables`, async plan(r, t, a, s) {
    const name = String(a.variable ?? "").trim(), date = String(a.date ?? "").trim(), sr = rateOf(a.rate, "rate"), li = a.low_income_rate === undefined ? undefined : rateOf(a.low_income_rate, "low_income_rate"), desc = text(a.description, "description", 100);
    if (!NAME.test(name) || ["c", "post"].includes(ci(name))) throw new NotRun(`variable name '${name}' is not accepted: a letter, then letters, digits or _ (up to 30), not C or Post.`);
    if (!isDay(date)) throw new NotRun(`date '${date}' is not a date (YYYY-MM-DD).`);
    const v = s.vars.find((x) => ci(x.Name) === ci(name));
    const rate = { Date: `${date}T00:00:00`, StandardRate: sr, ...(li !== undefined ? { LowIncomeRate: li } : {}), ...(desc ? { Description: desc } : {}) }, want = `${name}: ${rateShow(rate)}`;
    if (v && v.MeterTypePlusRates.length === 1 && rateShow(v.MeterTypePlusRates[0]) === rateShow({ ...rate, LowIncomeRate: li ?? null })) return { done: `rate variable '${v.Name}' is there (id ${v.MeterTypePlusRateVariableID}).`, changes: [] };
    if (v) throw new NotRun(`meter type ${t.id} already has a rate variable '${v.Name}'; add a dated rate to it with part rate.`);
    if (s.calcs.some((c) => ci(c.VariableName) === ci(name))) throw new NotRun(`'${name}' is already the result name of a calculation row.`);
    return { changes: [{ what: `rate variable '${name}'`, old: null, new: want, items: [{ Name: name, MeterTypePlusRates: [rate] }], note: `${plusNow(s)}\n${POSTED0}\nA rate bills nothing until a calculation row uses it. This server does not edit or delete rate variables.`,
      check: plusCheck(r, t, s, "vars", undefined, (x) => x.Name === name && x.MeterTypePlusRates.length === 1 && rateShow(x.MeterTypePlusRates[0]) === rateShow({ ...rate, LowIncomeRate: li ?? null }),
        (x) => `${x.Name}: ${x.MeterTypePlusRates.map(rateShow).join("; ")}`, "MeterTypePlusRateVariableID") }] };
  } }),
  // the one new rate row goes to /MeterTypePlusRateVariables/{variable}/MeterTypePlusRates (live 2026-12-11: the variable posted with its rates as read
  // plus the new one was refused, HTTP 500 "The update date is not set"); the variable is one plusSnap read on this (listed) meter type
  rate: plusPart("rate", { path: (c, id) => `/${c}/${id}/MeterTypePlusRateVariables`, route: /^\/MeterTypePlusRateVariables\/\d+\/MeterTypePlusRates$/, async plan(r, t, a, s, done) {
    const w = String(a.variable ?? "").trim(), v = s.vars.find((x) => ci(x.Name) === ci(w) || String(x.MeterTypePlusRateVariableID) === w);
    if (!v) throw new NotRun(`meter type ${t.id} has no rate variable '${w}' (it has: ${s.vars.map((x) => x.Name).join(", ") || "none"}); a new one is added with part rate_variable.`);
    if (a.edit !== undefined) return rateEdit(r, t, a, s, done, v);
    const date = String(a.date ?? "").trim(), sr = rateOf(a.rate, "rate"), li = a.low_income_rate === undefined ? undefined : rateOf(a.low_income_rate, "low_income_rate"), desc = text(a.description, "description", 100);
    if (!isDay(date)) throw new NotRun(`date '${date}' is not a date (YYYY-MM-DD).`);
    const rate = { Date: `${date}T00:00:00`, StandardRate: sr, ...(li !== undefined ? { LowIncomeRate: li } : {}), ...(desc ? { Description: desc } : {}) };
    const at = v.MeterTypePlusRates.find((x: Json) => day(x.Date) === date), last = day(v.MeterTypePlusRates.at(-1)?.Date), lastPosted = done.map((x) => day(x.CurrentReadingDate)).sort().at(-1);
    if (at && rateShow(at) === rateShow({ ...rate, LowIncomeRate: li ?? null })) return { done: `'${v.Name}' already has ${rateShow(at)} (id ${at.MeterTypePlusRateID}).`, changes: [] };
    if (at) throw new NotRun(`'${v.Name}' already has a rate from ${date} (${rateShow(at)}); add the change as a new last row (best practice), or correct that row with edit: ${at.MeterTypePlusRateID} while no reading is posted.`);
    if (last && date < last) throw new NotRun(`'${v.Name}''s latest rate is from ${last}; a date before it is refused (history is not inserted into).`);
    if (lastPosted && date <= lastPosted) throw new NotRun(`meter type ${t.id} has readings posted up to ${lastPosted}; a rate from ${date} would fall in a billed period.`);
    const vid = v.MeterTypePlusRateVariableID;
    return { changes: [{ what: `rate of '${v.Name}' from ${date}`, old: null, new: rateShow(rate), route: `/MeterTypePlusRateVariables/${vid}/MeterTypePlusRates`, items: [{ MeterTypePlusRateVariableID: vid, ...rate }],
      note: `${plusNow(s)}\n${done.length ? `Posted readings of this meter type: ${done.length}, the last up to ${lastPosted}.` : POSTED0}\nOnly the new rate row is sent; its ${v.MeterTypePlusRates.length} dated rates are not sent, edited or deleted.`,
      check: plusCheck(r, t, s, "vars", vid, (x) => x.MeterTypePlusRates.length === v.MeterTypePlusRates.length + 1 && x.MeterTypePlusRates.some((y: Json) => rateShow(y) === rateShow({ ...rate, LowIncomeRate: li ?? null })),
        (x) => `${x.Name}: ${x.MeterTypePlusRates.map(rateShow).join("; ")}`, "MeterTypePlusRateVariableID") }] };
  } }),
  calculation: plusPart("calculation", { steps: true, path: (c, id) => `/${c}/${id}/MeterTypePlusCalculations`, async plan(r, t, a, s) {
    if (a.edit !== undefined) return calcEdit(r, t, a, s);
    const name = String(a.result ?? "").trim(), post = s.calcs.find((c) => ci(c.VariableName) === "post");
    if (!NAME.test(name) || ci(name) === "c") throw new NotRun(`result name '${name}' is not accepted: a letter, then letters, digits or _ (up to 20), not C.`);
    // live 2026-12-11: a 22-character result name was saved cut to 20 (the model gives no length; 20 is what Rent Manager kept)
    if (name.length > 20) throw new NotRun(`result name '${name}' has ${name.length} characters; Rent Manager keeps at most 20 (it cuts the rest, and rows that use the full name would then not match). Use a shorter name, e.g. '${name.slice(0, 20)}'.`);
    const rv = s.vars.find((v) => ci(v.Name) === ci(name));   // Rent Manager's own rule is not known: a clash ignoring case is refused
    if (rv) throw new NotRun(`result name '${name}' is a case-insensitive clash with rate variable '${rv.Name}'; choose a different result name (e.g. '${name}Charge').`);
    if (s.calcs.some((c) => ci(c.VariableName) === ci(name))) throw new NotRun(`'${name}' is already a result name on this meter type; choose a different one.`);
    const expr = checkExpression(String(a.expression ?? ""), s.vars.map((v) => v.Name), s.calcs.map((c) => c.VariableName)), { o: order, up } = slot(s.calcs, a.order, post), desc = text(a.description, "description", 100);
    if (post && order > post.SortOrder) throw new NotRun(`Post is the last row (${post.SortOrder}); a new row goes at ${post.SortOrder} or before (Post then moves up).`);
    const round = a.round === undefined ? undefined : Number(a.round), how = a.rounding === undefined ? (round === undefined ? undefined : "Nearest") : ["Nearest", "Down", "Up"].find((x) => ci(x) === ci(a.rounding));
    if (round !== undefined && !(Number.isInteger(round) && round >= 0 && round <= 6)) throw new NotRun("round is the number of decimals to round to, 0 to 6.");
    if (how === undefined && a.rounding !== undefined || (how && round === undefined)) throw new NotRun("rounding is Nearest, Down or Up, and goes with round.");
    const item = { VariableName: ci(name) === "post" ? "Post" : name, Calculation: expr, SortOrder: order, ...(round !== undefined ? { Round: round, RoundingMethod: how } : {}), ...(desc ? { Description: desc } : {}) };
    checkCalcs([...s.calcs.map((x) => (up.includes(x) ? { ...x, SortOrder: x.SortOrder + 1 } : x)), item], s.vars.map((v) => v.Name));
    const moved = up.length ? `\nFirst ${up.length === 1 ? "this row moves" : "these rows move"} up by one (each its own step, highest first): ${up.map((x) => x.VariableName).join(", ")}.` : "";
    return { changes: [...shiftSteps(r, t, s, "calcs", "MeterTypePlusCalculationID", up, calcShow, "calculation row"), { what: `calculation row ${order}`, old: null, new: calcShow(item), items: [item],
      note: `${plusNow(s)}\n${POSTED0}${moved}\n${item.VariableName === "Post" ? "Post is the amount posted to the tenant; it is the last row." : post ? "" : "Nothing is billed until a last row named Post exists."} This server does not delete calculation rows.`,
      check: plusCheck(r, t, s, "calcs", undefined, (x) => calcShow(x) === calcShow({ ...item, Round: item.Round ?? null }) && ci(x.VariableName) === ci(item.VariableName), calcShow, "MeterTypePlusCalculationID") }] };
  } }),
  // live 2026-12-11: Rent Manager renumbers statement lines itself when one is added (or moved) to a taken position, so only that one line is sent
  statement_field: plusPart("statement_field", { path: (c, id) => `/${c}/${id}/MeterTypePlusStatementFields`, async plan(r, t, a, s) {
    // Value: the result shown on the right (a guess from the help's three columns: Left = Description, Centered = Title, Right = Value)
    const valueOf = (x: unknown) => { const v = String(x ?? "").trim(), hit = s.calcs.find((c) => ci(c.VariableName) === ci(v)) ?? (ci(v) === "c" ? { VariableName: "C" } : undefined);
      if (!hit) throw new NotRun(`value '${v}' is not C or a calculation result of this meter type (results: ${s.calcs.map((c) => c.VariableName).join(", ") || "none"}).`);
      return String(hit.VariableName); };
    // live 2026-12-11: a title equal to a rate variable's name ignoring case was refused, HTTP 500 "Unspecified Error"
    const titleOf = (x: unknown) => { const v = text(x, "title", 100), rv = s.vars.find((y) => ci(y.Name) === ci(v));
      if (rv) throw new NotRun(`title '${v}' is rate variable '${rv.Name}''s name (ignoring case), which Rent Manager refuses with an unhelpful error; use a different title, e.g. with a category prefix ('<category> - ${v}').`);
      return v; };
    const tie = s.fields.find((f, i) => i > 0 && f.SortOrder === s.fields[i - 1].SortOrder);
    if (tie) throw new NotRun(`two statement lines of meter type ${t.id} share position ${tie.SortOrder}; the order after a change could not be checked. Fix the order in the program (Services > Meter Types > Statements) first.`);
    const moves = (o: number) => s.fields.some((f) => f.SortOrder === o) ? `\nOnly this line is sent; the line at ${o} and the ones after it are renumbered by Rent Manager itself (seen live).${s.fields.some((f, i) => f.SortOrder !== i + 1) ? " The lines are not numbered 1 to n now; Rent Manager's renumbering may then put two lines on one number (seen live): the read-back checks the order." : ""}` : "";
    if (a.edit !== undefined) {
      const e = String(a.edit).trim(), hit = s.fields.filter((f) => String(f.MeterTypePlusStatementFieldID) === e || ci(f.Title) === ci(e)), cur = hit[0];
      if (hit.length !== 1) throw new NotRun(`${hit.length ? "several" : "no"} statement fields '${e}' (there are: ${s.fields.map((f) => `${f.MeterTypePlusStatementFieldID} ${f.Title ?? ""}`).join(", ") || "none"}); give its id.`);
      const want = { ...cur, ...(a.title !== undefined ? { Title: titleOf(a.title) } : {}), ...(a.description !== undefined ? { Description: text(a.description, "description", 100) } : {}),
        ...(a.value !== undefined ? { Value: valueOf(a.value) } : {}), ...(a.order !== undefined ? { SortOrder: orderOf(a.order) } : {}) };
      if (JSON.stringify(want) === JSON.stringify(cur)) return { noop: `statement field ${cur.MeterTypePlusStatementFieldID} is already ${fieldShow(cur)}.`, changes: [] };
      return { changes: [{ what: `statement field ${cur.MeterTypePlusStatementFieldID}`, old: fieldShow(cur), new: fieldShow(want), items: [sendable(want)], note: `${plusNow(s)}\n${POSTED0}\n${EDIT_NOTE}${want.SortOrder !== cur.SortOrder ? moves(Number(want.SortOrder)) : ""}`,
        // a move is not undone: Rent Manager renumbers the others, so the old number may no longer put it back where it was
        ...(a.order === undefined ? revertOf("statement_field", String(cur.MeterTypePlusStatementFieldID), a, { title: cur.Title ?? "", description: cur.Description ?? "", value: cur.Value }) : {}),
        check: fieldCheck(r, t, s, want) }] };
    }
    const o = orderOf(a.order !== undefined ? a.order : lastOrder(s.fields) + 1), item = { Description: text(a.description, "description", 100), Title: titleOf(a.title), Value: valueOf(a.value), SortOrder: o };
    return { changes: [{ what: `statement field ${o}`, old: null, new: fieldShow(item), items: [item],
      note: `${plusNow(s)}\n${POSTED0}${moves(o)}\nIt shows on tenant statements printed with "Show calculation details (MU-Plus)". This server does not delete statement fields.`,
      check: fieldCheck(r, t, s, item) }] };
  } }),
};
const SET_METER_TYPE_TOOL = { name: "set_meter_type", title: "Set up an MU-Plus meter type (asks the user to confirm)",
  description: "Rent Manager WRITE: add or edit ONE part of an MU-Plus meter type listed in this server's RM_WRITE_METER_TYPES (see meter_types). part uom: utility_type and uom (name or id; read and billed in the same unit), only on a type with no rows yet. part rate_variable: a new variable (variable name, date, rate, optional low_income_rate, description) with its first dated rate (not renamed). part rate: a new dated rate on an existing variable, dated after its latest rate; with edit (the rate's id or date) its rate, low_income_rate, description or date change, only while no reading of the type is posted. part calculation: a new row: result name (up to 20 characters) and expression (numbers, C, + - * / ( ), Rate('name') or RateBlend('name') of a rate variable, earlier results); the final row's result is Post; a new row goes before Post by default, or at order (rows from there move up by one, each shown in the form); optional round (0-6) and rounding (Nearest, Down, Up). With edit (row id or result name): its expression, round, rounding, description or order (a free position) change; the result name does not; every row is checked again in the new order. part statement_field: a new line on tenant statements: value (a result), title, description, optional order (default: after the last line); with edit (id or title): title, description, value or order. Only that one line is sent: Rent Manager renumbers the other lines itself when the position is taken, and the read-back checks their order. A title may not equal a rate variable's name. part comment: the type's comment (e.g. where the rates are published; replaces it, up to 1000 characters). undo_last_write puts back a comment or a single edited row. Rates take up to 5 decimals. Nothing is deleted; once the type has posted readings only part rate (new rows) and comment are allowed. The user is shown the type's current setup and every row written in a form and must confirm; nothing is written without that.",
  inputSchema: { type: "object", properties: { id: { type: "integer", description: "MeterTypeID (an MU-Plus type)" }, part: { type: "string", enum: Object.keys(PARTS) },
    utility_type: { type: "string", description: "uom: utility type name or id (e.g. Electric)" }, uom: { type: "string", description: "uom: unit of measure name or id (e.g. Kilo-Watt Hour (kWh))" },
    variable: { type: "string", description: "rate_variable: the new name; rate: the variable's name or id" }, date: { type: "string", description: "rate_variable, rate: the start date, YYYY-MM-DD" },
    rate: { type: ["number", "string"], description: "rate_variable, rate: the standard value, up to 5 decimals" }, low_income_rate: { type: ["number", "string"], description: "optional: the low income value" },
    edit: { type: ["string", "integer"], description: "calculation (row id or result name), statement_field (id or title), rate (rate id or its date): change that existing row instead of adding one" },
    result: { type: "string", description: "calculation: the result name (the last row: Post)" }, expression: { type: "string", description: "calculation: e.g. C * RateBlend('energy')" },
    order: { type: "integer", description: "calculation, statement_field: the row's position (default: the end, before Post); with edit: the position to move to (a calculation: a free one)" }, round: { type: "integer", description: "calculation: decimals to round to, 0-6 (optional)" },
    rounding: { type: "string", enum: ["Nearest", "Down", "Up"] }, comment: { type: "string", description: "comment: the new comment, up to 1000 characters, line breaks allowed; '' clears" }, value: { type: "string", description: "statement_field: the result shown" }, title: { type: "string" }, description: { type: "string", description: "optional, one line, up to 100 characters" } },
    required: ["id", "part"], additionalProperties: false },
  annotations: { title: "Set up an MU-Plus meter type", readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true } };

// ---- an MU-Plus type this server computes exactly (post_utility_readings' preview, the charge comment, submeter_statement)
type MuType = { id: number; name: string; comment: string; rows: Json[]; vars: Var[]; fields: Json[]; uom: number; unit: string };
/** The type's rows, rate variables, statement fields and unit of measure; NotEvaluable for a type whose charge cannot be computed exactly. */
async function muType(r: Reader, id: number): Promise<MuType> {
  const mt = (await r.get(`/MeterTypesPlus/${id}`, { fields: "MeterTypeID,Name,Comments,IsMUPlus,DateRangeOptions,MinimumCharge,IsPerDay,DefaultUoM,BillingUoM" })) as Json | null;
  if (!mt || mt.MeterTypeID !== id || mt.IsMUPlus !== true) throw new NotEvaluable(`meter type ${id} is not an MU-Plus type (a standard type is not previewed)`);
  if (mt.DateRangeOptions !== "DayAfterPreviousReadThroughCurrentRead") throw new NotEvaluable(`meter type ${id}'s date range is ${mt.DateRangeOptions}`);
  if (Number(mt.MinimumCharge ?? 0) !== 0 || mt.IsPerDay !== false) throw new NotEvaluable(`meter type ${id} has a minimum charge or is per day`);
  if (mt.DefaultUoM !== mt.BillingUoM) throw new NotEvaluable(`meter type ${id} reads and bills in different units`);
  const s = await plusSnap(r, id), uoms = ((await r.get("/UtilityUnitOfMeasures", { fields: "UtilityUnitOfMeasureID,Name", pageSize: "1000" }).catch(() => null)) ?? []) as Json[];
  const un = String(uoms.find((x) => x.UtilityUnitOfMeasureID === mt.DefaultUoM)?.Name ?? "").trim();
  return { id, name: String(mt.Name ?? "").trim(), comment: String(mt.Comments ?? "").trim(), rows: s.calcs, fields: s.fields, uom: Number(mt.DefaultUoM),
    unit: /\(([^)]+)\)\s*$/.exec(un)?.[1] ?? (un || "units"),   // "Kilo-Watt Hour (kWh)" -> kWh
    vars: s.vars.map((v) => ({ name: String(v.Name), rates: v.MeterTypePlusRates.map((y: Json) => ({ date: day(y.Date), rate: y.StandardRate })) })) };
}
/** Consumption = current - previous reading, exactly. */
const usageOf = (cur: unknown, prev: unknown): Q => { const c = dec(cur), pv = dec(prev); return q(c.n * pv.d - pv.n * c.d, c.d * pv.d); };

// ---- a utility charge's comment (unproven: whole-row edit of a posted charge). Only a charge a utility posting made, of that tenant, unit and
// listed property and of the utility's charge type, whose comment is empty; sent back whole (every scalar field as read, with fields named so
// defaults come back) with only Comment changed; read back field by field, the tenant's charges and balance unchanged.
const CHARGE_READ = [...CHARGE_EDIT_KEYS, ...SERVER_KEYS].join(",");
async function commentChange(r: Reader, o: { cid: number; tid: number; unit: number; p: number; type: number; amt: number; text: string }): Promise<Change | null> {
  if (!CHARGE_COMMENT.test(o.text)) throw new NotRun(`the comment '${o.text}' is not one line of up to 200 characters after the marker`);
  const read = async () => (await r.get(`/Charges/${o.cid}`, { fields: CHARGE_READ })) as Json | null, x = await read();
  if (!x || x.ChargeID !== o.cid) throw new NotRun(`charge ${o.cid} cannot be read`);
  const why = [x.AccountID !== o.tid && `tenant ${x.AccountID}, not ${o.tid}`, x.UnitID !== o.unit && `unit ${x.UnitID}, not ${o.unit}`, x.PropertyID !== o.p && `property ${x.PropertyID}, not ${o.p}`,
    x.ChargeTypeID !== o.type && `charge type ${x.ChargeTypeID}, not the utility's ${o.type}`, cents(String(x.Amount)) !== o.amt && `amount ${x.Amount}, not ${fromCents(o.amt)}`].filter(Boolean);
  if (why.length) throw new NotRun(`charge ${o.cid} is ${why.join("; ")}`);
  const now = String(x.Comment ?? "");
  if (now === o.text) return null;
  if (now.trim()) throw new NotRun(`charge ${o.cid} already has a comment ('${now}'); it is not replaced`);
  const date = day(x.TransactionDate), body = Object.fromEntries(CHARGE_EDIT_KEYS.filter((k) => x[k] != null).map((k) => [k, k === "Comment" ? o.text : x[k]]));
  const ids = async () => (((await r.get(`/Tenants/${o.tid}/Charges`, { filters: `TransactionDate,ge,${date}`, fields: "ChargeID,TransactionDate", pageSize: "1000" })) ?? []) as Json[]).map((y) => y.ChargeID as number).sort();
  const bal = async () => cents(String(await r.get(`/Tenants/${o.tid}/Balance`)), true), ids0 = JSON.stringify(await ids()), bal0 = await bal();
  return { what: `comment of charge ${o.cid}`, old: now, new: o.text, items: [body], route: `/Tenants/${o.tid}/Charges`,
    check: async () => {
      const y = await read(), bad: string[] = [];
      if (!y) return { ok: false, seen: "(charge not found)" };
      const changed = [...CHARGE_EDIT_KEYS, "CreateDate", "CreateUserID"].filter((k) => k !== "Comment" && JSON.stringify(y[k] ?? null) !== JSON.stringify(x[k] ?? null));
      if (changed.length) bad.push(`ALSO CHANGED: ${changed.join(", ")}`);
      if (JSON.stringify(await ids()) !== ids0) bad.push(`the tenant's charges from ${date} on are not the same as before (a new charge?)`);
      if (await bal() !== bal0) bad.push("the tenant's balance changed");
      const seen = String(y.Comment ?? "");
      return { ok: seen === o.text && !bad.length, seen: seen + (bad.length ? `; ${bad.join("; ")}` : ""), ref: o.cid };
    } };
}

// ---- posting utility readings (money, unproven): ONE call of the workflow endpoint POST /Utilities/PostUtilities (body: PostUtilityModel, read
// live from the API's ModelInformation), never retried. The utility must be in RM_WRITE_UTILITIES and the property in RM_WRITE_PROPERTIES.
// A rollback exists in the API (Postings/RollbackPosting): never called, never offered.
const POST_ARGS = ["kind", "id", "utility", "units", "memo"];   // kind and id (= property) are added by writeCall
const TOTALS = new WeakMap<Change, string>();   // the expected total the person types again
const H_FIELDS = "UtilityMeterReadingHistoryID,UtilityID,PropertyID,UnitID,ChargeID,ChargeAmount,PostingID,AccountID,PostDate";
const postUtilityReadings: Action = {
  unproven: true, money: true, single: true, name: "post_utility_readings", kinds: { property: "Properties" }, parentKey: "PropertyID",
  path: () => "/Utilities/PostUtilities", route: /^\/Utilities\/PostUtilities$/,
  retype: (ch) => TOTALS.get(ch) ?? "(no total)",   // never null: a posting always asks for its total ("(no total)" can never be typed)
  noUndo: () => "This server cannot roll a posting back; that is done in Rent Manager.",
  tool: { title: "Post utility readings (asks the user to confirm and type the total again)",
    description: "Rent Manager WRITE (money): post the entered meter readings of ONE utility (listed in this server's RM_WRITE_UTILITIES) at ONE property (listed in RM_WRITE_PROPERTIES) as charges to the units' current tenants, in one posting dated today. units: the UnitIDs to post (default: every unit of that property with a current reading newer than its previous one for the utility; at most 25). memo: optional text sent with the posting (where Rent Manager shows it is not known; not in the charge's comment). Before anything is sent the server reads every meter, the units' tenants and the meter type, and computes each unit's charge exactly; a unit that is pending, in approval, not a standard reading, vacant, had a lease change in the reading period, or whose meter type cannot be previewed exactly, is refused. The user is shown one line per unit (tenant, previous -> current, consumption, expected charge) and the total, must confirm AND type the total again. Invoices are not created and zero charges are not posted. It is sent once and never retried; afterwards the posting, each tenant's new charge and balance and the meters are read back and any difference from the preview is reported. Then (unproven, RM_WRITE_UNPROVEN) each new charge's comment is set to the one-line summary the form shows (usage, readings, rate total, fixed part, charge); a failure there is a line 'POSTED; comment not set', never a reason to post again. This server cannot roll a posting back; that is done in Rent Manager.",
    inputSchema: { type: "object", properties: { property: { type: "integer", description: "PropertyID" }, utility: { type: "integer", description: "UtilityID (query Utilities)" },
      units: { type: "array", items: { type: "integer" }, minItems: 1, maxItems: 25, description: "optional: the UnitIDs to post (default: every unit with a new reading)" },
      memo: { type: "string", description: "optional, one line, up to 60 characters: sent with the posting (where Rent Manager shows it is not known; not in the charge's comment)" } }, required: ["property", "utility"], additionalProperties: false },
    annotations: { title: "Post utility readings", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } },
  async plan(r, t, a) {
    const extra = Object.keys(a).filter((k) => !POST_ARGS.includes(k));
    if (extra.length) throw new NotRun(`post_utility_readings takes only property, utility, units and memo (not ${extra.join(", ")}); the user confirms and types the total in a form.`);
    const uid = Number(a.utility), listed = String(r.setting("RM_WRITE_UTILITIES") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
    if (!Number.isInteger(uid) || uid < 1) throw new NotRun("utility is a UtilityID (a whole number).");
    if (!listed.length) throw new NotRun("set RM_WRITE_UTILITIES in .env to the utility ids this test may post (empty: every posting is refused).");
    if (!listed.includes(String(uid))) throw new NotRun(`utility ${uid} is not in RM_WRITE_UTILITIES (${listed.join(", ")}); this test may post only those.`);
    const want = a.units;
    if (want !== undefined && !(Array.isArray(want) && want.length >= 1 && want.length <= 25 && want.every((x) => Number.isInteger(x) && x > 0) && new Set(want).size === want.length))
      throw new NotRun("units is a list of 1 to 25 different UnitIDs.");
    const memo = a.memo === undefined ? "" : String(a.memo).trim();
    if (memo.length > 60 || /[\x00-\x1f\x7f]/.test(memo)) throw new NotRun(`memo is not accepted: one line, up to 60 characters (it has ${memo.length}).`);
    const today = localTime(r.now()).slice(0, 10), p = t.propertyId;
    const ut = (await r.get(`/Utilities/${uid}`, { fields: "UtilityID,Name,ChargeTypeID,ReadingSourceUtilityID,UtilityProperties", embeds: "UtilityProperties" })) as Json | null;
    if (!ut || ut.UtilityID !== uid) throw new NotRun(`No utility ${uid} (or this login cannot see it).`);
    const un = String(ut.Name ?? "").trim();
    if (!(Array.isArray(ut.UtilityProperties) ? ut.UtilityProperties : []).some((x: Json) => x?.PropertyID === p)) throw new NotRun(`utility '${un}' (${uid}) is not linked to property ${p}.`);
    // the help: a utility read through a source utility is posted only with that one ("Sewer can be posted only by posting Water")
    if (Number(ut.ReadingSourceUtilityID) > 0) throw new NotRun(`utility '${un}' takes its readings from utility ${ut.ReadingSourceUtilityID} and is posted only with it; not supported here.`);
    const dep = (((await r.get("/Utilities", { fields: "UtilityID,ReadingSourceUtilityID", pageSize: "1000" })) ?? []) as Json[]).filter((x) => x.ReadingSourceUtilityID === uid);
    if (dep.length) throw new NotRun(`utility ${dep.map((x) => x.UtilityID).join(", ")} takes its readings from '${un}' and would be posted with it; not supported here.`);
    // every meter of this utility at the property (also the ones not posted: a posting that reaches them is seen after)
    const meters = async () => (((await r.get("/UtilityMeterReadings", { filters: `PropertyID,eq,${p}`, fields: METER_READ, pageSize: "1000" })) ?? []) as Json[]).filter((x) => x.PropertyID === p && x.UtilityID === uid);
    const m0 = await meters();
    if (m0.length >= 1000) throw new NotRun(`property ${p} has too many meters to check; nothing was proposed.`);
    const fresh = (x: Json) => x.CurrentReading != null && !!x.CurrentReadingDate && day(x.CurrentReadingDate) > day(x.PreviousReadingDate);
    const scope: number[] = want ?? [...new Set(m0.filter(fresh).map((x) => x.UnitID as number))].sort((x, y) => x - y);
    if (!scope.length) throw new NotRun(`nothing to post: no meter of utility '${un}' on property ${p} has a current reading newer than its previous one (enter readings with set_meter_reading first).`);
    if (scope.length > 25) throw new NotRun(`${scope.length} units have readings to post; at most 25 in one posting: give units.`);
    const rows = scope.map((u) => {
      const x = m0.filter((y) => y.UnitID === u);
      if (!x.length) throw new NotRun(`unit ${u} has no meter for utility '${un}' on property ${p}.`);
      if (x.length > 1) throw new NotRun(`unit ${u} has ${x.length} meters for utility '${un}'; posting it is not supported here (a meter swap?). Post it in the program.`);
      if (!fresh(x[0])) throw new NotRun(`unit ${u}'s meter ${x[0].UtilityMeterReadingID} has no current reading newer than its previous one (${readingOf(x[0].PreviousReading, x[0].PreviousReadingDate)}).`);
      const why = meterWhy(x[0]);
      if (why) throw new NotRun(`unit ${u}'s meter ${x[0].UtilityMeterReadingID} is ${why}; only plain readings are posted here. Post it in the program.`);
      return x[0];
    });
    const left = [...new Set(m0.filter((x) => fresh(x) && !scope.includes(x.UnitID)).map((x) => x.UnitID))];
    // who is charged: the one current lease of the unit, in place for the whole reading period (otherwise who Rent Manager charges is not known)
    const leases = (((await r.get("/Leases", { filters: `UnitID,in,(${scope.join(",")})`, fields: "LeaseID,TenantID,UnitID,PropertyID,MoveInDate,MoveOutDate", pageSize: "1000" })) ?? []) as Json[]).filter((l) => scope.includes(l.UnitID));
    const after = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 864e5).toISOString().slice(0, 10);
    const units = rows.map((x) => {
      const u = x.UnitID as number, pd = day(x.PreviousReadingDate), cd = day(x.CurrentReadingDate), mine = leases.filter((l) => l.UnitID === u);
      const cur = mine.filter((l) => day(l.MoveInDate) <= today && (!l.MoveOutDate || day(l.MoveOutDate) >= today));
      if (!cur.length) throw new NotRun(`unit ${u} has no current tenant; what Rent Manager does with a vacant unit's reading is not known, so it is not posted here. Leave it out with units.`);
      if (cur.length > 1) throw new NotRun(`unit ${u} has ${cur.length} current leases (tenants ${cur.map((l) => l.TenantID).join(", ")}); who is charged is not known. Post it in the program.`);
      if (day(cur[0].MoveInDate) > after(pd) || mine.some((l) => l !== cur[0] && (!l.MoveOutDate || day(l.MoveOutDate) > pd)))
        throw new NotRun(`unit ${u}: a lease began or ended during the reading period (${after(pd)} to ${cd}); which tenant Rent Manager charges then is not known. Post it in the program.`);
      return { u, x, pd, cd, tid: cur[0].TenantID as number };
    });
    const twice = units.find((y, i) => units.findIndex((z) => z.tid === y.tid) !== i);
    if (twice) throw new NotRun(`tenant ${twice.tid} is the current tenant of more than one unit in this posting; that is not supported here (give units to post them one at a time).`);
    const names = new Map((((await r.get("/Tenants", { filters: `TenantID,in,(${units.map((y) => y.tid).join(",")})`, fields: "TenantID,Name", pageSize: "1000" })) ?? []) as Json[]).map((y) => [y.TenantID, String(y.Name ?? "").trim()]));
    // each unit's charge, computed exactly from its meter type; a type that cannot be computed exactly is refused, never guessed
    const types = new Map<number, Promise<MuType>>();
    const typeOf = (id: number) => { if (!types.has(id)) types.set(id, muType(r, id)); return types.get(id)!; };
    const plan = await Promise.all(units.map(async (y) => {
      try {
        if (y.x.UseDefaultMeterType !== false) throw new NotEvaluable("the meter uses the property's default meter type, which cannot be read through the API");
        if (y.x.IsLowIncome !== false) throw new NotEvaluable("the meter is low income (or that cannot be read)");
        const mt = await typeOf(Number(y.x.MeterTypeID));
        if (Number(y.x.ReadingUoM) > 0 && Number(y.x.ReadingUoM) !== mt.uom) throw new NotEvaluable("the meter reads in another unit than its type");
        const C = usageOf(y.x.CurrentReading, y.x.PreviousReading);
        return { ...y, amt: evaluate(mt.rows, mt.vars, C, y.pd, y.cd), use: r4(q4(y.x.CurrentReading) - q4(y.x.PreviousReading)),
          sum: summary(mt.rows, mt.vars, C, y.pd, y.cd, { from: readingOf(y.x.PreviousReading, y.pd), to: readingOf(y.x.CurrentReading, y.cd), uom: mt.unit }) };
      } catch (e) {
        if (e instanceof NotEvaluable) throw new NotRun(`unit ${y.u}: Rent Manager computes the amount, and this server cannot preview it exactly (${e.message}), so it does not post it. Post it in the program.`);
        throw e;
      }
    }));
    const bad = plan.find((y) => y.amt <= 0);
    if (bad) throw new NotRun(`unit ${bad.u}: the expected charge is ${fromCents(bad.amt)}; zero and negative charges are not posted here. Leave it out with units.`);
    const total = plan.reduce((sm, y) => sm + y.amt, 0), max = cents(r.setting("RM_WRITE_MAX_TOTAL") ?? "1000");
    if (max === null) throw new NotRun("RM_WRITE_MAX_TOTAL in .env is not an amount (e.g. 1000).");
    if (total > max) throw new NotRun(`the expected total ${fromCents(total)} is above this test's limit of ${fromCents(max)} for one posting (RM_WRITE_MAX_TOTAL). Nothing was proposed.`);
    // the posting is recognised by the readings it posts (not the memo): the same readings are never proposed again once sent
    const m = hash(["PostUtilities", p, uid, plan.map((y) => [y.x.UtilityMeterReadingID, q4(y.x.CurrentReading), y.cd])], 12);
    const body = { PropertyIDs: [p], UtilityIDs: [uid], UnitIDs: scope, PostDate: `${today}T00:00:00`, UseCurrentReadingDate: false, PostZeroCharge: false, CreateInvoice: false, PostMoveOutReadingsOnly: false,
      Memo: `${memo ? memo + " " : ""}[MCP test ${m}]` };
    // the snapshot the read-back compares with: history of this utility (every property), each tenant's charges dated today and balance
    const hist = async () => { const x = (((await r.get("/UtilityMeterReadingHistory", { filters: `UtilityID,eq,${uid}`, fields: H_FIELDS, pageSize: "1000" })) ?? []) as Json[]).filter((y) => y.UtilityID === uid);
      if (x.length >= 1000) throw new NotRun(`utility ${uid} has too many posted readings to check; nothing was written.`); return x; };
    const other = async () => ((await r.get("/UtilityReadingsHistories", { filters: `UtilityID,eq,${uid}`, fields: "UtilityReadingsHistoryID,UtilityID,AccountID,ChargeID,ChargeAmount,PostingID", pageSize: "1000" }).catch(() => null)) ?? null) as Json[] | null;
    const todays = async (tid: number) => (((await r.get(`/Tenants/${tid}/Charges`, { filters: `TransactionDate,ge,${today}`, fields: "ChargeID,Amount,TransactionDate,UnitID,ChargeTypeID,Comment", pageSize: "1000" })) ?? []) as Json[]).filter((y) => day(y.TransactionDate) === today);
    const balance = async (tid: number) => cents(String(await r.get(`/Tenants/${tid}/Balance`)), true);
    const h0 = new Set((await hist()).map((y) => y.UtilityMeterReadingHistoryID)), o0 = await other();
    const before = new Map(await Promise.all(plan.map(async (y) => [y.tid, { ids: new Set((await todays(y.tid)).map((z) => z.ChargeID)), bal: await balance(y.tid) }] as const)));
    if ([...before.values()].some((b) => b.bal === null)) throw new NotRun("a tenant's balance cannot be read, so the posting could not be checked after; nothing was proposed.");
    // the comment each new charge gets after the posting (the posting's marker first, as post_charge does); unproven, so only with RM_WRITE_UNPROVEN
    const notes = r.setting("RM_WRITE_UNPROVEN") === "1", comment = (y: (typeof plan)[0]) => `[MCP test ${m}] ${y.sum}`, made = new Map<number, number>();   // unit -> ChargeID read back
    const line = (y: (typeof plan)[0]) => `unit ${y.u} ${JSON.stringify(names.get(y.tid) ?? "")} (tenant ${y.tid}): ${readingOf(y.x.PreviousReading, y.pd)} -> ${readingOf(y.x.CurrentReading, y.cd)}, consumption ${y.use}, expected charge ${fromCents(y.amt)}`;
    const ch: Change = { what: `posting of utility '${un}' (${uid})`, old: null, marker: m, route: "/Utilities/PostUtilities", items: [body],
      new: [`${plan.length} charge${plan.length === 1 ? "" : "s"} dated ${today}, expected total ${fromCents(total)}:`, ...plan.map(line)].join("\n"),
      note: [`Posted with: post date today (${today}), invoices NOT created, zero charges NOT posted, the reading date NOT used as the post date, not move-out readings only.`,
        `Memo sent with the posting: '${body.Memo}' (where Rent Manager shows it is not known; not in the charge's comment).`,
        ...(notes ? [`After the posting reads back as posted, each new charge's comment is set (a second write per charge, unproven; a failure there leaves the posting as it is):`, ...plan.map((y) => `  unit ${y.u}: ${comment(y)}`)]
          : ["Charge comments are not set (that edit is unproven: RM_WRITE_UNPROVEN)."]),
        ...(left.length ? [`Units with a new reading that are left out: ${left.join(", ")} (they are not posted; the read-back reports any other unit posted).`] : []),
        "This server cannot roll a posting back; that is done in Rent Manager."].join("\n"),
      check: async (_r, status, text) => {
        let pid: number | undefined, um = "";
        try { const j = JSON.parse(text ?? ""), x = Array.isArray(j) ? j[0] : j; if (Number.isInteger(x?.PostingID) && x.PostingID > 0) pid = x.PostingID; um = String(x?.UserMessage ?? ""); } catch { /* no answer, or not JSON */ }
        const h1 = (await hist()).filter((y) => !h0.has(y.UtilityMeterReadingHistoryID)), bad: string[] = [], diff: string[] = [], done: string[] = [];
        pid ??= h1.find((y) => Number(y.PostingID) > 0)?.PostingID;
        if (!h1.length) {
          // no posted reading read: "nothing posted" only when the meters, charges and balances say the same (history may be unreadable for this login)
          const m1 = await meters(), signs: string[] = [];
          for (const y of plan) {
            const mm = m1.find((z) => z.UtilityMeterReadingID === y.x.UtilityMeterReadingID), b = before.get(y.tid)!;
            if (!mm || readingOf(mm.PreviousReading, mm.PreviousReadingDate) !== readingOf(y.x.PreviousReading, y.pd)) signs.push(`meter ${y.x.UtilityMeterReadingID}'s previous reading is now ${mm ? readingOf(mm.PreviousReading, mm.PreviousReadingDate) || "(none)" : "(meter not found)"}`);
            const added = (await todays(y.tid)).filter((z) => !b.ids.has(z.ChargeID));
            if (added.length) signs.push(`tenant ${y.tid} has new charges today (${added.map((z) => `${z.ChargeID}: ${amountText(z.Amount)}`).join(", ")})`);
            if (await balance(y.tid) !== b.bal) signs.push(`tenant ${y.tid}'s balance changed`);
          }
          if (!signs.length && pid === undefined) return { ok: false, seen: "nothing posted (no posted reading, meter, charge or balance changed)", nothing: true };
          return { ok: false, seen: `no posted reading could be read, but ${pid !== undefined ? `Rent Manager answered posting ${pid}` : "something changed"}${signs.length ? `: ${signs.join("; ")}` : ""}`, ref: pid,
            say: `POSTED (probably), BUT the posted readings could not be read: ${pid !== undefined ? `posting ${pid}; ` : ""}${signs.join("; ") || "nothing else changed that this server reads"}. Do NOT post again; check it in Rent Manager.` };
        }
        const outside = h1.filter((y) => y.PropertyID !== p || !scope.includes(y.UnitID));
        if (outside.length) bad.push(`ALSO POSTED: ${outside.map((y) => `unit ${y.UnitID} (property ${y.PropertyID})`).join(", ")}`);
        if (h1.some((y) => y.PostingID !== pid)) bad.push(`posted readings of other postings: ${[...new Set(h1.map((y) => y.PostingID))].join(", ")}`);
        const m1 = await meters();
        for (const y of plan) {
          const hs = h1.filter((z) => z.UnitID === y.u && z.PropertyID === p);
          if (hs.length !== 1) { bad.push(`unit ${y.u}: ${hs.length} new posted readings`); if (!hs.length) continue; }
          const h = hs[0], got = cents(String(h.ChargeAmount), true), tid = Number(h.AccountID) > 0 ? h.AccountID : y.tid;
          if (!(Number(h.ChargeID) > 0)) bad.push(`unit ${y.u}: the posted reading names no charge`);
          if (tid !== y.tid) bad.push(`unit ${y.u}: account ${tid} was charged, not tenant ${y.tid} as previewed`);
          if (got !== y.amt) diff.push(`unit ${y.u}: preview ${fromCents(y.amt)}, charged ${got === null ? String(h.ChargeAmount) : fromCents(got)}`);
          const b = before.get(tid), now = await todays(tid), added = now.filter((z) => !b?.ids.has(z.ChargeID));
          if (added.length !== 1 || added[0].ChargeID !== h.ChargeID) bad.push(`tenant ${tid}: new charges today ${added.map((z) => z.ChargeID).join(", ") || "none"}, the posted reading names charge ${h.ChargeID}`);
          const bal = await balance(tid);
          if (b && b.bal !== null && got !== null && bal !== b.bal + got) bad.push(`tenant ${tid}: the balance moved by ${bal === null ? "(unreadable)" : fromCents(bal - b.bal)}, not ${fromCents(got)}`);
          const mm = m1.find((z) => z.UtilityMeterReadingID === y.x.UtilityMeterReadingID);
          if (!mm || readingOf(mm.PreviousReading, mm.PreviousReadingDate) !== readingOf(y.x.CurrentReading, y.cd)) bad.push(`meter ${y.x.UtilityMeterReadingID}: previous reading now ${mm ? readingOf(mm.PreviousReading, mm.PreviousReadingDate) || "(none)" : "(meter not found)"}, not ${readingOf(y.x.CurrentReading, y.cd)}`);
          done.push(`unit ${y.u} tenant ${tid}: charge ${h.ChargeID} ${got === null ? String(h.ChargeAmount) : fromCents(got)}`);
          made.set(y.u, Number(h.ChargeID));
        }
        const o1 = await other(), on = o0 && o1 ? o1.filter((z) => !o0.some((w) => w.UtilityReadingsHistoryID === z.UtilityReadingsHistoryID)).length : null;
        const sum = h1.reduce((sm, y) => sm + (cents(String(y.ChargeAmount), true) ?? NaN), 0), ok = !bad.length && !diff.length;
        const seen = `posting ${pid ?? "(id unknown)"}: ${h1.length} posted reading${h1.length === 1 ? "" : "s"}, charged ${Number.isNaN(sum) ? "(unreadable)" : fromCents(sum)}`;
        // live: an error answer (HTTP 500 "Required privilege: Posting Rollback.") although the posting was made in full: the read-back decides
        const err = ok && status !== undefined && (status < 200 || status >= 300) ? `POSTED, although Rent Manager answered HTTP ${status} (an error): "${um || (text ?? "").slice(0, 300)}".\n` : "";
        const more = `${err}${done.join("\n")}\n/UtilityReadingsHistories: ${on === null ? "could not be read" : `${on} new rows`} (a second record of the posting; what it holds is not proven).`;
        if (!ok) made.clear();
        return { ok, seen, ref: pid, more, ...(err ? { made: true as const } : {}), ...(ok ? {} : { say: `POSTED${diff.length ? `, BUT the amount differs from the preview: ${diff.join("; ")}` : ""}${bad.length ? `${diff.length ? "; and" : ", BUT NOT AS EXPECTED:"} ${bad.join("; ")}` : ""}. ${seen}.\n${more}\nDo NOT post again; check it in Rent Manager (a rollback is done there by a person).` }) };
      } };
    if (notes) ch.after = async () => Promise.all(plan.map((y) => made.has(y.u) ? commentChange(r, { cid: made.get(y.u)!, tid: y.tid, unit: y.u, p, type: Number(ut.ChargeTypeID), amt: y.amt, text: comment(y) })
      .catch((e) => (e instanceof NotRun ? `charge ${made.get(y.u)}: ${e.message}` : Promise.reject(e))) : `unit ${y.u}: no charge read back`));
    TOTALS.set(ch, fromCents(total));
    return { changes: [ch] };
  },
};

// ---- posted readings computed again (comment_utility_charges, submeter_statement)
const H_READ = "UtilityMeterReadingHistoryID,UtilityID,MeterNumber,PropertyID,UnitID,MeterTypeID,IsLowIncome,CurrentReading,CurrentReadingDate,PreviousReading,PreviousReadingDate,ChargeAmount,PostDate,AccountID,ChargeID,PostingID";
/** One posted reading (a history row; fields named, or a 0 reading is left out) computed from its meter type as set up today (rates are dated,
 *  so a type changed since shows as a difference from the posted charge): every row's value, the straight-line split, Post, the comment line. */
async function postedCalc(type: (id: number) => Promise<MuType>, h: Json) {
  if (h.IsLowIncome !== false) throw new NotEvaluable("the reading is low income (or that cannot be read)");
  const mt = await type(Number(h.MeterTypeID)), pd = day(h.PreviousReadingDate), cd = day(h.CurrentReadingDate), C = usageOf(h.CurrentReading, h.PreviousReading);
  return { mt, pd, cd, C, post: evaluate(mt.rows, mt.vars, C, pd, cd), vals: evaluateRows(mt.rows, mt.vars, C, pd, cd), lines: straight(mt.rows, mt.vars, C, pd, cd),
    text: summary(mt.rows, mt.vars, C, pd, cd, { from: readingOf(h.PreviousReading, pd), to: readingOf(h.CurrentReading, cd), uom: mt.unit }) };
}
const typeCache = (r: Reader) => { const m = new Map<number, Promise<MuType>>(); return (id: number) => { if (!m.has(id)) m.set(id, muType(r, id)); return m.get(id)!; }; };
const listedUtility = (r: Reader, x: unknown) => {
  const uid = Number(x), listed = String(r.setting("RM_WRITE_UTILITIES") ?? "").split(",").map((y) => y.trim()).filter(Boolean);
  if (!Number.isInteger(uid) || uid < 1) throw new NotRun("utility is a UtilityID (a whole number).");
  if (!listed.includes(String(uid))) throw new NotRun(`utility ${uid} is not in RM_WRITE_UTILITIES (${listed.join(", ") || "empty"}); only those are written here.`);
  return uid;
};

// comment_utility_charges: the same comment post_utility_readings sets, for a posting made before (or whose comments were not set). Unproven.
const commentUtilityCharges: Action = {
  unproven: true, money: true, steps: true, name: "comment_utility_charges", kinds: { property: "Properties" }, parentKey: "PropertyID",
  path: () => "/Tenants/0/Charges", route: /^\/Tenants\/\d+\/Charges$/,
  noUndo: () => "This server does not undo a charge comment; change it in Rent Manager if needed.",
  tool: { title: "Set the comments of a utility posting's charges (asks the user to confirm)",
    description: "Rent Manager WRITE (money record, unproven): set the comment of each charge ONE utility posting made at ONE property (utility in RM_WRITE_UTILITIES, property in RM_WRITE_PROPERTIES) to one line: usage with the readings, the per-unit rate total, the fixed part and the charge, e.g. '400 kWh (100 on 2026-01-01 to 500 on 2026-02-01) x 0.2/kWh + 5.00 fixed = 85.00', after this server's marker. Only charges of the utility's charge type whose comment is empty; the charge is sent back whole with only the comment changed and read back (amount, date, type, unit, the tenant's other charges and balance must be unchanged). post_utility_readings does this itself after a posting; use this for an earlier posting (posting = its PostingID, see submeter_statement or the posting reply). The user confirms in a form.",
    inputSchema: { type: "object", properties: { property: { type: "integer", description: "PropertyID" }, utility: { type: "integer", description: "UtilityID" }, posting: { type: "integer", description: "PostingID" } },
      required: ["property", "utility", "posting"], additionalProperties: false },
    annotations: { title: "Set utility charge comments", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true } },
  async plan(r, t, a) {
    const extra = Object.keys(a).filter((k) => !["kind", "id", "utility", "posting"].includes(k));
    if (extra.length) throw new NotRun(`comment_utility_charges takes only property, utility and posting (not ${extra.join(", ")}); the user confirms in a form.`);
    const uid = listedUtility(r, a.utility), pid = Number(a.posting), p = t.propertyId;
    if (!Number.isInteger(pid) || pid < 1) throw new NotRun("posting is a PostingID (a whole number).");
    const ut = (await r.get(`/Utilities/${uid}`, { fields: "UtilityID,Name,ChargeTypeID" })) as Json | null;
    if (!ut || ut.UtilityID !== uid || !(Number(ut.ChargeTypeID) > 0)) throw new NotRun(`utility ${uid} or its charge type cannot be read.`);
    const hs = ((((await r.get("/UtilityMeterReadingHistory", { filters: `PostingID,eq,${pid}`, fields: H_READ, pageSize: "1000" })) ?? []) as Json[])
      .filter((h) => h.PostingID === pid && h.PropertyID === p && h.UtilityID === uid)).sort((x, y) => x.UnitID - y.UnitID);
    if (!hs.length) throw new NotRun(`posting ${pid} has no posted reading of utility ${uid} on property ${p}.`);
    if (hs.length > 25) throw new NotRun(`posting ${pid} has ${hs.length} charges here; at most 25 in one call.`);
    const type = typeCache(r), mk = hash(["UtilityComment", pid], 12), changes: Change[] = [];
    for (const h of hs) {
      const c = await postedCalc(type, h).catch((e) => { throw e instanceof NotEvaluable ? new NotRun(`unit ${h.UnitID}: its charge cannot be computed again exactly (${e.message}), so no comment is written`) : e; });
      if (cents(String(h.ChargeAmount), true) !== c.post) throw new NotRun(`unit ${h.UnitID}: the posted charge ${h.ChargeAmount} is not the ${fromCents(c.post)} computed from the meter type now (changed since?), so the comment would be wrong; nothing is written.`);
      const ch = await commentChange(r, { cid: Number(h.ChargeID), tid: Number(h.AccountID), unit: h.UnitID, p, type: Number(ut.ChargeTypeID), amt: c.post, text: `[MCP test ${mk}] ${c.text}` });
      if (ch) changes.push(ch);
    }
    return changes.length ? { changes } : { done: `every charge of posting ${pid} on property ${p} already has its comment.`, changes: [] };
  },
};

// ---- submeter_statement (read-only): one tenant's statement for one month, with the detail of each posted utility reading in it
const STATEMENT_TOOL = { name: "submeter_statement", title: "Submeter tenant statement (PDF)",
  description: "Rent Manager: a tenant statement PDF per tenant for one month (read-only; nothing is sent to anyone): property, unit, tenant, account number; an account summary (previous balance, new charges, payments and credits, balance due, from the tenant's transactions, checked against Rent Manager's balance); the month's transactions; and for each posted reading of the utility that month the meter, previous and current reading, usage, and the itemised lines of the meter type's statement setup grouped by category with rate, quantity, amount and subtotals, the total checked against the posted charge; the meter type's comment (rate sources) and the rates in effect. One PDF per tenant. Tenants: those with a posted reading of the utility at the property that month (units narrows it). month: YYYY-MM (default: the month of the latest posting).",
  inputSchema: { type: "object", properties: { property: { type: "integer", description: "PropertyID" }, utility: { type: "integer", description: "UtilityID" },
    units: { type: "array", items: { type: "integer" }, minItems: 1, maxItems: 25, description: "optional: only these UnitIDs" }, month: { type: "string", description: "optional YYYY-MM (default: the latest posting's month)" } },
    required: ["property", "utility"], additionalProperties: false },
  annotations: { title: "Submeter tenant statement", readOnlyHint: true, idempotentHint: true, openWorldHint: true } };
const usd = (c: number) => `${c < 0 ? "-" : ""}$${(Math.abs(c) / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const nextDay = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 864e5).toISOString().slice(0, 10);

async function tSubmeterStatement(ctx: Ctx, a: Json): Promise<string> {
  const extra = Object.keys(a).filter((k) => !["property", "utility", "units", "month"].includes(k));
  if (extra.length) throw new NotRun(`submeter_statement takes only property, utility, units and month (not ${extra.join(", ")}).`);
  const r = reader(ctx), p = Number(a.property), uid = Number(a.utility), want = a.units;
  if (!Number.isInteger(p) || p < 1 || !Number.isInteger(uid) || uid < 1) throw new NotRun("property (a PropertyID) and utility (a UtilityID) are whole numbers.");
  if (want !== undefined && !(Array.isArray(want) && want.length >= 1 && want.length <= 25 && want.every((x) => Number.isInteger(x) && x > 0))) throw new NotRun("units is a list of 1 to 25 UnitIDs.");
  if (a.month !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(String(a.month))) throw new NotRun("month is YYYY-MM, e.g. 2026-12.");
  const [prop, ut] = await Promise.all([r.get(`/Properties/${p}`, { fields: "PropertyID,Name" }), r.get(`/Utilities/${uid}`, { fields: "UtilityID,Name" })]) as (Json | null)[];
  if (!prop) throw new NotRun(`No property ${p} (or this login cannot see it).`);
  if (!ut) throw new NotRun(`No utility ${uid} (or this login cannot see it).`);
  const all = ((((await r.get("/UtilityMeterReadingHistory", { filters: `PropertyID,eq,${p};UtilityID,eq,${uid}`, fields: H_READ, pageSize: "1000" })) ?? []) as Json[]).filter((h) => h.PropertyID === p && h.UtilityID === uid));
  if (all.length >= 1000) throw new NotRun(`property ${p} has too many posted readings of utility ${uid} to read at once.`);
  if (!all.length) throw new NotRun(`no posted reading of utility '${String(ut.Name ?? "").trim()}' (${uid}) on property ${p} (post readings first).`);
  const month = a.month ?? all.map((h) => day(h.PostDate)).sort().at(-1)!.slice(0, 7), start = `${month}-01`;
  const end = new Date(Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0)).toISOString().slice(0, 10);
  const hs = all.filter((h) => day(h.PostDate).slice(0, 7) === month && (!want || want.includes(h.UnitID))).sort((x, y) => x.UnitID - y.UnitID || day(x.PostDate).localeCompare(day(y.PostDate)));
  if (!hs.length) throw new NotRun(`no posted reading of utility ${uid} on property ${p} in ${month}${want ? " for those units" : ""}.`);
  const tids = [...new Set(hs.map((h) => h.AccountID as number))], uids = [...new Set(hs.map((h) => h.UnitID as number))], type = typeCache(r);
  const unitName = new Map((((await r.get("/Units", { filters: `UnitID,in,(${uids.join(",")})`, fields: "UnitID,Name", pageSize: "1000" })) ?? []) as Json[]).map((u) => [u.UnitID, String(u.Name ?? "").trim()]));
  const today = localTime(r.now()).slice(0, 10), un = String(ut.Name ?? "").trim(), out: string[] = [], files: string[] = [];
  for (const tid of tids) {
    const tn = (await r.get(`/Tenants/${tid}`, { fields: "TenantID,Name,TenantDisplayID" })) as Json | null, mine = hs.filter((h) => h.AccountID === tid), checks: string[] = [];
    const tx = ((await r.get(`/Tenants/${tid}/Transactions`, { fields: "ID,TransactionDate,TransactionType,Description,Amount", pageSize: "1000" })) ?? []) as Json[];
    const amt = (x: Json) => cents(String(x.Amount), true), bal = cents(String(await r.get(`/Tenants/${tid}/Balance`)), true);
    const sum = (l: Json[]) => l.reduce((s0, x) => s0 + (amt(x) ?? NaN), 0), d = (x: Json) => day(x.TransactionDate);
    const inP = tx.filter((x) => d(x) >= start && d(x) <= end).sort((x, y) => d(x).localeCompare(d(y)));
    const prev = sum(tx.filter((x) => d(x) < start)), chg = sum(inP.filter((x) => x.TransactionType === "Charge")), pay = sum(inP.filter((x) => x.TransactionType !== "Charge")), due = prev + chg + pay;
    // the transactions read must add up to Rent Manager's own balance (all of them, also after the period), or the statement says so
    const warn: string[] = [], later = tx.filter((x) => d(x) > end), tie = tx.length < 1000 && bal !== null && sum(tx) === bal;
    if (!tie) warn.push(`These figures could not be checked against Rent Manager's balance${bal === null ? " (unreadable)" : ` (${usd(bal)})`}${tx.length >= 1000 ? ": the tenant has too many transactions to read" : ""}. Check the balance in Rent Manager before sending.`);
    checks.push(tie ? `transactions add up to Rent Manager's balance ${usd(bal!)}` : "transactions DO NOT add up to Rent Manager's balance");
    if (tie && later.length) warn.push(`Balance in Rent Manager today, with ${later.length} later transaction${later.length === 1 ? "" : "s"}: ${usd(bal!)}.`);
    const details: Detail[] = [], types = new Map<number, MuType>();
    for (const h of mine) {
      const posted = cents(String(h.ChargeAmount), true);
      let c: Awaited<ReturnType<typeof postedCalc>>;
      try { c = await postedCalc(type, h); }
      catch (e) { if (!(e instanceof NotEvaluable)) throw e; checks.push(`unit ${h.UnitID} charge ${h.ChargeID}: not itemised (${e.message})`);
        details.push({ heading: `${un}, posted ${day(h.PostDate)}`, info: [["Meter", String(h.MeterNumber ?? "").trim()]], readings: [], groups: [], total: ["Utility charge", posted === null ? String(h.ChargeAmount) : usd(posted)], warn: [`Not itemised: ${e.message}.`] }); continue; }
      types.set(c.mt.id, c.mt);
      const val = new Map(c.vals.map((v) => [v.name.toLowerCase(), v.value])), names = c.mt.rows.map((x) => String(x.VariableName));
      const cc = (v: Q) => Number((v.n * 100n) / v.d);   // a row's value in cents (rows on the statement round to cents in practice; a fraction is cut, and the sum check below shows it)
      const groups: Detail["groups"] = [], covered = new Set<string>(), notShown: string[] = [];
      for (const f of c.mt.fields) {
        const hits = names.filter((n) => new RegExp(`(^|[^A-Za-z0-9_])${n}([^A-Za-z0-9_]|$)`, "i").test(String(f.Value ?? "")));
        const label = String(f.Title ?? "").trim() || String(f.Description ?? "").trim() || String(f.Value ?? "").trim();
        // only leaf results: a line showing Post or a subtotal would count its rows twice
        if (hits.length !== 1 || hits[0].toLowerCase() === "post" || names.some((n) => n !== hits[0] && new RegExp(`(^|[^A-Za-z0-9_])${n}([^A-Za-z0-9_]|$)`, "i").test(String(c.mt.rows.find((x) => x.VariableName === hits[0])?.Calculation ?? "")))) { notShown.push(`'${label}'`); continue; }
        const key = hits[0].toLowerCase(), v = val.get(key)!, ln = c.lines?.get(key), i = label.indexOf(" - "), g = i > 0 ? label.slice(0, i).trim() : "", name = i > 0 ? label.slice(i + 3).trim() : label;
        covered.add(key);
        const perUnit = ln && ln.rate.n !== 0n && ln.fixed.n === 0n, rate = perUnit ? exact(ln!.rate, 2, 6).replace("about ", "~") : "";
        let grp = groups.find((x) => x.name === g); if (!grp) groups.push(grp = { name: g, lines: [], subtotal: null });
        grp.lines.push({ label: name, rate, qty: perUnit ? `${exact(c.C)} ${c.mt.unit}` : "", amount: usd(cc(v)) });
      }
      const shownSum = groups.reduce((s0, g) => s0 + g.lines.reduce((s1, l) => s1 + (cents(l.amount.replace(/[$,]/g, ""), true) ?? 0), 0), 0);
      for (const g of groups) if (g.name) g.subtotal = usd(g.lines.reduce((s1, l) => s1 + (cents(l.amount.replace(/[$,]/g, ""), true) ?? 0), 0));
      const rest = c.post - shownSum, dwarn: string[] = [];
      if (rest) {   // rows in Post that no statement line shows: named when exactly the leaf rows left out add up to it
        const leaf = c.mt.rows.filter((x) => String(x.VariableName).toLowerCase() !== "post" && !names.some((n) => n !== x.VariableName && new RegExp(`(^|[^A-Za-z0-9_])${n}([^A-Za-z0-9_]|$)`, "i").test(String(x.Calculation ?? ""))));
        const left = leaf.filter((x) => !covered.has(String(x.VariableName).toLowerCase())), ls = left.reduce((s0, x) => s0 + cc(val.get(String(x.VariableName).toLowerCase())!), 0);
        const what = ls === rest && left.length ? left.map((x) => String(x.VariableName)).join(", ") : "other";
        groups.push({ name: "Other", lines: [{ label: `Not on the statement setup: ${what}`, rate: "", qty: "", amount: usd(rest) }], subtotal: null });
        checks.push(`unit ${h.UnitID}: statement lines miss ${usd(rest)} (${what}); shown as 'Other'`);
      }
      if (notShown.length) checks.push(`unit ${h.UnitID}: statement lines not shown (their value names no single result, or a total): ${notShown.join(", ")}`);
      if (posted !== c.post) { dwarn.push(`The posted charge ${posted === null ? String(h.ChargeAmount) : usd(posted)} is not the ${usd(c.post)} computed from the meter type as set up now; the lines above are the computed ones.`);
        checks.push(`unit ${h.UnitID} charge ${h.ChargeID}: posted ${String(h.ChargeAmount)}, computed ${fromCents(c.post)}: DIFFERS`); }
      else checks.push(`unit ${h.UnitID} charge ${h.ChargeID}: itemised total equals the posted charge ${usd(c.post)}`);
      const n = Math.round((Date.parse(c.cd) - Date.parse(c.pd)) / 864e5);
      details.push({ heading: `${un}, posted ${day(h.PostDate)}`, info: [["Meter", String(h.MeterNumber ?? "").trim()], ["Unit", unitName.get(h.UnitID) || String(h.UnitID)],
        ["Service period", `${nextDay(c.pd)} to ${c.cd} (${n} day${n === 1 ? "" : "s"})`]],
        readings: [["Previous reading", "Current reading", "Usage", "Charge"], [readingOf(h.PreviousReading, c.pd), readingOf(h.CurrentReading, c.cd), `${exact(c.C)} ${c.mt.unit}`, usd(posted ?? c.post)]],
        groups, total: [`Total ${un.toLowerCase().includes("electric") ? "electric" : "utility"} charge`, usd(posted ?? c.post)], warn: dwarn });
    }
    // the rates in effect during each period read (the latest one on or before its first day, and any that start inside it)
    const notes: string[] = [], comments: string[] = [];
    for (const mt of types.values()) {
      const ps = mine.map((h) => [nextDay(day(h.PreviousReadingDate)), day(h.CurrentReadingDate)]);
      for (const v of mt.vars) {
        const rs = [...v.rates].sort((x, y) => x.date.localeCompare(y.date)).filter((x, i, l) => ps.some(([f, t]) => x.date <= t && (x.date > f || !l.slice(i + 1).some((z) => z.date <= f))));
        if (rs.length) notes.push(`${v.name}: ${rs.map((x) => `${String(x.rate)} from ${x.date}`).join("; ")}`);
      }
      if (mt.comment) comments.push(mt.comment);
    }
    notes.unshift("Rates in effect for the service period (per unit of usage unless the line is a fixed amount); each line is rounded to the cent.");
    const units = [...new Set(mine.map((h) => unitName.get(h.UnitID) || String(h.UnitID)))].join(", ");
    const st = { title: "Statement", right: [`Statement date ${today}`, `Period ${start} to ${end}`, ...(tn?.TenantDisplayID ? [`Account ${tn.TenantDisplayID}`] : [])],
      info: [["Tenant", String(tn?.Name ?? `tenant ${tid}`).trim()], ["Property", String(prop.Name ?? "").trim()], ["Unit", units], ...(tn?.TenantDisplayID ? [["Account", String(tn.TenantDisplayID)]] : [])] as [string, string][],
      summary: [["Previous balance", usd(prev)], ["New charges", usd(chg)], ["Payments and credits", usd(pay)], ["Balance due", usd(due)]] as [string, string][],
      activity: inP.map((x) => ({ date: d(x), text: String(x.Description ?? x.TransactionType ?? "").trim(), amount: amt(x) === null ? String(x.Amount) : usd(amt(x)!) })),
      details, warn, notes, comment: comments.join("\n\n") };
    const fp = saveBytes(ctx, `Statement_${month}_${units}`, statementPdf(st));
    files.push(fp);
    out.push(`unit ${units} tenant ${tid}: balance due ${usd(due)}; ${checks.join("; ")}\n${fileLines(ctx, [fp], false)}`);
  }
  return `Submeter statements, ${un} (${uid}), property ${p}, ${month} (${start} to ${end}): ${files.length} PDF${files.length === 1 ? "" : "s"}, one per tenant (read-only; nothing was sent).\n${out.join("\n")}\n${fileHint(ctx)}`;
}

export const ACTIONS: Action[] = [setCustomField, addNote, setMarketRent, setUnitField, postCharge, creditTenant, setRecurringCharge, setMeterReading, addMeter, postUtilityReadings, commentUtilityCharges];
const UNDO_TOOL = { name: "undo_last_write", title: "Undo the last write (asks the user to confirm)",
  description: "Rent Manager WRITE: put back the value that this server's last custom field or unit field write replaced, only if the record still shows what that write left; after a batch (set_custom_fields, write_batch ...) every row of it in one form, only when the batch was completely written and every row can be undone. kind and id (both) limit it to that record's last write. The user is shown old and new value in a form and must confirm. A meter reading is put back only when it had a value. An undo is not undone again; notes, market rent, charges, credits and added recurring charges are not undone (a recurring charge's amount or end date is).",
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
// ---- write_batch: several writes of (mixed) single-row tools with ONE confirmation, through runWrite's batch path (each row its own action).
// Left out: post_utility_readings (one posting of many readings, its own total and form) and comment_utility_charges (steps of one posting), set_meter_type (company-wide; one call may itself be
// several steps and its form shows the whole setup), undo_last_write (it puts back a logged write; a batch is undone whole by it).
const BATCHABLE = ACTIONS.filter((x) => x !== postUtilityReadings && x !== commentUtilityCharges);
const NOT_BATCHED = "post_utility_readings, comment_utility_charges, set_meter_type and undo_last_write stay single (each has its own form; submeter_statement is a read, not a write)";
/** Whole-property mode: every unit or current tenant of ONE writable property, the same arguments for each. */
const SCOPES: Record<string, { kind: string; path: string; idKey: string; noun: string; status?: string }> = {
  units: { kind: "unit", path: "/Units", idKey: "UnitID", noun: "units" }, current_tenants: { kind: "tenant", path: "/Tenants", idKey: "TenantID", noun: "current tenants", status: "Current" } };
const SCOPE_TOOLS = [setCustomField, addNote], SCOPE_MAX = 100, ONE_PROP = "one property per confirmation";
const WRITE_BATCH_TOOL = { name: "write_batch", title: "Make several changes with one confirmation (asks the user to confirm)",
  description: "Rent Manager WRITE: make 2 to 25 changes with ONE confirmation. items: each {tool, args} names a single-row write tool and exactly the arguments that tool takes; tools may be mixed " +
    `(e.g. 3 notes, 2 custom fields and a market rent). Every item is checked exactly as its tool would check it; if any item cannot run, nothing is proposed. One form shows every row as a table; the user confirms all or none (money items: the user types the TOTAL again; RM_WRITE_MAX_TOTAL applies). Items are written one at a time in order and read back; the first that fails stops the rest, and a reply starting PARTLY WRITTEN says which were written. Not in a batch: ${NOT_BATCHED}. ` +
    `Instead of items: property (ONE PropertyID that is writable), all ('units' or 'current_tenants'), tool (set_custom_field or add_note) and args (field and value, or category and text) write the same to every unit or current tenant of that property; the server lists them itself and shows each in the form (at most ${SCOPE_MAX}); notes already there are skipped, so it can be run again after a partial write. ${cap(ONE_PROP)}: never several properties or the whole portfolio in one call. ` +
    "undo_last_write afterwards puts back a whole completely written batch in one form when every row is undoable (custom fields, unit fields, meter readings, recurring charge amount or end); notes, charges, credits, market rent and added rows are not undone.",
  inputSchema: { type: "object", properties: {
    items: { type: "array", minItems: 2, maxItems: 25, items: { type: "object", properties: { tool: { type: "string", enum: BATCHABLE.map((x) => x.name) }, args: { type: "object", description: "that tool's arguments" } }, required: ["tool", "args"], additionalProperties: false } },
    property: { type: "integer", description: `instead of items: ONE PropertyID (writable); ${ONE_PROP}` }, all: { type: "string", enum: Object.keys(SCOPES), description: "with property: every unit, or every current tenant" },
    tool: { type: "string", enum: SCOPE_TOOLS.map((x) => x.name), description: "with property: the tool to run for each record" }, args: { type: "object", description: "with property: that tool's arguments without kind and id, the same for every record" } }, additionalProperties: false },
  annotations: { title: "Make several changes", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } };

export const WRITE_TOOLS: Json[] = [...READ_TOOLS, STATEMENT_TOOL, ...ACTIONS.map((a) => ({ name: a.name, ...a.tool })), SET_METER_TYPE_TOOL, ...BATCHES.map(({ act, ...t }) => t), WRITE_BATCH_TOOL, UNDO_TOOL];
/** An unproven action (or its batch tool) is neither listed nor run unless RM_WRITE_UNPROVEN=1, a money action unless RM_WRITE_MONEY=1. */
const offWhy = (ctx: Ctx, name: string) => { const a = ACTIONS.find((x) => x.name === name) ?? BATCHES.find((x) => x.name === name)?.act ?? (name === "set_meter_type" ? PART_ACTIONS.uom : undefined);
  return a?.money && ctx.env.RM_WRITE_MONEY !== "1" ? `${name} posts money and is switched off (RM_WRITE_MONEY).`
    : a?.unproven && ctx.env.RM_WRITE_UNPROVEN !== "1" ? `${name} is not yet verified against Rent Manager and is switched off (RM_WRITE_UNPROVEN).` : ""; };
export const switchedOff = (ctx: Ctx, name: string) => !!offWhy(ctx, name);

/** One row's arguments checked against its tool's schema (the server does not check them), with the kind a one-kind tool has no argument for. */
function rowOf(act: Action, x: unknown, what: string): Json {
  const keys = Object.keys(act.tool.inputSchema.properties), req: string[] = act.tool.inputSchema.required, opt = keys.filter((k) => !req.includes(k)), only = Object.keys(act.kinds).length === 1 ? Object.keys(act.kinds)[0] : undefined;
  const ks = x && typeof x === "object" && !Array.isArray(x) ? Object.keys(x) : [];
  if (!req.every((k) => ks.includes(k)) || !ks.every((k) => keys.includes(k))) throw new NotRun(`${what} has ${opt.length ? "" : "exactly "}${req.join(", ")}${opt.length ? ` (optional: ${opt.join(", ")})` : ""} (it has ${ks.join(", ") || "none"}); the user confirms in a form. Nothing was proposed.`);
  return only ? { kind: only, ...(x as Json) } : (x as Json);
}

/** A batch tool: the arguments are checked here, then one runWrite over the rows. */
async function tBatch(ctx: Ctx, b: (typeof BATCHES)[0], a: Json, responses: Record<string, unknown> | undefined) {
  const extra = Object.keys(a).filter((k) => k !== "changes"), rows = a.changes, act = b.act;
  if (extra.length) throw new NotRun(`${b.name} takes only changes (not ${extra.join(", ")}); the user confirms in a form.`);
  if (!Array.isArray(rows) || rows.length < 2 || rows.length > 25) throw new NotRun(`changes must be a list of 2 to 25 rows${Array.isArray(rows) ? ` (it has ${rows.length})` : ""}; for one change use ${act.name}.`);
  return runWrite(ctx, act, rows.map((x, i) => rowOf(act, x, `row ${i + 1}: a row`)), responses);
}

async function tWriteBatch(ctx: Ctx, a: Json, responses: Record<string, unknown> | undefined) {
  if (a.items === undefined) { const [act, rows] = await wholeProperty(ctx, a); return runWrite(ctx, act, rows, responses, { skipDone: true }); }
  const extra = Object.keys(a).filter((k) => k !== "items"), items = a.items;
  if (extra.length) throw new NotRun(`write_batch takes either items, or property, all, tool and args (not both; extra: ${extra.join(", ")}); the user confirms in a form.`);
  if (!Array.isArray(items) || items.length < 2 || items.length > 25) throw new NotRun(`items must be a list of 2 to 25 {tool, args}${Array.isArray(items) ? ` (it has ${items.length})` : ""}; for one change call the tool itself.`);
  const acts = items.map((x, i) => {
    const act = BATCHABLE.find((y) => y.name === x?.tool), ks = x && typeof x === "object" ? Object.keys(x) : [];
    if (!act) throw new NotRun(`item ${i + 1}: ${String(x?.tool)} cannot be in a batch (it takes: ${BATCHABLE.map((y) => y.name).join(", ")}; ${NOT_BATCHED}). Nothing was proposed.`);
    if (ks.some((k) => k !== "tool" && k !== "args")) throw new NotRun(`item ${i + 1}: an item is {tool, args} (it has ${ks.join(", ")}). Nothing was proposed.`);
    if (switchedOff(ctx, act.name)) throw new NotRun(`item ${i + 1}: ${offWhy(ctx, act.name)} Nothing was proposed.`);
    return act;
  });
  return runWrite(ctx, acts[0], items.map((x, i) => rowOf(acts[i], x.args, `item ${i + 1}: ${acts[i].name}'s args`)), responses, { acts });
}

/** The rows of a whole-property batch, in id order (the same order on the confirmed call). The list's filter is not trusted: each row's
 *  PropertyID (and Status) is checked here, and runWrite checks every row's record again. */
async function wholeProperty(ctx: Ctx, a: Json): Promise<[Action, Json[]]> {
  const extra = Object.keys(a).filter((k) => !["property", "all", "tool", "args"].includes(k)), miss = ["property", "all", "tool", "args"].filter((k) => a[k] === undefined);
  if (extra.length || miss.length) throw new NotRun(`write_batch takes either items, or property, all, tool and args (${extra.length ? `not ${extra.join(", ")}` : `missing ${miss.join(", ")}`}); the user confirms in a form.`);
  const pid = a.property, s = SCOPES[a.all], act = SCOPE_TOOLS.find((x) => x.name === a.tool);
  if (!Number.isInteger(pid) || pid < 1) throw new NotRun(`property must be ONE PropertyID (a whole number): ${ONE_PROP}. For several properties call write_batch once per property; the whole portfolio in one call is not offered.`);
  if (!s) throw new NotRun(`all must be ${Object.keys(SCOPES).join(" or ")}.`);
  if (!act) throw new NotRun(`with property, tool must be ${SCOPE_TOOLS.map((x) => x.name).join(" or ")}.`);
  const args = a.args && typeof a.args === "object" && !Array.isArray(a.args) ? a.args : {};
  if ("kind" in args || "id" in args) throw new NotRun("with property, args has no kind or id: the server lists the records.");
  if (!String(ctx.env.RM_WRITE_PROPERTIES ?? "").split(",").map((x) => x.trim()).includes(String(pid))) throw new NotRun(`property ${pid} is not a test property. Writes are limited to the properties listed in RM_WRITE_PROPERTIES (${ONE_PROP}).`);
  rowOf(act, { kind: s.kind, id: 1, ...args }, `args for ${act.name}`);   // the shape only, before anything is read
  const got = (await get(ctx, s.path, { filters: `PropertyID,eq,${pid}${s.status ? `;Status,eq,${s.status}` : ""}`, fields: `${s.idKey},PropertyID${s.status ? ",Status" : ""}`, pageSize: "1000" })) ?? [];
  if (!Array.isArray(got) || got.length >= 1000) throw new NotRun(`the ${s.noun} of property ${pid} could not be listed completely; nothing was proposed.`);
  const ids = got.filter((x) => x?.PropertyID === pid && (!s.status || x.Status === s.status)).map((x) => x[s.idKey]).filter((id) => Number.isInteger(id) && id > 0).sort((x, y) => x - y);
  if (!ids.length) throw new NotRun(`property ${pid} has no ${s.noun} (or this login cannot see them); nothing was proposed.`);
  if (ids.length > SCOPE_MAX) throw new NotRun(`property ${pid} has ${ids.length} ${s.noun}; one confirmation takes at most ${SCOPE_MAX}. Use items (up to 25) for parts of it. Nothing was proposed.`);
  return [act, ids.map((id) => ({ kind: s.kind, id, ...args }))];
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
  const actOf = (r: Json) => ACTIONS.find((x) => x.name === r.action) ?? (r.action === "set_meter_type" && Object.hasOwn(PART_ACTIONS, String(r.revert?.part)) ? PART_ACTIONS[r.revert.part] : undefined);
  // a write_batch may mix actions: each row is undone by its own action, and the first row that cannot be undone names why
  const X = B.find((r) => !actOf(r) || !r.revert || typeof r.after !== "string" || typeof r.ts !== "string"), acts = B.map(actOf) as Action[], act = acts[0];
  if (X) throw new NotRun(X.action === "add_note" ? "a note can only be undone by deleting it, which this server never does. Add a correcting note, or remove it in Rent Manager yourself."
    : X.action === "set_market_rent" ? "market rent is not undone by this tool: undoing an added entry means deleting it. Use set_market_rent with a new From date, or correct it in Rent Manager."
    : X.action === "post_charge" ? "a posted charge is not undone by this server (voiding is never done here). Reverse it in Rent Manager."
    : X.action === "credit_tenant" ? "a credit is not undone by this server (voiding is never done here). Reverse it in Rent Manager."
    : X.action === "post_utility_readings" ? "a utility posting is not rolled back by this server; that is done in Rent Manager by a person."
    : X.action === "comment_utility_charges" ? "a charge comment is not undone by this server; change it in Rent Manager if needed."
    : X.action === "add_meter" ? "a meter cannot be removed through Rent Manager's API, and this server never deletes. Remove it in the program if it is wrong."
    : X.action === "set_meter_type" ? "only a meter type's comment and a single edited row are undone here; an added row, a moved statement line, or an insert that renumbered rows, is not (that would mean deleting a row, which this server never does). Correct it with set_meter_type edit, or in the program (Services > Meter Types)."
    : X.action === "set_meter_reading" ? "that meter reading cannot be undone here: the reading was empty before, and putting back an empty reading is not proven. Correct it in Rent Manager."
    : X.action === "set_recurring_charge" ? "that recurring charge write cannot be undone here: an added row would have to be deleted (never done here; end it with set_recurring_charge mode end), and an old value that this tool cannot set (an empty end date, an amount of 0) cannot be given back. Correct it in Rent Manager."
    : "that write was logged without undo information");
  for (const x of new Set(acts)) if (switchedOff(ctx, x.name)) throw new NotRun(offWhy(ctx, x.name));
  const rows = B.map((r) => ({ ...r.revert, kind: r.kind, id: r.id }));
  return runWrite(ctx, act, L.batch === undefined ? rows[0] : rows, responses, { expect: B.map((r) => r.after), undoOf: L.ts, title: `Undo of the write made ${L.ts}`, ...(L.batch !== undefined ? { acts } : {}) });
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

/** Every meter type: standard ones with their calculation and variables, MU-Plus ones with their units, rate variables and dated rates,
 *  calculation rows and statement fields. GETs of whole lists only. */
async function tMeterTypes(ctx: Ctx, a: Json): Promise<string> {
  const extra = Object.keys(a).filter((k) => k !== "id");
  if (extra.length) throw new NotRun(`meter_types takes only id (not ${extra.join(", ")}).`);
  const r = reader(ctx), all = async (p: string, params: Record<string, string> = {}) => ((await r.get(p, { pageSize: "1000", ...params })) ?? []) as Json[];
  const one = a.id === undefined ? undefined : Number(a.id), of = (x: Json) => one === undefined || x.MeterTypeID === one;
  const [types, std, sc, sv, plus, pv, pc, pf, ut, uom] = await Promise.all([all("/MeterTypes", { fields: "MeterTypeID,Name,ShortName,IsMUPlus" }),
    all("/MeterTypesStandard", { fields: "MeterTypeID,FlatFee,MinimumCharge,IsPerDay,IsGraduated,UtilityTypeID,DefaultUoM,BillingUoM" }), all("/MeterTypeStandardCalculations"), all("/MeterTypeStandardVariables"),
    all("/MeterTypesPlus", { fields: "MeterTypeID,UtilityTypeID,DefaultUoM,BillingUoM,DateRangeOptions,MinimumCharge,IsPerDay" }), all("/MeterTypePlusRateVariables", { embeds: "MeterTypePlusRates" }),
    all("/MeterTypePlusCalculations"), all("/MeterTypePlusStatementFields"), all("/UtilityTypes"), all("/UtilityUnitOfMeasures")]);
  const nm = (l: Json[], k: string, id: unknown) => (Number(id) > 0 ? `${String(l.find((x) => x[k] === id)?.Name ?? id).trim()}` : "(not set)");
  const units = (x: Json) => `utility type ${nm(ut, "UtilityTypeID", x.UtilityTypeID)}, meter unit ${nm(uom, "UtilityUnitOfMeasureID", x.DefaultUoM)}, billing unit ${nm(uom, "UtilityUnitOfMeasureID", x.BillingUoM)}`;
  const out = types.filter(of).map((t) => {
    const id = t.MeterTypeID, head = `${id} | ${String(t.Name ?? "").trim()} | ${String(t.ShortName ?? "").trim()}`, p = plus.find((x) => x.MeterTypeID === id), st = std.find((x) => x.MeterTypeID === id);
    if (p || t.IsMUPlus) return [`${head} | MU-Plus${p ? "" : " (its setup cannot be read by this login)"}`, ...(p ? [`  ${units(p)}; date range ${p.DateRangeOptions}`,
      ...pv.filter((v) => v.MeterTypeID === id).map((v) => `  rate variable ${v.MeterTypePlusRateVariableID} ${v.Name}: ${(Array.isArray(v.MeterTypePlusRates) ? [...v.MeterTypePlusRates] : []).sort((x, y) => day(x.Date).localeCompare(day(y.Date))).map(rateShow).join("; ") || "(no dated rate)"}`),
      ...pc.filter((c) => c.MeterTypeID === id).sort((x, y) => x.SortOrder - y.SortOrder).map((c) => `  calculation ${c.SortOrder}. ${c.VariableName} = ${c.Calculation}${c.Round == null ? "" : ` (round ${c.Round} ${c.RoundingMethod ?? ""})`}`),
      ...pf.filter((f) => f.MeterTypeID === id).sort((x, y) => x.SortOrder - y.SortOrder).map((f) => `  statement field ${f.SortOrder}. ${f.Description ?? ""} | ${f.Title ?? ""} | ${f.Value ?? ""}`)] : [])].join("\n");
    return [`${head} | Standard`, ...(st ? [`  ${units(st)}; flat charge ${money(st.FlatFee ?? 0)}, minimum charge ${money(st.MinimumCharge ?? 0)}${st.IsPerDay ? " per day" : ""}${st.IsGraduated ? ", graduated" : ""}`] : []),
      ...sv.filter((v) => v.MeterTypeID === id).map((v) => `  variable ${v.Name} = ${v.Value}`), ...sc.filter((c) => c.MeterTypeID === id).map((c) => `  calculation up to ${c.Level}: ${c.Calculation}`)].join("\n");
  });
  const allowed = String(ctx.env.RM_WRITE_METER_TYPES ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  return !out.length ? `No meter type${one === undefined ? "s" : ` ${one}`} (they are added in the program: Services > Meter Types).` : `Meter types (${out.length}), id | name | short name | kind; set_meter_type may change: ${allowed.join(", ") || "none (RM_WRITE_METER_TYPES is empty)"}:\n${out.join("\n")}`;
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
      : BATCHES.some((b) => b.name === name) ? await tBatch(ctx, BATCHES.find((b) => b.name === name)!, args, responses) : name === "write_batch" ? await tWriteBatch(ctx, args, responses) : name === "meters" ? await tMeters(ctx, args)
      : name === "meter_types" ? await tMeterTypes(ctx, args) : name === "submeter_statement" ? await tSubmeterStatement(ctx, args)
      : name === "set_meter_type" ? await runWrite(ctx, Object.hasOwn(PART_ACTIONS, String(args.part)) ? PART_ACTIONS[args.part] : (() => { throw new NotRun(`part must be ${Object.keys(PARTS).join(", ")}.`); })(), { kind: "meter_type", ...args }, responses)
      : act === postUtilityReadings || act === commentUtilityCharges ? await runWrite(ctx, act, (({ property, ...x }) => ({ ...x, kind: "property", id: property }))(args), responses)   // its record is the property
      : act ? await runWrite(ctx, act, only ? { kind: only, ...args } : args, responses) : `NOT RUN: no write tool ${name}`;   // a one-kind tool has no kind argument
    return typeof out === "string" ? { content: [{ type: "text", text: out }], isError: false } : out;
  } catch (e) {
    if (e instanceof NotRun) return { content: [{ type: "text", text: `NOT RUN: ${e.message}` }], isError: false };
    return { content: [{ type: "text", text: e instanceof Partly ? e.message : `ERROR: ${(e as Error).message}` }], isError: true };
  }
}
