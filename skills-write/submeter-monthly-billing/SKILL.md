---
name: submeter-monthly-billing
description: "Use when the user wants to enter the monthly electricity submeter readings, check them and post them as charges."
---

# Submeter monthly billing

## When to use
- "Enter this month's meter readings for <property>."
- "Bill this month's electricity for <property>."
- Read write-basics first. Meter tools may be switched off; posting is a money tool (it needs money writes switched on).

## Steps
1. If the electric company changed a rate: `meter_types(id=<type>)`, then `set_meter_type part=rate` with the new start date (see submeter-setup). Do this BEFORE posting.
2. List the meters: `meters(property=<id>)` gives id, unit, meter number, type, previous reading and date, current reading.
3. Get the current readings from the user.
4. Check before anything is written:
   - current is not below previous;
   - consumption is not far off the last months;
   - every occupied unit has a reading.
5. Show the user a table: unit / previous / current / consumption. Ask them to confirm it.
6. Enter them: `set_meter_reading(id, reading, date)` for one, `set_meter_readings(changes=[...])` for 2 to 25. date is YYYY-MM-DD, default today. Set allow_unusual=true only after the user confirmed an unusual value is right. Go on only when the reply starts with DONE.
7. Post them: `post_utility_readings(property, utility)` (optional `units` to post only some, optional `memo`; the memo does not show in the charge's comment). The form shows each unit's tenant, readings, consumption and expected charge and the total; the user confirms and types the total again. Dated today; no invoices; zero charges are not posted.
   - NOT RUN (vacant unit, lease change in the period, a meter type that cannot be previewed, pending reading...): tell the user the reason; that unit is posted in the program, or left out with `units`.
8. Report the posting: only when the reply starts with DONE. Quote the posting id and each unit's charge as returned.
   - Each new charge gets a one-line comment (usage, readings, rate total per kWh, fixed part, charge; shown in the posting form). A line
     "POSTED; comment not set: ..." means the posting is fine and the comment is missing: never post again; set it later with
     `comment_utility_charges(property, utility, posting)`. "CHECK THAT CHARGE IN RENT MANAGER" means something else changed: tell the user.
   - A DONE reply with a line "POSTED, although Rent Manager answered HTTP ... (an error)" is posted and matches the preview: report it as posted and quote the error (e.g. the API user lacks the "Posting Rollback" privilege). Never post again.
   - A reply with "POSTED, BUT" means it was posted and something differs (an amount or a unit): tell the user exactly what it says. Never post again.

9. Make the statements: `submeter_statement(property, utility)` (optional `units`, `month` YYYY-MM; default the latest posting's month). One
   PDF per tenant: account summary, the month's activity, the itemised electric detail. Give the user each file (path or link). Report the
   reply's checks: "DO NOT add up to Rent Manager's balance", "DIFFERS" or "statement lines miss" must be told to the user before sending.
   Nothing is sent to tenants by this server.

## Rules
- Never bill the master or solar meter. Only tenant submeters are billed.
- Do not write a reading the checks flag until the user has said it is right.
- Never post the same month twice. If a posting reply is not DONE, stop and tell the user.

## Not possible here (a person does it in Rent Manager)
- Correcting or rolling back a posting (Posting Rollback, or the tenant's MU History > Rollback).
- A meter that rolled over, swaps, estimates.
- Invoices for utility charges.
