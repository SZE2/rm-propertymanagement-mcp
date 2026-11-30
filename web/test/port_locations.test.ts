// Port check: the TypeScript `locations` gives the same text as the Python engine on the same (fake) Rent Manager.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type http from "node:http";
import { startFake, WEB } from "./helpers.ts";
import { RmClient, buildAllowlist } from "../src/rm.ts";
import { locationsText } from "../src/tools/locations.ts";

let fake: http.Server, url = "";
before(async () => {
  const f = await startFake((req, _b, json) => {
    const p = req.url!.split("?")[0], loc = req.headers["x-rm12api-locationid"];
    if (p === "/Current/Locations") return json(200, [{ LocationID: 1, Name: "Main Office", FriendlyName: "Main Office", IsMainLocation: true },
      { LocationID: 3, Name: "North", FriendlyName: "North Branch", IsMainLocation: false }]);
    if (p === "/Properties") return loc === "3" ? json(403, { Message: "no" }) : json(200, [{ PropertyID: 1 }]);
    return json(404, {});
  });
  fake = f.fake; url = f.url;
});
after(() => fake?.close());

const noTiming = (t: string) => t.replace(/\(\d+\.\ds, live\)/, "(Ns, live)");

test("locations: TypeScript text == Python engine text (apart from timing)", async () => {
  const allow = buildAllowlist(path.join(WEB, "test/fixtures/methods"));
  const ts = await locationsText(new RmClient({ baseUrl: url, allow, ratePerSec: 1000 }), "tok", "");
  const dir = mkdtempSync(path.join(tmpdir(), "rmport-"));
  writeFileSync(path.join(dir, "token.json"), JSON.stringify({ token: "tok", ts: 0 }));
  writeFileSync(path.join(dir, "allow.re"), allow.source);
  // async: the fake Rent Manager runs in this process and must keep answering while the engine works
  const py = (await promisify(execFile)("python3", ["-B", "-c", "import server\nprint(server.call_tool('locations', {}))"], { cwd: path.join(WEB, ".."), encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH!, RM_HOSTED: "1", RM_DATA_DIR: dir, RM_COMPANY: "examplecompany", RM_BASE_URL: url, RM_GET_ALLOW: path.join(dir, "allow.re"), RM_MCP_LOG: "off" } })).stdout.trimEnd();
  assert.equal(noTiming(ts), noTiming(py));
  assert.match(ts, /^1\|Main Office\|yes\|yes$/m); assert.match(ts, /^3\|North \(North Branch\)\|\|NO \(HTTP 403/m);
});
