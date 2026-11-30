// Sign-in limits: optional username allowlist, per-address limit behind a trusted proxy, daily cap per username.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type http from "node:http";
import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { startFake, startServer, ORIGIN, CB } from "./helpers.ts";

let fake: http.Server, logins: string[] = [];
let trusted: { proc: ChildProcess; url: string }, direct: { proc: ChildProcess; url: string };

before(async () => {
  const f = await startFake((req, body, json) => {
    if (req.url!.startsWith("/Authentication/AuthorizeUser")) { logins.push(JSON.parse(body).UserName); return json(401, {}); }
    return json(200, []);
  });
  fake = f.fake;
  trusted = await startServer(f.url, { RM_WEB_TRUST_PROXY: "1", RM_WEB_OPEN_SIGNUP: "0",
    RM_WEB_ALLOWED_USERS: "examplecompany/Alice, ExampleCompany/bob" + Array.from({ length: 30 }, (_, i) => `,examplecompany/u${i}`).join("") });
  direct = await startServer(f.url);
});
after(() => { trusted?.proc.kill(); direct?.proc.kill(); fake?.close(); });

async function form(url: string) {
  const reg = await (await fetch(url + "/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [CB] }) })).json();
  const c = createHash("sha256").update(randomBytes(32).toString("base64url")).digest("base64url");
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: CB, response_type: "code", code_challenge: c, code_challenge_method: "S256" });
  const page = await fetch(`${url}/oauth/authorize?${q}`);
  const csrf = /name="csrf" value="([^"]+)"/.exec(await page.text())![1];
  const cookie = /rm_csrf=([^;]+)/.exec(page.headers.get("set-cookie")!)![1];
  return (username: string, xff?: string) => fetch(url + "/oauth/authorize", { method: "POST", redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", origin: ORIGIN, cookie: `rm_csrf=${cookie}`, ...(xff ? { "x-forwarded-for": xff } : {}) },
    body: new URLSearchParams({ ...Object.fromEntries(q), csrf, company: "examplecompany", username, password: "wrong" }).toString() }).then((r) => r.text());
}

test("invite-only: a company/username not on the allowlist is refused before Rent Manager is asked (case-insensitive)", async () => {
  const send = await form(trusted.url);
  logins = [];
  assert.match(await send("mallory"), /not allowed to use this server yet\. Contact the administrator/);
  assert.deepEqual(logins, []);
  await send("alice");
  assert.deepEqual(logins, ["alice"]);
});

test("per-address limit: behind a trusted proxy each client address has its own bucket; without trust a spoofed header is ignored", async () => {
  const t = await form(trusted.url), d = await form(direct.url);
  for (let i = 0; i < 20; i++) { await t(`u${i}`, `198.51.100.${i}`); await d(`u${i}`, `198.51.100.${i}`); }
  assert.match(await t("u20", "198.51.100.99"), /did not accept/, "a new client address is not blocked");
  assert.match(await d("u20", "198.51.100.99"), /Too many attempts/, "untrusted X-Forwarded-For does not open a new bucket");
});

test("a username gets at most 10 failed attempts a day (5 per 15 minutes)", async () => {
  const t = await form(trusted.url);
  logins = [];
  for (let i = 0; i < 7; i++) await t("bob", `203.0.113.${i}`);
  assert.equal(logins.filter((u) => u === "bob").length, 5, "the 15-minute limit stops after 5");
});
