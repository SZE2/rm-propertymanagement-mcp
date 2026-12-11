---
name: submeter-monthly-billing
description: "Use when the user wants to enter the monthly electricity submeter readings and check them before billing. STUB: to be completed after the first live meter test."
---

# Submeter monthly billing

STUB: to be completed after the first live meter test.

## When to use
- "Enter this month's meter readings for <property>."
- Read write-basics first. Meter tools may be switched off.

## Steps
1. List the meters: meters(property=<id>) gives id, unit, meter number, type, previous reading and date, current reading.
2. Get the current readings from the user.
3. Check before anything is written:
   - current is not below previous;
   - consumption is not far off the last months;
   - every occupied unit has a reading.
4. Show the user a table: unit / previous / current / consumption. Ask them to confirm it.
5. Enter them: set_meter_reading(id, reading, date) for one, set_meter_readings(changes=[...]) for 2 to 25. date is YYYY-MM-DD, default today. Set allow_unusual=true only after the user confirmed an unusual value is right.
6. Report only when the reply starts with DONE.

## Rules
- Never bill the master or solar meter. Only tenant submeters are billed.
- Do not write a reading the checks flag until the user has said it is right.

## Not possible here
- Posting the charges. That is done in the program: Post Utilities.
- A meter that rolled over (done in the program).
