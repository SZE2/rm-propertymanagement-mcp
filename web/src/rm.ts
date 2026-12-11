// The ONLY module allowed to talk to Rent Manager (docs/WEB.md "Read-only"). It exposes get(path) for documented GET reads on the
// allowlist, login() = POST /Authentication/AuthorizeUser, and (branch write/udf, off unless the client is built with writes: true)
// write() for the few hand-listed paths in WRITE_PATHS. No raw URL anywhere else.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export class RmError extends Error {}
export class SessionExpired extends RmError { constructor() { super("RM_SESSION_EXPIRED: the Rent Manager session ended; sign in again"); } }
export class LoginRejected extends RmError {}

const LOGIN_PATH = "/Authentication/AuthorizeUser";
// Workflow GET endpoints can act (clone, merge, generate files, take numbers, prepare imports): refused unless listed here.
const WORKFLOW_ALLOWED = new Set(["Reports/RunReport", "Reports/DownloadFile"]);
const SEG = "(?:\\d+|\\(\\d+(?:,\\d+)*\\))";   // an id or an id list "(1,2)"
// Method names that read like actions are refused even when documented as GET (belt and braces; the engine needs none).
const ACTION = /^(?:Generate|Prepare|Clone|Replace|Merge|Print|Send|Run|Process|Post|Void|Reverse|Approve|Import|Apply|Calculate|Execute|Save|Delete|Create|Update|Close|Download|Get)(?=[A-Z]|$)|Next[A-Za-z]*Number/;
const ACTION_OK = /^(?:Create|Update|Close|Delete)(?:Web)?User$/;   // the related user record (who created/updated/closed it)

// Every write this server can send, written by hand ("METHOD /path"). Never derive this from the API structure (HasPost).
export const WRITE_PATHS: RegExp[] = [/^POST \/(?:Tenants|Units|Properties|Prospects)\/\d+\/UserDefinedValues$/,
  /^POST \/Units\/\d+\/MarketRent$/,
  /^POST \/(?:Tenants|Units|Properties|Prospects)\/\d+\/HistoryNotes$/,
  /^POST \/Units$/,
  /^POST \/Tenants\/\d+\/Charges$/,
  /^POST \/Tenants\/\d+\/Credits$/,
  /^POST \/Tenants\/\d+\/RecurringCharges$/,
  /^POST \/UtilityMeterReadings$/,
  /^POST \/MeterTypesPlus$/,
  /^POST \/MeterTypesPlus\/\d+\/(?:MeterTypePlusRateVariables|MeterTypePlusCalculations|MeterTypePlusStatementFields)$/,
  /^POST \/MeterTypePlusRateVariables\/\d+\/MeterTypePlusRates$/,
  /^POST \/Utilities\/PostUtilities$/];
// UnitModel's scalar fields (spec/models/UnitModel.json) without the server-maintained CreateDate, CreateUserID, UpdateDate, UpdateUserID and
// the server-set IsVacant, LastSuccessfulOnlineListingsPosting: the only keys a POST /Units row may carry (it replaces the whole row)
export const UNIT_KEYS = ["UnitID", "PropertyID", "Name", "Comment", "UnitTypeID", "SquareFootage", "FloorID", "MaxOccupancy", "Bedrooms", "Bathrooms", "Length", "Width",
  "Amps", "IsPullThrough", "IsCannotBeAddedToNewTransactions", "SortOrder", "IsLicensed", "InspectionTemplateID", "ColorID", "SiteGroupID", "SupportedRVSlideOut", "IsAsset",
  "STRMarketingDescription", "FeedTypeID", "OnlineListingsUsage", "MetaTag"];
