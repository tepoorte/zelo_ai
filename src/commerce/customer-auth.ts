import { CommerceError, type CommercePrincipal } from "./types.js";

export function isWhatsAppShopToken(value: unknown): value is string {
  return typeof value === "string" && value.length === 68 && /^zw1_[a-f0-9]{64}$/.test(value);
}

export function customerAuthHeaders(
  principal: Extract<CommercePrincipal, {kind: "customer"}>,
): Record<string, string> {
  if (principal.accessToken.startsWith("zw1_")) {
    if (principal.channel !== "whatsapp" || !principal.customerId || !isWhatsAppShopToken(principal.accessToken))
      throw new CommerceError("authentication_required", "A verified WhatsApp customer session is required.");
    return { "x-zelo-customer-session": principal.accessToken };
  }
  return { authorization: "Bearer " + principal.accessToken };
}
