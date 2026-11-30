// Charge-type families: 'rent' (tenant-paid rent types) and 'subsidy' (rental assistance, HAP...). Both are rent: total = sum.
// Ledger rows carry only the DESCRIPTION, recurring-charge rows carry code + description, so both are matched.
// Ported from server.py classify_charge_type / load_charge_families / charge_family. No module state: the caller loads the
// user's file once per tool call and passes it in.
import { readFileSync } from "node:fs";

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
