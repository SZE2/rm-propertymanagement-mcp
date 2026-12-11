// submeter_statement's pages: a tenant statement PDF drawn by hand (this repo has no PDF package; Rent Manager renders the other PDFs).
// Base-14 Helvetica, WinAnsi text (a character outside Latin-1 becomes '?'), US Letter, long text wrapped (never overprinted). Pure: data in, bytes out.
export type Line = { label: string; rate: string; qty: string; amount: string };
export type Detail = { heading: string; info: [string, string][]; readings: string[][]; groups: { name: string; lines: Line[]; subtotal: string | null }[]; total: [string, string]; warn: string[] };
export type Statement = { title: string; right: string[]; info: [string, string][]; summary: [string, string][]; activity: { date: string; text: string; amount: string }[];
  details: Detail[]; warn: string[]; notes: string[]; comment: string };

// Helvetica glyph widths (AFM, 1/1000 em) for 32..126. shortcut: a bold letter is measured as regular x 1.08 (Helvetica-Bold digits and
// punctuation are equal, letters a little wider); switch to the Bold AFM table if a bold label ever overruns.
const HW = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015,
  667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333,
  556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const latin = (s: string) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-").replace(/[^\x20-\x7e\xa0-\xff]/g, "?");
export const textWidth = (s: string, size: number, bold = false) => [...latin(s)].reduce((w, c) => w + (HW[c.charCodeAt(0) - 32] ?? 556) * (bold && /[A-Za-z]/.test(c) ? 1.08 : 1), 0) * size / 1000;
const esc = (s: string) => latin(s).replace(/[\\()]/g, "\\$&");
/** Words to lines no wider than w; a word wider than w is cut. */
export const wrap = (s: string, size: number, w: number, bold = false): string[] => s.split("\n").flatMap((para) => para.split(" ").flatMap((word) => {
  const parts: string[] = [];
  while (textWidth(word, size, bold) > w && word.length > 1) { let k = word.length - 1; while (k > 1 && textWidth(word.slice(0, k), size, bold) > w) k--; parts.push(word.slice(0, k)); word = word.slice(k); }
  return [...parts, word];
}).reduce((ls: string[], word) => {
  const last = ls.at(-1);
  if (last !== undefined && textWidth(`${last} ${word}`, size, bold) <= w) ls[ls.length - 1] = `${last} ${word}`; else ls.push(word);
  return ls;
}, []));

const L = 54, R = 558, TOP = 742, BOTTOM = 54, INK = "0.13 0.16 0.22", ACCENT = "0.11 0.30 0.52", MUTED = "0.42 0.45 0.50", RED = "0.70 0.10 0.10";
const COL = { rate: 392, qty: 476, amt: R };
type T = { size?: number; bold?: boolean; right?: boolean; color?: string };

