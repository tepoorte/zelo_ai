import { createHash, createHmac, randomBytes } from "node:crypto";
import { env } from "../config/env.js";
import { isWhatsAppShopToken } from "../../../commerce/customer-auth.js";

export interface WhatsAppOtpIdentity {
  customerId: string;
  userId: string;
  phone: string;
  email: string;
}

function sessionEndpoint() {
  if (!/^[a-f0-9]{24}$/i.test(env.swissdataShopId) || !env.swissdataApiKey || !env.swissdataBaseUrl)
    throw new Error("Swissdata WhatsApp session is not configured.");
  const base = new URL(env.swissdataBaseUrl);
  if (base.username || base.password || base.search || base.hash || (base.protocol !== "https:" &&
    !(base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]", "host.docker.internal"].includes(base.hostname))))
    throw new Error("Invalid Swissdata WhatsApp session origin.");
  if (!base.pathname.endsWith("/")) base.pathname += "/";
  const url = new URL("shop/" + env.swissdataShopId + "/whatsapp/customer-session", base);
  url.searchParams.set("apiKey", env.swissdataApiKey);
  return url;
}

export async function exchangeVerifiedWhatsAppOtp(identity: WhatsAppOtpIdentity, transport: typeof fetch = fetch) {
  const url = sessionEndpoint();
  const key = Buffer.from(env.whatsappOtpExchangeKey, "base64");
  if (key.length !== 32 || key.toString("base64") !== env.whatsappOtpExchangeKey)
    throw new Error("Invalid Swissdata WhatsApp exchange configuration.");
  const { customerId, userId, phone } = identity;
  const email = identity.email.trim().toLowerCase();
  if (![customerId, userId].every(id => /^[a-f0-9]{24}$/i.test(id)) ||
      !/^[1-9]\d{7,14}$/.test(phone) || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    throw new Error("Invalid verified customer identity.");
  const issuedAt = Date.now();
  const nonce = randomBytes(16).toString("hex");
  const proof = createHmac("sha256", key).update(JSON.stringify([
    "zelo-whatsapp-otp-v1", env.swissdataShopId, customerId, userId, phone, email, issuedAt, nonce,
  ])).digest("hex");
  const response = await transport(url, { method: "POST", redirect: "error", cache: "no-store",
    headers: { "content-type": "application/json", "X-Zelo-Otp-Proof": proof },
    signal: AbortSignal.timeout(10_000), body: JSON.stringify({ customerId, userId, phone, email, issuedAt, nonce }) });
  if (!response.ok) throw new Error("Swissdata could not establish the customer session.");
  const body = await response.json();
  const expiresAt = typeof body?.expires === "string" ? Date.parse(body.expires) : NaN;
  if (!isWhatsAppShopToken(body?.token) || body.customerId !== customerId || body.userId !== userId ||
      !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now())
    throw new Error("Swissdata returned an invalid customer session.");
  return { token: body.token as string, expiresAt };
}

export async function revokeWhatsAppShopToken(token: string, transport: typeof fetch = fetch): Promise<void> {
  if (!isWhatsAppShopToken(token)) return;
  const response = await transport(sessionEndpoint(), { method: "DELETE", redirect: "error", cache: "no-store",
    headers: { "X-Zelo-Customer-Session": token }, signal: AbortSignal.timeout(5_000) });
  if (!response.ok && response.status !== 401 && response.status !== 404)
    throw new Error("Swissdata could not revoke the customer session.");
}

export async function renewWhatsAppActivity(token: string, sentAt: number, transport: typeof fetch = fetch) {
  const url = sessionEndpoint();
  url.pathname += "/activity";
  const key = Buffer.from(env.whatsappOtpExchangeKey, "base64");
  if (key.length !== 32 || !isWhatsAppShopToken(token)) throw new Error("Invalid shop session configuration.");
  const payload = JSON.stringify(["zelo-whatsapp-activity-v1", env.swissdataShopId,
    createHash("sha256").update(token).digest("hex"), sentAt]);
  const response = await transport(url, { method: "POST", redirect: "error", cache: "no-store",
    headers: { "content-type": "application/json", "X-Zelo-Customer-Session": token,
      "X-Zelo-Otp-Proof": createHmac("sha256", key).update(payload).digest("hex") },
    signal: AbortSignal.timeout(8_000), body: JSON.stringify({ sentAt }) });
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new Error("Swissdata could not verify this WhatsApp session.");
  const body = await response.json();
  const expiresAt = Date.parse(body?.expires);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() ||
      typeof body.userId !== "string" || typeof body.customerId !== "string")
    throw new Error("Invalid Swissdata activity receipt.");
  return { userId: body.userId as string, customerId: body.customerId as string, expiresAt };
}
