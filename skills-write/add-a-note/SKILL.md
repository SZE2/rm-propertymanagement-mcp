---
name: add-a-note
description: "Use when the user wants to add a history note to a tenant, unit, property or prospect."
---

# Add a note

## When to use
- "Add a note to <tenant> that ...", "Log this on the unit."
- Read write-basics first.

## Steps
1. Resolve the record (resolve or query) and get its id. kind is tenant, unit, property or prospect.
2. Call note_categories (with kind) and pick the category by its exact name or id. Ask the user if several fit.
3. Call add_note(kind, id, category, text). Text is up to 2000 characters.
4. The user confirms in the form (record, category, text).
5. Report only when the reply starts with DONE.
6. Several notes in one request: ONE write_batch with add_note items (2 to 25), or the same note on every unit or current tenant of one property: write_batch(property, all, tool="add_note", args={category, text}). See batch-or-single.

## Rules
- Use an active category that fits the record type.
- The same note is never added twice: a repeat says ALREADY WRITTEN.
- Put only what the user asked for in the text. No guesses.
- Categories that may show in the tenant web portal are refused.

## Not possible here
- Undo or delete a note. Notes stay until a person removes them in Rent Manager. Tell the user before you add it.
- Follow-up tasks, attachments or files on a note.
