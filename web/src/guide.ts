// Company guides: a company's own house rules (property shorthand, nicknames, cross-streets, buildings split across property IDs,
// owner entities), written by its administrator and kept on the server's private volume only: never in the repo or the image.
// Layout: <guides>/<company code>/<location id or "default">/<topic>.md. The guide names PropertyIDs, which repeat across Rent
// Manager locations, so a guide is served only to users of that company AND location; everyone else gets the generic stub.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { COMPANY_RE } from "./rm.ts";

export const GUIDE_TOOL = {
  name: "company_guide", title: "Company guide",
  description: "Rent Manager: this company's own rules for finding the right property from a vague reference (shorthand, nickname, " +
    "cross-street, address, owner LLC, one building split across several property IDs) and its house conventions. Call it before the " +
    "first property-scoped call whenever the user does not give an exact property name; then resolve and query as it says.",
  inputSchema: { type: "object" as const, properties: { topic: { type: "string", description: "Optional: one topic name from the list it returns" } } },
  annotations: { title: "Company guide", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

export const GUIDE_STUB = [
  "No company guide is set up for this Rent Manager company yet, so there is no house list of property shorthand or nicknames.",
  "Find the property from what Rent Manager holds:",
  "1. resolve(term='<the user's words>') matches property names, short names, owner LLCs (billing names), property addresses and unit street addresses (St/Street, Ave/Avenue and unit numbers do not matter); resolve(term='') lists every active property.",
  "2. One clear match: use its PropertyID for every later call and name the property you used.",
  "3. Several matches or none: show the candidates and ask the user. Never guess, and never merge two properties.",
  "4. A street address: pass it to resolve as is (e.g. '12 Elm St' or 'unit 4B on Elm'); a different house number is never a match.",
  "5. Owner entity (LLC): resolve(term='<LLC name>') returns every property that LLC owns.",
  "The administrator of this server can add a company guide with the company's own shorthand.",
].join("\n");

const TOPIC_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_CHARS = 20000;

/** The guide text for one user's company and location (or the stub). Never throws. */
export function companyGuide(root: string, company: string | undefined, location: string | undefined, topic?: unknown): string {
  const co = String(company ?? "").toLowerCase(), loc = String(location ?? "").trim() || "default";
  if (!COMPANY_RE.test(co) || !/^(default|\d{1,9})$/.test(loc)) return GUIDE_STUB;
  const dir = path.join(root, co, loc);
  let topics: string[] = [];
  try { topics = readdirSync(dir).filter((f) => f.endsWith(".md") && TOPIC_RE.test(f.slice(0, -3))).map((f) => f.slice(0, -3)).sort(); } catch { return GUIDE_STUB; }
  if (!topics.length) return GUIDE_STUB;
  const want = typeof topic === "string" && topic.trim() ? topic.trim().toLowerCase() : "";
  if (want && !topics.includes(want)) return `No topic '${want}'. Topics: ${topics.join(", ")}.`;
  const read = (t: string) => { try { return readFileSync(path.join(dir, `${t}.md`), "utf8").replace(/^---\n[\s\S]*?\n---\n/, "").trim(); } catch { return ""; } };
  const body = (want ? [want] : topics).map((t) => `# Topic: ${t}\n${read(t)}`).join("\n\n");
  const head = `Company guide for this Rent Manager company (location ${loc}). Follow it before guessing; when it and Rent Manager disagree, say so and ask.`;
  const text = `${head}\n\n${body}`;
  return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n...(cut; call company_guide(topic=...) for one topic: ${topics.join(", ")})` : text;
}
