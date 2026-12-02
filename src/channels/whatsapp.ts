import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import express, { Router } from "express";
import { metaEnv } from "./account/integrations/meta/env.js";
import { env } from "./account/config/env.js";
import { getWhatsAppCustomerSession, touchWhatsAppCustomerSession } from "./account/swissdata/whatsapp-customer-session.js";
import type { renewWhatsAppActivity } from "./account/swissdata/whatsapp-otp-exchange.js";
import { ensureWhatsAppPasswordlessSession, isWhatsAppLogoutCommand } from "./account/integrations/meta/whatsapp-auth.service.js";
import { normalizeMetaWhatsAppPhone } from "./account/integrations/meta/whatsapp-phone.js";
import { sendWhatsAppText, sendWhatsAppReadReceipt, sendWhatsAppTypingIndicator, splitWhatsAppText, startWhatsAppTyping } from "./account/integrations/meta/whatsapp.send.js";
import { formatWhatsAppText } from "./whatsapp-format.js";
import { WhatsAppReceipts, originalVoiceMessage, type WhatsAppReply, type VoiceStatus } from "./receipts.js";
import { prepareSpokenSource } from "../voice/spoken-reply.js";
import { uploadWhatsAppVoiceNote, sendWhatsAppVoiceNote } from "./whatsapp-voice-send.js";
import { sendWhatsAppProductPhoto, type ProductPhotoMessage } from "./whatsapp-product-photo.js";
import type { ReadProductPhoto } from "../commerce/product-photo.js";
import type { ProductPhoto } from "../commerce/types.js";
import { TrialBudgetError } from "../budget/trial-ledger.js";
import { VoiceInputError } from "../voice/transcribe.js";
import { downloadVoiceNote, type MetaAudio } from "./whatsapp-audio.js";
import { trackWhatsAppActivity, type WhatsAppActivity } from "./whatsapp-progress.js";
import type { ChannelAgent, ChannelPrincipal, TranscribeAudio } from "./types.js";

interface InboundMessage { phone: string; id: string; text: string; sentAt: number; audio?: MetaAudio }
type Verified = { principal: Extract<ChannelPrincipal, { channel: "whatsapp" }> } | { message: string };
const maxMessageChars = 5000;
const accountChanged = "Ta connexion a changé pendant la transcription. Renvoie ton message avec le compte souhaité.";

async function identifyWhatsApp(
  { phone, text, sentAt }: InboundMessage,
  expectedSessionKey?: string,
  authenticate = ensureWhatsAppPasswordlessSession,
  renew?: typeof renewWhatsAppActivity,
): Promise<Verified> {
  const userRef = "wa:" + phone;
  const allow = (process.env.WHATSAPP_ALLOWED_PHONES ?? "").split(",").map(p => p.trim()).filter(Boolean);
  if (allow.length && !allow.some(value => normalizeMetaWhatsAppPhone(value) === phone)) {
    return { message: "Ce numéro n’est pas encore autorisé pour le pilote Zélo." };
  }
  let session = getWhatsAppCustomerSession(userRef);
  // Check the binding before handling spoken account commands such as logout.
  if (expectedSessionKey && expectedSessionKey !== session?.sessionKey) return { message: accountChanged };
  if (session && sentAt < Math.floor(session.createdAt / 1000) * 1000) return { message: accountChanged };
  if (session && !expectedSessionKey && !isWhatsAppLogoutCommand(text))
    session = await touchWhatsAppCustomerSession(session, sentAt, renew);
  if (!session || isWhatsAppLogoutCommand(text)) {
    const auth = await authenticate({ userRef, phone, text });
    if (!auth.ok) return { message: auth.message };
    throw new Error("Missing verified WhatsApp identity");
  }
  const command = text.trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  if (["connexion securisee", "collegamento sicuro", "nouveau lien", "nuovo link"].includes(command)
    || /^login\b/.test(command) || /^\d{6}$/.test(command)) {
    return { message: "Ton compte Zélo est déjà connecté sur WhatsApp. Que souhaites-tu faire ?" };
  }
  return { principal: { channel: "whatsapp", sessionKey: session.sessionKey, customerId: session.customerId,
    userId: session.userId, token: session.accessToken } };
}

