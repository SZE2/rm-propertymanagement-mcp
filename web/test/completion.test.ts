// Auto-complete for the prompts' property argument: names from the signed-in user's own property list (fake Rent Manager).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type http from "node:http";
import type { ChildProcess } from "node:child_process";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { startFake, startServer, signIn } from "./helpers.ts";
import { completionNames } from "../src/app.ts";

test("completionNames: the name column of resolve rows, at most 10, no duplicates", () => {
  const text = "Matches for 'oak' (score | id | name | short | match):\n90 | 12 | Oak Court | OAK | name: Oak Court\n80 | 13 | Oak Ridge | | name: Oak Ridge\n80 | 13 | Oak Ridge | | address\nScope: x";
  assert.deepEqual(completionNames({ content: [{ type: "text", text }] }), ["Oak Court", "Oak Ridge"]);
  assert.deepEqual(completionNames({ content: [{ type: "text", text: "ERROR: nothing" }] }), []);
});

let fake: http.Server, srv: { proc: ChildProcess; url: string }, at = "";
before(async () => {
  const f = await startFake((req, body, json) => {
    const p = req.url!.split("?")[0];
    if (p === "/Authentication/AuthorizeUser") return json(200, "tok-c");
    if (p === "/Current/User") return json(200, { UserID: 5 });
    if (p === "/Properties") return json(200, [{ PropertyID: 12, Name: "Oak Court", ShortName: "OAK", IsActive: true }, { PropertyID: 13, Name: "Oak Ridge", IsActive: true },
      { PropertyID: 14, Name: "Elm Park", IsActive: true }]);
    return json(200, []);
  });
  fake = f.fake;
  srv = await startServer(f.url);
  at = await signIn(srv.url, "cara", "pw");
});
after(() => { srv?.proc.kill(); fake?.close(); });

async function client(token?: string) {
  const c = new Client({ name: "t", version: "0" }, { versionNegotiation: { mode: "auto" } });
  await c.connect(new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`), { requestInit: { headers: token ? { authorization: `Bearer ${token}` } : {} } }));
  return c;
}

test("typing part of a property name suggests this user's matching properties", async () => {
  const c = await client(at);
  assert.ok(c.getServerCapabilities()?.completions, "completions capability declared");
  const r = await c.complete({ ref: { type: "ref/prompt", name: "delinquency" }, argument: { name: "property", value: "oak" } });
  assert.deepEqual(r.completion.values, ["Oak Court", "Oak Ridge"]);
  const short = await c.complete({ ref: { type: "ref/prompt", name: "delinquency" }, argument: { name: "property", value: "o" } });
  assert.deepEqual(short.completion.values, [], "at least 2 characters");
  const other = await c.complete({ ref: { type: "ref/prompt", name: "profit_and_loss" }, argument: { name: "month", value: "2026" } });
  assert.deepEqual(other.completion.values, [], "only the property argument");
  await c.close();
});
