import { shopPolicy, type ShopPolicy } from "./policy.js";
import { id, ids, rows, text, type Row } from "./catalog.js";
import { CommerceError, type DeliveryMethod, type DeliverySlot, type DeliveryTimeBounds } from "./types.js";

export function validIsoDay(iso: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const day = new Date(iso + "T00:00:00Z");
  return !Number.isNaN(day.valueOf()) && day.toISOString().slice(0, 10) === iso;
}

function deliveryDateTime(raw: unknown, policy: ShopPolicy): { day: string; time?: string } | undefined {
  if (typeof raw !== "string") return;
  const swiss = /^(\d{2})-(\d{2})-(\d{4})(?: ((?:[01]\d|2[0-3]):[0-5]\d))?$/.exec(raw);
  if (swiss) {
    const day = swiss[3] + "-" + swiss[2] + "-" + swiss[1];
    return validIsoDay(day) ? { day, time: swiss[4] } : undefined;
  }
  // Some projections serialize an instant instead of Deco's Swiss wall clock.
  // In Zurich an instant late on Thursday UTC can already be Friday.
  const iso = /^(\d{4}-\d{2}-\d{2})(?:[T ]((?:[01]\d|2[0-3]):[0-5]\d)(?::[0-5]\d(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(raw);
  if (!iso || !validIsoDay(iso[1])) return;
  if (!iso[3]) return { day: iso[1], time: iso[2] };
  const instant = new Date(raw.replace(" ", "T"));
  if (!Number.isFinite(instant.valueOf())) return;
  const parts = policy.delivery.localClock.formatToParts(instant);
  const part = (name: string) => parts.find((p) => p.type === name)?.value;
  return {
    day: part("year") + "-" + part("month") + "-" + part("day"),
    time: part("hour") + ":" + part("minute"),
  };
}

export function normalizeDeliveryTimestamp(raw: unknown, policy: ShopPolicy = shopPolicy): string | null {
  const local = deliveryDateTime(raw, policy);
  return local?.time ? local.day.split("-").reverse().join("-") + " " + local.time : null;
}

/** Deco date ranges have an inclusive endOf('day'); a plain date also includes the next midnight. */
export function swissdataSlotDateRange(date: string): string {
  if (!validIsoDay(date)) throw new CommerceError("invalid_date", "Use an ISO delivery date (YYYY-MM-DD).");
  const day = date.split("-").reverse().join("-");
  return day + ":" + day;
}

function clock(minutes: unknown): string | null {
  if (
    typeof minutes !== "number" ||
    !Number.isInteger(minutes) ||
    minutes < 0 ||
    minutes > 1440
  )
    return null;
  return (
    String(Math.floor(minutes / 60)).padStart(2, "0") +
    ":" +
    String(minutes % 60).padStart(2, "0")
  );
}

export function minimumDeliveryDate(
  now: Date,
  policy: ShopPolicy = shopPolicy,
): string {
  const {
    localClock,
    cutoffMinute,
    leadDaysBeforeCutoff,
    leadDaysAtOrAfterCutoff,
  } = policy.delivery;
  const parts = localClock.formatToParts(now);
  const n = (key: string) => Number(parts.find((p) => p.type === key)?.value);
  const minute = n("hour") * 60 + n("minute");
  const leadDays =
    minute < cutoffMinute ? leadDaysBeforeCutoff : leadDaysAtOrAfterCutoff;
  return new Date(Date.UTC(n("year"), n("month") - 1, n("day") + leadDays))
    .toISOString()
    .slice(0, 10);
}

export function slotsForBasket(
  raw: unknown,
  basket: Row,
  date: string | undefined,
  now: Date,
  policy: ShopPolicy = shopPolicy,
): DeliverySlot[] {
  if (date !== undefined && !validIsoDay(date)) {
    throw new CommerceError(
      "invalid_date",
      "Use an ISO delivery date (YYYY-MM-DD).",
    );
  }
  const earliest = minimumDeliveryDate(now, policy);
  const list: DeliverySlot[] = [];
  for (const slot of rows(raw)) {
    const day = deliveryDateTime(slot.date, policy)?.day;
    const start = clock(slot.timeStart),
      end = clock(slot.timeEnd);
    // The storefront counts deliveries and orders against the same capacity.
    // Some projections provide only its computed isAvailable flag.
    const occupied = (Array.isArray(slot.deliveriesIds) ? slot.deliveriesIds.length : 0)
      + (Array.isArray(slot.ordersIds) ? slot.ordersIds.length : 0);
    if (
      id(slot) &&
      day &&
      day >= earliest &&
      (!date || date === day) &&
      start &&
      end &&
      start < end &&
      slot.isAvailable === true &&
      (slot.quantity === undefined ||
        (typeof slot.quantity === "number" && Number.isSafeInteger(slot.quantity) && occupied < slot.quantity)) &&
      id(slot.region) === id(basket.region) &&
      id(slot.deliveryTypeId) === id(basket.deliveryType)
    ) {
      list.push({ slotId: id(slot), date: day, start, end });
    }
  }
  return list.sort((a, b) =>
    (a.date + a.start).localeCompare(b.date + b.start),
  );
}

export function swissTimestamp(slot: DeliverySlot): string {
  return slot.date.split("-").reverse().join("-") + " " + slot.start;
}

export function fitsDeliveryWindow(slot: DeliverySlot, window: DeliveryTimeBounds): boolean {
  return (!window.earliestStart || slot.start >= window.earliestStart) &&
    (!window.latestEnd || slot.end <= window.latestEnd);
}

function compatibleDeliveryTypes(
  types: Row[],
  basket: Row,
  customer: Row,
): Row[] {
  const region = id(basket.region) || id(customer.region);
  const address = basket.deliveryAddress as Row | undefined;
  const primary = Array.isArray(customer.addresses) ? customer.addresses[0] : undefined;
  const zip = String(address?.zip || primary?.zip || "").trim();
  return types.filter((type) => {
    if (!id(type)) return false;
    const regions = ids(type.availableRegions);
    const zones = typeof type.zones === "string"
      ? type.zones.split(",").map((z) => z.trim()).filter(Boolean)
      : [];
    return (!regions.length || regions.includes(region)) && (!zones.length || zones.includes(zip));
  });
}

/** Select only a compatible saved preference or a single unambiguous method. */
export function resolveDeliveryType(types: Row[], basket: Row, customer: Row): string | undefined {
  const options = compatibleDeliveryTypes(types, basket, customer);
  const selected = id(basket.deliveryType) || id(customer.favoriteDeliveryType);
  if (selected) return options.some((type) => id(type) === selected) ? selected : undefined;
  return options.length === 1 ? id(options[0]) : undefined;
}

export function deliveryMethodChoices(types: Row[], basket: Row, customer: Row): DeliveryMethod[] {
  const label = (value: unknown) => {
    const field = value && typeof value === "object" ? (value as Row).fr : value;
    return text(field, 240).replace(/<[^>]*>/g, "").trim();
  };
  return compatibleDeliveryTypes(types, basket, customer)
    .filter((type) => label(type.name) && typeof type.useDeliverySlots === "boolean")
    .map((type) => ({
      methodId: id(type),
      name: label(type.name),
      description: label(type.description),
      usesSlots: type.useDeliverySlots === true,
      selected: id(type) === id(basket.deliveryType),
      favorite: id(type) === id(customer.favoriteDeliveryType),
      clearsSelectedSlot: id(type) !== id(basket.deliveryType) && !!id(basket.deliverySlotId),
    }));
}
