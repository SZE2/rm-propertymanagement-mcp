// Dates: answers recorded from the original engine (web/test/golden, today pinned to 2026-03-31).
import { test } from "node:test";
import assert from "node:assert/strict";
import { golden, outcome } from "./helpers.ts";
import { parseDate, expandDates } from "../src/engine/dates.ts";

const TODAY = "2026-03-31";
test("parseDate and expandDates match the recorded answers", () => {
  for (const [c, want] of golden("parse_date.json")) {
    const [v, end] = (c as { args: [unknown, boolean] }).args;
    assert.deepEqual(outcome(() => parseDate(v, TODAY, end)), want, JSON.stringify(c));
  }
  for (const [c, want] of golden("expand_dates.json")) assert.deepEqual(outcome(() => expandDates((c as string[])[0], TODAY)), want, JSON.stringify(c));
});
