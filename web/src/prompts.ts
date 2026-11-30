// Ready-made questions (MCP prompts): hosts show them as one-click commands, e.g. /rentmanager:delinquency. Each one is a short
// instruction for the assistant that names the recipe to run; the answers come from the same read-only tools.
type Arg = { name: string; description: string; required?: boolean };
type P = { name: string; title: string; description: string; arguments: Arg[]; text: (a: Record<string, string>) => string };

const where = (a: Record<string, string>) => (a.property?.trim() ? `property "${a.property.trim()}"` : "all properties (the whole portfolio)");
const PROPERTY: Arg = { name: "property", description: "Property name, nickname or ID; leave empty for all properties" };
const TAIL = " Quote the Scope line, keep numbers exactly as returned, and say if the answer holds only part of the rows.";

export const PROMPTS: P[] = [
  { name: "vacant_units", title: "Vacant units", description: "Which units are vacant right now", arguments: [PROPERTY],
    text: (a) => `Which units are vacant at ${where(a)}? Use run_recipe with name vacant_units.` + TAIL },
  { name: "delinquency", title: "Who owes rent", description: "Tenants behind on rent, with balance and days late", arguments: [PROPERTY],
    text: (a) => `Who is behind on rent at ${where(a)}? Use run_recipe with name delinquency and show balance and days late, largest first.` + TAIL },
  { name: "rent_roll_pdf", title: "Rent roll PDF", description: "A PDF rent roll to download", arguments: [{ ...PROPERTY, required: true, description: "Property name, nickname or ID" }],
    text: (a) => `Make a PDF rent roll for ${where(a)} with report_pdf (report "rent roll") and give me the download link.` },
  { name: "lease_expirations", title: "Leases expiring", description: "Leases that end in the coming months", arguments: [PROPERTY,
      { name: "days", description: "How many days ahead (default 90)" }],
    text: (a) => `Which leases expire in the next ${/^\d{1,4}$/.test(a.days ?? "") ? a.days : "90"} days at ${where(a)}? Use run_recipe with name lease_expirations.` + TAIL },
  { name: "profit_and_loss", title: "Profit and loss", description: "Income statement for a month (default last month)", arguments: [PROPERTY,
      { name: "month", description: "Month as YYYY-MM (default last month)" }],
    text: (a) => `Show the profit and loss for ${/^\d{4}-\d{2}$/.test(a.month ?? "") ? a.month : "last month"} at ${where(a)}. Use run_recipe with name profit_and_loss` +
      `${/^\d{4}-\d{2}$/.test(a.month ?? "") ? ` (start and end = that month)` : ""}; summarise income, expenses and net.` + TAIL },
  { name: "property_snapshot", title: "Property snapshot", description: "Occupancy, vacancy, delinquency and more for one property", arguments: [{ ...PROPERTY, required: true, description: "Property name, nickname or ID" }],
    text: (a) => `Give me a snapshot of ${where(a)}: use run_recipe with name property_snapshot and summarise each section in a sentence before its table.` + TAIL },
];

export const promptList = () => PROMPTS.map(({ name, title, description, arguments: args }) => ({ name, title, description, arguments: args }));

/** The prompt's message, or null for an unknown name. Argument values are only ever placed inside quotes in the text. */
export function promptGet(name: string, args: Record<string, unknown> = {}) {
  const p = PROMPTS.find((x) => x.name === name);
  if (!p) return null;
  const a = Object.fromEntries(Object.entries(args).map(([k, v]) => [k, String(v ?? "").replace(/["\n\r]/g, " ").slice(0, 120)]));
  return { description: p.description, messages: [{ role: "user" as const, content: { type: "text" as const, text: p.text(a) } }] };
}
