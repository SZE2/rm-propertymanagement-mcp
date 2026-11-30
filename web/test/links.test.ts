// Download links: signed, expiring, one user's own out/ folder only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Links, resolveDownload } from "../src/links.ts";

const KEY = Buffer.alloc(32, 3).toString("base64");
const links = new Links(KEY, "https://srv.example");
const tok = (url: string) => url.slice("https://srv.example/files/".length);

test("a link round-trips; tampered, expired, foreign-key or malformed links are refused", () => {
  const t = tok(links.sign("u_1", "files/report.pdf"));
  assert.deepEqual(links.verify(t), { userId: "u_1", rel: "files/report.pdf" });
  const [p, s] = t.split(".");
  const forged = Buffer.from(JSON.stringify({ u: "u_2", p: "files/report.pdf", e: Date.now() + 1e6 })).toString("base64url");
  assert.equal(links.verify(`${forged}.${s}`), null, "payload swapped");
  assert.equal(links.verify(`${p}.${s.slice(0, -2)}xx`), null, "signature changed");
  assert.equal(links.verify(tok(links.sign("u_1", "a.pdf", -1))), null, "expired");
  assert.equal(links.verify(tok(new Links(Buffer.alloc(32, 4).toString("base64"), "https://srv.example").sign("u_1", "a.pdf"))), null, "other key");
  for (const bad of ["", "x", "a.b.c", "....", "%%%.%%%"]) assert.equal(links.verify(bad), null, bad);
});

test("rewrite: only paths inside this user's out/ folder become links", () => {
  const out = "/data/u/abc/out";
  const txt = `PDF saved. File: ${out}/files/rent roll.pdf\nFile: ${out}/files/r1.pdf\nFile: /etc/passwd\nFile: ${out}/../../other/out/x.pdf`;
  const r = links.rewrite(txt, "u_1", out);
  assert.match(r, /File: https:\/\/srv\.example\/files\/\S+\n/);
  assert.ok(r.includes("/etc/passwd"), "outside paths untouched");
  assert.ok(!r.includes(`${out}/files/r1.pdf`));
  assert.ok(!/files\/\S+\.\S+ \/other/.test(r));
  const t = /files\/([^\s]+)\n/.exec(r.split("\n")[1] + "\n")![1];
  assert.deepEqual(links.verify(t), { userId: "u_1", rel: "files/r1.pdf" });
  const sp = /files\/([^\s]+)$/.exec(r.split("\n")[0])![1];
  assert.deepEqual(links.verify(sp), { userId: "u_1", rel: "files/rent roll.pdf" }, "a name with a space becomes one whole link");
  const up = /File: (\S+)$/.exec(r.split("\n")[3])![1];
  assert.ok(!up.startsWith("https://") || links.verify(tok(up))?.rel.startsWith("..") !== true, "a ../ path never becomes a link out of the folder");
});

test("resolveDownload stays inside the folder (.., absolute, symlink, missing)", () => {
  const root = mkdtempSync(path.join(tmpdir(), "rmlinks-"));
  const out = path.join(root, "out"); mkdirSync(path.join(out, "files"), { recursive: true });
  writeFileSync(path.join(out, "files", "ok.pdf"), "%PDF");
  writeFileSync(path.join(root, "secret.txt"), "no");
  symlinkSync(path.join(root, "secret.txt"), path.join(out, "files", "link.pdf"));
  assert.ok(resolveDownload(out, "files/ok.pdf"));
  for (const bad of ["../secret.txt", path.join(root, "secret.txt"), "files/link.pdf", "files/none.pdf", "files", ""])
    assert.equal(resolveDownload(out, bad), null, bad);
});

test("embed: files() finds only paths in the folder; embedFiles attaches them as base64 resources within caps", async () => {
  const { embedFiles } = await import("../src/app.ts");
  const root = mkdtempSync(path.join(tmpdir(), "rmembed-"));
  const out = path.join(root, "out"); mkdirSync(path.join(out, "files"), { recursive: true });
  writeFileSync(path.join(out, "files", "rent roll.pdf"), "%PDF-1.4 small");
  writeFileSync(path.join(out, "files", "big.pdf"), Buffer.alloc(9 * 1024 * 1024));
  writeFileSync(path.join(root, "secret.pdf"), "no");
  symlinkSync(path.join(root, "secret.pdf"), path.join(out, "files", "sneaky.pdf"));
  const text = `File: ${out}/files/rent roll.pdf\nFile: ${out}/files/big.pdf\nFile: ${out}/files/sneaky.pdf\nFile: ${root}/secret.pdf`;
  const found = links.files(text, out);
  assert.deepEqual(found.map((f) => path.basename(f)), ["rent roll.pdf", "big.pdf", "sneaky.pdf"], "the path outside out/ is not found");
  const blocks = embedFiles(found, out, (abs) => `https://srv.example/files/${path.basename(abs)}`) as { type: string; text?: string; resource?: { mimeType: string; blob: string; uri: string } }[];
  const res = blocks.filter((b) => b.type === "resource");
  assert.equal(res.length, 1, "only the small, real file inside out/ is attached");
  assert.equal(res[0].resource!.mimeType, "application/pdf");
  assert.equal(Buffer.from(res[0].resource!.blob, "base64").toString(), "%PDF-1.4 small");
  assert.ok(blocks.some((b) => b.type === "text" && /too large/.test(b.text!)), "the big file gets a note, not a payload");
});