function validSignature(raw: Buffer, signature: string, secret: string) {
  if (!secret || !/^sha256=[a-f0-9]{64}$/.test(signature)) return false;
  return timingSafeEqual(createHmac("sha256", secret).update(raw).digest(), Buffer.from(signature.slice(7), "hex"));
}

interface VoiceStatusEvent { phone: string; id: string; status: VoiceStatus; outgoingId: string; tag: string }
function readEvents(payload: any, phoneNumberId: string): Array<InboundMessage | VoiceStatusEvent> {
  const messages: Array<InboundMessage | VoiceStatusEvent> = [];
  if (payload?.object !== "whatsapp_business_account" || !Array.isArray(payload.entry)) return messages;
  for (const entry of payload.entry) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const value = change?.value;
      if (change?.field !== "messages" || value?.metadata?.phone_number_id !== phoneNumberId) continue;
      for (const receipt of Array.isArray(value.statuses) ? value.statuses : []) {
        const id = originalVoiceMessage(receipt?.biz_opaque_callback_data);
        const timestamp = Number(receipt?.timestamp) * 1000;
        if (!id || !Number.isSafeInteger(timestamp) || timestamp <= Date.now() - 7 * 24 * 60 * 60_000 ||
            timestamp > Date.now() + 5 * 60_000 || typeof receipt.recipient_id !== "string" ||
            !/^[1-9]\d{7,14}$/.test(receipt.recipient_id) || typeof receipt.id !== "string" ||
            !/^wamid\.[^\s]{1,500}$/.test(receipt.id) || !["sent", "delivered", "read", "played", "failed"].includes(receipt.status)) continue;
        messages.push({ phone: receipt.recipient_id, id, tag: receipt.biz_opaque_callback_data,
          status: receipt.status, outgoingId: receipt.id });
      }
      for (const message of Array.isArray(value.messages) ? value.messages : []) {
        const sentAt = Number(message?.timestamp) * 1000;
        if (!Number.isSafeInteger(sentAt) || sentAt <= Date.now() - 7 * 24 * 60 * 60_000 ||
            sentAt > Date.now() + 5 * 60_000) continue;
        if (typeof message?.from !== "string" || !/^[1-9]\d{7,14}$/.test(message.from) ||
            typeof message.id !== "string" || !message.id || message.id.length > 256) continue;
        if (message.type === "text" && typeof message.text?.body === "string" &&
            message.text.body.trim() && message.text.body.length <= maxMessageChars) {
          messages.push({ id: message.id, phone: message.from, text: message.text.body.trim(), sentAt: Math.min(Date.now(), sentAt) });
        } else if (message.type === "audio" && message.audio && typeof message.audio === "object") {
          messages.push({ id: message.id, phone: message.from, text: "", audio: message.audio, sentAt: Math.min(Date.now(), sentAt) });
        }
      }
    }
  }
  return messages;
}

export interface WhatsAppOptions {
  verifyToken?: string;
  appSecret?: string;
  phoneNumberId?: string;
  receipts?: WhatsAppReceipts;
  authenticate?: typeof ensureWhatsAppPasswordlessSession;
  renewSession?: typeof renewWhatsAppActivity;
  identify?: (input: InboundMessage, expectedSessionKey?: string) => Promise<Verified>;
  send?: typeof sendWhatsAppText;
  sendTyping?: typeof sendWhatsAppTypingIndicator;
  sendRead?: typeof sendWhatsAppReadReceipt;
  transcribe?: TranscribeAudio;
  speakReply?: (canonicalText: string) => Promise<Buffer>;
  uploadVoice?: typeof uploadWhatsAppVoiceNote;
  sendVoice?: typeof sendWhatsAppVoiceNote;
  readProductPhoto?: ReadProductPhoto;
  sendPhoto?: (message: ProductPhotoMessage) => Promise<unknown>;
  fetchMedia?: typeof fetch;
  graphToken?: string;
  graphVersion?: string;
}

