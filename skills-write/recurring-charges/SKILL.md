---
name: recurring-charges
description: "Use when the user wants to add a recurring charge to a tenant, change its amount, or end it."
---

# Recurring charges

## When to use
- "Start a monthly <fee> for <tenant> from <month>", "Raise this recurring charge to ...", "Stop this charge."
- Read write-basics first. Money tools may be switched off.

## Steps
1. Resolve the tenant. Read its recurring charges first: query Tenants/<id>/RecurringCharges. Note the RecurringChargeID, amount, From and To dates.
2. Call set_recurring_charge(id, mode, ...):
   - mode add: charge_type, amount, from (the first day of a later month, YYYY-MM-DD), optional unit and to.
   - mode amount: recurring_charge_id and the new amount.
   - mode end: recurring_charge_id and to (YYYY-MM-DD, the last date it runs).
3. The user confirms in the form (and types the amount again for add and amount).
4. Report only when the reply starts with DONE.

## Rules
- Ending sets a To date. It never deletes the row.
- Frequency is monthly (1) only.
- Do not guess the recurring_charge_id. Take it from the read.

## Not possible here
- Delete a recurring charge. Ending it is the way; removal is done in Rent Manager.
- Undo of an added row. An amount or an end date that had a value before can be put back with undo_last_write.
