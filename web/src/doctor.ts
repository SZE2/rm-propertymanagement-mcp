#!/usr/bin/env node
// Health check for the local read-only server. Never prints credentials.
//   node web/src/doctor.ts [--root <folder>]
// OK = fine. WARN = continue, but read it (a WARN on a privilege / HTTP 204 line means that data will be MISSING from answers until
// the Rent Manager user gets View privileges / property access). FAIL = stop and fix. Exit code 1 when any FAIL.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { CMD, loadEnv, localClient, localCtx, rootFromArgs } from "./local.ts";
import type { GetOpts } from "./rm.ts";
import { index } from "./engine/spec.ts";
import { writeChargeTypes } from "./engine/charges.ts";
import { loadRecipes } from "./engine/recipes.ts";
import { reportBy } from "./engine/reports.ts";
import { findResource, validate } from "./engine/resource.ts";
import { writeAccess } from "./engine/access.ts";

/** A network error with its cause (Node's fetch says only "fetch failed"); never includes a token or password. */
export const why = (e: unknown) => { const err = e as Error & { cause?: { code?: string; message?: string } }; return [err.message, err.cause?.code ?? err.cause?.message].filter(Boolean).join(": "); };
export const CERT_HINT = " (certificate problem: on a company network a proxy may re-sign HTTPS; run node with --use-system-ca, or ask your IT team)";
export const isCert = (s: string) => /CERT|SSL|self.signed/i.test(s);

