// Stored Rent Manager logins, encrypted at rest: AES-256-GCM, a fresh 12-byte nonce per record, the user id as additional
// authenticated data (a record copied to another user's row does not open). The key comes from a deployment secret
// (RM_WEB_KEY, 32 random bytes as base64), never from the database or the image.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = 1;

export class Sealer {
  private key: Buffer;
  constructor(keyB64: string) {
    const k = Buffer.from(keyB64 ?? "", "base64");
    if (k.length !== 32) throw new Error("RM_WEB_KEY must be 32 random bytes, base64 encoded");
    this.key = k;
  }
  seal(userId: string, login: { username: string; password: string }): Uint8Array {
    const nonce = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", this.key, nonce);
    c.setAAD(Buffer.from(userId));
    const body = Buffer.concat([c.update(JSON.stringify(login), "utf8"), c.final()]);
    return Buffer.concat([Buffer.from([VERSION]), nonce, c.getAuthTag(), body]);
  }
  /** Throws when the record was tampered with, belongs to another user or was sealed with another key. */
  open(userId: string, rec: Uint8Array): { username: string; password: string } {
    const b = Buffer.from(rec);
    if (b[0] !== VERSION || b.length < 29) throw new Error("unknown sealed record");
    const d = createDecipheriv("aes-256-gcm", this.key, b.subarray(1, 13));
    d.setAAD(Buffer.from(userId));
    d.setAuthTag(b.subarray(13, 29));
    return JSON.parse(Buffer.concat([d.update(b.subarray(29)), d.final()]).toString("utf8"));
  }
}
