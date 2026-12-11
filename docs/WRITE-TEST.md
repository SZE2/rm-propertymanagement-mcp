# Write test (branch `write/udf`)

A limited test of changing Rent Manager data. Not released. It runs locally over stdio, or on a separate hosted beta service
(docs/HOSTING.md, "Hosted write beta"). The read-only server is unchanged when `RM_WRITE` is not set.

## Turn it on (a separate folder with its own `.env` for a separate Rent Manager user)
```
RM_WRITE=1
RM_WRITE_PROPERTIES=<PropertyID of the test property>[,<another>]
```
`RM_WRITE_METER_TYPES=<MeterTypeID>[,<another>]` lets `set_meter_type` change those meter types (meter types are company-wide; empty = none).
`RM_WRITE_UTILITIES=<UtilityID>[,<another>]` lets `post_utility_readings` post those utilities (with `RM_WRITE_MONEY=1`; empty = every posting refused).
`RM_WRITE_UNPROVEN=1` also offers the actions marked unproven below (the supervised first test); without it they are not listed and refuse to run.

**Before each live test:** `.env` must not keep `RM_WRITE_UNPROVEN`, `RM_WRITE_MONEY`, `RM_WRITE_CHARGE_TYPES`, `RM_WRITE_METER_TYPES`, `RM_WRITE_UTILITIES` or any `RM_WRITE_MAX_*` line
from an earlier test; add only what this test needs and remove it after.
The Rent Manager user should have write access to the test property only. The server registers as `rentmanager-write-test`.

## What it can write today
| Tool | Write | Status |
|---|---|---|
| `set_custom_field` | one custom field value of one tenant, unit, property or prospect: add, change, clear (`value=''`) | units: verified live 2026-12-10 (text, list, Yes/No, date, number: add, change, clear). Tenants, properties and prospects: verified live 2026-12-11 (single, batch, undo; tenants need "Customers": Edit) |
| `add_note` | one history note on one tenant, unit, property or prospect: category (name or id) and text (up to 2000 characters, line breaks allowed) | units and tenants: verified live 2026-12-10 (add; a repeat is refused as already written). Properties and prospects: verified live 2026-12-11 |
| `set_market_rent` | the market rent of one unit from a date (today or later): a date after the latest entry adds an entry, the latest entry's own date changes it; amount above 0, at most 100000, up to 2 decimals; optional one-line comment (up to 200 characters) | unproven: the first live POST was refused (HTTP 403 "User does not have access to view market rent information.") although the login holds Units: Edit and reads market rent; Rent Manager's "Modify market rent" privilege (admin screen: Recurring Charges / Market Rent > Modify market rent) is probably needed and the API does not list it |
| `set_unit_field` | one field of one unit: `Comment` (text up to 1000 characters, line breaks allowed, `''` clears), `Bedrooms` (whole number 0-20), `Bathrooms` (0-20 in steps of 0.5) or `SquareFootage` (whole number 0-1000000); the whole unit row is sent back as read with that one change | verified live 2026-12-11: whole-row write, Comment/Bedrooms/Bathrooms/SquareFootage, undo. Earlier the same day a row of only `UnitID` and the field was refused (HTTP 500 "A valid unit is required.") and a partial row REPLACED the row (the fields left out were cleared; the read-back caught it), hence the whole row. `SortOrder` is sent back as read but not compared after the write (Rent Manager renumbers it by itself). Between the read and the write a change made by someone else in the same second could still be overwritten |
| `set_custom_fields` | 2 to 25 `set_custom_field` changes (tenants, units, properties or prospects) with one form listing every row (record, old, new; rows already at their value are named, not written); confirmed all or none, then written one at a time in order, each re-read right before its write and read back; the first failure, lost answer or changed row stops the rest and the reply starts `PARTLY WRITTEN` (or `NOT WRITTEN`) with each row's outcome; record and field names with a line break are shown quoted like values | verified live 2026-12-11 on units (batch of 4, whole-batch undo), tenants, properties and prospects |
| `post_charge` | one charge to one tenant, dated today: charge type (name or id), amount, unit on one of the tenant's leases, optional one-line comment (up to 100 characters); see "Money" below | unproven and money: off unless `RM_WRITE_MONEY=1` and `RM_WRITE_UNPROVEN=1`; fake-verified only |
| `credit_tenant` | one credit to one tenant, dated today: same arguments, limits, marker and checks as `post_charge`; see "Money" below | unproven and money: fake-verified only |
| `set_recurring_charge` | one recurring charge (Frequency 1) of one tenant: `mode` add (a new row from the first day of a later month), amount (new amount) or end (a To date, today or later); see "Money" below | unproven and money: fake-verified only |
| `set_meter_reading` | the current reading and its date of one utility meter (a row of `/UtilityMeterReadings`); see "Meters" below | unproven: one reading written live 2026-12-11 (the read-back then flagged `ConcurrencyID`, which is no longer compared) |
| `add_meter` | one meter on one unit of a listed property: utility (linked to that property), meter number (unique), meter type (explicit), previous reading and date; see "Meter setup" below | unproven: fake-verified only |
| `set_meter_type` | one part of an MU-Plus meter type listed in `RM_WRITE_METER_TYPES`: units of measure, a new rate variable with its first dated rate, a new dated rate, a new calculation row (also inserted before `Post`), a new statement field, its comment (replaced, undoable), or with `edit` an existing calculation row, statement field or (before any posted reading) dated rate; see "Meter setup" below | unproven: adds (uom, comment, rate_variable, rate, calculation, statement_field) proven live 2026-12-11; edits and inserts fake-verified only |
| `set_meter_readings` | 2 to 25 `set_meter_reading` changes with one form, through the same batch path as `set_custom_fields` | unproven: fake-verified only |
| `post_charges` | 2 to 25 `post_charge` charges with one form that shows every charge and the total; the total is typed again; see "Money" below | unproven and money: fake-verified only |
| `write_batch` | 2 to 25 items `{tool, args}` of the single-row tools `set_custom_field`, `add_note`, `set_market_rent`, `set_unit_field`, `post_charge`, `credit_tenant`, `set_recurring_charge`, `set_meter_reading`, `add_meter`, mixed; each item checked exactly as its tool checks it (money and unproven switches per item; any item that cannot run refuses the whole batch before the form); one form with a table of every row; money items: the total of their amounts is typed again and `RM_WRITE_MAX_TOTAL` applies; written in order through the same path as `set_custom_fields` (re-read, read back, one log line per row with `batch`, `row`, `of` and that row's own `action`); the first failure stops the rest (`PARTLY WRITTEN`). Whole-property mode: instead of items, `property` (one PropertyID in `RM_WRITE_PROPERTIES`), `all` (`units` or `current_tenants`: `Status` Current), `tool` (`set_custom_field` or `add_note`) and `args`; the server lists the records (`GET /Units` or `/Tenants` filtered by `PropertyID`, each row's `PropertyID` and `Status` checked again), at most 100, in id order; notes already there are named and skipped, so a partly written run can be run again. One property per confirmation. Never batched: `post_utility_readings` (one posting, its own total), `comment_utility_charges` (follow-up steps of one posting), `set_meter_type` (company-wide; one call may be several steps), `undo_last_write`; `submeter_statement` is a read. `undo_last_write` after a batch: the whole batch in one form, each row by its own action, only when every row is undoable | verified on fakes only until a supervised live run: listed with `RM_WRITE=1` alone (like the verified tools it batches), but each item still needs its own tool's switches (`RM_WRITE_UNPROVEN`, `RM_WRITE_MONEY`); not yet run against Rent Manager |
| `post_utility_readings` | one posting of the entered readings of one utility in `RM_WRITE_UTILITIES` at one property: `POST /Utilities/PostUtilities`, dated today, no invoices, no zero charges; see "Posting utility readings" below | unproven and money: fake-verified only |
| `comment_utility_charges` | the comment of each charge one earlier utility posting made at one property (`property`, `utility` in `RM_WRITE_UTILITIES`, `posting`); the same one-line summary `post_utility_readings` sets after a posting; see "Posting utility readings" below | unproven: fake-verified only (a posted charge sent back whole has never been tried live) |
| `undo_last_write` | puts back the value the last logged `set_custom_field` / `set_unit_field` / `set_recurring_charge` amount or end write (or every row of a completely written `set_custom_fields` batch, in one form, newest first) replaced (`kind` and `id` together: that record's last write), through the same form (titled `Undo of the write made <time>`), only if the record still shows what that write left | verified live 2026-12-11 on custom fields |

Undoable: a written custom field, unit field or meter reading change (a reading only when it had a value) whose old value passes the action's own check (a unit number the GET leaves out reads 0 and is put back as 0).
Batch forms (`set_custom_fields`, `set_meter_readings`, `post_charges`, `write_batch`, a multi-step `set_meter_type`) show the rows as a Markdown table that also reads as plain text: `# | record | change | now | new`, `|` in a value escaped; a cell longer than 48 characters is cut and marked `... [n]`, and the full text of each such cell is listed once under the table. Per-row notes (usage, setup) follow the table as `Row n:`. The sentences under it are unchanged (already set, total, order, type the total again, cannot be undone).

Not undoable: notes and market rent (undoing them means deleting), charges and credits (voiding is never done here), an added recurring charge (removing it is a delete) and an end date set on a recurring charge that had none, a write that failed or got no answer, a batch not completely written, an undo (no redo), and log lines from before undo existed.

`custom_fields` (read) lists each field with the format it accepts. Text, list (dropdown), Yes/No, date and number fields are
writable; file, image, encrypted, checked-list and hyperlink fields are refused. A prospect field can be kept synchronized with a
tenant field (`ProspectUserDefinedFieldLink.IsSynchronized`; changing one changes the other): such a field, or one whose link
cannot be read, is refused and `custom_fields` marks it not writable. Seen live: no link comes back as `{}`, and a link can come
without `IsSynchronized` (then it cannot be read). The same holds from the tenant side: a tenant field that is the
`TenantUserDefinedFieldID` of a synchronized link, or of a link without `IsSynchronized`, is refused (a tenant write would also
change prospects, possibly on a property outside the allow-list). Tenant definitions show no link (seen live: `{}` even on linked
fields), so the link is read from the prospect definitions; if those cannot be read, or a link names no tenant field, every
tenant field is refused. Unit and property fields have no link and are not checked.

`market_rent` (read) lists a unit's market rent entries (from, to, amount, comment). An empty answer says "no entries, or this
login may not view market rent" (whether a login without the privilege gets an empty answer or a refusal is not known); an HTTP 403
names the privilege. `set_market_rent` refuses a From date in the
past (it changes vacancy-loss reports) and one before the unit's latest entry (no inserting into history). The read-back must find
the entry with that amount, exactly one entry without a To date, and, for a new entry, the earlier open entry ended the day before.

`note_categories` (read) lists the active note categories `add_note` may use for a kind of record. A category must be active and
be for "All" or the record's type (tenant and prospect: TenantProspect, unit: Unit, property: Property); a category without type
information is accepted and left to Rent Manager. The note sent holds only `HistoryCategoryID`, `Note`, `HistoryDate` (now,
local time) and `ParentID`: never a follow-up task, attachment, file, or the owner statement / payments tab / PO comment / pinned
/ locked flags.

**Note marker.** The text is sent with one more line, `[MCP test <m>]`, where `<m>` is the first 12 hex characters of a SHA-256
of record, category and text. Before proposing a note the server reads the record's notes and looks for `<m>` itself (it does
not trust the server-side filter): found means `ALREADY WRITTEN` and nothing is sent; a full page of 1000 notes means it cannot
prove there is none, so nothing is sent. The read-back after the write must find exactly one note with the marker and category.
So the same note is never added twice, also when Rent Manager stored it but its answer was lost.

