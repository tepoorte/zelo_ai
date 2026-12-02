import { createHash } from "node:crypto";
import { id, ids, row, rows, text, type Row } from "./catalog.js";
import { shopPolicy } from "./policy.js";
import type { Cart } from "./types.js";

export function completeAddress(value: unknown): value is Row {
  return !!value && typeof value === "object" &&
    ["street", "city", "zip", "country"].every((key) => !!text((value as Row)[key]));
}

export function shopDate(): string {
  const parts = shopPolicy.delivery.localClock.formatToParts(new Date());
  return ["day", "month", "year"].map((key) => parts.find((p) => p.type === key)!.value).join("-");
}

export function sourceMetadataPatch(raw: unknown, channel: "web" | "whatsapp"): Row {
  const entries = raw == null ? [] : rows(raw);
  const desired = [
    { key: "Source commande", value: "Assistant Zelo " + (channel === "web" ? "Web" : "WhatsApp") },
    { key: "zeloAiChannel", value: channel },
  ];
  if (desired.every((tag) => entries.some((e) => e.key === tag.key && e.value === tag.value))) return {};
  return { metadata: [...entries.filter((e) => !desired.some((tag) => tag.key === e.key)), ...desired] };
}

/** Deco may reorder object keys between the front and admin serializers. */
export function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)))
      : v,
  )).digest("hex");
}

export function orderLines(raw: unknown): unknown[] {
  return rows(raw).map((line) => [id(line.productId), ids(line.optionsIds).sort(), line.quantity]);
}

/** Commercial state shared by the available slots; prices changed by choosing a slot still invalidate this key. */
export function checkoutBasketFingerprint(shopId: string, basket: Row, cart: Cart, fullAccountDebit = false): string {
  const addressFields = (address: unknown) => {
    const a = row(address);
    return ["street", "zip", "city", "country", "description", "complement", "lat", "lng"].map((k) => a[k] ?? null);
  };
  return hash([
    shopId, id(basket), id(basket.customerId), id(basket.country),
    cart.lines, cart.currency, cart.totalCents, cart.paymentMethod,
    addressFields(basket.billingAddress), addressFields(basket.deliveryAddress),
    id(basket.region), id(basket.deliveryType),
    basket.manualItems ?? [],
    fullAccountDebit ? rows(basket.payments ?? []).filter(payment => payment.paymentMethod !== "digital-credit") : basket.payments ?? [],
    fullAccountDebit ? cart.totalCents : basket.digitalCreditUsed ?? 0,
    basket.coupon ?? null, basket.fees ?? [], basket.couponAmount ?? 0,
    basket.ignoreTaxes ?? false,
  ]);
}
