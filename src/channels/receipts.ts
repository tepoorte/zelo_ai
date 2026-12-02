import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, readdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { WhatsAppVoiceSendError } from "./whatsapp-voice-send.js";
import type { ProductPhoto } from "../commerce/types.js";

interface WrittenReply { parts: string[]; productPhotos?: ProductPhoto[] }
export interface SpokenReply extends WrittenReply { canonicalText: string; writtenDetails: string[]; customerId: string }
export type WhatsAppReply = string[] | WrittenReply | SpokenReply;
interface Correlation { tag: string; outgoingId?: string }
interface Pending extends WrittenReply { state: "sending"; next: number; voice?: { mediaId: string; writtenDetails: string[] }; source?: Correlation }
interface Awaiting extends Correlation, WrittenReply {
  state: "voice"; submittedAt: number; fallback: string[]; next: number;
}
type Receipt = { state: "started" | "delivered" } | Pending | Awaiting;
type SendText = (part: string, index: number) => Promise<void>;
type SendPhoto = (photo: ProductPhoto) => Promise<unknown>;
export type VoiceStatus = "sent" | "delivered" | "read" | "played" | "failed";
interface VoiceDelivery {
  incomingId: string;
  prepare(text: string, customerId: string): Promise<string>;
  send(mediaId: string, tag: string): Promise<string>;
}
const TTL = 8 * 24 * 60 * 60_000;
const receiptWaitMs = 2 * 60_000;

export function originalVoiceMessage(tag: unknown): string | undefined {
  if (typeof tag !== "string" || tag.length > 512) return;
  const match = /^zv1\.[0-9a-f]{32}\.([A-Za-z0-9_-]+)$/.exec(tag);
  if (!match) return;
  const id = Buffer.from(match[1]!, "base64url").toString("utf8");
  if (id && id.length <= 256 && Buffer.from(id).toString("base64url") === match[1]) return id;
}

// Single-instance delivery journal. A crash after an external write must never replay that write.
// The only message bodies kept here are pending outbound replies, encrypted with a derived key.
export class WhatsAppReceipts {
  private readonly key: Buffer;
  private readonly directory: string;
  private readonly voiceNoticeDirectory: string;
  private lastPrune = 0;
  constructor(dataDir: string, secret: Buffer) {
    if (secret.length !== 32) throw new Error("Invalid WhatsApp state encryption key");
    this.key = createHash("sha256").update("zelo-enhanced/meta-outbox/v1").update(secret).digest();
    this.directory = path.join(dataDir, "meta-receipts");
    this.voiceNoticeDirectory = path.join(dataDir, "meta-voice-notices");
  }

  // Serialized by the webhook's recipient queue. This notice survives session renewal and receipt pruning.
  async ensureVoiceNotice(businessId: string, phone: string, customerId: string, send: () => Promise<unknown>) {
    const id = createHmac("sha256", this.key).update(JSON.stringify([businessId, phone, customerId])).digest("hex");
    const marker = path.join(this.voiceNoticeDirectory, id);
    try { await stat(marker); return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    await mkdir(this.voiceNoticeDirectory, { recursive: true, mode: 0o700 });
    await send();
    await writeFile(marker, "", { mode: 0o600 });
  }

  private filename(key: string) {
    return path.join(this.directory, createHash("sha256").update(key).digest("hex"));
  }

  private async prune() {
    if (Date.now() - this.lastPrune < 24 * 60 * 60_000) return;
    this.lastPrune = Date.now();
    for (const name of await readdir(this.directory)) {
      const filename = path.join(this.directory, name);
      const file = await stat(filename).catch(() => null);
      if (file && Date.now() - file.mtimeMs > TTL) await unlink(filename).catch(() => {});
    }
  }

  private async read(filename: string, key: string): Promise<Receipt | undefined> {
    let bytes;
    try { bytes = await readFile(filename); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    const decipher = createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, 12));
    decipher.setAAD(Buffer.from(key));
    decipher.setAuthTag(bytes.subarray(12, 28));
    const stored = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"));
    if (stored.state === "sending" && stored.awaitingVoice === true) stored.state = "voice";
    return stored;
  }