## Money (off by default)
Money actions (`post_charge`, `post_charges`, `credit_tenant`, `set_recurring_charge`) need three settings in `.env` besides `RM_WRITE=1` and `RM_WRITE_PROPERTIES`:
```
RM_WRITE_MONEY=1
RM_WRITE_CHARGE_TYPES=<ChargeTypeID>[,<another>]   # empty or unset: every charge is refused
RM_WRITE_MAX_AMOUNT=<limit>                         # default 500
```
While unproven it also needs `RM_WRITE_UNPROVEN=1`. Without `RM_WRITE_MONEY=1` the tool is not listed and a call is refused
(`post_charge posts money and is switched off (RM_WRITE_MONEY).`).
- **The amount is typed again** (this two-field form, confirm plus the amount, has so far only been answered by the test harness, not
  seen in a Claude app). The form shows the tenant, the charge type by name and id, the amount, the date, the unit and the
  comment, and has a required field "Type the amount again" with no default. After the person confirms, the server compares what was
  typed with the amount (spaces, `$` and thousands commas are dropped; `12.5` equals `12.50`; three decimals, `1,00`, empty or
  anything else do not match). No match: `NOT WRITTEN: the amount typed again did not match <amount>. Nothing was sent.`, logged as
  declined with `reason: "amount mismatch"`. No argument can confirm or supply that amount. One charge per call; `post_charges` asks for the total instead.
- **Checks before the form:** amount above 0, at most 2 decimals, at most `RM_WRITE_MAX_AMOUNT`; the charge type (name matched without
  case, or id) is one of `RM_WRITE_CHARGE_TYPES` and active in `/ChargeTypes`; the unit is on one of the tenant's leases
  (`/Tenants/{id}/Leases`) whose property is the tenant's allow-listed property (left out: the tenant's only current lease unit).
