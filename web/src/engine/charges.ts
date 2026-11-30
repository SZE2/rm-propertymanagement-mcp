// Charge-type families: 'rent' (tenant-paid rent types) and 'subsidy' (rental assistance, HAP...). Both are rent: total = sum.
// Ledger rows carry only the DESCRIPTION, recurring-charge rows carry code + description, so both are matched.
// Ported from server.py classify_charge_type / load_charge_families / charge_family. No module state: the caller loads the
// user's file once per tool call and passes it in.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { CMD, type Ctx } from "./context.ts";
import { ToolError } from "./errors.ts";
import { api, apiError } from "./fetch.ts";
import type { Dict } from "./py.ts";

export type Family = "rent" | "subsidy" | null;
export type Families = { rent: Set<string>; subsidy: Set<string>; rent_d: Set<string>; subsidy_d: Set<string>; has_d: boolean };

const RENT_CODE = new Set(["rc", "u&o", "rent", "mr", "br"]);
const RENT_WORD = /\brent\b|use and occupancy|\bu&o\b/i;
const RENT_EXCL = new RegExp("\\b(pet|parking|garage|storage|loss|concession|credit|late|fee|fees|deposit|deposits|insurance|discount|employee|" +
  "violation|against|collection|payment|back|forfeit\\w*|forefeit\\w*|refund\\w*|adjust\\w*|waiver|abatement|prepa\\w*|free|nsf|legal|court)\\b", "i");
const SUBSIDY_DESC = /rental assistance$|subsid|section ?8|\bs8\b|\bhap\b|\bhcv\b|\bpha\b|\bvash\b|voucher|housing choice|housing and urban|nycha|^hpd$|^ms8$/i;
const SUBSIDY_CODE = new Set(["ra", "hap", "hud", "ms8", "hpd", "nycha", "hcv", "pha", "s8", "vash"]);
const str = (v: unknown) => (v ? String(v) : "");

/** Default name-pattern classifier. Rent = the word 'rent' (not rental/renters) or use-and-occupancy, minus pet, parking,
 *  storage, loss, concession, credit, late, fee, deposit, insurance... types. */
export function classifyChargeType(code: unknown, desc: unknown = ""): Family {
  const c = str(code).trim().toLowerCase(), d = str(desc).trim();
  if (SUBSIDY_CODE.has(c) || (d && SUBSIDY_DESC.test(d) && !/loss|credit/i.test(d))) return "subsidy";
  if (RENT_CODE.has(c)) return "rent";
  for (const t of [d, str(code)]) if (t && RENT_WORD.test(t) && !RENT_EXCL.test(t)) return "rent";
  return null;
}

/** The user's local/charge_types.json (written by setup, user-editable), or null when absent or unreadable. */
export function loadChargeFamilies(file: string): Families | null {
  try {
    const d = JSON.parse(readFileSync(file, "utf8"));
    if (!d || typeof d !== "object" || Array.isArray(d)) return null;
    const lw = (k: string) => new Set<string>(((d[k] ?? []) as unknown[]).map((x) => String(x).trim().toLowerCase()));
    return { rent: lw("rent"), subsidy: lw("subsidy"), rent_d: lw("rent_descriptions"), subsidy_d: lw("subsidy_descriptions"),
      has_d: "rent_descriptions" in d || "subsidy_descriptions" in d };
  } catch { return null; }
}

/** Exact description match, or the description starts with a listed one ('Rent Charge 10/2026'). */
const descMatch = (d: string, names: Set<string>) => names.has(d) || [...names].some((n) => n.length >= 4 && d.startsWith(n + " "));

/** With the user's file present it is the authority (code OR description); without it, the default classifier. */
export function chargeFamily(fam: Families | null, code: unknown, desc: unknown = ""): Family {
  if (!fam) return classifyChargeType(code, desc);
  const c = str(code).trim().toLowerCase(), d = str(desc).trim().toLowerCase();
  if ((c && fam.subsidy.has(c)) || (d && fam.subsidy.has(d))) return "subsidy";
  if ((c && fam.rent.has(c)) || (d && fam.rent.has(d))) return "rent";
  if (d && descMatch(d, fam.subsidy_d)) return "subsidy";
  if (d && descMatch(d, fam.rent_d)) return "rent";
  if (!fam.has_d && d && (!c || c === d)) return classifyChargeType(null, desc);   // description-only call against an old codes-only file
  return null;
}

/** Classify this install's ChargeTypes by the name patterns into local/charge_types.json (kept unless force). -1 = kept. */
export async function writeChargeTypes(ctx: Ctx, force = false): Promise<number> {
  const file = path.join(ctx.dataDir, "local", "charge_types.json");
  if (existsSync(file) && !force) return -1;
  const [s, , d] = await api(ctx, "/ChargeTypes", { pageSize: 1000n, fields: "ChargeTypeID,Name,Description,IsActive" });
  if (s !== 200 || !Array.isArray(d)) throw new ToolError("Could not list ChargeTypes: " + apiError(s, d));
  const fam = { rent: [] as string[], subsidy: [] as string[] }, desc = { rent: [] as string[], subsidy: [] as string[] };
  for (const ct of d as Dict[]) {
    const k = classifyChargeType(ct.get("Name"), ct.get("Description"));
    if (!k) continue;
    fam[k].push((ct.get("Name") ?? null) as string);
    const dd = str(ct.get("Description")).trim();
    if (dd && !desc[k].includes(dd)) desc[k].push(dd);
  }
  mkdirSync(path.dirname(file), { recursive: true });
  const t = ctx.now(), day = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
  writeFileSync(file, JSON.stringify({ note: "Charge types counted as rent. 'rent' = tenant-paid rent types, 'subsidy' = rental assistance / HAP etc. Both are rent: total rent = rent + subsidy. " +
    `Match is on the CODE (Name; recurring charges) or the DESCRIPTION (*_descriptions; ledger rows only carry the description). Edit freely; regenerate: ${CMD.setup} --charge-types --force`,
    generated: day, rent: fam.rent, subsidy: fam.subsidy, rent_descriptions: desc.rent, subsidy_descriptions: desc.subsidy }, null, 1), { mode: 0o600 });
  try { chmodSync(file, 0o600); } catch { /* not POSIX */ }
  return fam.rent.length + fam.subsidy.length;
}
