---
name: write-basics
description: "Use when the user asks to change anything in Rent Manager. How every write works here: read first, call the write tool, the user confirms in a form, and what each reply means."
---

# Write basics (how every write works)

## When to use
- The user asks to add, change, set, post, end or undo anything in Rent Manager.
- Read this first; then read the guide for the specific write (add-a-note, change-custom-fields, post-a-charge, recurring-charges, market-rent). Several changes in one request: batch-or-single.

## Steps
1. Find the record (resolve or query) and read its current value first. Say what you found.
2. Call the write tool with exact values. The server checks them and shows the user a form with the old and the new value.
3. The user confirms in the form. You can never confirm for the user, and no argument can.
4. Read the reply. Only say it was done when the reply starts with DONE.
5. If the user wants it put back, call undo_last_write (with kind and id for one record's last write).
6. If a write is refused (for example "Insufficient privileges"), call write_access. It shows what this login may do and which privilege is missing.

## Rules
- DONE: written and read back. Report it.
- ALREADY WRITTEN: the value was there before; nothing was sent.
- PARTLY WRITTEN: a batch stopped part way; the reply lists each row. Report exactly which rows were written.
- NOT SENT / NOT WRITTEN: nothing was written. Say so and why.
- Writes work only on the allow-listed property. Others are refused.
- One change per single-tool call. Several changes asked together: ONE write_batch (2 to 25 items, mixed tools), one confirmation; see batch-or-single.
- Never retry after an unclear reply. Read the record again first.

## Not possible here
- Undo of notes, market rent, charges, credits, an added recurring charge, or an undo itself.
- Deleting anything.
- Changing a record on a property outside the allow-list.
