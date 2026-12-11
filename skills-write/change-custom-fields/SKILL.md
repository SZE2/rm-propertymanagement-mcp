---
name: change-custom-fields
description: "Use when the user wants to set, change or clear a custom (user-defined) field of a tenant, unit, property or prospect, one or many."
---

# Change custom fields

## When to use
- "Set <field> to <value> for <unit>", "Clear the <field> of <tenant>."
- Many records at once ("mark these 8 units renovated").
- Read write-basics first.

## Steps
1. Call custom_fields(kind, id, contains) for the exact field name and the format it accepts (text, list choice, Yes/No, date, number). With id it also shows the current value.
2. Check the new value fits the format: dates YYYY-MM-DD, Yes/No fields Yes or No, list fields one of the listed choices.
3. One record: set_custom_field(kind, id, field, value). value="" clears the field.
4. 2 to 25 records: set_custom_fields(changes=[{kind, id, field, value}, ...]), or write_batch when the request also has other changes. One form, confirmed all or none.
   Every unit or current tenant of ONE property: write_batch(property, all="units" or "current_tenants", tool="set_custom_field", args={field, value}) (at most 100; one property per confirmation).
5. The user confirms. Report only when the reply starts with DONE. For a batch, PARTLY WRITTEN lists each row.
6. To put it back: undo_last_write (kind and id for one record). A whole completely written batch is undone in one form.

## Rules
- Use the field's exact name or its id from custom_fields.
- Show the user old and new value before you call.
- Rows already at the value are named, not written.

## Not possible here
- Fields kept synchronized between prospects and tenants (changing one would change the other): refused. custom_fields marks them not writable.
- File, image, encrypted, checked-list and hyperlink fields.
- More than 25 listed rows, or more than 100 records of one property: split it.
- Several properties in one confirmation: one call per property.
