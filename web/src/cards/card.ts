// The table card (MCP Apps view, v2): a title, the scope and period, ONE main table formatted for people (money, dates, yes/no,
// readable headers), other tables and the assistant's notes behind toggles. When the answer holds only some rows, the card
// fetches the rest itself through read_result (the rows go to the card, not into the assistant's context).
// Every value goes in through textContent (never innerHTML): a cell can hold any text from Rent Manager.
import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";
import { agingOf, agingParts, rankColumn, asStats, treeItems, treeOf, columnKind, formatCell, humanize, isNumericKind, isRecordLink, mainBlock, parseAnswer, parsePage, sortKey, type Block, type Kind } from "./parse.ts";

const MAX_ROWS = 5000, MAX_PAGES = 25;
const root = document.getElementById("root")!;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag); if (cls) e.className = cls; if (text !== undefined) e.textContent = text; return e;
};
type Drawn = HTMLElement & { draw?: () => void; setRows?: (rows: string[][]) => void };

function renderTable(b: Block, filter: () => string): Drawn {
  const box: Drawn = el("section", "block");
  const wrap = el("div", "scroll"), table = el("table"), thead = el("thead"), tbody = el("tbody");
  let sortCol = -1, asc = true, rowsAll = b.rows;
  let total: string[] | null = null, body: string[][] = [], cols: number[] = [], kinds: Kind[] = [];
  let barAt = 1;   // the aging bar sits right before the first amount column
  const tree = treeOf(b.header);   // a financial statement: indented accounts under their groups
  const aging = agingOf(b.header);   // aged receivables: a stacked bar per row
  const bar = (parts: number[], scale: number, label: string) => {
    const wrap = el("div", "agebar"); wrap.setAttribute("role", "img"); wrap.setAttribute("aria-label", label); wrap.title = label;
    const sum = parts.reduce((x, y) => x + y, 0);
    const inner = el("div", "agefill"); inner.style.width = `${scale > 0 ? Math.max(2, (sum / scale) * 100) : 0}%`;
    parts.forEach((v, k) => { if (v > 0) { const seg = el("span", `age${k}`); seg.style.flexGrow = String(v); inner.append(seg); } });
    wrap.append(inner); return wrap;
  };
  const ageLabel = (r: string[]) => aging!.buckets.map((i) => `${humanize(b.header[i])}: ${formatCell("money", r[i] ?? "0") || "$0.00"}`).join(", ");
  const hr = el("tr");
  const setup = () => {
    total = rowsAll.length && /^TOTAL$/i.test(rowsAll[rowsAll.length - 1][0] ?? "") ? rowsAll[rowsAll.length - 1] : null;
    body = total ? rowsAll.slice(0, -1) : rowsAll;
    cols = b.header.map((_, i) => i).filter((i) => !tree?.helpers.has(i) && (body.some((r) => (r[i] ?? "").trim() !== "") || (total?.[i] ?? "").trim() !== ""));   // drop empty and helper columns
    kinds = b.header.map((h, i) => columnKind(h, body.map((r) => r[i] ?? "")));
    rank = aging || tree ? -1 : rankColumn(b.header, kinds.map((k, i) => (cols.includes(i) ? k : "text")), body.length);   // visible columns only
    rankMax = rank >= 0 ? Math.max(0, ...body.map((r) => { const v = sortKey(r[rank] ?? ""); return typeof v === "number" ? v : 0; })) : 0;
    const heads = cols.map((i) => {
      const th = el("th"), btn = el("button", "sort", humanize(b.header[i]));
      btn.type = "button"; btn.title = b.header[i];
      if (isNumericKind(kinds[i])) th.className = "num";
      btn.addEventListener("click", () => { asc = sortCol === i ? !asc : !isNumericKind(kinds[i]); sortCol = i; draw(); });
      th.append(btn); return th;
    });
    barAt = Math.max(1, cols.findIndex((i) => isNumericKind(kinds[i])));
    if (aging) heads.splice(barAt, 0, el("th", "", "Aging"));
    hr.replaceChildren(...heads);
  };
  let rank = -1, rankMax = 0;
  const cell = (r: string[], i: number) => {
    const raw = r[i] ?? "", k = kinds[i];
    if (isRecordLink(raw) && app.getHostCapabilities()?.openLinks) {   // the app opens it (the card itself may not navigate); without support the address stays as text
      const td = el("td"), a = el("a", "", "Open"); a.href = raw.trim(); a.title = raw.trim(); a.rel = "noreferrer";
      a.addEventListener("click", (e) => { e.preventDefault(); void app.openLink({ url: raw.trim() }).catch(() => { a.replaceWith(raw.trim()); }); });
      td.append(a); return td;
    }
    const td = el("td", isNumericKind(k) ? "num" : k === "id" ? "id" : "", formatCell(k, raw));
    if (k === "money" && sortKey(raw) as number < 0) td.classList.add("neg");
    const v = sortKey(raw);
    // a bar behind the number: percentages out of 100, a ranking list against its largest value
    const frac = typeof v !== "number" ? -1 : k === "percent" ? v / 100 : i === rank && rankMax > 0 ? v / rankMax : -1;
    if (frac >= 0 && !(/^TOTAL$/i.test(r[0] ?? ""))) { td.classList.add("hasbar"); const b = el("span", "inbar"); b.style.width = `${Math.min(75, frac * 75)}%`; /* room for the number */ td.prepend(b); }
    return td;
  };
  const draw = () => {
    const f = filter().toLowerCase();
    let rows = f ? body.filter((r) => r.some((c) => c.toLowerCase().includes(f))) : body.slice();
    if (sortCol >= 0) rows = rows.sort((x, y) => { const a = sortKey(x[sortCol] ?? ""), c = sortKey(y[sortCol] ?? "");
      return (typeof a === typeof c ? (a < c ? -1 : a > c ? 1 : 0) : typeof a === "number" ? -1 : 1) * (asc ? 1 : -1); });
    const maxRow = aging ? Math.max(0, ...body.map((r) => agingParts(aging, r).reduce((x, y) => x + y, 0))) : 0;
    const line = (r: string[], level = 0) => {
      const tr = el("tr"); cols.forEach((i, j) => {
        if (j === barAt && aging) { const bt = el("td", "barcell"); bt.append(bar(agingParts(aging, r), maxRow, ageLabel(r))); tr.append(bt); }
        const td = cell(r, i); if (j === 0 && level > 1) td.style.paddingLeft = `${0.55 + (level - 1) * 1.1}rem`; tr.append(td);
      }); return tr;
    };
    if (tree && sortCol < 0) {   // report order with headings; sorting by a column shows the flat list
      tbody.replaceChildren(...treeItems(tree, rows).map((it) => {
        if (it.kind === "row") return line(it.row, it.level);
        const tr = el("tr", it.kind), td = el("td", "", it.label);
        td.colSpan = cols.length; if (it.level > 1) td.style.paddingLeft = `${0.55 + (it.level - 1) * 1.1}rem`;
        tr.append(td); return tr;
      }));
    } else tbody.replaceChildren(...rows.map((r) => line(r)));
    if (total) { const t = total, tr = el("tr", "total"); cols.forEach((i, j) => { if (j === barAt && aging) tr.append(el("td")); tr.append(j === 0 && /^TOTAL$/i.test(t[i] ?? "") ? el("td", "", "Total") : cell(t, i)); }); tbody.append(tr); }
    hr.querySelectorAll("th").forEach((th, j) => th.setAttribute("aria-sort", cols[j] === sortCol ? (asc ? "ascending" : "descending") : "none"));
    box.dispatchEvent(new CustomEvent("drawn", { detail: { shown: rows.length, total: body.length } }));
  };
  setup();
  if (aging && total) {   // the whole report's aging from the engine's own TOTAL row: one bar with a legend
    const t = total as string[], parts = agingParts(aging, t), sum = parts.reduce((x, y) => x + y, 0);
    if (sum > 0) {
      const head = el("div", "agesum"); head.append(bar(parts, sum, ageLabel(t)));
      const legend = el("div", "agelegend");
      aging.buckets.forEach((i, k) => { const item = el("span", "agekey"); item.append(el("i", `age${k}`), el("span", "", `${humanize(b.header[i])} ${formatCell("money", t[i] ?? "")}`)); legend.append(item); });
      head.append(legend); box.append(head);
    }
  }
  thead.append(hr); table.append(thead, tbody); wrap.append(table); box.append(wrap);
  box.draw = draw;
  box.setRows = (rows) => { rowsAll = rows; setup(); draw(); };
  draw();
  return box;
}

