import { assertWhatsAppSendConfig, metaEnv } from "./env.js";
import type { WhatsAppOutboundTextMessage } from "./types.js";

type GraphSendResponse = {
  messaging_product?: string;
  contacts?: Array<{ input?: string; wa_id?: string }>;
  messages?: Array<{ id?: string; message_status?: string }>;
};

function postWhatsAppMessage(body: object, signal: AbortSignal) {
  assertWhatsAppSendConfig();

  const url =
    `${metaEnv.graphBaseUrl}/${metaEnv.graphVersion}/` +
    `${metaEnv.whatsappPhoneNumberId}/messages`;

  return fetch(url, {
    method: "POST",
    signal,
    redirect: "error",
    headers: {
      Authorization: `Bearer ${metaEnv.graphToken}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ messaging_product: "whatsapp", ...body }),
  });
}

export async function sendWhatsAppText(input: WhatsAppOutboundTextMessage, signal = AbortSignal.timeout(15_000)) {
  const response = await postWhatsAppMessage({
    recipient_type: "individual",
    to: input.to,
    type: "text",
    ...(input.replyToMessageId ? { context: { message_id: input.replyToMessageId } } : {}),
    text: { preview_url: input.previewUrl ?? false, body: input.body },
  }, signal);

  if (!response.ok) throw new Error(`WhatsApp send failed (${response.status})`);
  const data = await response.json() as GraphSendResponse;
  if (!data.messages?.[0]?.id) throw new Error("WhatsApp did not acknowledge the outgoing message");
  return data;
}

async function markRead(messageId: string, showTyping: boolean, signal: AbortSignal): Promise<void> {
  const response = await postWhatsAppMessage({
    status: "read",
    message_id: messageId,
    ...(showTyping ? { typing_indicator: { type: "text" } } : {}),
  }, signal);
  if (!response.ok || (await response.json()).success !== true)
    throw new Error(`WhatsApp read receipt was not acknowledged (${response.status})`);
}

export function sendWhatsAppReadReceipt(messageId: string): Promise<void> {
  return markRead(messageId, false, AbortSignal.timeout(3_000));
}

export function sendWhatsAppTypingIndicator(messageId: string, signal: AbortSignal): Promise<void> {
  return markRead(messageId, true, AbortSignal.any([signal, AbortSignal.timeout(3_000)]));
}

// Meta clears an indicator after a reply or 25 seconds. Request another only
// while this same turn is still active, for at most five windows (~2 minutes).
export function startWhatsAppTyping(messageId: string, notify: typeof sendWhatsAppTypingIndicator) {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let attempts = 0;
  async function show() {
    try { await notify(messageId, controller.signal); }
    catch { return; } // Cosmetic: Graph failures must never delay or retry the customer's turn.
    if (!controller.signal.aborted && ++attempts < 5) {
      timer = setTimeout(show, 25_000);
      timer.unref();
    }
  }
  void show();
  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}

export function splitWhatsAppText(text: string, maxChars = 3500): string[] {
  const input = text.trim();
  if (!input) return [];
  if (input.length <= maxChars) return [input];

  const lines = input.split("\n");
  const chunks: string[] = [];
  let current = "";

  for (const line of lines) {
    const candidate = current ? `${current}\n${line}` : line;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }

    if (current) chunks.push(current);
    if (line.length <= maxChars) {
      current = line;
      continue;
    }

    let rest = line;
    while (rest.length > maxChars) {
      chunks.push(rest.slice(0, maxChars));
      rest = rest.slice(maxChars);
    }
    current = rest;
  }

  if (current) chunks.push(current);
  return chunks;
}
