---
name: post-a-charge
description: "Use when the user wants to post a charge or a credit to a tenant's ledger, one or several."
---

# Post a charge or credit

## When to use
- "Charge <tenant> a late fee", "Give <tenant> a credit."
- Several charges in one go.
- Read write-basics first. Money tools may be switched off; if a call says so, tell the user.

## Steps
1. Resolve the tenant and read the current ledger (balance and recent charges) so you do not double-post.
2. Pick the charge type: the exact name or ChargeTypeID of an active type this server allows.
3. One charge: post_charge(id, charge_type, amount, unit, comment). unit may be left out when the tenant has one lease unit. comment is one line, up to 100 characters.
4. Several (2 to 25): post_charges(changes=[{id, charge_type, amount, ...}, ...]).
5. A credit: credit_tenant with the same arguments.
6. The user confirms in a form and types the amount again (for post_charges, the total). You cannot supply it.
7. Report only when the reply starts with DONE. After PARTLY WRITTEN, state which rows were posted.

## Rules
- Dated today only. No other date.
- The amount is above 0 and within the server's limit.
- After any unclear reply, never retry. Read the ledger first and see what is there.

## Not possible here
- Undo. Charges and credits are never voided or deleted here. A person corrects them in Rent Manager.
- Back-dated or future-dated charges.
