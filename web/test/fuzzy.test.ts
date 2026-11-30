// Fuzzy matching (Python difflib reproduced): answers recorded from the original engine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { golden } from "./helpers.ts";
import { ratio, getCloseMatches, suggest, didYouMean } from "../src/engine/fuzzy.ts";

type C = { args: [string, string[]]; kwargs: { n: number; cutoff: number } };
test("ratio, getCloseMatches, suggest and didYouMean match the recorded answers", () => {
  for (const [c, want] of golden("ratio.json")) assert.equal(ratio(...(c as [string, string])), want, JSON.stringify(c).slice(0, 80));
  for (const [c, want] of golden("get_close_matches.json")) { const { args: [w, p], kwargs: k } = c as C; assert.deepEqual(getCloseMatches(w, p, k.n, k.cutoff), want); }
  for (const [c, want] of golden("suggest.json")) { const { args: [w, o], kwargs: k } = c as C; assert.deepEqual(suggest(w, o, k.n), want); }
  for (const [c, want] of golden("did_you_mean.json")) assert.equal(didYouMean(...(c as [string, string[]])), want);
});