const posInt = (x: unknown) => Number.isInteger(x) && (x as number) > 0;
const scalar = (v: unknown) => typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));
// The only keys a new charge may carry (spec/models/ChargeModel.json): no ChargeID/ID (that would edit a posted charge), no Allocations, no AccountType/Reference/JobID.
// AccountID is the tenant (the engine adds it; it must be the tenant in the path). A new credit takes the same keys (spec/models/CreditModel.json has each;
// no CreditID/ID, no Allocations/Preallocations).
export const CHARGE_KEYS = ["AccountID", "ChargeTypeID", "Amount", "TransactionDate", "Comment", "UnitID", "PropertyID"];
// An existing charge sent back whole with a new Comment (comment_utility_charges, post_utility_readings): ChargeModel's scalar fields without the
// server's stamps, ID and MetaTag. Which of them Rent Manager keeps or recomputes is not proven (whole-row semantics, as POST /Units).
export const CHARGE_EDIT_KEYS = ["ChargeID", "AccountID", "AccountType", "JobID", "Reference", "Comment", "Amount", "TransactionDate", "TransactionType", "PropertyID", "UnitID", "ChargeTypeID",
  "AmountAllocated", "DepositStatus", "IsFullyAllocated", "IsSecurityDepositPriorToGLStartDate", "AccrualDebitID", "AccrualCreditID", "TenantBillID", "TenantCheckID"];
// the only comment such an edit may set: this server's marker, then one line
export const CHARGE_COMMENT = /^\[MCP test [0-9a-f]{12}\] [^\x00-\x1f\x7f]{1,200}$/;
// RecurringChargeModel's scalar fields (spec/models/RecurringChargeModel.json) without the server's CreateDate, CreateUserID, UpdateDate, UpdateUserID:
// the only keys a POST /Tenants/{id}/RecurringCharges row may carry (no CreditAllocations, RecurringChargeExceptions or other nested models)
export const RC_KEYS = ["RecurringChargeID", "EntityType", "EntityKeyID", "UnitID", "Frequency", "ChargeTypeID", "Amount", "OriginalAmount", "AmountPerSquareFoot", "Comment",
  "FromDate", "ToDate", "IsCalculated", "Calculation", "CamRecurringChargeID", "SortOrder", "TenantID", "UnitTypeID", "PropertyID", "MetaTag"];

// UtilityMeterReadingModel's scalar fields (spec/models/UtilityMeterReadingModel.json lines 4-47, 63) without the server's CreateDate, CreateUserID, UpdateDate,
// UpdateUserID: the only keys a POST /UtilityMeterReadings row may carry (it replaces the row; a row without UtilityMeterReadingID would create a meter)
export const METER_KEYS = ["UtilityMeterReadingID", "UtilityID", "MeterTypeID", "UseDefaultMeterType", "PropertyID", "UnitID", "MeterNumber", "Route", "IsLowIncome", "ClassCode",
  "CurrentReading", "CurrentReadingDate", "PreviousReading", "PreviousReadingDate", "BillingMonth", "BillingYear", "RZone", "Other", "Other2", "Other3", "Other4", "Other5", "Comments",
  "ReadingType", "UtilityReadingFileMapID", "ReadingUoM", "ServiceManagerIssueID", "IsPending", "ReadingDueDate", "ExceptionReasonID", "ApprovalStatus", "ConditionalApproverNote",
  "FinalApproverNote", "ReviewerUserID", "ConditionalApproverUserID", "FinalApproverUserID", "ConsumptionRange", "ConsumptionRangeThemeColorID", "ConsumptionRangeHex",
  "SiteClassification", "ConcurrencyID", "MetaTag"];

// A new meter row (add_meter): only these keys, no UtilityMeterReadingID (spec UtilityMeterReadingModel; which keys Rent Manager requires is not known)
export const NEW_METER_KEYS = ["UtilityID", "PropertyID", "UnitID", "MeterNumber", "MeterTypeID", "UseDefaultMeterType", "PreviousReading", "PreviousReadingDate"];
// MeterTypePlusModel's scalar fields (spec/models/MeterTypePlusModel.json) without the server's stamps: the only keys a POST /MeterTypesPlus row may carry
export const PLUS_KEYS = ["MeterTypeID", "Name", "ShortName", "IsMUPlus", "DateRangeOptions", "MinimumCharge", "IsPerDay", "IsGraduated", "ConversionFormula", "IsRangeEqual", "BaseRate", "BaseLine",
  "ExcessRate", "StatementPosition", "Comments", "UtilityTypeID", "DefaultUoM", "BillingUoM", "IsAutoConvertMeterUoMToBillingUoM", "ConcurrencyID", "MetaTag"];
