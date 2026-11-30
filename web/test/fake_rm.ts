// Fake Rent Manager for the engine tests (invented data): paging, x-total-results, out-of-memory answers, 204, single objects, errors.
import http from "node:http";
const mk = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i + 1));
const DATA: Record<string, string[]> = {
  "/Units": mk(2345, (i) => `{"UnitID":${i},"Name":"U-${i}","Rent":${1200 + (i % 7) * 0.5}${i % 7 === 0 ? ".0" : ""},"PropertyID":${(i % 9) + 1}}`),
  "/Tenants": mk(1500, (i) => `{"TenantID":${i},"Name":"T${i}","Balance":${(i % 13) * 10.25}}`),
  "/Charges": mk(700, (i) => `{"ChargeID":${i},"Amount":${i}.0}`),
  "/Transactions": mk(1200, (i) => `{"ID":${i},"Date":"2026-01-${String((i % 28) + 1).padStart(2, "0")}T00:00:00"}`),
  "/Bad": mk(30, (i) => `{"ID":${i}}`),
};
const OOM = '{"Message":"An error has occurred.","DeveloperMessage":"Exception of type System.OutOfMemoryException was thrown."}';
/** Starts it on a free port; returns { server, url }. */
export async function startFakeRm() {
  const server = http.createServer((req, res) => {
  const u = new URL(req.url!, "http://x"), p = u.pathname, q = u.searchParams;
  const send = (s: number, b: string, h: Record<string, string> = {}) => { res.writeHead(s, { "content-type": "application/json", ...h }); res.end(b); };
  if (p === "/Empty") return send(204, "");
  if (p === "/Units/5") return send(200, '{"UnitID":5,"Name":"U-5","Rent":1200.0}');
  if (p === "/Err") return send(400, '{"ModelState":{"filters":["bad filter a","bad filter b"],"x":"one"}}');
  if (p === "/Bad" && (q.get("orderingOptions") || q.get("embeds"))) return send(404, '{"DeveloperMessage":"The given key was not present in the dictionary."}');
  const rows = DATA[p];
  if (!rows) return send(404, '{"Message":"No HTTP resource"}');
  const size = Number(q.get("pageSize") || 1000), page = Number(q.get("pageNumber") || 1);
  if (p === "/Tenants" && size > 250) return send(500, OOM);
  if (p === "/Charges" && page >= 3 && size > 50) return send(500, OOM);
  let list = rows;
  if (q.get("orderingOptions") === "Name" && p === "/Units") list = [...rows].reverse();
  const slice = list.slice((page - 1) * size, page * size);
  if (!slice.length) return send(204, "");
  send(200, "[" + slice.join(",") + "]", { "x-total-results": String(rows.length) });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}
