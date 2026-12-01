// Python value semantics for engine data, so answers read exactly as before: a Python int is a bigint, a Python float is a
// number, None is null, a dict is a Map (keeps key order, any key is safe), a list is an array. Rent Manager JSON is parsed
// into these (an integer literal stays an int, 1200.0 stays a float) and every cell is formatted through here.

export type Cell = null | boolean | bigint | number | string | Cell[] | Dict;
export type Dict = Map<string, Cell>;

/** json.loads: objects become Maps (key order kept, duplicate keys: last value, first position), integers bigint, decimals number. */
export function parseJson(text: string): Cell {
  let i = 0;
  const ws = () => { while (i < text.length && " \t\n\r".includes(text[i])) i++; };
  const fail = (what: string): never => { throw new SyntaxError(`${what} at position ${i}`); };
  const value = (): Cell => {
    ws();
    const c = text[i];
    if (c === "{") {
      i++; const m: Dict = new Map(); ws();
      if (text[i] === "}") { i++; return m; }
      for (;;) {
        ws(); if (text[i] !== '"') fail("expected a key");
        const k = str(); ws(); if (text[i++] !== ":") fail("expected ':'");
        m.set(k, value()); ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i++] === "}") return m;
        fail("expected ',' or '}'");
      }
    }
    if (c === "[") {
      i++; const a: Cell[] = []; ws();
      if (text[i] === "]") { i++; return a; }
      for (;;) {
        a.push(value()); ws();
        if (text[i] === ",") { i++; continue; }
        if (text[i++] === "]") return a;
        fail("expected ',' or ']'");
      }
    }
    if (c === '"') return str();
    for (const [w, v] of [["true", true], ["false", false], ["null", null], ["NaN", NaN], ["Infinity", Infinity], ["-Infinity", -Infinity]] as const)
      if (text.startsWith(w, i)) { i += w.length; return v; }
    const m = /^-?(?:0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(text.slice(i, i + 400));
    if (!m) fail("unexpected character");
    i += m![0].length;
    return m![1] || m![2] ? Number(m![0]) : BigInt(m![0]);
  };
  const str = (): string => {
    const start = ++i;
    let simple = true;
    while (i < text.length && text[i] !== '"') { if (text[i] === "\\") { simple = false; i += 2; } else i++; }
    if (i >= text.length) fail("unterminated string");
    const raw = text.slice(start, i++);
    return simple ? raw : JSON.parse(`"${raw}"`);
  };
  const v = value(); ws();
  if (i !== text.length) fail("extra data");
  return v;
}

/** repr()/str() of a float: shortest round-trip digits, fixed between 1e-4 and 1e16, else 1e+16 style; whole numbers end in .0. */
export function floatRepr(x: number): string {
  if (Number.isNaN(x)) return "nan";
  if (!Number.isFinite(x)) return x > 0 ? "inf" : "-inf";
  if (x === 0) return Object.is(x, -0) ? "-0.0" : "0.0";
  const [mant, es] = x.toExponential().split("e"), exp = Number(es), sign = x < 0 ? "-" : "", d = mant.replace("-", "").replace(".", "");
  if (exp < -4 || exp >= 16) return `${sign}${d.length > 1 ? d[0] + "." + d.slice(1) : d}e${exp < 0 ? "-" : "+"}${String(Math.abs(exp)).padStart(2, "0")}`;
  if (exp >= d.length - 1) return `${sign}${d}${"0".repeat(exp - d.length + 1)}.0`;
  if (exp >= 0) return `${sign}${d.slice(0, exp + 1)}.${d.slice(exp + 1)}`;
  return `${sign}0.${"0".repeat(-exp - 1)}${d}`;
}

/** repr() of a string: single quotes unless it holds ' and no ". */
export function strRepr(s: string): string {
  const q = s.includes("'") && !s.includes('"') ? '"' : "'";
  let out = q;
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === "\\" || ch === q) out += "\\" + ch;
    else if (ch === "\n") out += "\\n"; else if (ch === "\r") out += "\\r"; else if (ch === "\t") out += "\\t";
    else if (c < 0x20 || c === 0x7f) out += "\\x" + c.toString(16).padStart(2, "0");
    else out += ch;
  }
  return out + q;
}

/** repr() */
export function repr(v: Cell | undefined): string {
  if (v === null || v === undefined) return "None";
  if (typeof v === "string") return strRepr(v);
  if (Array.isArray(v)) return `[${v.map(repr).join(", ")}]`;
  if (v instanceof Map) return `{${[...v].map(([k, x]) => `${strRepr(k)}: ${repr(x)}`).join(", ")}}`;
  if (typeof v === "object") return repr(new Map(Object.entries(v as object)) as Dict);   // a plain object reads like a dict
  return pyStr(v);
}

/** str() */
export function pyStr(v: Cell | undefined): string {
  if (v === null || v === undefined) return "None";
  if (typeof v === "boolean") return v ? "True" : "False";
  if (typeof v === "bigint") return v.toString();
  if (typeof v === "number") return floatRepr(v);
  if (typeof v === "string") return v;
  return repr(v);
}

/** Python truthiness. */
export const truthy = (v: Cell | undefined) => !(v === null || v === undefined || v === false || v === 0 || v === 0n || v === "" ||
  (Array.isArray(v) && !v.length) || (v instanceof Map && !v.size));