export async function doctor(root: string, out: (s: string) => void = console.log): Promise<number> {
  let fails = 0;
  const line = (ok: boolean | null, msg: string) => { out(`[${ok === true ? "OK " : ok === null ? "WARN" : "FAIL"}] ${msg}`); if (ok === false) fails++; };
  const finish = () => { out(`\n${fails ? `${fails} FAIL line(s). Stop and fix those first (WARN lines do not block, but read them).` : "All good."}`); return fails ? 1 : 0; };
  line(Number(process.versions.node.split(".")[0]) >= 26, `Node ${process.versions.node}`);
  try { import.meta.resolve("@modelcontextprotocol/server"); line(true, "server packages installed"); }
  catch { line(false, "server packages missing: in this folder run  npm ci --omit=dev --prefix web  (once, and after each update)"); }
  const env = loadEnv(root), keys = ["RM_COMPANY", "RM_USERNAME", "RM_PASSWORD"].filter((k) => env[k]);
  line(keys.length === 3, `.env has ${keys.join(", ") || "nothing"}${keys.length === 3 ? "" : ` (run ${CMD.setup})`}`);
  if (keys.length < 3) return finish();
  const { rm, session } = localClient(root, env);
  let token: string;
  try { const t0 = Date.now(); token = await session.token(true); line(true, `login OK (${((Date.now() - t0) / 1000).toFixed(1)}s)`); }
  catch (e) { const w = why(e); line(false, `login failed: ${w}${isCert(w) ? CERT_HINT : ""}`); return finish(); }
  const loc = env.RM_LOCATION || "";
  const g = async (p: string, o: GetOpts) => { try { return await rm.get(p, token, o); } catch (e) { return { status: why(e), headers: new Headers(), body: "" }; } };   // an error is a FAIL line, not a crash
  const L = await g("/Current/Locations", { text: true });
  let n: unknown = L.status; try { const d = JSON.parse(L.body as string); if (Array.isArray(d)) n = d.length; } catch { /* keep the status */ }
  line(L.status === 200, `locations visible to this user: ${n}; using ${loc ? `LocationID ${loc}` : "the user's default location"}`);
  out("Privileges checked by Rent Manager for key reads (X-Checked-Privileges):");
  const ACCOUNTING = "/GLAccounts";   // cheap accounting read (General ledger accounts: View); any non-200 is a WARN, never a FAIL
  let last: Headers | null = null;
  for (const p of ["/Properties", "/Units", "/Tenants", "/Leases", "/Charges", "/Payments", "/Owners", "/Reports", ACCOUNTING]) {
    const r = await g(p, { params: { pageSize: 1 }, location: loc || undefined, text: true, checkedPrivileges: true });
    last = r.headers;
    const ok = r.status === 200 ? true : r.status === 204 || p === ACCOUNTING ? null : false;
    const fix = typeof r.status !== "number" ? `  -> not checked; re-run ${CMD.setup} (the API structure may be incomplete)`
      : `  -> data from this area will be MISSING from answers: give the API user View privileges / property access in Rent Manager, then re-run ${CMD.setup} --index`;
    line(ok, `${p.padEnd(12)} ${typeof r.status === "number" ? "HTTP " : ""}${r.status}  total=${r.headers.get("x-total-results") ?? "?"}  privileges: ${(r.headers.get("x-checked-privileges") ?? "-").slice(0, 150)}${r.status === 200 ? "" : fix}`);
  }
  const lim = ["x-ratelimit-limit", "x-ratelimit-remaining", "x-ratelimit-resettime"].filter((k) => last?.get(k)).map((k) => `${k}=${last!.get(k)}`);
  line(lim.length ? true : null, `rate limit: ${lim.join(", ") || "headers not seen"} (this server sends at most ${env.RM_RATE || 7} req/s)`);
  const ctx = localCtx(root, env);
  let tot = 0, files = 0;
  const walk = (d: string) => { let es; try { es = readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else { try { tot += statSync(f).size; files++; } catch { /* gone */ } } } };
  walk(ctx.outDir);
  line(tot <= 2 ** 30 ? true : null, `output dir ${ctx.outDir}: ${files} files, ${(tot / 1048576).toFixed(1)} MB${tot <= 2 ** 30 ? "" : " (over 1 GB; delete old files yourself, doctor never deletes)"}`);
  let idx;
  try { idx = index(ctx.specDir); } catch { idx = null; }
  if (!idx) line(false, `spec/index.json missing (run ${CMD.setup}; it downloads the API structure and builds the index)`);
  else {
    const age = (Date.now() - statSync(path.join(ctx.specDir, "index.json")).mtimeMs) / 86400000, st: Record<string, number> = {};
    for (const r of Object.values(idx.resources)) if (r.status !== undefined) st[String(r.status)] = (st[String(r.status)] ?? 0) + 1;
    line(age < 90 ? true : null, `index built ${idx.built} (${age.toFixed(0)} days ago): ${JSON.stringify((idx as { counts?: unknown }).counts ?? {})}`);
    const v = last?.get("x-api-version");
    line(Object.keys(st).length ? true : null, `resource access at index time: ${Object.keys(st).length ? JSON.stringify(st) : `not verified (run ${CMD.setup} --index)`}${v ? `; API version now ${v}` : ""}`);
  }
  const ct = path.join(root, "local", "charge_types.json");   // rent / subsidy charge-type families
  if (!existsSync(ct)) {
    try { line(true, `local/charge_types.json created: ${await writeChargeTypes(ctx)} rent/subsidy charge types (edit it if your names differ)`); }
    catch (e) { line(null, `local/charge_types.json missing and could not be created (${(e as Error).message}); name patterns are used`); }
  }
  else {
    try {
      const d = JSON.parse(readFileSync(ct, "utf8"));
      if (!d.rent?.length) line(false, `local/charge_types.json has NO rent types: rent summaries will be empty (edit it, or ${CMD.setup} --charge-types --force)`);
      else if (!("rent_descriptions" in d)) line(null, `local/charge_types.json has no descriptions (ledger rows only carry the description; default patterns are used for them). Regenerate: ${CMD.setup} --charge-types --force`);
      else line(true, `local/charge_types.json: ${d.rent.length} rent types, ${(d.subsidy ?? []).length} subsidy types`);
    } catch { line(false, "local/charge_types.json is not valid JSON"); }
  }
  const al = path.join(root, "local", "aliases.json");
  if (!existsSync(al)) line(null, `local/aliases.json missing (${CMD.setup} --aliases); resolve() will read /Properties live`);
  else {
    const ps: Record<string, unknown>[] = JSON.parse(readFileSync(al, "utf8")).properties ?? [];
    if (ps.length && !ps.every((p) => "billing" in p && "address" in p && "owners" in p))
      line(null, `local/aliases.json is an old index without billing names, addresses and owners (resolve() cannot find a property by those yet; it rebuilds itself on first use, or run: ${CMD.setup} --aliases)`);
    else line(true, `local/aliases.json: ${ps.length} properties, ${ps.filter((p) => (p.aliases as unknown[] | undefined)?.length).length} with nicknames; searchable by name, billing name, address, owner`);
  }
  const recs = loadRecipes(root), names = new Set(recs.map((r) => r.name)), clean = (fs: string[] = []) => fs.map((c) => c.split("|").slice(-1)[0]).filter((c) => !c.includes("{")).join(";");
  let bad = 0;
  for (const r of recs) {
    try {
      const req = r.request ?? {};
      if ("bundle" in req) {
        const miss = (req.bundle as unknown[]).map((b) => (b && typeof b === "object" ? (b as { recipe?: string }).recipe : b)).filter((m) => typeof m === "string" && !names.has(m));
        if (miss.length) throw new Error(`bundle references unknown recipes ${JSON.stringify(miss)}`);
      } else if ("report" in req) {
        const rep = reportBy(ctx, req.report);
        if (req.report_id != null && String(req.report_id) !== String(rep.id)) out(`  WARN recipe ${r.name}: report_id ${req.report_id} differs from id ${rep.id} of '${rep.name}' here; using the name`);
        const ks = new Set((rep.params ?? []).map((p) => String(p.key).toLowerCase())), missing = Object.keys(req.parameters ?? {}).filter((k) => !ks.has(k.toLowerCase()));
        if (missing.length) throw new Error(`unknown report params ${JSON.stringify(missing)}`);
      } else {
        const q = req.query, res = findResource(ctx.specDir, String(q.resource).replace("{tenant}", "1"));
        let probs = validate(ctx, res.model, q.fields ?? "", q.embeds ?? "", clean(q.filters), q.orderby ?? "")[4];
        const mk = r.post?.mark ?? [];   // flagging queries of a recipe must validate too (one mark or a list)
        for (const m of Array.isArray(mk) ? mk : [mk]) { if (probs.length) break; probs = validate(ctx, res.model, m.key, "", clean(m.filters), "")[4]; }
        if (probs.length) throw new Error(probs.join("; "));
      }
    } catch (e) { bad++; line(false, `recipe ${r.name}: ${(e as Error).message}`); }
  }
  line(bad === 0, `recipes: ${recs.length} loaded, ${bad} invalid against this API spec${bad ? " (the other tools and recipes still work: note the recipe names for a bug report and continue only if the user agrees)" : ""}`);
  if (env.RM_WRITE === "1") {   // a missing privilege is a WARN, never a FAIL: the read-only tools still work
    out("\nWrite test: what this login may change");
    const a = await writeAccess(ctx);
    for (const l of a.lines) l.available ? line(l.state === "OK" ? true : null, l.text) : out(`  ${l.text}`);
    for (const [h, xs] of [["To enable in Rent Manager:", a.enable], ["More than this server needs (consider turning off):", a.extra]] as const) if (xs.length) out(`${h}\n${xs.map((s) => `  - ${s}`).join("\n")}`);
  }
  return finish();
}

if (import.meta.main) process.exitCode = await doctor(rootFromArgs());
