// `enum_values`, ported from the Python engine (server.py t_enum_values): same text for every enum the API structure holds.
// Unknown names (the engine answers with difflib suggestions) and enums without downloaded values return null, so the
// Python worker answers those exactly as before.
import path from "node:path";
import { index, readJson } from "../engine/spec.ts";

export function enumValuesText(specDir: string, name: string): string | null {
  if (!/^[A-Za-z0-9_]{1,100}$/.test(name)) return null;
  const names = index(specDir).enums ?? [];
  const real = names.includes(name) ? name : names.find((n) => n.toLowerCase() === name.toLowerCase());
  if (!real) return null;
  let d: { Value?: unknown; Name?: unknown; Description?: unknown }[];
  try { d = readJson(path.join(specDir, "enums", `${real}.json`)); } catch { return null; }
  if (!Array.isArray(d)) return null;
  const v = (x: unknown) => (x === null || x === undefined ? "None" : typeof x === "boolean" ? (x ? "True" : "False") : String(x));   // like Python's str()
  return `${real}:\n` + d.map((e) => `${v(e.Value)} = ${v(e.Name)}${e.Description && e.Description !== e.Name ? ` (${v(e.Description)})` : ""}`).join("\n");
}
