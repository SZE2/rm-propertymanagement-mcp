// One MCP server for both ways to run (local stdio and hosted): the registry's tools, the engine's instructions, and the shipped
// guides as Agent Skills through the SDK's skills extension. resources/list stays empty (older clients keep the list they had).
import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import { SkillsExtension, type SkillCatalog, type SkillFiles } from "@modelcontextprotocol/server/ext/skills";
import { nodeSkillFiles } from "@modelcontextprotocol/server/ext/skills/node";
import path from "node:path";
import type { Ctx } from "./context.ts";
import { INSTRUCTIONS, toolList, toolsCall } from "./registry.ts";
import { WRITE_INSTRUCTIONS, WRITE_TOOLS, switchedOff, writeCall } from "./write.ts";

export const VERSION: string = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;

/** Several skill folders as one: the first folder that holds a skill name wins. */
function mergedSkillFiles(roots: string[]): SkillFiles {
  const fs = roots.map(nodeSkillFiles);
  const owner = async (top: string) => { for (const f of fs) { try { if ((await f.list("")).some((e) => e.name === top)) return f; } catch { /* folder missing */ } } return null; };
  return {
    async list(dir) {
      if (!dir) { const seen = new Set<string>(), out = []; for (const f of fs) { try { for (const e of await f.list("")) if (!seen.has(e.name)) { seen.add(e.name); out.push(e); } } catch { /* missing */ } } return out; }
      const f = await owner(dir.split("/")[0]); if (!f) throw new Error(`no skill folder ${dir}`); return f.list(dir);
    },
    async read(p) { const f = await owner(p.split("/")[0]); if (!f) throw new Error(`no skill file ${p}`); return f.read(p); },
  };
}

/** The guides: skills/ always; local/skills/ (one installation's own) only when running locally; skills-write/ only when writes are on. RM_MCP_SKILLS=0 turns them off. */
export async function loadSkillCatalog(root: string, hosted: boolean, env: NodeJS.ProcessEnv, write = false): Promise<SkillCatalog | null> {
  if (env.RM_MCP_SKILLS === "0") return null;
  const roots = [path.join(root, "skills"), ...(hosted ? [] : [path.join(root, "local", "skills")]), ...(write ? [path.join(root, "skills-write")] : [])];   // hosted: never this folder's private skills
  return SkillsExtension.load(mergedSkillFiles(roots), { cacheHint: { ttlMs: 60000, cacheScope: "private" } as never, onWarning: (w) => process.stderr.write(`[rm-mcp] skill: ${JSON.stringify(w)}\n`) });
}

export function instructions(skills: SkillCatalog | null, limit = 25): string {
  const uris = (skills?.entries ?? []).map((e) => e.uri).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return INSTRUCTIONS + (uris.length ? "\nGUIDES: before a multi-step task, read the matching guide with resources/read (the read_resource tool), then follow it: " + uris.slice(0, limit).join("; ") : "");
}

/** The MCP server for one user context (local: the process; hosted: the signed-in user). */
export function buildServer(ctx: () => Ctx | Promise<Ctx>, skills: SkillCatalog | null, extraCaps: Record<string, unknown> = {}, write = false): McpServer {
  const mcp = new McpServer(write ? { name: "rentmanager-write-test", title: "Rent Manager (write beta)", version: `${VERSION}-write-beta` } : { name: "rentmanager-readonly", version: VERSION },
    { capabilities: { tools: { listChanged: false }, ...extraCaps }, instructions: instructions(skills) + (write ? WRITE_INSTRUCTIONS : "") });
  // the write tools exist only for a context that can write (RM_WRITE=1); every other server is exactly the read-only one
  mcp.server.setRequestHandler("tools/list", async () => { const c = await ctx(); return { tools: [...toolList(c), ...(c.rmWrite ? WRITE_TOOLS.filter((t) => !switchedOff(c, t.name)) : [])] as never }; });
  mcp.server.setRequestHandler("tools/call", async (req, sctx) => {
    const c = await ctx(), args = (req.params.arguments ?? {}) as never;
    if (c.rmWrite && WRITE_TOOLS.some((t) => t.name === req.params.name))
      return (await writeCall(c, req.params.name, args, (sctx as { mcpReq?: { inputResponses?: Record<string, unknown> } }).mcpReq?.inputResponses)) as never;
    return (await toolsCall(c, req.params.name, args)) as never;
  });
  if (skills) { skills.attach(mcp); mcp.server.setRequestHandler("resources/list", async () => ({ resources: [] })); }
  return mcp;
}
