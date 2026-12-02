import type { ProductPhoto } from "../commerce/types.js";
import { validCatalogPhotoBytes, type ReadProductPhoto } from "../commerce/product-photo.js";
import { metaEnv } from "./account/integrations/meta/env.js";
import { uploadWhatsAppMedia, whatsAppMediaEndpoint } from "./whatsapp-media.js";

export interface ProductPhotoMessage { to: string; replyToMessageId: string; photo: ProductPhoto }

export async function sendWhatsAppProductPhoto({ to, replyToMessageId, photo }: ProductPhotoMessage, read: ReadProductPhoto) {
  const url = whatsAppMediaEndpoint("messages");
  const image = await read(photo.imageUrl);
  if (!validCatalogPhotoBytes(image)) throw new Error("Unsupported WhatsApp product photo");
  const filename = image.mimeType === "image/jpeg" ? "produit.jpg" : "produit.png";
  const id = await uploadWhatsAppMedia(image.bytes, image.mimeType, filename, AbortSignal.timeout(15_000));
  const response = await fetch(url, {
    method: "POST", signal: AbortSignal.timeout(10_000), redirect: "error",
    headers: { Authorization: "Bearer " + metaEnv.graphToken, "Content-Type": "application/json" },
    body: JSON.stringify({
      messaging_product: "whatsapp", recipient_type: "individual", to,
      context: { message_id: replyToMessageId }, type: "image",
      image: { id, caption: Array.from(photo.caption).slice(0, 1024).join("") },
    }),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("WhatsApp rejected the product photo (" + response.status + ")");
  }
  const ack: unknown = (await response.json()).messages?.[0]?.id;
  if (typeof ack !== "string" || !/^wamid\.\S+$/.test(ack)) throw new Error("Unconfirmed WhatsApp product photo");
}
