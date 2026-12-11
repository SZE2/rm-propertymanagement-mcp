# Write test (branch `write/udf`)

A limited test of changing Rent Manager data. Not released. It runs locally over stdio, or on a separate hosted beta service
(docs/HOSTING.md, "Hosted write beta"). The read-only server is unchanged when `RM_WRITE` is not set.

## Turn it on (a separate folder with its own `.env` for a separate Rent Manager user)
```
RM_WRITE=1
RM_WRITE_PROPERTIES=<PropertyID of the test property>[,<another>]
```
`RM_WRITE_UNPROVEN=1` also offers the actions marked unproven below (the supervised first test); without it they are not listed and refuse to run.

**Before each live test:** `.env` must not keep `RM_WRITE_UNPROVEN`, `RM_WRITE_MONEY`, `RM_WRITE_CHARGE_TYPES` or any `RM_WRITE_MAX_*` line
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
| `set_meter_reading` | the current reading and its date of one utility meter (a row of `/UtilityMeterReadings`); see "Meters" below | unproven: fake-verified only (no meter exists live yet) |
| `set_meter_readings` | 2 to 25 `set_meter_reading` changes with one form, through the same batch path as `set_custom_fields` | unproven: fake-verified only |
| `post_charges` | 2 to 25 `post_charge` charges with one form that shows every charge and the total; the total is typed again; see "Money" below | unproven and money: fake-verified only |
| `undo_last_write` | puts back the value the last logged `set_custom_field` / `set_unit_field` / `set_recurring_charge` amount or end write (or every row of a completely written `set_custom_fields` batch, in one form, newest first) replaced (`kind` and `id` together: that record's last write), through the same form (titled `Undo of the write made <time>`), only if the record still shows what that write left | verified live 2026-12-11 on custom fields |

Undoable: a written custom field, unit field or meter reading change (a reading only when it had a value) whose old value passes the action's own check (a unit number the GET leaves out reads 0 and is put back as 0).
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
type, previous and current reading with dates, billing month/year, approval fields. Creating a meter, posting readings (the API offers only
the workflow endpoint `/Utilities/PostUtilities`), swaps, estimates and off-cycle readings are not done by this server: they are done in the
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
  `ConcurrencyID` and the `ConsumptionRange*` fields are compared; if Rent Manager changes them on a save, the first live write will say so.
- Child records: the meter is read with the saveable embeds `UtilityMeterLinkedReadings` and `UtilityReadingFileMap` (one object; null or
  `{}` = none). Any (or unreadable ones) refuses it before the form; after the write they must still be none. Unproven: no meter exists live.
- Undo: only when the old reading had a value (putting back an empty reading is not proven).
- `rm.ts` sends `POST /UtilityMeterReadings` only as one row with a positive `UtilityMeterReadingID` (a row without it would create a
  meter), keys from a fixed list of the model's scalar fields, scalar values only, and no query string (no `saveOptions`).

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