  private async save(filename: string, key: string, value: Receipt) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    cipher.setAAD(Buffer.from(key));
    // A previous deployment must also recognize an in-flight voice attempt as already built.
    const stored = value.state === "voice" ? { ...value, state: "sending", awaitingVoice: true } : value;
    const bytes = Buffer.concat([cipher.update(JSON.stringify(stored), "utf8"), cipher.final()]);
    const temp = filename + "." + randomBytes(6).toString("hex") + ".tmp";
    await writeFile(temp, Buffer.concat([iv, cipher.getAuthTag(), bytes]), { mode: 0o600, flag: "wx" });
    await rename(temp, filename);
  }

  private async flush(file: string, key: string, reply: Pending | Awaiting, send: SendText, sendPhoto?: SendPhoto) {
    while (reply.next < reply.parts.length) {
      await send(reply.parts[reply.next]!, reply.next);
      reply.next++;
      if (reply.state === "sending" && reply.next === reply.parts.length && (!sendPhoto || !reply.productPhotos?.length))
        return this.save(file, key, { state: "delivered" });
      await this.save(file, key, reply);
    }
    while (sendPhoto && reply.productPhotos?.length) {
      // Photos are optional. Record each attempt before the external send so a lost Graph
      // acknowledgement or a duplicate voice callback can't repeat an image.
      const photo = reply.productPhotos.shift()!;
      await this.save(file, key, reply);
      try { await sendPhoto(photo); }
      catch { console.warn("[whatsapp-photo] product image unavailable"); }
    }
    if (reply.state === "sending") await this.save(file, key, { state: "delivered" });
  }

  private async completeVoice(file: string, key: string, reply: Awaiting, failed: boolean, send: SendText, sendPhoto?: SendPhoto) {
    const pending: Pending = { state: "sending", source: { tag: reply.tag, outgoingId: reply.outgoingId },
      parts: failed ? reply.fallback : reply.parts, next: failed ? 0 : reply.next, productPhotos: reply.productPhotos };
    await this.save(file, key, pending);
    await this.flush(file, key, pending, send, sendPhoto);
  }

  /** Only called from the signed Meta webhook within the same per-recipient queue as delivery. */
  async voiceStatus(key: string, tag: string, outgoingId: string, status: VoiceStatus, send: SendText, sendPhoto?: SendPhoto) {
    const file = this.filename(key);
    const reply = await this.read(file, key);
    const source = reply?.state === "voice" ? reply : reply?.state === "sending" ? reply.source : undefined;
    if (!source || source.tag !== tag || (source.outgoingId && source.outgoingId !== outgoingId)) return;
    if (reply?.state === "sending") return this.flush(file, key, reply, send, sendPhoto);
    if (reply?.state !== "voice") return;
    reply.outgoingId = outgoingId;
    if (status === "sent") {
      await this.save(file, key, reply);
      return this.flush(file, key, reply, send, sendPhoto);
    }
    if (status === "failed") console.warn("[whatsapp-voice] fallback stage=delivery reason=failed_status");
    return this.completeVoice(file, key, reply, status === "failed", send, sendPhoto);
  }

  // Callers serialize work for each sender. If the proof of delivery was lost after
  // Meta accepted a chunk, a retry can repeat that chunk, never a commerce mutation.
  async deliver(key: string, build: () => Promise<WhatsAppReply>, send: SendText,
    voice?: VoiceDelivery, sendPhoto?: SendPhoto) {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.prune();
    const filename = this.filename(key);
    const previous = await this.read(filename, key);
    if (previous?.state === "delivered") return;
    if (previous?.state === "voice") {
      if (previous.outgoingId) return this.flush(filename, key, previous, send, sendPhoto);
      // Meta retries the original webhook after 503. Give a signed status a chance
      // to reconcile a lost HTTP response before falling back to the saved text.
      if (Date.now() - previous.submittedAt < receiptWaitMs) throw new Error("Awaiting WhatsApp voice status");
      console.warn("[whatsapp-voice] fallback stage=delivery reason=no_ack");
      return this.completeVoice(filename, key, previous, true, send, sendPhoto);
    }
    let pending: Pending;
    if (previous?.state === "sending") {
      pending = previous;
    } else {
      let answer: WhatsAppReply;
      if (previous?.state === "started") {
        answer = ["Je n’ai pas pu vérifier le résultat de ton dernier message. Demande-moi le contenu du panier avant de renouveler l’opération."];
      } else {
        await this.save(filename, key, { state: "started" });
        answer = await build();
      }
      pending = { state: "sending", ...(Array.isArray(answer) ? { parts: answer } : {
        parts: answer.parts, productPhotos: answer.productPhotos?.slice(),
      }), next: 0 };
      // Keep the canonical answer recoverable before any billable audio work.
      await this.save(filename, key, pending);
      if (voice && !Array.isArray(answer) && "canonicalText" in answer) {
        const mediaId = await voice.prepare(answer.canonicalText, answer.customerId).catch(() => undefined);
        if (mediaId) {
          pending.voice = { mediaId, writtenDetails: answer.writtenDetails };
          await this.save(filename, key, pending);
        }
      }
    }
    if (pending.voice && voice) {
      const tag = "zv1." + randomBytes(16).toString("hex") + "." + Buffer.from(voice.incomingId).toString("base64url");
      if (originalVoiceMessage(tag) === voice.incomingId) {
        const awaitStatus: Awaiting = { state: "voice", tag, submittedAt: Date.now(),
          parts: pending.voice.writtenDetails, next: 0, fallback: pending.parts, productPhotos: pending.productPhotos };
        // Persist the unique attempt before sending. Never repeat this Graph POST on redelivery.
        await this.save(filename, key, awaitStatus);
        try {
          awaitStatus.outgoingId = await voice.send(pending.voice.mediaId, tag);
        } catch (error) {
          if (!(error instanceof WhatsAppVoiceSendError) || !error.definitelyNotSent) {
            console.warn("[whatsapp-voice] awaiting_status stage=send reason=unconfirmed");
            throw new Error("Awaiting WhatsApp voice status");
          }
          console.warn("[whatsapp-voice] fallback stage=send reason=rejected");
          return this.completeVoice(filename, key, awaitStatus, true, send, sendPhoto);
        }
        await this.save(filename, key, awaitStatus);
        return this.flush(filename, key, awaitStatus, send, sendPhoto);
      }
    }
    return this.flush(filename, key, pending, send, sendPhoto);
  }
}
