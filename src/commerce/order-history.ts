import { shopPolicy } from "./policy.js";
import { customerAuthHeaders } from "./customer-auth.js";
import { z } from "zod";
import type { CommercePrincipal, SwissdataConfig } from "./types.js";

export interface HistoricalOrder {
  orderId: string;
  orderNumber: number | null;
  deliveryDate: string | null;
  lines: {
    productId: string;
    name: string;
    quantity: number;
    optionIds: string[];
  }[];
  hasManualItems: boolean;
}

export interface HistoryLookup {
  basis: "delivery_date" | "latest_order";
  deliveryDate: string | null;
  orders: HistoricalOrder[];
  truncated: boolean;
}

const statuses = ["ordered", "getting-ready", "invoiced", "paid"];
const maxMatches = 5;
const reference = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const name = z.union([z.string(), z.record(z.string(), z.string())]).nullish();
const productLine = z.object({
  productId: reference,
  quantity: z.number().positive(),
  optionsIds: z.array(reference).nullish(),
  product: z.object({ name }).nullish(),
});
const orderBody = z.object({
  id: reference,
  orderNb: z.number().int().nullish(),
  products: z.array(productLine),
  manualItems: z.array(z.unknown()).nullish(),
});
const dateFormat = new Intl.DateTimeFormat("sv-SE", {
  timeZone: shopPolicy.delivery.timeZone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

function validDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const midnight = new Date(date + "T00:00:00Z");
  return (
    Number.isFinite(midnight.getTime()) &&
    midnight.toISOString().slice(0, 10) === date
  );
}

function deliveryDay(value: unknown): string | null {
  if (value == null || value === "") return null;
  if (typeof value === "string") {
    if (validDate(value)) return value;
    // OrderModel outputs the shop's wall clock as DD-MM-YYYY HH:mm.
    const local =
      /^(\d{2})-(\d{2})-(\d{4})(?: (?:[01]\d|2[0-3]):[0-5]\d)?$/.exec(value);
    if (local) {
      const day = local[3] + "-" + local[2] + "-" + local[1];
      if (validDate(day)) return day;
    }
    if (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value)) {
      const instant = new Date(value);
      if (Number.isFinite(instant.getTime())) return dateFormat.format(instant);
    }
  }
  throw new Error("Swissdata returned an unreadable delivery date.");
}

function productName(value: z.infer<typeof name>): string {
  if (typeof value === "string") return value.trim().slice(0, 180);
  return (value?.fr || value?.it || value?.de || value?.en || "")
    .trim()
    .slice(0, 180);
}

/** Fixed, customer-bearer GET. The front order controller applies onlyMyOrders. */
export function createOrderHistory(
  config: SwissdataConfig,
  principal: CommercePrincipal,
  fetcher: typeof fetch = fetch,
) {
  return async function lookup(
    deliveryDate: string | null,
  ): Promise<HistoryLookup> {
    if (principal.kind !== "customer" || !principal.accessToken.trim()) {
      throw new Error(
        "Connect the customer account to read its order history.",
      );
    }
    if (deliveryDate !== null && !validDate(deliveryDate)) {
      throw new Error("Specify a real delivery date in YYYY-MM-DD format.");
    }
    if (
      !reference.safeParse(config.shopId).success ||
      !config.apiKey ||
      config.country !== "CHE"
    ) {
      throw new Error(
        "Configure the Swissdata shop before reading order history.",
      );
    }
    const base = new URL(config.baseUrl.replace(/\/?$/, "/"));
    if (
      !["https:", "http:"].includes(base.protocol) ||
      base.username ||
      base.password ||
      base.search ||
      base.hash
    ) {
      throw new Error("Invalid Swissdata base URL.");
    }
    const url = new URL("shop/" + config.shopId + "/order", base);
    url.search = new URLSearchParams({
      apiKey: config.apiKey,
      country: config.country,
      autoFetch: "products",
      locale: "fr",
      status: statuses.join(","),
      sort: "-orderedAt,-orderNb",
      limit: String(deliveryDate ? maxMatches + 1 : 1),
    }).toString();
    if (deliveryDate) {
      const backendDate = deliveryDate.split("-").reverse().join("-");
      // Equal bounds use endOf('day') rather than including midnight of the next day.
      url.searchParams.set(
        "estimatedDeliveryDate",
        backendDate + ":" + backendDate,
      );
    }
    let body: unknown;
    try {
      const response = await fetcher(url, {
        method: "GET",
        headers: {
          ...customerAuthHeaders(principal),
          Accept: "application/json",
        },
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error();
      body = await response.json();
    } catch {
      throw new Error(
        "Swissdata could not confirm the order history. Reconnect the account if necessary.",
      );
    }
    if (!Array.isArray(body))
      throw new Error("Swissdata returned an invalid order history.");
    const orders: HistoricalOrder[] = [];
    for (const record of body) {
      if (!record || typeof record !== "object")
        throw new Error("Swissdata returned an invalid order.");
      if (record.shopId && record.shopId !== config.shopId)
        throw new Error("Swissdata returned an order for a different shop.");
      if (principal.customerId && record.customerId !== principal.customerId)
        throw new Error("Swissdata returned an order for a different customer.");
      if (!statuses.includes(record.status)) continue;
      const day = deliveryDay(record.estimatedDeliveryDate);
      if (deliveryDate && day !== deliveryDate) continue;
      const parsed = orderBody.safeParse(record);
      if (!parsed.success)
        throw new Error(
          "Swissdata returned an unreadable order line or identifier.",
        );
      const order = parsed.data;
      orders.push({
        orderId: order.id,
        orderNumber: order.orderNb ?? null,
        deliveryDate: day,
        lines: order.products.map((line) => ({
          productId: line.productId,
          name: productName(line.product?.name),
          quantity: line.quantity,
          optionIds: line.optionsIds ?? [],
        })),
        hasManualItems: Boolean(order.manualItems?.length),
      });
    }
    return {
      basis: deliveryDate ? "delivery_date" : "latest_order",
      deliveryDate,
      orders: orders.slice(0, deliveryDate ? maxMatches : 1),
      truncated: Boolean(deliveryDate && orders.length > maxMatches),
    };
  };
}