let app: App;
async function fetchRest(rid: string, header: string[], have: string[][], expected: number): Promise<string[][] | null> {
  // offset 0: the saved table as the engine keeps it (the inline rows are formatted to fit the reply; refetching keeps one shape)
  const rows: string[][] = []; let offset: number | null = 0, pages = 0;
  const links = header.some((h) => h.endsWith("_link")) && !header.some((h) => h.includes(",")) ? { columns: header.join(",") } : {};   // a page may leave links out unless asked
  while (offset !== null && pages < MAX_PAGES && rows.length < MAX_ROWS) {
    const r = await app.callServerTool({ name: "read_result", arguments: { result_id: rid, offset, max_chars: 60000, ...links } });
    const text = (r.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("\n");
    const page = r.isError ? null : parsePage(text);
    if (!page) return null;
    const idx = header.map((h) => page.header.indexOf(h));
    if (idx.some((i) => i < 0)) return null;   // a different table: keep what the answer showed
    for (const row of page.rows) rows.push(idx.map((i) => row[i] ?? ""));
    offset = page.next; pages++;
  }
  return rows.length > have.length || rows.length >= expected ? rows.slice(0, MAX_ROWS) : null;
}

function render(text: string, isError: boolean) {
  const p = parseAnswer(text);
  root.replaceChildren();
  if (isError || p.error || !p.blocks.length) { root.append(el("pre", isError || p.error ? "error" : "plain", text)); return; }
  const mi = mainBlock(p.blocks), main = p.blocks[mi];
  const head = el("header", "head");
  if (p.title) head.append(el("h1", "title", p.title));
  if (p.answer) head.append(el("p", "answer", p.answer));
  const cap = (x?: string) => (x ? x.charAt(0).toUpperCase() + x.slice(1) : x);
  const meta = [cap(p.scope), p.period].filter(Boolean).join(" · ");
  if (meta) head.append(el("p", "meta", meta));
  root.append(head);
  const stats = p.blocks.flatMap((x, i) => (i === mi ? [] : asStats(x) ?? []));
  if (stats.length) {
    const dl = el("dl", "stats");
    for (const [k, v] of stats) { const d = el("div", "stat"); d.append(el("dt", "", k), el("dd", "", formatCell(columnKind(k, [v]), v))); dl.append(d); }
    root.append(dl);
  }

  const bar = el("div", "bar");
  const input = el("input", "filter"); input.type = "search"; input.placeholder = "Filter rows"; input.setAttribute("aria-label", "Filter rows");
  const count = el("span", "count");
  bar.append(input, count);
  root.append(bar);
  const status = el("p", "banner");
  const table = renderTable(main, () => input.value);
  let complete = !p.more;
  const totalRows = p.more?.total ?? main.rows.length;
  table.addEventListener("drawn", (e) => {
    const { shown, total } = (e as CustomEvent).detail as { shown: number; total: number };
    count.textContent = `${shown === total ? "" : `${shown} of `}${total} row${total === 1 ? "" : "s"}${complete ? "" : ` (of ${totalRows})`}`;
  });
  input.addEventListener("input", () => { table.draw?.(); others.forEach((o) => o.draw?.()); });
  root.append(status, table);
  table.draw?.();

  if (p.more) {
    status.textContent = `Loading all ${p.more.total} rows…`;
    if (!p.rid) status.textContent = `Showing ${p.more.shown} of ${p.more.total} rows. Ask for the rest to see them all.`;
    else fetchRest(p.rid, main.header, main.rows, p.more.total).then((rows) => {
      const tot = main.rows[main.rows.length - 1];
      if (rows && tot && /^TOTAL$/i.test(tot[0] ?? "")) rows.push(tot);   // the engine's total covers every row
      if (rows) { complete = rows.length >= p.more!.total; table.setRows?.(rows); status.textContent = complete ? "" : `Showing the first ${rows.length} of ${p.more!.total} rows.`; }
      else status.textContent = `Showing ${p.more!.shown} of ${p.more!.total} rows. Ask for the rest to see them all.`;
      if (!status.textContent) status.remove();
    }).catch(() => { status.textContent = `Showing ${p.more!.shown} of ${p.more!.total} rows. Ask for the rest to see them all.`; });
  } else status.remove();

  const rest = p.blocks.filter((_, i) => i !== mi && !asStats(b(i)));
  function b(i: number) { return p.blocks[i]; }
  const others: Drawn[] = [];
  if (rest.length) {
    const d = el("details", "more"); d.append(el("summary", "", rest.length === 1 ? `1 more table${rest[0].label ? ` (${rest[0].label})` : ""}` : `${rest.length} more tables`));
    for (const b of rest) { if (b.label && rest.length > 1) d.append(el("h2", "sub", b.label)); const t = renderTable(b, () => input.value); others.push(t); d.append(t); }
    root.append(d);
  }
  const notes = [...p.blocks.flatMap((b) => b.notes), ...p.footer].filter((n) => !/^\(\d+(\.\d+)?s, live\)$/.test(n) && !/^[A-Za-z][\w ]{0,40}:$/.test(n));
  if (notes.length) {
    const d = el("details", "notes"); d.append(el("summary", "", "How this was calculated"));
    for (const n of notes) d.append(el("p", "note", n));
    root.append(d);
  }
}

app = new App({ name: "rentmanager-table", version: "2" }, {}, { autoResize: true });
app.addEventListener("toolresult", (params) => {
  const text = (params.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("\n");
  render(text, !!params.isError);
});
app.addEventListener("hostcontextchanged", (ctx) => { if (ctx.theme) applyDocumentTheme(ctx.theme); if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables); });
await app.connect();
const ctx = app.getHostContext();
if (ctx?.theme) applyDocumentTheme(ctx.theme);
if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
