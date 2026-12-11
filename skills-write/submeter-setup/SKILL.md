---
name: submeter-setup
description: "Use when the user wants electricity submeters set up in Rent Manager: an MU-Plus meter type with dated rates and a meter on each tenant unit."
---

# Submeter setup

## When to use
- "Set up submeters for <property>", "Add a meter for a new unit", "The electric company changed its rate."
- Read write-basics first. These tools are unproven and may be switched off.

## Two kinds of meter type
- Standard: one formula (`C * rate`) plus flat and minimum charge; no rate history. This server does not change them.
- MU-Plus: rate variables with dated rates and calculation rows ending in `Post` (the billed amount). Use this when rates follow the electric company.

## Steps
1. `meter_types`: see what exists. The type must be MU-Plus and listed in RM_WRITE_METER_TYPES (a person creates it in the program).
2. `set_meter_type part=uom` (e.g. utility_type Electric, uom kWh), once, before anything else.
3. One `set_meter_type part=rate_variable` per rate or fee: name, start date, value (up to 5 decimals).
4. `set_meter_type part=calculation`, in order, e.g. `Energy = C * RateBlend('energy')`, then a last row `Post = Energy + Rate('fee')` (round 2).
5. Optional `part=statement_field` per line the tenant statement should show. A title may not equal a rate variable's name (e.g. use "Supply - Supply Charge", not "Supply").
6. Per unit: `add_meter` (unit, utility, meter number, meter type, previous reading and date). Check with `meters(property=<id>)`.
7. A rate change later: `set_meter_type part=rate` with the new start date (a future date is fine). Keep where the rates come from in `part=comment`.
8. Restructure (one call per change, lowest risk first): retitle or move a statement line with `part=statement_field edit=<id or title>`;
   add a subtotal before `Post` with `part=calculation` (it goes before Post by default; Post moves up; the form lists each step);
   change a row with `part=calculation edit=<id or result>` (expression, round, description, or order to a free position). A wrongly typed rate
   is corrected with `part=rate edit=<rate id or date>` only while no reading has been posted; after that add a new dated rate instead.

## Rules
- Use the user's numbers only; show them back before each call.
- Master and solar meters are tracked only, never billed: no meter row on a tenant unit for them, no meter type that charges them.
- Report a write only when the reply starts with DONE.

## Not possible here
- Deleting anything (a meter, type, rate, row or field); renaming a rate variable or a result; editing a rate once readings are posted; posting; master meters. A meter cannot be removed through the API.