// the children of an MU-Plus meter type, posted under /MeterTypesPlus/{id}/<list> (spec models MeterTypePlusRateVariable / Rate / Calculation / StatementField)
export const PLUS_CHILD_KEYS: Record<string, string[]> = { MeterTypePlusRateVariables: ["MeterTypeID", "Name", "MeterTypePlusRates"],
  MeterTypePlusCalculations: ["MeterTypeID", "VariableName", "Calculation", "Round", "RoundingMethod", "Description", "SortOrder"], MeterTypePlusStatementFields: ["MeterTypeID", "Description", "Title", "Value", "SortOrder"] };
export const RATE_KEYS = ["MeterTypePlusRateID", "MeterTypePlusRateVariableID", "Date", "StandardRate", "LowIncomeRate", "Description"];
// an existing child row is sent with its own id (an edit); calculations and statement fields have no stamps, a rate has these (sent as read)
export const PLUS_CHILD_ID: Record<string, string> = { MeterTypePlusCalculations: "MeterTypePlusCalculationID", MeterTypePlusStatementFields: "MeterTypePlusStatementFieldID" };
export const RATE_STAMPS = ["CreateUserID", "CreateDate", "UpdateUserID", "UpdateDate", "ConcurrencyID"];
// PostUtilityModel (GET /APIInformation/ModelInformation?name=PostUtilityModel, live 2026-12-11): the only keys a POST /Utilities/PostUtilities body may carry
export const POST_UTILITY_KEYS = ["PropertyIDs", "UtilityIDs", "UnitIDs", "PostDate", "UseCurrentReadingDate", "PostZeroCharge", "Memo", "CreateInvoice", "Comment", "PostMoveOutReadingsOnly"];
const POST_UTILITY_OFF = ["UseCurrentReadingDate", "PostZeroCharge", "CreateInvoice", "PostMoveOutReadingsOnly"];

interface Method { Name: string; HasGet: boolean; HasSingleGet: boolean; HasMultiGet: boolean; HasGetAll: boolean; IDIsParameter: boolean; IsWorkflowEndpoint?: boolean }

/** GET path patterns from the API structure (spec/methods/<Controller>.json): only methods documented as GET reads. */
export function buildAllowlist(methodsDir: string): RegExp {
  const alts: string[] = [];
  for (const f of readdirSync(methodsDir)) {
    if (!f.endsWith(".json")) continue;
    const c = f.slice(0, -5);
    if (!/^[A-Za-z0-9]+$/.test(c)) continue;
    for (const m of JSON.parse(readFileSync(path.join(methodsDir, f), "utf8")) as Method[]) {
      if (!m.HasGet || !/^[A-Za-z0-9]+$/.test(m.Name)) continue;
      const needed = WORKFLOW_ALLOWED.has(`${c}/${m.Name}`);
      if (!needed && (m.IsWorkflowEndpoint || (m.Name !== "Get" && ACTION.test(m.Name) && !ACTION_OK.test(m.Name)))) continue;
      if (m.Name === "Get") {
        if (m.HasMultiGet || m.HasGetAll) alts.push(`${c}`);
        if (m.HasSingleGet) alts.push(`${c}/${SEG}`);
      } else {
        if (m.IDIsParameter) alts.push(`${c}/${SEG}/${m.Name}`);
        if (m.HasGetAll || !m.IDIsParameter) alts.push(`${c}/${m.Name}`);
      }
    }
  }
  if (!alts.length) throw new RmError(`no GET methods found in ${methodsDir}`);
  return new RegExp(`^/(?:${alts.join("|")})$`);
}