- **Today only.** The date is today in local time; there is no date argument.
- **Marker.** The comment is sent as `[MCP test <m>] <comment>` (`<m>`: 12 hex characters of a SHA-256 of `Charges` or `Credits`, tenant, unit, charge type,
  amount, date and comment), the marker first so that a comment Rent Manager cuts short (its length limit is not known) keeps it. It
  shows in the tenant's ledger and statements. If a charge of the tenant already carries the marker the reply is `ALREADY WRITTEN` and
  nothing is sent: the identical charge cannot be posted twice on the same day.
- **Never sent twice.** The log line of every attempt carries the marker. Any earlier line with that marker and a result other than
  declined blocks the same charge before the form, whatever its read-back said: `NOT RUN: this same charge was sent before (<ts>, result
  <r>, id <ref or unknown>). Check the tenant's ledger in Rent Manager; to post another, change the comment.` The one exception: an
  HTTP 4xx/5xx whose text says "Insufficient privileges" after which no new charge appeared (logged `refused: true`).
- **Read-back.** Before the write the ids of all the tenant's charges dated today are read (`TransactionDate,ge,<today>`, kept by day
  here; not by marker). After it: exactly one new id, carrying the marker, its amount, charge type, date and unit as sent, and
  `/Tenants/{id}/Balance` moved by exactly the amount (compared in whole cents). One new charge that differs (marker missing, another
  field, the balance, or an HTTP error answer) is `WRITTEN BUT NOT AS EXPECTED: a new charge <id> exists (<what differs>). Do NOT post it
  again; check it in Rent Manager.`; more than one new id lists them the same way. No new charge: an ERROR saying what was read.
- **Not undoable here.** `undo_last_write` refuses a charge; it is reversed in Rent Manager. The DONE reply says so.
- `rm.ts` sends `POST /Tenants/{id}/Charges` only as one row whose `AccountID` is that tenant, with a `ChargeTypeID`, an `Amount`
  above 0 and no key outside `AccountID`, `ChargeTypeID`, `Amount`, `TransactionDate`, `Comment`, `UnitID`, `PropertyID` (so no
  `ChargeID`/`ID`, which would name a posted charge, and no allocations). Payments are not listed.
- The privilege: a live charge was refused "Insufficient privileges. Required privilege: Customer transactions." (admin screen
  Receivables > Tenant transactions); the API's privilege list has no such name, so `write_access` shows it UNKNOWN. Not known until
  a live charge: whether the balance moves for every charge type (a deposit-type charge may not).

### `credit_tenant`
Everything as `post_charge` (arguments, limits, today only, marker, `ALREADY WRITTEN`, the amount typed again, not undoable), on
`POST /Tenants/{id}/Credits`. The amount is sent positive (every credit read live has a positive `Amount`; the test property had none)
and never with `Allocations` or `Preallocations`. The form adds "Rent Manager applies a credit to the tenant's oldest open charge."
The read-back needs exactly one credit with the marker, amount, type, date and unit as sent, and the balance moved by minus the
amount. Which charge it was applied to is not reported. `rm.ts` sends it only as one row with the same keys as a charge (all of them
in `CreditModel`), `AccountID` the tenant in the path and an `Amount` above 0.

