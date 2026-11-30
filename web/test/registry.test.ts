// The tool registry: tools/list exactly as the engine published it, and tool calls through the reply envelope (NOT RUN / ERROR,
// argument checks, location argument, aliases, embed) against a fake Rent Manager: answers recorded from the original engine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { WEB } from "./helpers.ts";
import { startFakeRm } from "./fake_rm.ts";
import { parseJson, dumps, type Cell, type Dict } from "../src/engine/py.ts";
import { makeCtx } from "../src/engine/context.ts";
import { toolList, toolsCall } from "../src/engine/registry.ts";
import { RmClient, RmError } from "../src/rm.ts";

const ROOT = path.join(WEB, "..");
const golden = (f: string) => parseJson(readFileSync(path.join(WEB, "test/golden", f), "utf8")) as [Dict, Cell][];
const plain = (v: Cell): any => v instanceof Map ? Object.fromEntries([...v].map(([k, x]) => [k, plain(x)])) : Array.isArray(v) ? v.map(plain) : typeof v === "bigint" ? Number(v) : v;
const cells = (v: any): Cell => v && typeof v === "object" && !Array.isArray(v) ? new Map(Object.entries(v).map(([k, x]) => [k, cells(x)])) : Array.isArray(v) ? v.map(cells) : typeof v === "number" && Number.isInteger(v) ? BigInt(v) : v;

test("tools/list and tool calls match the recorded answers", { skip: !existsSync(path.join(ROOT, "spec/index.json")) && "no spec/" }, async () => {
  assert.equal(dumps(cells(JSON.parse(JSON.stringify(toolList(makeCtx({ root: ROOT }))))) as Cell), dumps(golden("tool_list.json")[0][1]));
  const { server, url } = await startFakeRm();
  const err = process.stderr.write; process.stderr.write = () => true;   // the per-call log lines
  try {
    const rm = new RmClient({ baseUrl: url, allow: /^\/.*$/, ratePerSec: 1000 });
    const c = makeCtx({ root: ROOT, dataDir: mkdtempSync(path.join(tmpdir(), "rmg-")), hosted: true, now: () => new Date("2026-03-31T12:00:00"), rmBase: url, env: { RM_MCP_LOG: "off" },
      rmGet: async (p, q, o) => { const r = await rm.get(p, "t", { params: q, timeoutMs: o.timeoutMs, location: o.location, text: !o.bytes, bytes: o.bytes, rawQuery: o.rawQuery });
        return o.bytes ? { status: r.status, headers: r.headers, text: "", bytes: r.body as Uint8Array } : { status: r.status, headers: r.headers, text: r.body as string }; } });
    c.fileCheck = (u) => { const x = new URL(u); if (x.hostname !== "127.0.0.1") throw new RmError("file URL host is not a rentmanager.com host; refusing to fetch it"); return x; };
    for (const [cs, want] of golden("tools_call.json")) {
      const [name, args] = cs.get("args") as [string, Cell];
      const r = await toolsCall(c, name, args ? plain(args) : {});
      const t = r.content[0].text.replaceAll(url, "http://127.0.0.1:8799").replace(/\d+\.\ds\b/g, "<T>s").replaceAll(c.outDir, "<OUT>").replace(/\d{8}-\d{6}(-\d+)?/g, "<STAMP>")
        .replace(/PDF text is not extracted here: open the file, or \(hosted server\) call again with embed=true so you can read the PDF itself/g, "<PDFNOTE>");
      assert.equal(dumps([t, r.isError]), dumps(want), dumps(cs));
    }
  } finally { process.stderr.write = err; server.close(); }
});
