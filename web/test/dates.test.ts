// Dates: answers recorded from the original engine (web/test/golden, today pinned to 2026-03-31).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseDate, expandDates } from "../src/engine/dates.ts";

const golden = (f: string): [{ args: unknown[] } | unknown[], unknown][] => JSON.parse(readFileSync(new URL(`golden/${f}`, import.meta.url), "utf8"));
const run = (f: () => unknown) => { try { return f(); } catch (e) { return { __error__: `${(e as Error).name}: ${(e as Error).message}` }; } };
const TODAY = "2026-03-31";

test("parseDate matches the recorded answers", () => {
  for (const [c, want] of golden("parse_date.json")) {
    const [v, end] = (c as { args: [unknown, boolean] }).args;
    assert.deepEqual(run(() => parseDate(v, TODAY, end)), want, JSON.stringify(c));
  }
});

test("expandDates matches the recorded answers", () => {
  for (const [c, want] of golden("expand_dates.json")) assert.deepEqual(run(() => expandDates((c as string[])[0], TODAY)), want, JSON.stringify(c));
});
