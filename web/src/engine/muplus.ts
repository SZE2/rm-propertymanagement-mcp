// Exact preview of an MU-Plus meter type's charge (post_utility_readings). Fractions of BigInts, no floats. Only what is known is evaluated:
// numbers, C, + - * / ( ), earlier results, Rate('x') and RateBlend('x') over DayAfterPreviousReadThroughCurrentRead, Round with Nearest.
// Anything else throws NotEvaluable: the caller then says Rent Manager computes the amount and posts nothing.
export class NotEvaluable extends Error {}
export type Q = { n: bigint; d: bigint };
export type Var = { name: string; rates: { date: string; rate: unknown }[] };   // date YYYY-MM-DD, rate the StandardRate as read
export type Row = Record<string, unknown>;   // a calculation row as read: VariableName, Calculation, Round, RoundingMethod, SortOrder

const abs = (x: bigint) => (x < 0n ? -x : x);
const gcd = (a: bigint, b: bigint): bigint => (b ? gcd(b, a % b) : a);
export const q = (n: bigint, d = 1n): Q => {
  if (d === 0n) throw new NotEvaluable("a division by zero");
  if (d < 0n) { n = -n; d = -d; }
  const k = gcd(abs(n), d) || 1n;
  return { n: n / k, d: d / k };
};
const add = (a: Q, b: Q) => q(a.n * b.d + b.n * a.d, a.d * b.d), sub = (a: Q, b: Q) => q(a.n * b.d - b.n * a.d, a.d * b.d);
const mul = (a: Q, b: Q) => q(a.n * b.n, a.d * b.d), div = (a: Q, b: Q) => q(a.n * b.d, a.d * b.n);
/** A decimal as read (a JSON number or text) to an exact fraction. */
export const dec = (x: unknown): Q => {
  let s = typeof x === "number" ? (Number.isFinite(x) ? String(x) : "") : String(x ?? "").trim();
  if (/e/i.test(s)) s = Number(s).toFixed(12);
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(s);
  if (!m) throw new NotEvaluable(`'${String(x)}' is not a number`);
  const f = m[3] ?? "";
  return q(BigInt(m[1] + m[2] + f), 10n ** BigInt(f.length));
};
/** Round to k decimals, an exact half away from zero: live 2026-12-11 a 500 kWh charge had four rows ending exactly on a half cent (two positive,
 *  one tiny, one negative) and only half-away-from-zero gives the expected charge the owner reported for it (half-even is one cent lower,
 *  half-up one higher). */
export const roundQ = (v: Q, k: number): Q => {
  const s = 10n ** BigInt(k), a = abs(v.n) * s, w = a / v.d, r = a % v.d;
  const m = 2n * r >= v.d ? w + 1n : w;
  return q(v.n < 0n ? -m : m, s);
};
/** Whole cents, or NotEvaluable when the value has more than 2 decimals. */
export const toCents = (v: Q): number => {
  if ((abs(v.n) * 100n) % v.d !== 0n) throw new NotEvaluable("the Post row is not rounded to cents, and how Rent Manager rounds it is not known");
  return Number((v.n * 100n) / v.d);
};
const dayNo = (d: string) => Date.parse(`${d}T00:00:00Z`) / 864e5, iso = (n: number) => new Date(n * 864e5).toISOString().slice(0, 10);
/** The rate in effect on day d: the latest dated rate on or before d (null: none yet). */
const rateOn = (v: Var, d: string): Q | null => {
  const hit = v.rates.filter((x) => x.date <= d).sort((x, y) => x.date.localeCompare(y.date)).at(-1);
  if (!hit) return null;
  if (hit.rate == null) throw new NotEvaluable(`rate variable '${v.name}' has a rate without a standard value`);
  return dec(hit.rate);
};
/** RateBlend: each day of the period (the day after the previous reading through the current one) at its rate, averaged; a day before the
 *  variable's first dated rate counts as 0 (seen live). */
