import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { WhatsAppCustomerSession } from "./whatsapp-customer-session.js";

/** One database per assistant volume. Neither account identifiers nor bearer tokens are stored in clear. */
export class WhatsAppSessionStore {
  private db: DatabaseSync;
  private key: Buffer;
  private nextCleanup = 0;
  constructor(directory: string, secret: string) {
    const bytes = Buffer.from(secret, "base64");
    if (bytes.length !== 32 || bytes.toString("base64") !== secret) throw new Error("Invalid WhatsApp state key");
    this.key = createHash("sha256").update("zelo-enhanced/whatsapp-sessions/v1").update(bytes).digest();
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, "whatsapp-sessions.sqlite");
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.db.exec("PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, expires INTEGER NOT NULL, sealed BLOB NOT NULL)");
    this.clearExpired();
  }
  private clearExpired() {
    const now = Date.now();
    if (now < this.nextCleanup) return;
    this.db.prepare("DELETE FROM sessions WHERE expires<=?").run(now);
    this.nextCleanup = now + 86400_000;
  }
  private lookup(userRef: string) { return createHmac("sha256", this.key).update(userRef).digest("hex"); }
  read(userRef: string) {
    this.clearExpired();
    const id = this.lookup(userRef);
    const row = this.db.prepare("SELECT sealed FROM sessions WHERE id=? AND expires>?").get(id, Date.now());
    if (!row) return null;
    const bytes = Buffer.from(row.sealed as Uint8Array);
    const decrypt = createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, 12));
    decrypt.setAAD(Buffer.from(id));
    decrypt.setAuthTag(bytes.subarray(12, 28));
    const session: WhatsAppCustomerSession = JSON.parse(Buffer.concat([decrypt.update(bytes.subarray(28)), decrypt.final()]).toString());
    if (session.userRef !== userRef || !session.accessToken || session.expiresAt <= Date.now()) return null;
    return session;
  }
  write(session: WhatsAppCustomerSession) {
    const id = this.lookup(session.userRef);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(id));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(session)), cipher.final()]);
    this.db.prepare("INSERT OR REPLACE INTO sessions(id,expires,sealed) VALUES(?,?,?)")
      .run(id, session.expiresAt, Buffer.concat([iv, cipher.getAuthTag(), ciphertext]));
  }
  delete(userRef: string) { this.db.prepare("DELETE FROM sessions WHERE id=?").run(this.lookup(userRef)); }
  close() { this.db.close(); }
}
