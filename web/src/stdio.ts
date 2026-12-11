#!/usr/bin/env node
// The local server: Claude Desktop, Claude Code, ChatGPT desktop / Codex and Hermes start this over stdio. stdout carries only the
// protocol; notes go to stderr. Usage: node web/src/stdio.ts [--root <folder with .env, spec/, recipes/>]
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { localCtx, rootFromArgs } from "./local.ts";
import { buildServer, loadSkillCatalog } from "./engine/server.ts";

const root = rootFromArgs(), ctx = localCtx(root);
const mcp = buildServer(() => ctx, await loadSkillCatalog(root, false, ctx.env, !!ctx.rmWrite), {}, !!ctx.rmWrite);
await mcp.connect(new StdioServerTransport());
