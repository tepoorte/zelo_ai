import { z } from "zod";
import { customerAuthHeaders } from "./customer-auth.js";
import { CommerceError, type CommercePrincipal } from "./types.js";

const timestamp = z.string().regex(/^\d{4}-\d{2}-\d{2} (?:[01]\d|2[0-3]):[0-5]\d$/).nullable();
const orderSchema = z.strictObject({
  orderId: z.string().regex(/^[a-f0-9]{24}$/),
  orderNumber: z.int().positive(),
  status: z.enum(["ordered", "getting-ready", "invoiced", "paid", "canceled"]),
  placedAt: timestamp,
  deliveryAt: timestamp,
  currency: z.literal("CHF"),
  totalCents: z.int().nonnegative(),
  hasPayments: z.boolean(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
});
export type CancellationOrder = z.infer<typeof orderSchema>;
export type CancellationQuery = {orderNumber: number | null; deliveryDate: string | null};
const resultsSchema = z.strictObject({orders: z.array(orderSchema).max(6), truncated: z.boolean()});

export class OrderCancellation {
  constructor(private base: URL, private front: string, private key: string,
    private principal: CommercePrincipal, private fetcher: typeof fetch) {}

  private async request(suffix: string, params: URLSearchParams, revision?: string): Promise<unknown> {
    if (this.principal.kind !== "customer") throw new CommerceError("authentication_required", "Connecte ton compte Zélo.");
    const url = new URL(this.front + "/order/" + suffix, this.base);
    params.set("apiKey", this.key);
    url.search = params.toString();
    const headers = {...customerAuthHeaders(this.principal), accept: "application/json",
      ...(revision ? {"content-type": "application/json"} : {})};
    try {
      const response = await this.fetcher(url, {
        method: revision ? "PUT" : "GET", headers, ...(revision ? {body: JSON.stringify({revision})} : {}),
        cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15000),
      });
      if ([401, 403].includes(response.status)) throw new CommerceError("authentication_required", "Reconnecte ton compte Zélo.");
      if (response.status === 409 || response.status === 404)
        throw new CommerceError("cancellation_review_required", "Relis la commande et présente son état actuel avant toute nouvelle confirmation.");
      if (!response.ok) throw new Error();
      return await response.json();
    } catch (error) {
      if (error instanceof CommerceError) throw error;
      throw new CommerceError(revision ? "effect_unknown" : "swissdata_unavailable", "Impossible de vérifier l’état de la commande.");
    }
  }

  async lookup(query: CancellationQuery) {
    const params = new URLSearchParams();
    if (query.orderNumber !== null) {
      if (!Number.isSafeInteger(query.orderNumber) || query.orderNumber <= 0) throw new CommerceError("invalid_order_number", "Numéro de commande invalide.");
      params.set("orderNumber", String(query.orderNumber));
    }
    if (query.deliveryDate !== null) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(query.deliveryDate)) throw new CommerceError("invalid_date", "Date de livraison invalide.");
      params.set("deliveryDate", query.deliveryDate);
    }
    const parsed = resultsSchema.safeParse(await this.request("cancellation-options", params));
    if (!parsed.success || parsed.data.orders.some(o =>
      (query.orderNumber !== null && o.orderNumber !== query.orderNumber) ||
      (query.deliveryDate !== null && o.deliveryAt?.slice(0, 10) !== query.deliveryDate)))
      throw new CommerceError("invalid_response", "Les commandes renvoyées ne correspondent pas aux critères.");
    return parsed.data;
  }

  async confirm(offered: CancellationOrder) {
    const review = orderSchema.parse(offered);
    const raw = await this.request(review.orderId + "/confirmed-cancellation", new URLSearchParams(), review.revision);
    const response = orderSchema.safeParse(raw);
    if (!response.success || response.data.status !== "canceled" ||
        response.data.orderId !== review.orderId || response.data.orderNumber !== review.orderNumber) {
      throw new CommerceError("effect_unknown", "La boutique n’a pas confirmé l’annulation de cette commande.");
    }
    return response.data;
  }
}

export function cancellationLabel(order: CancellationOrder) {
  const displayTime = (stamp: string) => {
    const [day, time] = stamp.split(" ");
    return day.split("-").reverse().join(".") + " à " + time;
  };
  const when = order.deliveryAt ? ", livraison le " + displayTime(order.deliveryAt) :
    order.placedAt ? ", passée le " + displayTime(order.placedAt) : "";
  return "la commande n° " + order.orderNumber + when + ", de " + (order.totalCents / 100).toFixed(2).replace(".", ",") + " CHF";
}

export function cancellationReceipt(order: CancellationOrder) {
  return "Ta commande n° " + order.orderNumber + " a bien été annulée." +
    (order.hasPayments ? " Un paiement figure sur cette commande. La boutique peut te renseigner sur son règlement." : "");
}
