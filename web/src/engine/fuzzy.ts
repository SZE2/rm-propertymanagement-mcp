// Python's difflib, the parts the engine uses (SequenceMatcher.ratio, get_close_matches), reproduced exactly so that
// close-name suggestions and property scores rank the same as before. Strings are compared by code point, like Python.

/** SequenceMatcher(None, a, b).ratio(): 2 * matched characters / total characters (autojunk on, as in Python). */
export function ratio(aStr: string, bStr: string): number {
  const a = Array.from(aStr), b = Array.from(bStr), la = a.length, lb = b.length;
  if (!la && !lb) return 1;
  const b2j = new Map<string, number[]>();
  b.forEach((c, j) => { const l = b2j.get(c); if (l) l.push(j); else b2j.set(c, [j]); });
  if (lb >= 200) { const ntest = Math.floor(lb / 100) + 1; for (const [c, l] of [...b2j]) if (l.length > ntest) b2j.delete(c); }   // "popular" characters
  const longest = (alo: number, ahi: number, blo: number, bhi: number): [number, number, number] => {
    let bi = alo, bj = blo, bs = 0, j2len = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      const next = new Map<number, number>();
      for (const j of b2j.get(a[i]) ?? []) {
        if (j < blo) continue;
        if (j >= bhi) break;
        const k = (j2len.get(j - 1) ?? 0) + 1; next.set(j, k);
        if (k > bs) { bi = i - k + 1; bj = j - k + 1; bs = k; }
      }
      j2len = next;
    }
    while (bi > alo && bj > blo && a[bi - 1] === b[bj - 1]) { bi--; bj--; bs++; }   // no junk: extend over popular characters
    while (bi + bs < ahi && bj + bs < bhi && a[bi + bs] === b[bj + bs]) bs++;
    return [bi, bj, bs];
  };
  let matches = 0;
  const queue: [number, number, number, number][] = [[0, la, 0, lb]];
  while (queue.length) {
    const [alo, ahi, blo, bhi] = queue.pop()!;
    const [i, j, k] = longest(alo, ahi, blo, bhi);
    if (!k) continue;
    matches += k;
    if (alo < i && blo < j) queue.push([alo, i, blo, j]);
    if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
  }
  return (2 * matches) / (la + lb);
}

const cmpCodePoints = (x: string, y: string) => { const a = Array.from(x), b = Array.from(y);
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i].codePointAt(0)! - b[i].codePointAt(0)!;
  return a.length - b.length; };

/** difflib.get_close_matches: up to n possibilities scoring >= cutoff, best first (ties: the larger string first, as Python's heap does). */
export function getCloseMatches(word: string, possibilities: Iterable<string>, n = 3, cutoff = 0.6): string[] {
  const hits: [number, string][] = [];
  for (const x of possibilities) { const r = ratio(x, word); if (r >= cutoff) hits.push([r, x]); }
  return hits.sort((p, q) => q[0] - p[0] || cmpCodePoints(q[1], p[1])).slice(0, n).map(([, x]) => x);
}

/** Close names first, then names that contain the word; original spelling kept. */
export function suggest(word: string, options: Iterable<string>, n = 5): string[] {
  const opts = [...options], low = new Map<string, string>(), w = word.toLowerCase();
  for (const o of opts) low.set(o.toLowerCase(), o);
  const hits = getCloseMatches(w, low.keys(), n, 0.5);
  const sub = opts.filter((o) => o.toLowerCase().includes(w) && !hits.includes(o.toLowerCase())).slice(0, Math.max(0, n - hits.length));
  return [...hits.map((h) => low.get(h)!), ...sub];
}

/** Close column names, or (when none is close) the columns there are, so the hint is never empty. */
export function didYouMean(word: string, columns: Iterable<string>): string {
  const cols = [...columns], near = suggest(word, cols);
  if (near.length) return near.join(", ");
  return cols.length ? `(nothing close) columns: ${cols.slice(0, 30).join(", ")}${cols.length > 30 ? ", ..." : ""}` : "(no columns)";
}