export const rateBlend = (v: Var, prev: string, cur: string): Q => {
  const p = dayNo(prev), n = dayNo(cur) - p;
  if (!(n >= 1)) throw new NotEvaluable("the reading period is empty");
  let sum = q(0n);
  for (let i = 1; i <= n; i++) sum = add(sum, rateOn(v, iso(p + i)) ?? q(0n));
  return div(sum, q(BigInt(n)));
};

const TOKEN = /\s+|(\d+(?:\.\d+)?)|(Rate|RateBlend)\s*\(\s*'([^']*)'\s*\)|([A-Za-z][A-Za-z0-9_]*)|([-+*/()])|(.)/gi;
/** One expression: numbers, C, names in env (lower case), Rate / RateBlend of a variable, + - * / ( ) and a minus sign. */
export function evalExpression(e: string, env: Map<string, Q>, vars: Var[], prev: string, cur: string): Q {
  const toks = [...String(e).matchAll(TOKEN)].filter((m) => m[0].trim() !== "");
  let i = 0;
  const peek = () => toks[i]?.[5], fail = (why: string): never => { throw new NotEvaluable(`the expression '${e}' ${why}`); };
  const factor = (): Q => {
    const m = toks[i++];
    if (!m) return fail("ends too early");
    if (m[5] === "-") return mul(q(-1n), factor());
    if (m[5] === "(") { const v = expr(); if (toks[i++]?.[5] !== ")") fail("has unmatched parentheses"); return v; }
    if (m[1] !== undefined) return dec(m[1]);
    if (m[2] !== undefined) {
      const v = vars.find((x) => x.name.toLowerCase() === m[3].toLowerCase()) ?? fail(`names no rate variable '${m[3]}'`);
      if (m[2].toLowerCase() === "rateblend") return rateBlend(v, prev, cur);
      return rateOn(v, cur) ?? fail(`uses Rate('${m[3]}') with no rate on or before ${cur}`);
    }
    if (m[4] !== undefined) {
      if (peek() === "(") fail(`uses a function this server does not know (${m[4]})`);
      return env.get(m[4].toLowerCase()) ?? fail(`names '${m[4]}', which is not C or an earlier result`);
    }
    return fail(`has '${m[0].trim()}' where a value belongs`);
  };
  const term = (): Q => { let v = factor(); while (peek() === "*" || peek() === "/") v = toks[i++][5] === "*" ? mul(v, factor()) : div(v, factor()); return v; };
  const expr = (): Q => { let v = term(); while (peek() === "+" || peek() === "-") v = toks[i++][5] === "+" ? add(v, term()) : sub(v, term()); return v; };
  const v = expr();
  if (i < toks.length) fail(`has '${toks[i][0].trim()}' left over`);
  return v;
}

/** Every row in SortOrder with its value, each kept unrounded unless the row rounds it (seen live); round=false: no row rounded. */
export function evaluateRows(rows: Row[], vars: Var[], consumption: Q, prev: string, cur: string, round = true): { name: string; value: Q }[] {
  const env = new Map<string, Q>([["c", consumption]]);
  return [...rows].sort((x, y) => Number(x.SortOrder) - Number(y.SortOrder)).map((r) => {
    let v = evalExpression(String(r.Calculation ?? ""), env, vars, prev, cur);
    if (r.Round != null) {
      if (r.RoundingMethod !== "Nearest") throw new NotEvaluable(`row ${String(r.VariableName)} rounds '${String(r.RoundingMethod)}' (only Nearest is previewed)`);
      const k = Number(r.Round);
      if (!Number.isInteger(k) || k < 0 || k > 10) throw new NotEvaluable(`row ${String(r.VariableName)} rounds to ${String(r.Round)} decimals`);
      if (round) v = roundQ(v, k);
    }
    env.set(String(r.VariableName).toLowerCase(), v);
    return { name: String(r.VariableName), value: v };
  });
}
/** Post in cents; the last row must be Post. */
export function evaluate(rows: Row[], vars: Var[], consumption: Q, prev: string, cur: string): number {
  const last = [...rows].sort((x, y) => Number(x.SortOrder) - Number(y.SortOrder)).at(-1);
  if (!last || String(last.VariableName).toLowerCase() !== "post") throw new NotEvaluable("the last calculation row is not Post");
  return toCents(evaluateRows(rows, vars, consumption, prev, cur).at(-1)!.value);
}

