import { z } from "zod";
import { fitsDeliveryWindow, validIsoDay } from "../commerce/delivery.js";
import { CommerceError, type Commerce, type DeliverySlot } from "../commerce/types.js";

export const deliveryWindowSchema = z.strictObject({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(validIsoDay).nullable(),
  earliestStart: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).nullable(),
  latestEnd: z.string().regex(/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/).nullable(),
}).refine(w => !w.earliestStart || !w.latestEnd || w.earliestStart < w.latestEnd);
export type DeliveryWindow = z.infer<typeof deliveryWindowSchema>;

const dayLabel = new Intl.DateTimeFormat("fr-CH", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
export function deliveryDay(date: string): string {
  const day = new Date(date + "T12:00:00Z");
  return Number.isNaN(day.getTime()) ? date : dayLabel.format(day);
}

interface AvailabilityContext {
  commerce: Pick<Commerce, "listDeliverySlots">;
  slots: Map<string, DeliverySlot>;
}
interface Availability {
  message: string;
  status: "available" | "empty" | "unavailable";
  slots: DeliverySlot[];
}

export interface ExactDaySlotRead {
  date: string;
  slots: DeliverySlot[];
}

export async function deliveryAvailability(
  ctx: AvailabilityContext, window: DeliveryWindow, exactDayRead?: ExactDaySlotRead,
): Promise<Availability> {
  if (!deliveryWindowSchema.safeParse(window).success)
    throw new CommerceError("invalid_window", "Use a valid shop date and an ordered local time window.");
  const { date, earliestStart, latestEnd } = window;
  let when = date ? " le " + deliveryDay(date) : "";
  if (earliestStart && latestEnd) when += " entre " + earliestStart + " et " + latestEnd;
  else if (earliestStart) when += " à partir de " + earliestStart;
  else if (latestEnd) when += " jusqu’à " + latestEnd;
  let available: DeliverySlot[];
  try {
    available = date && exactDayRead?.date === date ? exactDayRead.slots
      : await ctx.commerce.listDeliverySlots(date ?? undefined, { earliestStart, latestEnd });
  } catch (error) {
    if (!(error instanceof CommerceError)) throw error;
    return { status: "unavailable", slots: [], message: "Je n’ai pas pu vérifier les créneaux de livraison" + when + " auprès de la boutique." };
  }
  const slots = available.filter(s => (!date || s.date === date) && fitsDeliveryWindow(s, window));
  if (!slots.length) {
    const scope = date ? "" : " parmi les prochaines disponibilités consultées";
    return { status: "empty", slots, message: "Aucun créneau de livraison disponible" + when + scope + "." };
  }
  for (const slot of slots) ctx.slots.set(slot.slotId, slot);
  const lines = slots.flatMap((s, i) => [
    ...(s.date !== slots[i - 1]?.date ? [deliveryDay(s.date)] : []),
    "• " + s.start + " à " + s.end,
  ]);
  return { status: "available", slots, message: ["Créneaux de livraison disponibles", ...lines].join("\n") };
}
