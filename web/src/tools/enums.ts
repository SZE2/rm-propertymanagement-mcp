// `enum_values`, ported from the Python engine (server.py t_enum_values): same text for every enum the API structure holds.
// Unknown names (the engine answers with difflib suggestions) and enums without downloaded values return null, so the
// Python worker answers those exactly as before.
import path from "node:path";
import { existsSync } from "node:fs";
import { index, readJson } from "../engine/spec.ts";
import { NotRun, ToolError } from "../engine/errors.ts";
import { suggest } from "../engine/fuzzy.ts";

/** The bridge-era wrapper: null (left to the engine) for every error. */
export function enumValuesText(specDir: string, name: string): string | null {
  try { return enumValues(specDir, name); } catch (e) { if (e instanceof ToolError) return null; throw e; }
}

/** The enum_values tool. A name with anything but letters, digits and _ is never a file path: it is simply unknown. */
export function enumValues(specDir: string, name0: unknown): string {
  const name = String(name0 ?? ""), names = index(specDir).enums ?? [];
  const safe = /^[A-Za-z0-9_]{1,100}$/.test(name);
  const real = safe && existsSync(path.join(specDir, "enums", `${name}.json`)) ? name : names.find((n) => n.toLowerCase() === name.toLowerCase());
  if (!real) throw new ToolError(`Unknown enum '${name}'. Close: ${suggest(name, names, 8).join(", ")}`);
  let d: { Value?: unknown; Name?: unknown; Description?: unknown }[];
  try { d = readJson(path.join(specDir, "enums", `${real}.json`)); }
  catch { throw new NotRun(`Enum '${real}' exists in Rent Manager, but its values are not in the local spec. Read the field's values from query results instead (e.g. group_by on that field); re-running spec_pull.py may add them.`); }
  if (!Array.isArray(d)) d = [];
  const v = (x: unknown) => (x === null || x === undefined ? "None" : typeof x === "boolean" ? (x ? "True" : "False") : String(x));   // like Python's str()
  return `${real}:\n` + d.map((e) => `${v(e.Value)} = ${v(e.Name)}${e.Description && e.Description !== e.Name ? ` (${v(e.Description)})` : ""}`).join("\n");
}
