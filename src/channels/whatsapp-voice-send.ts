import { encodeVoiceNote } from "../voice/ogg-opus.js";
import { metaEnv } from "./account/integrations/meta/env.js";
import { graphMediaId, uploadWhatsAppMedia, whatsAppMediaEndpoint } from "./whatsapp-media.js";

const oggOpus = "audio/ogg; codecs=opus";

export class WhatsAppVoiceSendError extends Error {
  constructor(readonly definitelyNotSent: boolean) {
    super(definitelyNotSent ? "WhatsApp rejected the voice note" : "WhatsApp voice note delivery is unconfirmed");
  }
}

function deadline(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/** Uploading media is separate from sending the customer-visible message. */
export async function uploadWhatsAppVoiceNote(pcm: Uint8Array, signal?: AbortSignal): Promise<string> {
  const bounded = deadline(signal, 35_000);
  const audio = await encodeVoiceNote(pcm, bounded);
  return uploadWhatsAppMedia(audio, oggOpus, "zelo.ogg", bounded);
}

interface VoiceMessage {
  to: string;
  mediaId: string;
  replyToMessageId?: string;
  callbackData?: string;
}

// Meta's documented permanent authorization, invalid-parameter, delivery and media rejections.
const refusals = new Set([0, 3, 10, 100, 190, 200, 131005, 131008, 131009, 131021, 131026, 131051, 131052, 131053]);

/** Returns the accepted WhatsApp message ID. This operation never retries delivery. */
export async function sendWhatsAppVoiceNote(input: VoiceMessage, signal?: AbortSignal): Promise<string> {
  const bounded = deadline(signal, 15_000);
  let url: URL;
  try {
    url = whatsAppMediaEndpoint("messages");
    if (bounded.aborted || !graphMediaId.test(input.mediaId) || !/^\+?\d{1,15}$/.test(input.to) ||
        (input.callbackData !== undefined && (!input.callbackData || input.callbackData.length > 512)) ||
        (input.replyToMessageId !== undefined && (!input.replyToMessageId || input.replyToMessageId.length > 512)))
      throw new Error();
  } catch {
    throw new WhatsAppVoiceSendError(true);
  }
  try {
    const response = await fetch(url, {
      method: "POST", redirect: "error", signal: bounded,
      headers: { Authorization: "Bearer " + metaEnv.graphToken, "Content-Type": "application/json" },
      body: JSON.stringify({
        messaging_product: "whatsapp", recipient_type: "individual", to: input.to, type: "audio",
        ...(input.replyToMessageId ? { context: { message_id: input.replyToMessageId } } : {}),
        ...(input.callbackData ? { biz_opaque_callback_data: input.callbackData } : {}),
        audio: { id: input.mediaId, voice: true },
      }),
    });
    const data = await response.json();
    if (!response.ok) {
      const rejected = [400, 401, 403, 404, 410, 413, 415, 422].includes(response.status) &&
        data?.error?.is_transient !== true && refusals.has(data?.error?.code);
      throw new WhatsAppVoiceSendError(rejected);
    }
    const ack: unknown = data?.messages?.[0]?.id;
    if (typeof ack !== "string" || !ack.startsWith("wamid.") || ack.length <= 6) throw new WhatsAppVoiceSendError(false);
    return ack;
  } catch (error) {
    if (error instanceof WhatsAppVoiceSendError) throw error;
    // A lost response after dispatch is compatible with a successful customer-visible send.
    throw new WhatsAppVoiceSendError(false);
  }
}
