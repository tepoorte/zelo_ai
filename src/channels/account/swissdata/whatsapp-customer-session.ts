import { createHash } from "node:crypto";
import { conversationOwner } from "../../owner.js";
import { env } from "../config/env.js";
import { isWhatsAppShopToken } from "../../../commerce/customer-auth.js";
import { WhatsAppSessionStore } from "./whatsapp-session-store.js";
import { renewWhatsAppActivity } from "./whatsapp-otp-exchange.js";

export type WhatsAppCustomerSession = {
  sessionKey: string;
  userRef: string;
  customerId: string;
  userId: string;
  email: string;
  accessToken?: string;
  phoneHash: string;
  createdAt: number;
  expiresAt: number;
};

const WHATSAPP_CUSTOMER_SESSIONS = new Map<string, WhatsAppCustomerSession>();
let durable: WhatsAppSessionStore | undefined;
function store() {
  if (!env.whatsappOnboardingStateKey) return;
  return durable ??= new WhatsAppSessionStore(env.dataDir, env.whatsappOnboardingStateKey);
}

function lifetime() {
  return (Number.isFinite(env.whatsappSessionTtlHours) ? env.whatsappSessionTtlHours : 24 * 14) * 3600_000;
}
function save(session: WhatsAppCustomerSession) {
  const storage = store();
  if (storage && isWhatsAppShopToken(session.accessToken)) {
    storage.write(session);
    WHATSAPP_CUSTOMER_SESSIONS.delete(session.userRef);
  } else {
    storage?.delete(session.userRef);
    WHATSAPP_CUSTOMER_SESSIONS.set(session.userRef, session);
  }
}

export function isWhatsAppUserRef(userRef: string): boolean {
  return /^wa:\d+$/.test(String(userRef || ""));
}

export function hashPhoneForAudit(phone: string): string {
  return createHash("sha256")
    .update(String(phone || ""))
    .digest("hex")
    .slice(0, 12);
}

export function setWhatsAppCustomerSession(input: {
  userRef: string;
  phone: string;
  customerId: string;
  userId: string;
  email: string;
  accessToken?: string;
  credentialExpiresAt?: number;
}): WhatsAppCustomerSession {
  const now = Date.now();
  if (!/^[1-9]\d{7,14}$/.test(input.phone) || input.userRef !== "wa:" + input.phone) {
    throw new Error("Invalid verified WhatsApp channel binding");
  }
  const expiresAt = Math.min(now + lifetime(), input.credentialExpiresAt ?? Infinity);
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= now)
    throw new Error("Invalid WhatsApp customer session expiry");
  const session: WhatsAppCustomerSession = {
    sessionKey: conversationOwner("whatsapp", input.phone, input.userId, input.customerId),
    accessToken: input.accessToken,
    userRef: input.userRef,
    customerId: input.customerId,
    userId: input.userId,
    email: input.email,
    phoneHash: hashPhoneForAudit(input.phone),
    createdAt: now,
    expiresAt,
  };
  save(session);
  return session;
}

export function getWhatsAppCustomerSession(userRef: string): WhatsAppCustomerSession | null {
  const session = store()?.read(userRef) ?? WHATSAPP_CUSTOMER_SESSIONS.get(userRef);
  if (!session) return null;
  if (!session.accessToken || session.expiresAt <= Date.now()) {
    WHATSAPP_CUSTOMER_SESSIONS.delete(userRef);
    return null;
  }
  return session;
}

export function clearWhatsAppCustomerSession(userRef: string): void {
  store()?.delete(userRef);
  WHATSAPP_CUSTOMER_SESSIONS.delete(userRef);
}

export async function touchWhatsAppCustomerSession(session: WhatsAppCustomerSession, sentAt: number,
  renew = renewWhatsAppActivity): Promise<WhatsAppCustomerSession | null> {
  if (!isWhatsAppShopToken(session.accessToken)) return session;
  const receipt = await renew(session.accessToken, sentAt);
  const current = getWhatsAppCustomerSession(session.userRef);
  if (current?.accessToken !== session.accessToken) return null;
  if (!receipt || receipt.userId !== current.userId || receipt.customerId !== current.customerId) {
    clearWhatsAppCustomerSession(session.userRef);
    return null;
  }
  const expiry = Math.min(receipt.expiresAt, Math.max(current.expiresAt, sentAt + lifetime()));
  if (expiry !== current.expiresAt) save({ ...current, expiresAt: expiry });
  return { ...current, expiresAt: expiry };
}

export function requireWhatsAppCustomerSession(userRef: string): WhatsAppCustomerSession {
  const session = getWhatsAppCustomerSession(userRef);
  if (!session) {
    throw new Error("Missing WhatsApp customer session");
  }
  return session;
}
