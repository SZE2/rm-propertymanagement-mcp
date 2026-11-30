// Download links for files a tool saved for one user (report PDFs, attachments). A hosted user cannot open a server path, so
// each path inside that user's out/ folder becomes https://<server>/files/<token>: HMAC-signed (key derived from RM_WEB_KEY),
// carrying the user id, the path relative to out/ and an expiry. A browser download cannot carry the OAuth token, so the link
// itself is the permission: unguessable, short-lived, and it only ever resolves inside that one user's out/ folder.
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import path from "node:path";

export const LINK_TTL_MS = 4 * 3600_000;   // owner: valid until the user's sign-in ends or 4 hours, whichever is first (the route checks the sign-in)

export class Links {
  private key: Buffer;
  private origin: string;
  constructor(masterKeyB64: string, origin: string) {
    this.key = Buffer.from(hkdfSync("sha256", Buffer.from(masterKeyB64, "base64"), Buffer.alloc(0), "rm-mcp-web download links", 32));
    this.origin = origin.replace(/\/$/, "");
  }

  private mac(payload: string) { return createHmac("sha256", this.key).update(payload).digest("base64url"); }

  sign(userId: string, rel: string, ttlMs = LINK_TTL_MS): string {
    const payload = Buffer.from(JSON.stringify({ u: userId, p: rel, e: Date.now() + ttlMs })).toString("base64url");
    return `${this.origin}/files/${payload}.${this.mac(payload)}`;
  }

  /** The owner and relative path of a valid, unexpired link; null otherwise. */
  verify(token: string): { userId: string; rel: string } | null {
    const [payload, sig] = String(token).split(".");
    if (!payload || !sig) return null;
    const want = Buffer.from(this.mac(payload)), got = Buffer.from(sig);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
    try {
      const d = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { u: string; p: string; e: number };
      return typeof d.u === "string" && typeof d.p === "string" && d.e > Date.now() ? { userId: d.u, rel: d.p } : null;
    } catch { return null; }
  }

  /** The absolute paths of files inside outDir that a tool's text names ("File: <path>" lines). */
  files(text: string, outDir: string): string[] {
    const base = path.resolve(outDir) + path.sep;
    const found = text.match(new RegExp(`${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^\\n]+`, "g")) ?? [];
    return found.map((m) => m.trimEnd()).filter((abs) => !path.relative(base, abs).startsWith(".."));
  }

  /** Every absolute path inside outDir mentioned in a tool's text becomes a download link for this user. */
  rewrite(text: string, userId: string, outDir: string): string {
    const base = path.resolve(outDir) + path.sep;
    // the engine prints each saved file as "File: <path>" on its own line, and attachment names may contain spaces: to end of line
    return text.replace(new RegExp(`${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^\\n]+`, "g"), (match) => {
      const abs = match.trimEnd(), rel = path.relative(base, abs);
      return rel && !rel.startsWith("..") ? this.sign(userId, rel) : match;
    });
  }
}

/** The file a link points to, strictly inside that user's out/ folder; null when outside, missing or not a plain file. */
export function resolveDownload(outDir: string, rel: string): string | null {
  try {
    const base = realpathSync(outDir) + path.sep;
    const p = realpathSync(path.resolve(base, rel));   // real paths: no way out through "..", absolute paths or symlinks
    return p.startsWith(base) && statSync(p).isFile() ? p : null;
  } catch { return null; }
}
