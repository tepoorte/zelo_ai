import { assertWhatsAppSendConfig, metaEnv } from "./account/integrations/meta/env.js";

export const graphMediaId = /^\d{1,32}$/;

export function whatsAppMediaEndpoint(resource: "media" | "messages"): URL {
  assertWhatsAppSendConfig();
  if (!/^https:\/\/graph\.facebook\.com\/?$/.test(metaEnv.graphBaseUrl) ||
      !/^v\d+\.\d+$/.test(metaEnv.graphVersion) || !graphMediaId.test(metaEnv.whatsappPhoneNumberId))
    throw new Error("Invalid WhatsApp Graph configuration");
  return new URL("/" + metaEnv.graphVersion + "/" + metaEnv.whatsappPhoneNumberId + "/" + resource, "https://graph.facebook.com");
}

export async function uploadWhatsAppMedia(bytes: Uint8Array, mimeType: string, filename: string, signal: AbortSignal) {
  const form = new FormData();
  form.set("messaging_product", "whatsapp");
  form.set("type", mimeType);
  form.set("file", new Blob([new Uint8Array(bytes)], { type: mimeType }), filename);
  const response = await fetch(whatsAppMediaEndpoint("media"), {
    method: "POST", redirect: "error", signal,
    headers: { Authorization: "Bearer " + metaEnv.graphToken }, body: form,
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("WhatsApp media upload failed (" + response.status + ")");
  }
  const id: unknown = (await response.json())?.id;
  if (typeof id !== "string" || !graphMediaId.test(id)) throw new Error("WhatsApp did not acknowledge the media upload");
  return id;
}
