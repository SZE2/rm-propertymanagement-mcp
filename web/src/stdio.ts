#!/usr/bin/env node
// The local server: Claude Desktop, Claude Code, ChatGPT desktop / Codex and Hermes start this over stdio. stdout carries only the
// protocol; notes go to stderr. Usage: node web/src/stdio.ts [--root <folder with .env, spec/, recipes/>]
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { localCtx } from "./local.ts";
import { buildServer, loadSkillCatalog } from "./engine/server.ts";

const i = process.argv.indexOf("--root");
const root = path.resolve(i > 0 ? process.argv[i + 1] : path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".."));
const ctx = localCtx(root);
const mcp = buildServer(() => ctx, await loadSkillCatalog(root, false));
await mcp.connect(new StdioServerTransport());