/** The write allow-lists from the settings (RM_WRITE_PROPERTIES, RM_WRITE_METER_TYPES, RM_WRITE_UTILITIES), for RmOptions.scope. */
export const writeScope = (env: Record<string, string | undefined>) => { const l = (k: string) => String(env[k] ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  return { properties: l("RM_WRITE_PROPERTIES"), meterTypes: l("RM_WRITE_METER_TYPES"), utilities: l("RM_WRITE_UTILITIES") }; };

/** A Rent Manager company code: it becomes part of a hostname, so only letters, digits and dashes. */
export const COMPANY_RE = /^[A-Za-z0-9-]{1,63}$/;
export type RmFor = (company: string) => RmClient;

/** scope: the RM_WRITE_PROPERTIES, RM_WRITE_METER_TYPES and RM_WRITE_UTILITIES lists, checked again here for the writes that create rows, change meter types or post utilities. */
export interface RmOptions { baseUrl: string; allow: RegExp; writes?: boolean; scope?: { properties: string[]; meterTypes: string[]; utilities?: string[] }; timeoutMs?: number; ratePerSec?: number; fetchImpl?: typeof fetch }
export interface RmResponse { status: number; headers: Headers; body: unknown }
export type GetOpts = { params?: Record<string, unknown>; location?: string; timeoutMs?: number; text?: boolean; bytes?: boolean; rawQuery?: string; checkedPrivileges?: boolean };

export class RmClient {
  private o: Required<Omit<RmOptions, "fetchImpl">> & { fetchImpl: typeof fetch };
  private next = 0;   // throttle: earliest time of the next request
  private rate: { remaining: string | null; reset: string | null } = { remaining: null, reset: null };   // last x-ratelimit-* seen
  constructor(o: RmOptions) {
    if (!/^https?:\/\/[A-Za-z0-9.-]+(:\d+)?$/.test(o.baseUrl)) throw new RmError("bad Rent Manager base URL");
    this.o = { timeoutMs: 90_000, ratePerSec: 7, fetchImpl: fetch, writes: false, scope: { properties: [], meterTypes: [] }, ...o };
  }

  /** True when the path is a documented GET read (no query string). */
  allowed(p: string): boolean { return this.o.allow.test(p); }

  /** GET a documented read. Refused before sending when the path is not on the allowlist. 401 -> SessionExpired.
   *  text=true returns the body as text (the engine parses it with Python number semantics). */
  async get(p: string, token: string, opts: GetOpts = {}): Promise<RmResponse> {
    if (!this.allowed(p)) throw new RmError(`read-only: GET ${p} is not a documented Rent Manager read`);
    const headers: Record<string, string> = { "x-rm12api-apitoken": token };
    if (opts.location) {
      if (!/^\d{1,9}$/.test(opts.location)) throw new RmError("bad location id");
      headers["x-rm12api-locationid"] = opts.location;
    }
    if (opts.checkedPrivileges) headers["x-rm12api-checkedprivileges"] = "true";   // doctor: Rent Manager names the privileges it checked
    const q = opts.rawQuery ?? urlencode(opts.params ?? {}), url = this.o.baseUrl + p + (q ? `?${q}` : "");   // rawQuery: a link Rent Manager gave us, sent as is
    for (let attempt = 0, r429 = 0; ; attempt++) {
      let r: Response;
      try { r = await this.send("GET", url, headers, undefined, opts.timeoutMs); }
      catch (e) {   // a network failure (not a timeout) is retried once: a GET is safe to repeat
        if (attempt > 0 || (e as Error).name === "TimeoutError") throw e;
        await sleep(1000); continue;
      }
      this.rate = { remaining: r.headers.get("x-ratelimit-remaining"), reset: r.headers.get("x-ratelimit-reset") };
      if (r.status === 401) throw new SessionExpired();
      if (r.status === 429 && r429++ < 5) { await sleep(retryAfter(r.headers)); continue; }
      if ([502, 503, 504].includes(r.status) && attempt === 0) { await sleep(1000); continue; }
      if (opts.bytes) return { status: r.status, headers: r.headers, body: new Uint8Array(await r.arrayBuffer()) };
      const t = (await r.text()).replace(/^\uFEFF/, "");
      return { status: r.status, headers: r.headers, body: opts.text ? t : parse(t) };
    }
  }

  /** One listed write (WRITE_PATHS), only when this client was built with writes: true. Never retried: a repeat could write twice. */
  async write(method: "POST", p: string, token: string, body: unknown, opts: { location?: string } = {}): Promise<{ status: number; text: string }> {
    // POST /Units creates a unit for a row without UnitID: only one whole row naming an existing unit, of known unit fields, may leave
    const u = Array.isArray(body) && body.length === 1 ? body[0] : null;
    if (p === "/Units" && !(u && typeof u === "object" && !Array.isArray(u) && posInt(u.UnitID) && posInt(u.PropertyID) && posInt(u.UnitTypeID) && typeof u.Name === "string" && u.Name.trim()
      && Object.entries(u).every(([k, v]) => UNIT_KEYS.includes(k) && scalar(v))))
      throw new RmError("POST /Units is sent only as one row of an existing unit: a positive UnitID, its Name, PropertyID and UnitTypeID, only known unit fields, no nested or empty values; nothing was sent");
    const row = (keys: string[]) => !!u && typeof u === "object" && !Array.isArray(u) && Object.entries(u).every(([k, v]) => keys.includes(k) && scalar(v)) && typeof u.Amount === "number" && Number.isFinite(u.Amount);
    const ch = /^\/Tenants\/(\d+)\/(Charges|Credits)$/.exec(p);   // money: one new charge or credit of this tenant, a positive amount, nothing else
    // an existing charge (ChargeID): only its whole row of known keys with a marked one-line comment, on a listed property. That it is a charge
    // of a utility posting, of the utility's charge type, and that only the comment differs, is checked by the engine's reads (rm.ts cannot)
    const edit = !!ch && ch[2] === "Charges" && !!u && typeof u === "object" && "ChargeID" in u;
    if (edit && !(row(CHARGE_EDIT_KEYS) && posInt(u.ChargeID) && u.AccountID === Number(ch![1]) && posInt(u.ChargeTypeID) && u.Amount > 0 && typeof u.Comment === "string" && CHARGE_COMMENT.test(u.Comment)
      && this.o.scope.properties.includes(String(u.PropertyID))))
      throw new RmError(`POST ${p} with a ChargeID is sent only as that tenant's one existing charge sent back whole: AccountID ${ch![1]}, a ChargeTypeID, an Amount above 0, a PropertyID in RM_WRITE_PROPERTIES, a comment '[MCP test <code>] <one line>', only ${CHARGE_EDIT_KEYS.join(", ")}; nothing was sent`);
    if (ch && !edit && !(row(CHARGE_KEYS) && u.AccountID === Number(ch[1]) && posInt(u.ChargeTypeID) && u.Amount > 0))
      throw new RmError(`POST ${p} is sent only as one new ${ch[2] === "Charges" ? "charge" : "credit"} of that tenant: AccountID ${ch[1]}, a ChargeTypeID, an Amount above 0, only ${CHARGE_KEYS.join(", ")}, no nested values; nothing was sent`);
    const rc = /^\/Tenants\/(\d+)\/RecurringCharges$/.exec(p);   // money: one Frequency 1 row of this tenant, nothing nested
    if (rc && !(row(RC_KEYS) && u.Amount >= 0 && u.Frequency === 1 && posInt(u.ChargeTypeID) && [undefined, Number(rc[1])].includes(u.EntityKeyID) && [undefined, Number(rc[1])].includes(u.TenantID)
      && [undefined, "Tenant"].includes(u.EntityType)))
      throw new RmError(`POST ${p} is sent only as one recurring charge row of that tenant: EntityKeyID ${rc[1]}, Frequency 1, a ChargeTypeID, an Amount of 0 or more, only ${RC_KEYS.join(", ")}, no nested values; nothing was sent`);
    const obj = (x: unknown): x is Record<string, any> => !!x && typeof x === "object" && !Array.isArray(x), sc = this.o.scope;
    const only = (x: Record<string, unknown>, keys: string[], nul = false) => Object.entries(x).every(([k, v]) => keys.includes(k) && (scalar(v) || (nul && v === null)));
    const newRate = (x: unknown): x is Record<string, any> => obj(x) && only(x, RATE_KEYS.slice(1)) && typeof x.StandardRate === "number" && Number.isFinite(x.StandardRate) && typeof x.Date === "string";
    const isNew = p === "/UtilityMeterReadings" && obj(u) && !("UtilityMeterReadingID" in u);
    // a NEW meter row (no id): fixed keys, an explicit meter type, on a listed property (that the unit is on it is checked by the engine's read)
    if (isNew && !(only(u, NEW_METER_KEYS) && ["UtilityID", "PropertyID", "UnitID", "MeterTypeID"].every((k) => posInt(u[k])) && typeof u.MeterNumber === "string" && !!u.MeterNumber.trim()
      && u.UseDefaultMeterType === false && typeof u.PreviousReading === "number" && u.PreviousReading >= 0 && typeof u.PreviousReadingDate === "string" && sc.properties.includes(String(u.PropertyID))))
      throw new RmError(`POST /UtilityMeterReadings without an id is sent only as one new meter: ${NEW_METER_KEYS.join(", ")}, UseDefaultMeterType false, on a property in RM_WRITE_PROPERTIES; nothing was sent`);
    // meter types: only those in RM_WRITE_METER_TYPES; the type row whole (scalar keys), or ONE child row of known keys: new (no id), or a calculation
    // or statement field with its own positive id (an edit). A new rate variable carries exactly its one first rate; an existing one is never sent.
    const mt = /^\/MeterTypesPlus(?:\/(\d+)\/(\w+))?$/.exec(p);
    if (mt) {
      const id = mt[1] ? Number(mt[1]) : u?.MeterTypeID, keys = mt[2] ? PLUS_CHILD_KEYS[mt[2]] : PLUS_KEYS, isVar = mt[2] === "MeterTypePlusRateVariables", rates: unknown = u?.MeterTypePlusRates;
      const own = mt[2] ? PLUS_CHILD_ID[mt[2]] : undefined;
      const ok = obj(u) && !!keys && posInt(id) && sc.meterTypes.includes(String(id)) && u.MeterTypeID === id && (mt[2] ? true : typeof u.Name === "string" && !!u.Name.trim())
        && only(isVar ? { ...u, MeterTypePlusRates: 0 } : u, own ? [...keys, own] : keys, !!mt[2]) && (!own || !(own in u) || posInt(u[own]))
        && (!isVar || (typeof u.Name === "string" && !!u.Name.trim() && Array.isArray(rates) && rates.length === 1 && newRate(rates[0])));
      if (!ok) throw new RmError(`POST ${p} is sent only as one row of a meter type listed in RM_WRITE_METER_TYPES, of known fields (a new rate variable with its one first rate); nothing was sent`);
    }
    // a dated rate added to an existing rate variable: ONE new rate row, nothing existing is sent. This path names no meter type, so rm.ts cannot
    // re-check RM_WRITE_METER_TYPES here: the engine (set_meter_type part rate) sends it only for a variable its own read found on a listed type.
    const rv = /^\/MeterTypePlusRateVariables\/(\d+)\/MeterTypePlusRates$/.exec(p);
    // an existing rate (an edit, only before any reading is posted: the engine checks that): its id, this variable, every stamp as read
    const oldRate = (x: unknown) => obj(x) && only(x, [...RATE_KEYS, ...RATE_STAMPS]) && posInt(x.MeterTypePlusRateID) && RATE_STAMPS.every((k) => k in x) && typeof x.StandardRate === "number" && Number.isFinite(x.StandardRate) && typeof x.Date === "string";
    if (rv && !((newRate(u) || oldRate(u)) && [newRate(u) ? undefined : Number(rv[1]), Number(rv[1])].includes(u.MeterTypePlusRateVariableID)))
      throw new RmError(`POST ${p} is sent only as one rate of that rate variable: new (${RATE_KEYS.slice(1).join(", ")}, a numeric StandardRate and a Date) or an existing one with its MeterTypePlusRateID and every stamp as read; nothing was sent`);
    // one existing meter row, known scalar keys only; the path pattern allows no query string (no saveOptions)
    if (p === "/UtilityMeterReadings" && !isNew && !(u && typeof u === "object" && !Array.isArray(u) && posInt(u.UtilityMeterReadingID) && Object.entries(u).every(([k, v]) => METER_KEYS.includes(k) && scalar(v))))
      throw new RmError("POST /UtilityMeterReadings is sent only as one row of an existing meter: a positive UtilityMeterReadingID, only known meter reading fields, no nested or empty values; nothing was sent");
    // money: a utility posting (a workflow endpoint taking ONE model, not a list): one listed property, one listed utility, 1 to 25 units,
    // invoices, zero charges, the reading date as post date and move-out-only all off; never a query string (the path pattern ends at PostUtilities)
    if (p === "/Utilities/PostUtilities") {
      const b = body as Record<string, any>, ids = (x: unknown, n: number) => Array.isArray(x) && x.length >= 1 && x.length <= n && x.every(posInt) && new Set(x).size === x.length;
      if (!(obj(b) && Object.keys(b).every((k) => POST_UTILITY_KEYS.includes(k)) && ids(b.PropertyIDs, 1) && sc.properties.includes(String(b.PropertyIDs[0]))
        && ids(b.UtilityIDs, 1) && (sc.utilities ?? []).includes(String(b.UtilityIDs[0])) && ids(b.UnitIDs, 25) && POST_UTILITY_OFF.every((k) => b[k] === false)
        && typeof b.PostDate === "string" && ["Memo", "Comment"].every((k) => b[k] === undefined || typeof b[k] === "string")))
        throw new RmError(`POST ${p} is sent only as one posting: exactly one PropertyID in RM_WRITE_PROPERTIES, one UtilityID in RM_WRITE_UTILITIES, 1 to 25 distinct UnitIDs, a PostDate, ${POST_UTILITY_OFF.join(", ")} all false, only ${POST_UTILITY_KEYS.join(", ")}; nothing was sent`);
    }
    const headers: Record<string, string> = { "x-rm12api-apitoken": token, "content-type": "application/json" };
    if (opts.location) {
      if (!/^\d{1,9}$/.test(opts.location)) throw new RmError("bad location id");
      headers["x-rm12api-locationid"] = opts.location;
    }
    const r = await this.send(method, this.o.baseUrl + p, headers, JSON.stringify(body));
    if (r.status === 401) throw new SessionExpired();
    return { status: r.status, text: (await r.text()).replace(/^\uFEFF/, "") };
  }

  /** The login POST. Returns the session token. The password is never put in an error, log or return value. */
  async login(username: string, password: string): Promise<string> {
    const r = await this.send("POST", this.o.baseUrl + LOGIN_PATH, { "content-type": "application/json" },
      JSON.stringify({ UserName: username, Password: password }));
    const body = parse((await r.text()).replace(/^\uFEFF/, ""));
    if (r.status === 200) {
      const tok = typeof body === "string" ? body : (body as { Token?: string })?.Token;
      if (tok) return tok;
    }
    if (r.status === 401 || r.status === 400 || r.status === 403) throw new LoginRejected("Rent Manager did not accept this username and password");
    throw new RmError(`Rent Manager sign-in failed (HTTP ${r.status})`);
  }

  // The one place a request leaves this server. Only GET, the login POST and listed writes can reach it (see get/login/write).
  private async send(method: "GET" | "POST", url: string, headers: Record<string, string>, body?: string, timeoutMs?: number): Promise<Response> {
    const p = url.slice(this.o.baseUrl.length);
    if (method !== "GET" && p !== LOGIN_PATH && !(this.o.writes && WRITE_PATHS.some((re) => re.test(`${method} ${p}`))))
      throw new RmError(`read-only: ${method} ${p.split("?")[0]} is not an allowed write`);
    const now = Date.now(), wait = this.next - now;
    this.next = Math.max(now, this.next) + 1000 / this.o.ratePerSec;
    if (wait > 0) await sleep(wait);
    const rem = this.rate.remaining;   // nearly out of requests for this window: wait for the reset, as the engine did
    if (rem !== null && /^\d+$/.test(rem) && Number(rem) < 15)
      await sleep(this.rate.reset && /^\d+$/.test(this.rate.reset) ? Math.min(30_000, Math.max(1000, Number(this.rate.reset) * 1000 - Date.now())) : 5000);
    return this.o.fetchImpl(url, { method, headers, body, redirect: "error", signal: AbortSignal.timeout(timeoutMs ?? this.o.timeoutMs) });
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function retryAfter(h: Headers) {
  const reset = Number(h.get("x-ratelimit-reset"));
  return Number.isFinite(reset) && reset > 0 ? Math.min(60_000, Math.max(1000, reset * 1000 - Date.now())) : 5000;
}
function parse(t: string): unknown {
  if (!t) return null;
  try { return JSON.parse(t); } catch { return t; }
}
/** Python's urlencode(params, safe=",;()"): quote_plus, letters/digits/_.-~ and ,;() kept; None and "" dropped; values as str(). */
export function urlencode(params: Record<string, unknown>): string {
  const q = (s: string) => Array.from(new TextEncoder().encode(s)).map((b) => {
    const c = String.fromCharCode(b);
    return /[A-Za-z0-9_.\-~,;()]/.test(c) ? c : b === 0x20 ? "+" : "%" + b.toString(16).toUpperCase().padStart(2, "0");
  }).join("");
  return Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${q(k)}=${q(typeof v === "boolean" ? (v ? "True" : "False") : String(v))}`).join("&");
}

// ---- signed file links (attachments): rentmanager.com only, no API token (the link itself is the capability), GET only
export const MAX_FILE_BYTES = 2 * 1024 ** 3, MAX_MEM_BYTES = 50 * 1024 ** 2;
export const fileHostOk = (host: string) => { const h = (host || "").toLowerCase().replace(/\.$/, ""); return h === "rentmanager.com" || h.endsWith(".rentmanager.com"); };
/** Only absolute https URLs on rentmanager.com / *.rentmanager.com, default port, no credentials. */
export function checkFileUrl(raw: string): URL {
  let u: URL;
  try { u = new URL(String(raw).trim()); } catch { throw new RmError("not a valid file URL"); }
  if (u.protocol !== "https:") throw new RmError("file URL must be https");
  if (!fileHostOk(u.hostname) || u.username || u.password || !["", "443"].includes(u.port)) throw new RmError("file URL host is not a rentmanager.com host; refusing to fetch it");
  return u;
}
let fileNext = 0;
/** GET one signed file link (every redirect re-checked). dest: stream to '<dest>.part' then rename (never held in memory); else into memory.
 *  Over the size limit the partial file is removed and RmError thrown. Returns status, headers, data (memory mode), size, sha256 hex. */
export async function fetchFile(url: string, o: { dest?: string; maxBytes?: number; timeoutMs?: number; check?: (u: string) => URL; fetchImpl?: typeof fetch } = {}):
  Promise<{ status: number; headers: Map<string, string>; data: Uint8Array | null; size: number; sha: string | null }> {
  const { createHash } = await import("node:crypto"), fs = await import("node:fs");
  const check = o.check ?? checkFileUrl, limit = o.maxBytes ?? (o.dest ? MAX_FILE_BYTES : MAX_MEM_BYTES), f = o.fetchImpl ?? fetch;
  let u = check(url).toString(), r: Response | null = null;
  const wait = fileNext - Date.now(); fileNext = Math.max(Date.now(), fileNext) + 1000 / 7; if (wait > 0) await sleep(wait);
  for (let hop = 0; hop < 10; hop++) {
    r = await f(u, { method: "GET", headers: { "user-agent": "rm-mcp" }, redirect: "manual", signal: AbortSignal.timeout(o.timeoutMs ?? 90_000) });
    if (![301, 302, 303, 307, 308].includes(r.status)) break;
    u = check(new URL(r.headers.get("location") ?? "", u).toString()).toString();   // another host or plain http: refused
  }
  const headers = new Map<string, string>(); r!.headers.forEach((v, k) => headers.set(k.toLowerCase(), v));
  if (r!.status !== 200) { const b = new Uint8Array(await r!.arrayBuffer()).subarray(0, 2000); return { status: r!.status, headers, data: b, size: 0, sha: null }; }
  if (Number(headers.get("content-length") ?? 0) > limit) throw new RmError(`file is larger than the ${Math.floor(limit / 1024 ** 2)} MB limit`);
  const h = createHash("sha256"), part = o.dest ? o.dest + ".part" : null, chunks: Uint8Array[] = [];
  const fd = part ? fs.openSync(part, "w") : null;
  let n = 0;
  try {
    for await (const b of r!.body ?? []) {
      n += b.length;
      if (n > limit) throw new RmError(`file is larger than the ${Math.floor(limit / 1024 ** 2)} MB limit; download stopped`);
      h.update(b);
      if (fd !== null) fs.writeSync(fd, b); else chunks.push(b);
    }
    if (fd !== null) { fs.closeSync(fd); fs.renameSync(part!, o.dest!); }
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* closed */ } try { fs.rmSync(part!); } catch { /* gone */ } }
    throw e;
  }
  return { status: r!.status, headers, data: o.dest ? null : Buffer.concat(chunks), size: n, sha: h.digest("hex") };
}
