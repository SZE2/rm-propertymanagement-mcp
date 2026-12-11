---
name: batch-or-single
description: "Use when the user asks for more than one change in Rent Manager in one request (several records, several fields, a note on many units, mixed changes), or for the same change on every unit or current tenant of a property."
---

# Batch or single

## When to use
- "Add this note to units 3, 5 and 9", "Set Renovated to Yes on these units and add a note to each", "Put this note on every unit of <property>".
- Read write-basics first.

## Steps
1. Collect every change the user asked for in this request. Read each record first (resolve, custom_fields, note_categories, market_rent ...) as the single tool's guide says.
2. One change: call its single tool (add_note, set_custom_field, ...).
3. 2 to 25 changes: call write_batch ONCE with items [{tool, args}, ...]. Each args is exactly what the single tool takes. Tools may be mixed (notes, custom fields, a market rent, charges ...). The user gets ONE form with a table of every row and confirms all or none.
4. The same change on every unit or every current tenant of ONE property: write_batch(property, all="units" or "current_tenants", tool="add_note" or "set_custom_field", args={category, text} or {field, value}). The server lists the records itself and shows each in the form (at most 100). One property per confirmation.
5. Read the reply:
   - DONE: every row written and read back.
   - PARTLY WRITTEN: rows before the failure were written, the failed row says why, the rest were NOT SENT. Tell the user exactly which rows were written and which not. Do not retry blindly: read the records again first.
   - NOT WRITTEN / NOT RUN: nothing was written; say why. If one item is refused, the whole batch is refused before the form: fix or drop that item (ask the user) and send the batch again.
6. Notes on a whole property after a partial write: run the same call again; notes already there are skipped.

## Rules
- Never split one request into many confirmations. Several changes asked together go in one write_batch.
- Never add changes the user did not ask for to a batch, and never merge separate requests the user has not confirmed together.
- Money items (post_charge, credit_tenant, set_recurring_charge amounts): the user types the TOTAL of the amounts again; the total limit applies to the whole batch.
- Several properties or the whole portfolio: one write_batch per property, each confirmed by the user. Say so to the user.
- The specific batch tools (set_custom_fields, set_meter_readings, post_charges) still work; write_batch does the same and more.

## Not possible here
- post_utility_readings, comment_utility_charges, set_meter_type and undo_last_write are never in a batch: call them alone. submeter_statement is a read (a PDF), not a write.
- More than 25 listed items, or more than 100 records of one property: split it.
- Undo: undo_last_write puts back a whole completely written batch in one form only when every row is undoable (custom fields, unit fields, meter readings, recurring charge amount or end). Notes, charges, credits, market rent and added rows are not undone.
