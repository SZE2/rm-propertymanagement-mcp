---
name: submeter-setup
description: "Use when the user asks how electricity submeters are set up in Rent Manager or wants a meter added. STUB: to be completed after the first live meter test."
---

# Submeter setup

STUB: to be completed after the first live meter test.

## When to use
- "Set up submeters for <property>", "Add a meter for a new unit."

## Steps
The owner's model: a property has a utility master meter, a solar meter, and one submeter per tenant unit.
- Tenant submeters are billed monthly per kWh plus other approved fees.
- The master and solar meters are tracked only and never billed.

Today a person sets this up in the Rent Manager program:
1. Add the utility.
2. Add the meter type with the rate.
3. Link the utility to the property.
4. Add one meter per unit under Services > Meter Readings.

Use meters(property=<id>) to check what exists afterwards.

## Rules
- Read meters first. Do not assume a unit has a meter.
- Say plainly what is done by a person and what you can check.

## Not possible here
- This server cannot add a meter, a utility or a meter type yet.
- Changing rates or fees.