export function statementPdf(s: Statement): Uint8Array {
  const pages: string[][] = [[]];
  let y = TOP;
  const op = (x: string) => pages.at(-1)!.push(x);
  const need = (h: number) => { if (y - h < BOTTOM) { pages.push([]); y = TOP; } };
  const text = (x: number, t: string, o: T = {}) => {
    const size = o.size ?? 10, x0 = o.right ? x - textWidth(t, size, o.bold) : x;
    op(`${o.color ?? INK} rg BT /${o.bold ? "F2" : "F1"} ${size} Tf ${x0.toFixed(2)} ${y.toFixed(2)} Td (${esc(t)}) Tj ET`);
  };
  /** Wrapped text from x, at most w wide; returns the height used. */
  const para = (x: number, w: number, t: string, o: T & { lead?: number } = {}) => { const ls = wrap(t, o.size ?? 10, w, o.bold), lead = o.lead ?? (o.size ?? 10) * 1.35, y0 = y;
    ls.forEach((l, i) => { y = y0 - i * lead; text(x, l, o); }); y = y0; return ls.length * lead; };
  const rule = (x1 = L, x2 = R, w = 0.5, c = "0.82 0.84 0.87") => op(`${w} w ${c} RG ${x1} ${(y + 3.5).toFixed(2)} m ${x2} ${(y + 3.5).toFixed(2)} l S`);
  const head = (t: string) => { need(48); y -= 8; text(L, t, { size: 12.5, bold: true, color: ACCENT }); y -= 6; rule(L, R, 1, ACCENT); y -= 15; };
  const kv = (rows: [string, string][], x: number, w: number) => { for (const [k, v] of rows) { need(14); text(x, k, { size: 8.5, color: MUTED }); y -= Math.max(14, para(x + 88, w - 88, v)); } };
  const items = (groups: Detail["groups"]) => {
    text(L, "Description", { size: 8.5, bold: true, color: MUTED }); text(COL.rate, "Rate", { size: 8.5, bold: true, color: MUTED, right: true });
    text(COL.qty, "Quantity", { size: 8.5, bold: true, color: MUTED, right: true }); text(COL.amt, "Amount", { size: 8.5, bold: true, color: MUTED, right: true });
    y -= 5; rule(); y -= 14;
    for (const g of groups) {
      need(32);
      if (g.name) y -= para(L, COL.rate - 70 - L, g.name, { bold: true });
      for (const l of g.lines) {
        const x = g.name ? L + 12 : L;
        need(wrap(l.label, 10, COL.rate - 70 - x).length * 13.5);
        text(COL.rate, l.rate, { right: true }); text(COL.qty, l.qty, { right: true }); text(COL.amt, l.amount, { right: true });
        y -= para(x, COL.rate - 70 - x, l.label);
      }
      if (g.subtotal !== null) { need(20); y += 6; rule(COL.qty + 24, R, 0.4); y -= 10; text(COL.qty, "Subtotal", { size: 8.5, color: MUTED, right: true }); text(COL.amt, g.subtotal, { bold: true, right: true }); y -= 14; }
      y -= 6;
    }
  };

  // heading: the title, the statement facts at the right
  text(L, s.title, { size: 22, bold: true, color: ACCENT });
  s.right.forEach((t, i) => { const y0 = y; y = TOP + 8 - i * 13; text(R, t, { size: 9, right: true, color: i ? MUTED : INK, bold: i === 0 }); y = y0; });
  y = TOP - Math.max(34, s.right.length * 13 + 2);
  // the record details at the left, the account summary in a box at the right
  const top = y, bx = 352, bh = s.summary.length * 18 + 34;
  kv(s.info, L, bx - 16 - L);
  const yInfo = y;
  op(`0.955 0.965 0.98 rg ${bx} ${(top + 12 - bh).toFixed(2)} ${R - bx} ${bh} re f`);
  y = top - 4;
  text(bx + 12, "Account summary", { size: 9.5, bold: true, color: ACCENT }); y -= 19;
  s.summary.forEach(([k, v], i) => { const last = i === s.summary.length - 1; if (last) { y += 9.5; rule(bx + 12, R - 12, 0.6, "0.70 0.73 0.78"); y -= 13.5; }
    text(bx + 12, k, { size: last ? 10.5 : 9.5, bold: last }); text(R - 12, v, { size: last ? 11 : 9.5, bold: last, right: true }); y -= 18; });
  y = Math.min(yInfo, top + 12 - bh) - 12;
  for (const w of s.warn) { need(14); y -= para(L, R - L, w, { size: 9, bold: true, color: RED }) + 2; }

  head("Activity this period");
  text(L, "Date", { size: 8.5, bold: true, color: MUTED }); text(L + 78, "Description", { size: 8.5, bold: true, color: MUTED }); text(R, "Amount", { size: 8.5, bold: true, color: MUTED, right: true });
  y -= 5; rule(); y -= 14;
  if (!s.activity.length) { text(L, "No transactions in this period.", { color: MUTED }); y -= 14; }
  for (const a of s.activity) { need(14); text(L, a.date); text(R, a.amount, { right: true }); y -= para(L + 78, COL.qty - L - 78, a.text); }

  for (const d of s.details) {
    head(d.heading);
    kv(d.info, L, R - L);
    y -= 6;
    const rx = [L, L + 170, L + 340, R];
    for (const [i, row] of d.readings.entries()) {
      need(16);
      row.forEach((t, j) => text(rx[j], t, { size: i ? 10 : 8.5, bold: i === 0, right: j === 3, color: i ? INK : MUTED }));
      if (i === 0) { y -= 5; rule(); }
      y -= 14;
    }
    y -= 10;
    items(d.groups);
    need(30); rule(L, R, 1, "0.55 0.58 0.62"); y -= 13;
    text(L, d.total[0], { size: 11.5, bold: true }); text(COL.amt, d.total[1], { size: 11.5, bold: true, right: true }); y -= 18;
    for (const w of d.warn) { need(14); y -= para(L, R - L, w, { size: 9, bold: true, color: RED }) + 2; }
  }

  head("Rates and sources");
  for (const n of s.notes) { need(12); y -= para(L, R - L, n, { size: 8.5, color: MUTED, lead: 11.5 }); }
  if (s.comment) { y -= 4; for (const l of wrap(s.comment, 8.5, R - L)) { need(12); text(L, l, { size: 8.5, color: MUTED }); y -= 11.5; } }

  const n = pages.length;
  pages.forEach((p, i) => p.push(`${MUTED} rg BT /F1 7.5 Tf ${L} 30 Td (${esc(`Page ${i + 1} of ${n}`)}) Tj ET`));
  // objects: 1 catalog, 2 pages, 3 and 4 fonts, then per page its content stream and page object
  const objs: string[] = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>"];
  const kids = pages.map((p) => {
    const body = p.join("\n");
    objs.push(`<< /Length ${Buffer.byteLength(body, "latin1")} >>\nstream\n${body}\nendstream`);
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${objs.length} 0 R >>`);
    return `${objs.length} 0 R`;
  });
  objs[1] = `<< /Type /Pages /Kids [${kids.join(" ")}] /Count ${kids.length} >>`;
  let out = "%PDF-1.4\n";
  const at = objs.map((o, i) => { const p = Buffer.byteLength(out, "latin1"); out += `${i + 1} 0 obj\n${o}\nendobj\n`; return p; });
  const x = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((p) => `${String(p).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(out, "latin1"));
}