const FLOAT_RE = /^[+-]?(?:(?:\d(?:_?\d)*)(?:\.(?:\d(?:_?\d)*)?)?|\.\d(?:_?\d)*)(?:[eE][+-]?\d(?:_?\d)*)?$/;
/** float(v), or null where Python raises (the engine's _num). */
export function num(v: Cell | undefined): number | null {
  if (typeof v === "number") return v;
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v !== "string") return null;
  const s = v.trim().replace(/\p{Nd}/gu, (d) => {   // Python accepts any script's decimal digits: the digit's place in its run of digits
    let k = 0; const cp = d.codePointAt(0)!;
    while (/\p{Nd}/u.test(String.fromCodePoint(cp - k - 1))) k++;
    return String(k % 10);
  });
  if (FLOAT_RE.test(s)) return Number(s.replaceAll("_", ""));
  const m = /^([+-]?)(inf|infinity|nan)$/i.exec(s);
  if (m) return m[2].toLowerCase() === "nan" ? NaN : m[1] === "-" ? -Infinity : Infinity;
  return null;
}

/** x rounded to `nd` decimals on its exact binary value, ties to even (Python's round() and %-formatting): [sign, digits]. */
function exactRound(x: number, nd: number): [boolean, bigint] {
  const neg = x < 0 || Object.is(x, -0), buf = new DataView(new ArrayBuffer(8));
  buf.setFloat64(0, Math.abs(x));
  const bits = buf.getBigUint64(0), e = Number((bits >> 52n) & 0x7ffn);
  let m = bits & ((1n << 52n) - 1n), p = e - 1075;
  if (e) m |= 1n << 52n; else p = -1074;
  let n = m * 10n ** BigInt(nd), d = 1n;
  if (p >= 0) n <<= BigInt(p); else d <<= BigInt(-p);
  const q = n / d, r2 = (n % d) * 2n;
  return [neg, r2 > d || (r2 === d && q % 2n === 1n) ? q + 1n : q];
}
/** "%.2f" % x (and "%.{nd}f"). */
export function fixed(x: number, nd = 2): string {
  if (!Number.isFinite(x)) return Number.isNaN(x) ? "nan" : x > 0 ? "inf" : "-inf";
  const [neg, q] = exactRound(x, nd), s = q.toString().padStart(nd + 1, "0");
  return `${neg ? "-" : ""}${nd ? s.slice(0, -nd) + "." + s.slice(-nd) : s}`;
}
/** round(x, nd) for a float. */
export const round = (x: number, nd = 2) => (Number.isFinite(x) ? Number(fixed(x, nd)) : x);

/** json.dumps(v) (ensure_ascii; compact=True gives separators=(",", ":")). */
export function dumps(v: Cell | undefined, compact = false): string {
  const [comma, colon] = compact ? [",", ":"] : [", ", ": "];
  const s = (x: Cell | undefined): string => {
    if (x === null || x === undefined) return "null";
    if (typeof x === "boolean") return x ? "true" : "false";
    if (typeof x === "bigint") return x.toString();
    if (typeof x === "number") return Number.isNaN(x) ? "NaN" : !Number.isFinite(x) ? (x > 0 ? "Infinity" : "-Infinity") : floatRepr(x);
    if (typeof x === "string") return jsonStr(x);
    if (Array.isArray(x)) return `[${x.map(s).join(comma)}]`;
    const entries = x instanceof Map ? [...x] : Object.entries(x as Record<string, Cell>);   // a plain object is written like a dict
    return `{${entries.map(([k, y]) => jsonStr(k) + colon + s(y)).join(comma)}}`;
  };
  return s(v);
}
const ESC: Record<string, string> = { '"': '\\"', "\\": "\\\\", "\n": "\\n", "\r": "\\r", "\t": "\\t", "\b": "\\b", "\f": "\\f" };
function jsonStr(x: string): string {
  let out = '"';
  for (let i = 0; i < x.length; i++) {
    const ch = x[i], c = x.charCodeAt(i);
    out += ESC[ch] ?? (c < 0x20 || c > 0x7e ? "\\u" + c.toString(16).padStart(4, "0") : ch);   // like Python: anything outside space..~
  }
  return out + '"';
}

/** Dict-key identity: Python treats 1, 1.0 and True as the same key. */
export function keyOf(v: Cell | undefined): string {
  if (v === null || v === undefined) return "z";
  if (typeof v === "boolean" || typeof v === "number" || typeof v === "bigint") {
    const n = typeof v === "boolean" ? (v ? 1n : 0n) : v;
    return typeof n === "number" && !Number.isInteger(n) ? "n" + floatRepr(n) : "n" + (typeof n === "bigint" ? n.toString() : BigInt(n).toString());
  }
  if (typeof v === "string") return "s" + v;
  return "o" + dumps(v);
}

/** Python ==: numbers and bools by value (1 == 1.0 == True), dicts by content in any key order, lists in order. */
export function pyEq(a: Cell | undefined, b: Cell | undefined): boolean {
  if (a instanceof Map || b instanceof Map) {
    if (!(a instanceof Map && b instanceof Map) || a.size !== b.size) return false;
    for (const [k, v] of a) if (!b.has(k) || !pyEq(v, b.get(k))) return false;
    return true;
  }
  if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => pyEq(x, b[i]));
  const numeric = (x: Cell | undefined) => typeof x === "number" || typeof x === "bigint" || typeof x === "boolean";
  if (numeric(a) && numeric(b)) return keyOf(a) === keyOf(b) && !Number.isNaN(a as number);
  return (a ?? null) === (b ?? null);
}