const same = (a: Q, b: Q) => a.n === b.n && a.d === b.d;
/** Each result (lower-case name) as rate x C + fixed, rounding left out: the rows evaluated at 0, C and 2C must lie on one straight line.
 *  null: some row does not (C times C, a division by C, ...), or C is 0. */
export function straight(rows: Row[], vars: Var[], C: Q, prev: string, cur: string): Map<string, { rate: Q; fixed: Q }> | null {
  if (C.n === 0n) return null;
  try {
    const [a, b, c] = [q(0n), C, add(C, C)].map((x) => evaluateRows(rows, vars, x, prev, cur, false)), out = new Map<string, { rate: Q; fixed: Q }>();
    for (const [i, r] of a.entries()) {
      const d = sub(b[i].value, r.value);
      if (!same(d, sub(c[i].value, b[i].value))) return null;
      out.set(r.name.toLowerCase(), { rate: div(d, C), fixed: r.value });
    }
    return out;
  } catch (e) { if (e instanceof NotEvaluable) return null; throw e; }
}
/** v with exactly k decimals (rounded half away from zero). */
export const fmt = (v: Q, k: number): string => {
  const r = roundQ(v, k), s = 10n ** BigInt(k), a = abs(r.n) * (s / r.d), w = (a / s).toString(), f = (a % s).toString().padStart(k, "0");
  return `${r.n < 0n ? "-" : ""}${w}${k ? "." + f : ""}`;
};
/** v exactly with the fewest decimals (at least min), or "about" and max decimals when it needs more. */
export const exact = (v: Q, min = 0, max = 6): string => {
  for (let k = min; k <= max; k++) if ((abs(v.n) * 10n ** BigInt(k)) % v.d === 0n) return fmt(v, k);
  return `about ${fmt(v, max)}`;
};
/** The utility charge's comment (job: one line a tenant reads): usage with its readings, the per-unit rate total (the sum of the per-unit
 *  rates, rounding left out), the fixed part (the charge at 0 usage) and the charge. Each line rounds on its own, so usage x rate may miss the
 *  usage part by a cent: then that part is named. A type that is not a straight line in C, or a fixed part not in whole cents: usage and charge only. */
export function summary(rows: Row[], vars: Var[], C: Q, prev: string, cur: string, o: { from: string; to: string; uom: string }): string {
  const post = evaluate(rows, vars, C, prev, cur), use = `${exact(C)} ${o.uom} (${o.from} to ${o.to})`, plain = `${use}, charge ${fmt(q(BigInt(post), 100n), 2)}`;
  const line = straight(rows, vars, C, prev, cur)?.get("post");
  let fixed: number;
  try { fixed = toCents(evaluateRows(rows, vars, q(0n), prev, cur).at(-1)!.value); } catch (e) { if (e instanceof NotEvaluable) return plain; throw e; }
  if (!line || line.rate.n === 0n) return plain;
  const usage = post - fixed, rate = exact(line.rate, 2, 6), byRate = fmt(mul(line.rate, C), 2) === fmt(q(BigInt(usage), 100n), 2);
  return `${use} x ${rate}/${o.uom}${byRate ? "" : ` (${fmt(q(BigInt(usage), 100n), 2)}, lines rounded separately)`}${fixed ? ` + ${fmt(q(BigInt(fixed), 100n), 2)} fixed` : ""} = ${fmt(q(BigInt(post), 100n), 2)}`;
}
