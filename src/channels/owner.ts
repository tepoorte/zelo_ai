import { createHash } from "node:crypto";
import { env } from "./account/config/env.js";

// Account identifiers come from Swissdata after authentication. Cookie IDs,
// API tokens and user-supplied identifiers are never used as durable owners.
export function conversationOwner(channel: "web" | "whatsapp", ...identity: string[]): string {
  if (!identity.length || identity.some(part => !part.trim())) throw new Error("Missing verified account identity");
  const tenant = env.swissdataBaseUrl.replace(/\/+$/, "");
  return channel + ":" + createHash("sha256")
    .update(JSON.stringify([tenant, env.swissdataShopId, channel, ...identity]))
    .digest("hex");
}