### `set_recurring_charge`
`POST /Tenants/{id}/RecurringCharges`. Before anything, the tenant's rows are read with `fields` naming every scalar field of
`RecurringChargeModel` (a plain GET leaves out defaults); that list is the snapshot. A row is refused when it is not the tenant's own
(`EntityType` not `Tenant` or `EntityKeyID` another record: inherited from a unit, property or unit type), calculated (`IsCalculated` or a
`Calculation`), a CAM charge (`CamRecurringChargeID` above 0), not `Frequency` 1 (the value of the test tenant's existing row; that 1 means monthly is assumed, not confirmed), or already ended (`ToDate` before today). The charge
type must be in `RM_WRITE_CHARGE_TYPES` and active in every mode.
- `add`: `charge_type`, `amount`, `unit` as for `post_charge`; `from` the first day of a month after the current one; optional `to`
  (not before `from`). One new row: `EntityType` Tenant, `EntityKeyID` the tenant, `UnitID`, `Frequency` 1, `ChargeTypeID`, `Amount`,
  `FromDate`, `ToDate` if given, `Comment` empty (no marker: the comment is copied onto every charge it posts). A row of the same type,
  unit, From date and amount is `ALREADY WRITTEN`. The amount is typed again. Not undoable.
- `amount`: `recurring_charge_id` and the new amount, typed again. The whole row is sent back as read with that change. Undoable
  (the old amount is typed again in the undo form).
- `end`: `recurring_charge_id` and `to` (today or later, not before its From date; moving an end date earlier or later is allowed).
  The whole row is sent back as read with that change. Nothing is typed again (no amount changes). Undoable only when the row had
  an end date (today or later) before; an empty one cannot be put back. A recurring charge is never deleted.
The form shows the tenant, the mode, the row (type name and id, unit, amount, from, to), old and new, and for `amount` / `end` "The
whole row is sent back as read (N fields)". The read-back reads the whole list again: every other row must be identical in every
field (whether a list POST replaces or drops the other rows is not known: `ALSO CHANGED: recurring charge <id> (<fields>)` /
`REMOVED: <id>`), no row may appear (for `add` exactly one), and the target must equal what was sent (dates by day, the amount in
cents). `amount` / `end` also read the row's child records (`GET /RecurringCharges/{id}` with the embeds `CreditAllocations` and
`RecurringChargeExceptions`, the model's saveable ones): a row with any (or with ones that cannot be read) is refused before the form,
since whether they survive the row being sent back is not proven; after the write they must still be none (`ALSO CHANGED: <embed> (n rows -> m rows)`).
That GET was seen live on the list route only (empty lists), not on `/RecurringCharges/{id}`. The server's stamps `CreateDate`, `CreateUserID`, `UpdateDate`, `UpdateUserID` are not compared. `rm.ts` sends it only as one row of
scalar keys from a fixed `RecurringChargeModel` list (no `CreditAllocations` or `RecurringChargeExceptions`, no stamps), `Frequency` 1,
a `ChargeTypeID`, an `Amount` of 0 or more, and `EntityKeyID` / `TenantID` (when present) the tenant in the path.

### `post_charges`
2 to 25 rows `{id, charge_type, amount, unit?, comment?}`, each checked exactly like `post_charge` (same plan: limits, charge types, unit, marker,
today only). One form lists every charge (`Now: (nothing: a new entry) -> <amount> <type> ... comment`), a line `Total: <sum>`, and a required
field "Type the total again" (compared like the single amount: whole cents, `$`, spaces and thousands commas dropped). A wrong total:
`NOT WRITTEN: the total typed again did not match <total>. Nothing was sent.`, every row logged declined. The total must also be at most
`RM_WRITE_MAX_TOTAL` (default 1000), checked before the form. The same charge twice (same tenant, unit, type, amount, comment: the same
marker) is refused; two different charges of one tenant are allowed. A row whose charge is already there (its marker found) is refused
(`already written ... Leave this row out`). After the confirmation the rows are written one at a time: each is planned again right before
its POST (so the balance it checks is read right before that row, also for a second row of the same tenant) and read back (one marked
charge, the balance moved by its amount). The first failure stops the rest: `PARTLY WRITTEN` (or `NOT WRITTEN`), each row's outcome, and the
sentence that this server cannot undo or void what it wrote. `undo_last_write` refuses a charge batch. No new write path: each row is one
`POST /Tenants/{id}/Charges`.

### What stays in Rent Manager after a money test
Every charge or credit posted and every recurring charge added stays; only the owner can remove it in Rent Manager. An added
recurring charge POSTS CHARGES from its From date unless it is removed or ended before then.

## Meters (`meters`, `set_meter_reading`, `set_meter_readings`)
A meter on a unit is one row of `/UtilityMeterReadings` (spec `UtilityMeterReadingModel`): utility, property, unit, meter number, meter
type, previous and current reading with dates, billing month/year, approval fields. A meter is added with `add_meter` ("Meter setup" below). Posting readings is `post_utility_readings` (below); swaps, estimates and off-cycle readings are not done by this server: they are done in the
program (Services > Meter Readings).
- `meters` (read, listed whenever writes are on): `property` or `unit`; that scope's rows read with `fields` naming every scalar field.
  None: "a meter is set up in the program: Services > Meter Readings ...".
- `set_meter_reading` `{id, reading, date?, allow_unusual?}`: changes only `CurrentReading` and `CurrentReadingDate` (default today). Like
  `set_unit_field` it is a collection-level write: `POST /UtilityMeterReadings` with the whole row as read (every scalar field by name, the
  server's stamps never sent, nulls left out). The engine names the record "meter <MeterNumber> (unit <UnitID>)" (the model has no Name)
  and checks the row's `PropertyID` against `RM_WRITE_PROPERTIES`.
- Refused before the form: a reading below the previous one (a meter that rolled over is done in the program), more than 4 decimals or
  negative; a date in the future or not after the previous reading's date; `IsPending` not false; `ApprovalStatus` not `NotSet`;
  `ServiceManagerIssueID` above 0 (a swap); `ReadingType` other than `NotSet` / `Standard`; no previous reading; a field this server does
  not know. The same reading and date: `NO CHANGE`.
- Unusual usage: the last (up to) 3 posted readings of the unit and utility (`/UtilityMeterReadingHistory`, linked by `UnitID` and
  `UtilityID`: the history has no meter id). A usage (reading minus previous) above 3 times their average consumption is refused unless
  `allow_unusual: true`; then the form says `UNUSUAL: usage <u> against an average of <a>`. No history: "No posted history to compare the
  usage with."
- The form: the meter, `Current reading`, Now (`<value> on <date>` or empty), New, the previous reading and date, the usage, the average or
  UNUSUAL line, the billing month/year and "The whole meter row is sent back as read (N fields)". A batch form shows these lines under each row.
- Read-back: the whole row identical except the two fields and the server's stamps (`ALSO CHANGED: <fields>`), the reading and date as
  sent, and the number of posted readings of the unit and utility unchanged (`POSTED: ...`: the save must not have posted anything).
  `ConcurrencyID` is sent back as read and never compared after a write (live 2026-12-11: Rent Manager raises it on every save; it was
  reported as ALSO CHANGED on a correct reading). The same holds for units and recurring charges. The `ConsumptionRange*` fields are compared.
- Child records: the meter is read with the saveable embeds `UtilityMeterLinkedReadings` and `UtilityReadingFileMap` (one object; null or
  `{}` = none). Any (or unreadable ones) refuses it before the form; after the write they must still be none. Unproven: no meter exists live.
- Undo: only when the old reading had a value (putting back an empty reading is not proven).
- `rm.ts` sends `POST /UtilityMeterReadings` only as one row with a positive `UtilityMeterReadingID` (a row without it would create a
  meter), keys from a fixed list of the model's scalar fields, scalar values only, and no query string (no `saveOptions`).

## Meter setup (`meter_types`, `add_meter`, `set_meter_type`)
Unproven (needs `RM_WRITE_UNPROVEN=1`). Meter types are company-wide, not on a property, so the property list cannot protect them: a meter
type is writable only when its id is in `RM_WRITE_METER_TYPES` (comma list; empty or unset = every meter type write refused). The engine
checks it before any action code (the type's `MeterTypeID` against that list, like `PropertyID` against `RM_WRITE_PROPERTIES`), and `rm.ts`
checks it again from the path or the row. Rows are added, or edited one row at a time (`edit`); nothing is ever deleted.
- `meter_types` (read, listed whenever writes are on; `id` optional): every type, Standard or MU-Plus. Standard: units, flat and minimum
  charge, variables, calculation. MU-Plus: units, date range option, every rate variable with all its dated rates, calculation rows, statement
  fields. Whole-list GETs of `/MeterTypes`, `/MeterTypesStandard`, `/MeterTypeStandardCalculations`, `/MeterTypeStandardVariables`, `/MeterTypesPlus`,
  `/MeterTypePlusRateVariables` (embed `MeterTypePlusRates`), `/MeterTypePlusCalculations`, `/MeterTypePlusStatementFields`, `/UtilityTypes`, `/UtilityUnitOfMeasures`.
- `add_meter` `{id (UnitID), utility, meter_number, meter_type, previous_reading, previous_date}`: `POST /UtilityMeterReadings` with ONE new row
  of exactly `UtilityID, PropertyID, UnitID, MeterNumber, MeterTypeID, UseDefaultMeterType (false), PreviousReading, PreviousReadingDate`. The
  unit's property must be in `RM_WRITE_PROPERTIES`; the utility must be linked to it (`/Utilities/{id}` embed `UtilityProperties`); the unit must
  have no meter for that utility (the same meter again: `ALREADY WRITTEN`); the meter number (up to 30 letters, digits, spaces, `. _ / -`) must
  not be used by any meter (compared without case). The property's default meter type cannot be read through the API, so the type is always
  given and `UseDefaultMeterType` is false. Which keys Rent Manager requires for a new row is not known (no row exists live to copy). The
  API has no DELETE for meter rows: the form says the meter cannot be removed. `rm.ts` sends a row without `UtilityMeterReadingID` only with
  those keys, positive ids, a meter number, `UseDefaultMeterType` false, a reading of 0 or more and a `PropertyID` in `RM_WRITE_PROPERTIES`
  (that the unit is on that property is checked by the engine's read, not by `rm.ts`). Read-back: the unit's one meter for the utility as sent.
- `set_meter_type` `{id (MeterTypeID), part, ...}` on an MU-Plus type (a standard type is not found under `/MeterTypesPlus`). Every part reads
  the type's rate variables (with their rates), calculation rows and statement fields first, shows them in the form, and after the write
  requires every one of them unchanged (server stamps aside) and exactly the one new row (an edit: that row as sent, no new row): anything
  else is `REMOVED` / `ALSO CHANGED` / `n new ...`.
  Posted readings of the type (`/UtilityMeterReadingHistory` by `MeterTypeID`) refuse every part except a NEW `rate` and `comment`; an empty answer may also mean
  the login cannot read history, and the form says so.
  - `uom` `{utility_type, uom}` (names or ids): `POST /MeterTypesPlus` with the type's whole row as read (scalar fields, stamps never sent)
    and `UtilityTypeID`, `DefaultUoM`, `BillingUoM` set (read and billed in the same unit; the unit must belong to the utility type in
    `/UtilityTypeUnitOfMeasures`). `DefaultUoM`/`BillingUoM` hold `UtilityUnitOfMeasureID`s (`/UtilityUnitOfMeasureConversions` pairs those ids).
    Only on a type with no units set and no child rows (whether children survive the row being sent back is not proven).
  - `rate_variable` `{variable, date, rate, low_income_rate?, description?}`: `POST /MeterTypesPlus/{id}/MeterTypePlusRateVariables` with
    `[{Name, MeterTypeID, MeterTypePlusRates: [{Date, StandardRate, LowIncomeRate?, Description?}]}]`. Name: a letter, then letters,
    digits or `_`, up to 30, not `C` or `Post`, not used by a variable or a result (without case).
  - `rate` `{variable, date, rate, ...}`: `POST /MeterTypePlusRateVariables/{variableId}/MeterTypePlusRates` (the spec's sub-resource of a rate
    variable) with ONE new row `[{MeterTypePlusRateVariableID, Date, StandardRate, LowIncomeRate?, Description?}]`; nothing existing is sent,
    so nothing existing can be overwritten. The variable is one the engine's own read found on this (listed) type. Refused: a date before the variable's latest rate, a date that has a
    rate already (the help's "enter rate changes in the last row"; to correct it use `edit`), a date on or before the last posted reading of the type.
    With `edit` (the rate's `MeterTypePlusRateID` or its date) and any of `rate`, `low_income_rate`, `description`, `date`: the SAME route with
    ONE row: the rate as read from `GET /MeterTypePlusRates/{id}` (`MeterTypePlusRateID`, `MeterTypePlusRateVariableID`, `Date`, `StandardRate`,
    `LowIncomeRate`, `Description` and the stamps `CreateUserID`, `CreateDate`, `UpdateUserID`, `UpdateDate`, `ConcurrencyID`) with only the
    changed keys different, null keys left out. Why the stamps: a rate posted without `UpdateDate` was refused live (below). Only while the type
    has NO posted readings (after that, billed history must stay explainable: add a new dated row). A date another rate of the variable has is refused.
  - `calculation` `{result, expression, order?, round?, rounding?, description?}`: `POST /MeterTypesPlus/{id}/MeterTypePlusCalculations` with
    `[{VariableName, Calculation, SortOrder, Round?, RoundingMethod?, Description?, MeterTypeID}]`. The
    expression may hold numbers, `C`, `+ - * /`, parentheses, `Rate('name')` / `RateBlend('name')` of an existing rate variable (single
    quotes, as the help says) and the results of earlier rows; nothing else. A result name equal to a rate variable's name ignoring case is
    refused (Rent Manager's own rule is not known); the message names the variable. The last row is `Post` (the posted amount); no row goes after it.
    Position: `order`, or by default the end (with a `Post` row: the free slot just below `Post`, else `Post`'s own). An occupied position is an
    INSERT: the rows from there up to the next gap move up by one first, the highest first, each its own one-row edit (its `SortOrder`), then
    the new row is added; one form lists every step, confirmed all or none, written in order like a batch, each step re-planned right before its
    write and read back; the first failure stops the rest. A stop half-way leaves a gap, and the same call again continues (a free slot is
    filled without moving anything). Every row is checked again in the new order (Post last, each expression naming only earlier results).
    With `edit` (the row's `MeterTypePlusCalculationID` or result name) and any of `expression`, `round`, `rounding`, `description`, `order`:
    the same route with ONE row, the row as read (`MeterTypePlusCalculationID`, `MeterTypeID`, `VariableName`, `Calculation`, `Round`,
    `RoundingMethod`, `Description`, `SortOrder`; the model has no stamps or `ConcurrencyID`), null keys left out, only the changed keys
    different. `order` with `edit` moves the row only to a FREE position (a swap would need a duplicate or a temporary slot: move the other one
    away first). Every row is checked again in the new order. A result name longer than 20 characters is refused up front (live: a
    22-character name was saved cut to 20; the API's model information gives no lengths). The result name is not changed (later rows and statement fields refer to it by
    name): refused, add a row with the new name instead.
  - `statement_field` `{value, title?, description?, order?}`: `POST /MeterTypesPlus/{id}/MeterTypePlusStatementFields` with
    `[{Description, Title, Value, SortOrder, MeterTypeID}]`. The tool writes `Value` as a bare result name: WRONG for printing. The first
    live statement (2026-12-11) printed the bare name as text over the centred Title. The help (Plus-Meter-Types.htm, Statements; Scripting/
    Metered-Utilities-Scripts.htm) says the three columns hold "text and scripts", left Description, centred Title, right Value, and a script is
    in brackets, e.g. `[Format(POST,"Currency")]`. Unproven fix (in the program, the type has posted readings): label in Description,
    Title empty, Value `[Format(<Result>,"Currency")]`. A `Title` equal to a rate variable's name ignoring
    case is refused up front (live: Rent Manager answered HTTP 500 "Unspecified Error"); the message suggests a category prefix. Default
    position: after the last line. With `edit` (the `MeterTypePlusStatementFieldID` or the title) and any of `title`, `description`, `value`
    (an existing result), `order`: ONE row as read with the changes. Positions: live 2026-12-11 Rent Manager renumbered the lines ITSELF
    when a line was added at a position (the lines numbered from there up to the line count moved up one; a line numbered above the count
    did not, so two lines ended on one number), so the tool sends only the one line with the wanted `SortOrder`, also to a taken position
    (moves included); the form says the others are renumbered by Rent Manager. The read-back compares the other lines' content and their
    order among themselves (not their numbers), checks an added line sits just before the line that held the first position at or after
    the one sent and an edited line holds the number sent (how Rent Manager makes room for a move is not seen live), reports `ORDER UNCLEAR` when two lines share a number, and the reply lists the lines in their order now. Two lines already on
    one number: refused before the form (fix it in the program). A move is not undone. Lengths of `Title`, `Description` and a rate
    variable's name are not known (the model gives none; the longest stored whole live: a 49-character title, a 14-character variable name).
    Calculation rows keep the step-by-step insert (Post moved up first): both live inserts put Post at the count + 1, outside any range
    Rent Manager would renumber, so whether it also renumbers calculation rows (an insert in the middle could then move rows twice) is not
    proven.
  - `comment` `{comment}`: the type's `Comments` (e.g. the links where the rates are published; up to 1000 characters, line breaks
    allowed, `''` clears), the whole row sent back as read like `uom`, and it may replace a comment (form Now/New; `undo_last_write` puts the
    old one back). Allowed with child rows present and after posting: the form lists the rows, and after the write the row and every child
    row must read the same (that a whole-row save keeps the children is not proven: run it live on a type with rows and see).
  - Edits: that Rent Manager treats a row sent with its own id on these routes as an UPDATE of that row is a guess (the spec has no separate
    update route; the same POST lists are documented as multi-row saves). If it adds a copy instead, the read-back reports `n new ...` and
    the reply is an ERROR; this server cannot delete the copy (remove it in the program). `undo_last_write` puts back a single edited row
    (the old values of the arguments given; not when an old value was empty, e.g. no rounding) only while the row still reads as the edit
    left it. An insert (several steps) and an added row are not undone. A rate variable is not renamed (posting the variable row has an unknown
    effect on its rates, and with its rates was refused live); rename it in the program.
  - Rates take up to 5 decimals (the model's `StandardRate` is a decimal; the help names no limit) and are compared to 5 decimals after.
  - `rm.ts`: `POST /MeterTypesPlus` and `POST /MeterTypesPlus/{id}/<MeterTypePlusRateVariables|MeterTypePlusCalculations|MeterTypePlusStatementFields>`
    only for a type in `RM_WRITE_METER_TYPES`, one row of that model's own keys (`MeterTypeID` the path's), a calculation or statement field
    new or with its own positive id, a rate variable only new (no id) with exactly its one first rate. `POST /MeterTypePlusRateVariables/{id}/MeterTypePlusRates`: one row of `MeterTypePlusRateVariableID`
    (the path's, if sent), `Date`, `StandardRate` (a number), `LowIncomeRate`, `Description` and no `MeterTypePlusRateID`; or an existing rate
    with its positive `MeterTypePlusRateID`, the path's `MeterTypePlusRateVariableID` and all five stamps. That path names no
    meter type, so `rm.ts` cannot re-check `RM_WRITE_METER_TYPES` there: the engine's read is the check. `/MeterTypePlusRates` and
    `/MeterTypesStandard` are not listed.
  - Live 2026-12-11 (one listed test type, no meters, no posted readings): `uom`, `comment` (the whole-row saves kept the child rows),
    `rate_variable` (5 decimals kept) and three `calculation` rows proven. Posting an EXISTING variable with its rates as read (with their
    `ConcurrencyID`) plus a new one was refused by Rent Manager: HTTP 500 "The update date is not set. The class may not have been properly
    loaded before attempting to save it."; nothing changed (read back). Then proven the same day on that type: `rate` (one new row under
    the variable via `/MeterTypePlusRateVariables/{id}/MeterTypePlusRates`), a NEGATIVE rate accepted (a credit line), ten `calculation` rows
    (nine charges and `Post`, their sum), seven `statement_field` rows. A statement field titled like a rate variable ignoring case ("Supply" vs
    variable `supply`) was refused, HTTP 500 "Unspecified Error" (now refused up front). Edits and inserts: not yet run live.
- Not built: deleting anything; renaming a rate variable or a result; editing the type row beyond units and comment; MU-Plus "Fixed Rates"; standard types (their calculation and flat or
  minimum charge sit on two different records, the type row being a whole-row write: left to the program); master meters (posting is `post_utility_readings`).

## Posting utility readings (`post_utility_readings`)
Money and unproven (`RM_WRITE_MONEY=1`, `RM_WRITE_UNPROVEN=1`) and `RM_WRITE_UTILITIES`. Arguments: `property`, `utility`, optional `units`
(1 to 25 UnitIDs; default every unit of the property with a current reading newer than its previous one for the utility), optional `memo`
(one line, up to 60 characters).
- Body (PROVEN: `GET /APIInformation/ModelInformation?name=PostUtilityModel`; the endpoint is a workflow endpoint returning a `Posting`, no
  save options exposed, so no query string): ONE object, sent once and never retried:
  `{PropertyIDs:[p], UtilityIDs:[u], UnitIDs:[...], PostDate:"<today>T00:00:00", UseCurrentReadingDate:false, PostZeroCharge:false,
  CreateInvoice:false, PostMoveOutReadingsOnly:false, Memo:"<memo> [MCP test <marker>]"}`. `Comment` is not sent (the help: the invoice's
  comment; no invoice is made). Where `Memo` lands is not known: live 2026-12-11 the charge's comment was empty (the help: "transaction memo").
- Refused before the form: utility not in `RM_WRITE_UTILITIES` or not linked to the property; a utility read through a source utility, or
  one another utility reads through (they post together); no reading to post; more than 25 units; a listed unit without a meter for the
  utility, with two, or without a newer current reading; a meter pending, in approval, linked to a service issue or not a standard reading;
  a unit without a current tenant (what Rent Manager does with a vacant unit is not known); a lease that began or ended in the reading
  period (who is charged then is not known); a meter type that cannot be previewed exactly; an expected charge of 0 or less; a total above
  `RM_WRITE_MAX_TOTAL` (default 1000).
- Preview (`web/src/engine/muplus.ts`, exact fractions): MU-Plus types only, date range `DayAfterPreviousReadThroughCurrentRead`, no minimum
  charge, not per day, read and billed in one unit, the meter not low income and with its own type (the property's default type cannot be
  read). Rows in order, each unrounded unless it rounds; `C`, numbers, + - * / ( ), earlier results, `Rate('x')` (the latest rate on or
  before the current reading date), `RateBlend('x')` (each day of the period at its rate, days before the first rate count 0: seen live),
  `Round` with `Nearest`, an exact half away from zero (live: a 500 kWh preview with four rows ending exactly on a half cent matched Rent
  Manager's amount only this way). `Post` must come out in whole cents. Anything else: "Rent Manager computes the amount", refused.
- The form: one line per unit (unit, tenant, previous -> current, consumption, expected charge), the total, the fixed options, units with a
  new reading left out (live 2026-12-11: `UnitIDs` limits the posting, a unit left out was not posted; the read-back still checks) and "This server cannot roll a posting back; that is
  done in Rent Manager." The person types the total again.
- Read-back (snapshot taken right before the write): the PostingID from the answer (or the new history rows); the new rows of
  `/UtilityMeterReadingHistory` for the utility must be exactly one per unit in scope, each naming a charge, the previewed tenant
  (`AccountID`) and the previewed amount; each tenant has exactly one new charge dated today with that id and the balance moved by it; each
  meter's previous reading is now the old current one. A unit posted outside the scope is `ALSO POSTED`; an amount one cent off is
  "POSTED, BUT the amount differs from the preview" with both numbers. `/UtilityReadingsHistories` is read and its new rows counted
  (what it holds is not proven). No posted reading read back is "nothing posted" only when the meters, each tenant's charges dated today
  and balances are unchanged too and the answer named no posting; otherwise "POSTED (probably), BUT the posted readings could not be read".
  An error answer whose read-back matches the preview exactly is DONE with a line `POSTED, although Rent Manager answered HTTP <s> (an error):
  "<UserMessage>"`, logged `written` (live 2026-12-11: HTTP 500 "Required privilege: Posting Rollback." and the posting made in full).
  An error answer proven to have left nothing (that check) does not block a corrected try; a posting that may have landed does. No answer: not retried; the same things are read and reported. The marker (property, utility, each meter's
  id, reading and date) is logged: the same readings are never proposed again.
- `rm.ts`: `POST /Utilities/PostUtilities` only as one object of the model's keys: one PropertyID in `RM_WRITE_PROPERTIES`, one UtilityID in
  `RM_WRITE_UTILITIES`, 1 to 25 distinct UnitIDs, a PostDate, the four flags exactly false, Memo/Comment text; no query string.
- Never: a rollback (`Postings/RollbackPosting`, `PartialUtilityChargeRollback`), invoices, zero charges. Corrections are done in Rent Manager.

### The charge's comment (after the posting; `comment_utility_charges` for an earlier one)
Unproven (`RM_WRITE_UNPROVEN=1`; without it the form says comments are not set). The posting's `Memo` does not land in the charge's comment
(live 2026-12-11) and `Memo`/`Comment` of `PostUtilityModel` are one text for the whole posting, so each charge is edited after the posting:
- Text (shown in the posting's form, no second form): `[MCP test <posting marker>] <usage> <unit> (<previous> on <date> to <current> on <date>) x <rate total>/<unit> + <fixed> fixed = <charge>`.
  Rate total = the sum of the per-unit rates (the slope of `Post` with rounding left out); fixed = the charge at 0 usage (rows rounded). The
  type must be a straight line in `C` (rows unrounded at 0, C and 2C on one line), else the text is `<usage> (...), charge <charge>`. When the
  rows round apart so that usage x rate misses the usage part, the usage part is named: `x 0.00999/kWh (5.01, lines rounded separately)`.
  A blended rate that needs more than 6 decimals is shown `about 0.123457`.
- Only after the posting read back exactly as previewed. Per new charge: `GET /Charges/{id}` with every scalar field named; it must be that
  tenant, unit and property, the utility's charge type and the posted amount, with an empty comment (a comment someone wrote is never
  replaced; the same text already there is skipped). Sent: `POST /Tenants/{tenant}/Charges` with that row, every field as read (nulls left
  out, no stamps), only `Comment` new. Read back: every field the same except `Comment` (else `ALSO CHANGED: <fields>`), the tenant's charges
  from that date on and the balance unchanged.
- A failure is a line `POSTED; comment not set: ...` in the DONE reply (`CHECK THAT CHARGE IN RENT MANAGER` when something else changed);
  the posting is already logged, so it is never posted again. Each comment write is logged as `comment_utility_charges`. Not undone here.
- `comment_utility_charges` (property, utility, posting): the posting's charges on that property recomputed from the history rows and the
  meter type; a charge whose posted amount differs from the recomputed one is refused (the text would be wrong); one form, written in order.
  Its marker is `hash(posting)`, not the posting's own.
- `rm.ts`: `POST /Tenants/{id}/Charges` with a `ChargeID` only as one row of `ChargeModel`'s scalar keys (no stamps, `ID`, `MetaTag`,
  allocations), `AccountID` = the path's tenant, a `PropertyID` in `RM_WRITE_PROPERTIES`, an amount above 0 and a comment
  `[MCP test <12 hex>] <one line up to 200>`. That it is a utility posting's charge of the utility's charge type is the engine's check (`rm.ts`
  cannot know). Credits are never edited.
- To prove it live: `comment_utility_charges(property, utility, posting)` on a posting of the test property (see the reply's posting id).

## Submeter statement (`submeter_statement`, read-only)
A tenant statement PDF per tenant for one month, from GETs only, in the write door's read tools (like `meters`). Arguments: `property`,
`utility`, optional `units`, optional `month` (YYYY-MM, default the month of the latest posting). Tenants = those with a posted reading
(`/UtilityMeterReadingHistory`, fields named: a 0 reading is left out without) of the utility at the property in that month.
- Account summary from `/Tenants/{id}/Transactions` (fields named): previous balance (before the month), new charges (type Charge),
  payments and credits (the other types, negative as read), balance due. All transactions must add up to `/Tenants/{id}/Balance`;
  otherwise the reply and the PDF say the figures could not be checked. Later transactions: the PDF names today's balance.
- Per posted reading: meter, unit, service period (the day after the previous reading to the current one), readings, usage and the posted
  charge; the meter type's statement lines (a line's `Value` naming exactly one calculation result, also inside a script such as
  `[Format(X,"Currency")]`; a line showing `Post` or a subtotal is left out, it would count twice), grouped by the title's `Category - ` prefix with a subtotal per group; rate and quantity on lines that are
  rate x usage. Rows in `Post` no statement line shows are one line `Other: Not on the statement setup: <names>`. The itemised total is the
  recomputed `Post`; a posted charge that differs (a type changed since) is flagged on the PDF and in the reply.
- Footer: the rates in effect for the period and the meter type's comment (the rate sources). One PDF per tenant in the user's out folder
  (hosted: download links like `report_pdf`). The PDF is drawn by `web/src/engine/statement_pdf.ts` (Helvetica, Letter, wrapped text; no package).

## Collection-level writes (`set_unit_field`)
Rent Manager has no per-unit route to change a unit: only `POST /Units` with a list. A row without `UnitID` CREATES a unit (the
login holds Units: Add), and a row for an existing unit REPLACES it: every field not sent is cleared (seen live). So the write
sends the whole row. The plan reads `GET /Units/{id}` with `fields` naming every scalar field of `UnitModel` (no embeds; children below): without
`fields` Rent Manager leaves out defaults (0, -1, false, `NotSet`, `Normal`; seen live), with it they come back, so nothing is left to
the server's default. That read is both the body and the snapshot; the confirmed call runs the plan again, so the body is built from
the read right before the write. The body is every field of that read with a value (not null), with the one field changed, except
the server's stamps `CreateDate`, `CreateUserID`, `UpdateDate`, `UpdateUserID` and the server-set `IsVacant` and
`LastSuccessfulOnlineListingsPosting` (the spec has no read-only flag for unit fields; these two are never sent but are compared). A key in the read that is not a scalar field of
`UnitModel` (or holds a nested value) stops it before the form: `unit N has a field this server does not know (<key>); not written`.
`Name`, `PropertyID` and `UnitTypeID` must be readable and `PropertyID` must be the allow-listed property, also before the form.
The form names the record, field, Now and New, plus `The whole unit row is sent back as read (N fields), Rent Manager replaces the row.`
Between that last read and the POST there is an unavoidable gap: a change made in Rent Manager in the same second by someone else could be overwritten.

A field the read returns as null is left out of the body (the replace clears it to null, and the read-back checks it is still null).
`Bedrooms`, `Bathrooms` and `SquareFootage` are not nullable in the spec (live, an empty one reads 0): they can be set to 0 and an
undo puts back 0; `''` is not accepted for them.

The engine (`collectionPost` actions) requires the path to be exactly `/<collection>` and exactly one change item, an object whose
`UnitID` is the confirmed unit and whose `PropertyID` is its allow-listed property, every value text, a finite number or true/false.
`rm.ts` refuses `POST /Units` unless the body is a list of one row with a positive whole `UnitID`, `PropertyID` and `UnitTypeID`, a
non-empty `Name`, only keys from a hand-written list of `UnitModel` scalar fields (without the server's stamps, `IsVacant` and
`LastSuccessfulOnlineListingsPosting`) and no nested or
null value; the path pattern allows no query string. If Rent Manager's answer lists any row other than exactly that unit, the write is
reported as `UNEXPECTED ... (possible create)` and logged as failed. The read-back compares every key of the row before with the row
after (null and not returned count as the same), except the changed field and the server's stamps: any difference is reported as
`ALSO CHANGED: <fields>` and the write counts as failed.

Child records are never sent, but a row replace might touch them, so they are compared too: before the write and after it one
`GET /Units/{id}?embeds=<E>&fields=UnitID,<E>` with `<E>` every saveable embed of `UnitModel` (Addresses, HistoryNotes,
HistorySystemNotes, Images, MarketRent, RecurringCharges, UnitAmenities, UnitDefaultSecurityDeposits, UnitProhibitedRVTypes,
UnitStatuses, UserDefinedValues; seen live: each comes back whole, `[]` when empty). Per embed the rows' JSON is compared as a sorted
set: any difference is `ALSO CHANGED: <Embed> (n rows -> m rows)` (failed). HistorySystemNotes may only gain rows (Rent Manager may log
the edit there); not seen live: after the whole-row writes of 2026-12-11 the test unit had the same single system note as its untouched
sibling. An embed that cannot be read stops the write before the form.

## What the login may do
`write_access` (read-only, write mode only) and the doctor's section "Write test: what this login may change" (only with
`RM_WRITE=1`) give the same report: one line per write action this server has or plans, OK / MISSING / UNKNOWN, each with how
sure the requirement is (proven by a live write, expected from the privilege's name, or unknown). A MISSING line names what to
turn on in Rent Manager (`enable "<privilege>": <Edit|Add|On> (privilege group <group>)`). Where Rent Manager's admin screen names
the privilege differently and the name is known, it follows the API name, e.g. `"Customers": Edit (admin screen: Tenants / Prospects > Tenants)`. It also lists the properties the
login reaches and which are in `RM_WRITE_PROPERTIES`, and privileges the login holds that this server never needs and that are
risky (custom field definitions, security deposit interest, utility rollback, any Delete). It only reads
(`/Current/EffectiveUserPrivileges`, `/Privileges`, `/Properties`). The table is in `web/src/engine/access.ts`. In the doctor a
MISSING available action is a WARN, never a FAIL; planned actions are printed without a tag.

## The rules every write follows (`web/src/engine/write.ts`, `runWrite`)
Every write action runs through one engine. An action only names the kinds of record it takes, its path, the parent key, its input
checks, its reads, the body rows, how to read the result back, and "no change" / "already written". It gets GETs and the clock,
never the write function, the form answers or the log.
1. `rm.ts` sends a non-GET only when the client was built with `writes: true` AND `METHOD /path` matches a pattern in `WRITE_PATHS`.
   That list is written by hand, one line per write. It is never built from the API structure. The engine also refuses a path
   that is not under `/<collection>/<id>/` of the confirmed record.
2. The record is read (`Name`, `PropertyID`; an action whose model has no `Name` names the fields it reads instead, e.g. a meter's `MeterNumber`, `UnitID`); its property must be in `RM_WRITE_PROPERTIES` (an empty list means nothing is
   writable). This runs before any action code.
3. The input is checked against live definitions (custom field formats, note categories) before anything is proposed.
4. A person confirms in a form (MCP elicitation) written by the engine: the record, then per change what, `Now:` and `New:`. The
   confirmation is tied to exactly that change and to the number of earlier logged attempts of it: if the stored value changed,
   or the same change was already sent once, the person is asked again (a replayed approval cannot send twice). A second
   identical call while one is being written is refused. A client that cannot show forms gets an error and nothing is written.
   There is no `confirm` argument.
5. The record is read again right before the write and read back after it. Writes are never retried. If Rent Manager does not
   answer, the reply says the change may have been written and what Rent Manager shows now. A refusal quotes Rent Manager's
   answer (it names the missing privilege).
6. Every attempt (declined, failed, no answer, written) is one line in `local/write_log.jsonl` with the old and new value (and the
   new record's id for a note or charge; a charge's or credit's marker; `refused: true` for a privilege refusal that left nothing). "No change" and "already written" send nothing and are not logged.

## Verified live (unit custom fields, 2026-12-10)
- Body `[{UserDefinedValueID?, UserDefinedFieldID, ParentID, Value}]` to `/Units/{id}/UserDefinedValues` is accepted (HTTP 200).
- An empty `Value` clears a field. Dates are accepted and stored as `YYYY/M/D`.

## Verified live (notes, 2026-12-10)
- Body `[{HistoryCategoryID, Note, HistoryDate, ParentID}]` to `/Units/{id}/HistoryNotes` and `/Tenants/{id}/HistoryNotes` is accepted
  (HTTP 200) with "<X> History / Notes": Add; the tenant note worked without Customers: Edit.
- Categories whose name contains "TWA", "portal" or "tenant web" may be shown to tenants in the web portal: `add_note` refuses them
  and `note_categories` does not list them.

## Not verified yet
- Which Claude apps show the confirmation form. Only the SDK's test client has been tried; Claude Code, Claude Desktop and Cowork
  must each be tried by a person.
- Market rent: does Rent Manager end the earlier open entry itself when a new one is POSTed (the program does)? Only a live write
  tells. If it does not, the read-back fails and the change is reported as an error; the fix would be a second item in the same
  POST that sets the earlier entry's To date.
