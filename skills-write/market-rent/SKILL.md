---
name: market-rent
description: "Use when the user wants to see or set the market rent of a unit from a date."
---

# Market rent

## When to use
- "What is the market rent history of <unit>?", "Set the market rent of <unit> to ... from <date>."
- Read write-basics first.

## Steps
1. Resolve the unit and get its UnitID.
2. Call market_rent(id). The row without a To date is in effect now and after. Show the user the rows.
3. Call set_market_rent(id, amount, from, comment). from is YYYY-MM-DD, today or later. amount is above 0, at most 100000, up to 2 decimals. comment is optional, one line.
4. The user confirms in the form (amount in effect on that date and the new one).
5. Report only when the reply starts with DONE.

## Rules
- A date after the latest row adds a row. The latest row's own date changes that row. An earlier date is refused.
- A past date is refused (it changes vacancy-loss reports).
- An empty market_rent answer can mean no rows or no view privilege.
- A refusal naming a privilege: call write_access and tell the user what to enable in Rent Manager.

## Not possible here
- Delete a market rent row.
- Undo (it would mean deleting). Correct it with a new set_market_rent or in Rent Manager.
