// The local server over stdio, in a temp folder with made-up credentials against a fake Rent Manager (never the repo's .env):
// it logs in from .env, keeps the token private, lists the tools, answers a call, serves the shared and the local guides.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod";
import { WEB, SPEC } from "./helpers.ts";
import { startFakeRm } from "./fake_rm.ts";

test("stdio: .env login, tools, a call, guides incl. local/skills", async () => {
  const { server, url } = await startFakeRm(), repo = path.join(WEB, ".."), R = mkdtempSync(path.join(tmpdir(), "rms-"));
  for (const d of ["recipes", "skills", "concepts.json", "report_keywords.json", "spec"]) symlinkSync(d === "spec" ? SPEC(repo) : path.join(repo, d), path.join(R, d));
  writeFileSync(path.join(R, ".env"), `RM_COMPANY=examplecompany\nRM_USERNAME=fake-user\nRM_PASSWORD="fake pass#1"\nRM_BASE_URL=${url}\nRM_MCP_LOG=off\n`);
  mkdirSync(path.join(R, "local", "skills", "house-rules"), { recursive: true });
  writeFileSync(path.join(R, "local", "skills", "house-rules", "SKILL.md"), "---\nname: house-rules\ndescription: Invented rules\n---\nUse cash basis.\n");
  const c = new Client({ name: "t", version: "1" });
  try {
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(WEB, "src", "stdio.ts"), "--root", R], cwd: R, env: { PATH: process.env.PATH! }, stderr: "ignore" }));
    assert.equal(c.getServerVersion()?.name, "rentmanager-readonly");
    assert.equal((await c.listTools()).tools.length, 16);
    const r = await c.callTool({ name: "count", arguments: { resource: "Units" } });
    assert.match((r.content as { text: string }[])[0].text, /^count \/Units = 2345/);
    assert.equal(statSync(path.join(R, ".token_cache.json")).mode & 0o777, 0o600);
    const skills = (await c.request({ method: "skills/list", params: {} }, z.any())).skills.map((s: { uri: string }) => s.uri);
    assert.ok(skills.includes("skill://house-rules/SKILL.md") && skills.length > 1);
    assert.equal((await c.listResources()).resources.length, 0);
    assert.ok(!skills.some((u: string) => /write-basics|submeter|post-a-charge/.test(u)), "a read-only server lists no write skill");
    assert.ok(!c.getInstructions()?.includes("write-basics"));
  } finally { await c.close(); server.close(); }
});

test("stdio: write skills show only with writes on", async () => {
  const repo = path.join(WEB, ".."), uris = async (env: string) => {
    const { server, url } = await startFakeRm(), R = mkdtempSync(path.join(tmpdir(), "rms-"));
    for (const d of ["recipes", "skills", "skills-write", "concepts.json", "report_keywords.json", "spec"]) symlinkSync(d === "spec" ? SPEC(repo) : path.join(repo, d), path.join(R, d));
    writeFileSync(path.join(R, ".env"), `RM_COMPANY=examplecompany\nRM_USERNAME=u\nRM_PASSWORD=p\nRM_BASE_URL=${url}\nRM_MCP_LOG=off\n${env}`);
    const c = new Client({ name: "t", version: "1" });
    try {
      await c.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(WEB, "src", "stdio.ts"), "--root", R], cwd: R, env: { PATH: process.env.PATH! }, stderr: "ignore" }));
      const list = (await c.request({ method: "skills/list", params: {} }, z.any())).skills.map((s: { uri: string }) => s.uri) as string[];
      const read = await c.readResource({ uri: "skill://write-basics/SKILL.md" }).catch(() => null);
      return { list, read, ins: c.getInstructions() ?? "" };
    } finally { await c.close(); server.close(); }
  };
  const off = await uris(""), on = await uris("RM_WRITE=1\nRM_WRITE_PROPERTIES=3\n");
  assert.equal(off.read, null);
  assert.ok(!off.ins.includes("write-basics"));
  assert.deepEqual(on.list.filter((u) => !off.list.includes(u)).sort(), ["add-a-note", "batch-or-single", "change-custom-fields", "market-rent", "post-a-charge", "recurring-charges", "submeter-monthly-billing", "submeter-setup", "write-basics"].map((n) => `skill://${n}/SKILL.md`));
  assert.deepEqual(off.list.filter((u) => !on.list.includes(u)), [], "writes on only adds guides");
  assert.match(JSON.stringify(on.read), /DONE/);
  assert.ok(on.ins.includes("skill://write-basics/SKILL.md"));
});