export function whatsappRoutes(agent: ChannelAgent, options: WhatsAppOptions = {}) {
  const router = Router();
  const phoneNumberId = options.phoneNumberId ?? metaEnv.whatsappPhoneNumberId;
  const secret = options.appSecret ?? metaEnv.appSecret;
  const verifyToken = options.verifyToken ?? metaEnv.verifyToken;
  const identify = options.identify ?? ((input, key) => identifyWhatsApp(input, key, options.authenticate, options.renewSession));
  const send = options.send ?? sendWhatsAppText;
  const uploadVoice = options.uploadVoice ?? uploadWhatsAppVoiceNote;
  const sendVoice = options.sendVoice ?? sendWhatsAppVoiceNote;
  const readProductPhoto = options.readProductPhoto;
  const sendPhoto = options.sendPhoto ?? (!options.send && readProductPhoto ?
    (message: ProductPhotoMessage) => sendWhatsAppProductPhoto(message, readProductPhoto) : undefined);
  const speak = (!options.send || (options.uploadVoice && options.sendVoice)) ? options.speakReply : undefined;
  // A custom outgoing transport is responsible for both chat replies and presence.
  const sendTyping = options.sendTyping ?? (options.send ? undefined : sendWhatsAppTypingIndicator);
  const sendRead = options.sendRead ?? (options.send ? undefined : sendWhatsAppReadReceipt);
  const receipts = options.receipts ?? (env.whatsappOnboardingStateKey ?
    new WhatsAppReceipts(env.dataDir, Buffer.from(env.whatsappOnboardingStateKey, "base64")) : undefined);
  const queues = new Map<string, Promise<void>>();

  async function replyToMessage(message: InboundMessage, onActivity: (activity: WhatsAppActivity) => void,
    onIntermediate?: (text: string) => Promise<void>): Promise<WhatsAppReply> {
    let text = message.text;
    let identity: Verified;
    try {
      identity = await identify(message);
      if ("message" in identity) return splitWhatsAppText(identity.message);
      if (message.audio) {
        if (!options.transcribe) return ["La transcription est indisponible pour le moment. Écris-moi ton message."];
        onActivity("voice");
        try {
          const recording = await downloadVoiceNote(message.audio, phoneNumberId,
            options.graphVersion ?? metaEnv.graphVersion, options.graphToken ?? metaEnv.graphToken, options.fetchMedia ?? fetch);
          text = (await options.transcribe(recording, "audio/ogg")).trim();
        } catch (error) {
          if (error instanceof VoiceInputError || error instanceof TrialBudgetError) return [error.message];
          return ["Je n’ai pas pu lire ce vocal. Renvoie-le ou écris ton message."];
        }
        if (!text) return ["Je n’ai pas compris ce vocal. Peux-tu le répéter ou m’écrire ton message ?"];
        if (text.length > maxMessageChars) return ["Ce vocal contient trop de texte. Envoie ta demande en plusieurs messages."];
        const current = await identify({ ...message, text }, identity.principal.sessionKey);
        if ("message" in current) return splitWhatsAppText(current.message);
        if (current.principal.sessionKey !== identity.principal.sessionKey ||
            current.principal.customerId !== identity.principal.customerId || current.principal.userId !== identity.principal.userId) {
          return [accountChanged];
        }
        identity = current;
      }
    } catch {
      return ["La connexion à ton compte est temporairement indisponible. Réessaie dans quelques minutes."];
    }
    try {
      const turnId = message.id.length <= 240 ? message.id : createHash("sha256").update(message.id).digest("hex");
      onActivity("thinking");
      const reply = await agent.runTurn(identity.principal, text, turnId, onActivity, onIntermediate);
      const parts = splitWhatsAppText(message.audio ? reply.message : formatWhatsAppText(reply.remainingMessage ?? reply.message));
      if (parts.length || reply.remainingMessage === "") {
        const productPhotos = sendPhoto ? reply.productPhotos : undefined;
        if (message.audio && speak) {
          const { writtenDetails } = prepareSpokenSource(reply.message);
          return { parts, canonicalText: reply.message, customerId: identity.principal.customerId,
            writtenDetails: splitWhatsAppText(writtenDetails.join("\n")), productPhotos };
        }
        return productPhotos?.length ? { parts, productPhotos } : parts;
      }
    } catch { /* A commerce action may already have reached SwissData. */ }
    return ["Le service est temporairement indisponible. Vérifie ton panier avant de renouveler une modification."];
  }

  function enqueue(phone: string, action: () => Promise<void>): Promise<void> {
    const current = (queues.get(phone) ?? Promise.resolve()).catch(() => {}).then(action);
    queues.set(phone, current);
    return current.finally(() => { if (queues.get(phone) === current) queues.delete(phone); });
  }

  function receive(message: InboundMessage | VoiceStatusEvent): Promise<void> {
    if (!receipts) throw new Error("Missing WhatsApp state configuration");
    const key = [phoneNumberId, message.phone, message.id].join(":");
    const deliverPhoto = sendPhoto ? (photo: ProductPhoto) => sendPhoto({
      to: message.phone, replyToMessageId: message.id, photo,
    }) : undefined;
    if ("status" in message) return enqueue(message.phone, () =>
      receipts.voiceStatus(key, message.tag, message.outgoingId, message.status, async (body, index) => {
        await send({ to: message.phone, body, previewUrl: false, replyToMessageId: index === 0 ? message.id : undefined });
      }, deliverPhoto));
    let progress: ReturnType<typeof trackWhatsAppActivity> | undefined;
    let stopTyping: (() => void) | undefined;
    async function finishActivity() {
      stopTyping?.();
      stopTyping = undefined;
      await progress?.close();
      progress = undefined;
    }
    return enqueue(message.phone, () => receipts.deliver(
      key,
      async () => {
        // The receipt journal invokes this only for a new, authenticated webhook delivery.
        if (message.audio) {
          void sendRead?.(message.id).catch(() => {}); // Read receipts are best effort.
        } else if (sendTyping) {
          stopTyping = startWhatsAppTyping(message.id, sendTyping);
        }
        progress = trackWhatsAppActivity((body, signal) => send({
          to: message.phone, body, previewUrl: false, replyToMessageId: message.id,
        }, signal));
        return replyToMessage(message, progress.update, message.audio ? undefined : async (text) => {
          await finishActivity();
          for (const body of splitWhatsAppText(formatWhatsAppText(text)))
            await send({ to: message.phone, body, previewUrl: false, replyToMessageId: message.id });
        });
      },
      async (part, index) => {
        await finishActivity();
        await send({ to: message.phone, body: part, previewUrl: false, replyToMessageId: index === 0 ? message.id : undefined });
      },
      message.audio && speak ? {
        incomingId: message.id,
        prepare: async (text, customerId) => {
          progress?.update("spoken_reply");
          let pcm: Buffer;
          try { pcm = await speak(text); }
          catch (error) { console.warn("[whatsapp-voice] fallback stage=synthesis"); throw error; }
          let mediaId: string;
          try { mediaId = await uploadVoice(pcm); }
          catch (error) { console.warn("[whatsapp-voice] fallback stage=upload"); throw error; }
          await finishActivity();
          try {
            await receipts.ensureVoiceNotice(phoneNumberId, message.phone, customerId, () => send({
              to: message.phone, body: "La voix de Zélo est générée par intelligence artificielle.", previewUrl: false,
              replyToMessageId: message.id,
            }));
          } catch (error) { console.warn("[whatsapp-voice] fallback stage=voice_notice"); throw error; }
          return mediaId;
        },
        send: async (mediaId, callbackData) => {
          await finishActivity();
          return sendVoice({ to: message.phone, mediaId, replyToMessageId: message.id, callbackData });
        },
      } : undefined, deliverPhoto,
    ).finally(finishActivity));
  }

  router.get("/webhook", (req, res) => {
    const challenge = req.query["hub.challenge"];
    if (verifyToken && req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === verifyToken &&
        typeof challenge === "string") { res.type("text/plain").send(challenge); return; }
    res.sendStatus(403);
  });
  router.post("/webhook", express.raw({ type: "application/json", limit: "1mb" }), async (req, res) => {
    if (!secret || !phoneNumberId || !receipts || (!options.send && !metaEnv.graphToken)) { res.sendStatus(503); return; }
    if (!Buffer.isBuffer(req.body) || !validSignature(req.body, req.header("x-hub-signature-256") ?? "", secret)) { res.sendStatus(401); return; }
    let payload;
    try { payload = JSON.parse(req.body.toString("utf8")); } catch { res.sendStatus(400); return; }
    try {
      await Promise.all(readEvents(payload, phoneNumberId).map(receive));
      res.sendStatus(200);
    } catch { res.sendStatus(503); }
  });
  return router;
}
