import { createHash } from "node:crypto";
import {
  CommerceError,
  type Cart,
  type Commerce,
  type ProductSummary,
} from "../src/commerce/types.js";
import type { Step, Reasoner, Authorization } from "../src/agent/provider.js";

export function fixtureShop(options: { checkout?: boolean } = {}) {
  const products: ProductSummary[] = ["Pain de seigle", "Pain de campagne"].map(
    (name, i) => ({
      productId: "pain-" + (i + 1),
      name,
      description: "Pain de la boulangerie",
      size: "500 g",
      unitPriceCents: 450 + i * 50,
      priceBasis: "piece",
      referenceWeight: null,
      referenceWeightUnit: null,
      options: [
        { optionId: "tranche", name: "Tranché", extraCents: 0, groupId: null },
      ],

    }),
  );
  let cart: Cart = {
    lines: [],
    currency: "CHF",
    totalCents: 0,
    estimatedDeliveryDate: null,
    paymentMethod: "invoice",
  };
  const writes: string[] = [];
  const snapshot = () => structuredClone(cart);
  const gateway: Commerce = {
    searchCatalog: async () => structuredClone(products),
    getCart: async () => snapshot(),
    getStock: async (productId, optionIds) => ({
      productId,
      optionIds,
      name: products.find((p) => p.productId === productId)!.name,
      status: "counted",
      count: 3,
      basis: "storefront_inventory",
    }),
    quoteItem: async (productId, quantity, optionIds) => {
      const p = products.find((p) => p.productId === productId)!;
      return {
        productId,
        name: p.name,
        quantity,
        optionIds,
        currency: "CHF",
        unitPriceCents: p.unitPriceCents,
        itemsTotalCents: p.unitPriceCents! * quantity,
        priceBasis: "piece",
        deliveredTotalCents: null,
      };
    },
    addItem: async (productId, quantity, optionIds, constraints) => {
      if (constraints?.deliveredTotalBelowCents !== undefined)
        throw new CommerceError(
          "delivered_quote_unavailable",
          "Livraison à vérifier.",
        );
      const p = products.find((p) => p.productId === productId)!;
      const line = cart.lines.find(
        (l) =>
          l.productId === productId &&
          JSON.stringify(l.optionIds) === JSON.stringify(optionIds),
      );
      if (line) line.quantity += quantity;
      else
        cart.lines.push({
          productId,
          name: p.name,
          quantity,
          optionIds,
          unitPriceCents: p.unitPriceCents,
        });
      cart.totalCents = cart.lines.reduce(
        (sum, l) => sum + l.quantity * l.unitPriceCents!,
        0,
      );
      writes.push(
        "add:" + productId + ":" + quantity + ":" + optionIds.join(","),
      );
      return snapshot();
    },
    removeItem: async (productId, optionIds) => {
      cart.lines = cart.lines.filter(
        (l) =>
          l.productId !== productId ||
          JSON.stringify(l.optionIds) !== JSON.stringify(optionIds),
      );
      writes.push("remove:" + productId);
      return snapshot();
    },
    setItemQuantity: async () => {
      throw new CommerceError("line_not_found", "Aucune ligne.");
    },
    clearCart: async () => {
      cart = { ...cart, lines: [], totalCents: 0 };
      writes.push("clear");
      return snapshot();
    },
    listDeliverySlots: async () => [
      { slotId: "matin", date: "2099-11-27", start: "08:00", end: "10:00" },
    ],
    setDeliverySlot: async (slot) => {
      writes.push("slot:" + slot);
      return snapshot();
    },
    checkoutStatus: async () => ({
      status: "storefront_checkout_required",
      cart: snapshot(),
      orderPlaced: false,
      checkoutUrl: null,
    }),
    placeInvoiceOrder: async () => {
      throw new CommerceError(
        "checkout_review_required",
        "Confirme le panier.",
      );
    },
  };
  if (options.checkout) {
    const slot = { slotId: "matin", date: "2099-04-24", start: "08:00", end: "10:00" };
    cart.estimatedDeliveryDate = "24-04-2099 08:00";
    const quoteRef = () => createHash("sha256").update(JSON.stringify(cart)).digest("hex");
    gateway.listDeliverySlots = async (date) => !date || date === slot.date ? [slot] : [];
    gateway.checkoutStatus = async () => cart.lines.length ? {
      status: "invoice_ready", invoiceQuoteRef: quoteRef(), slot, cart: snapshot(), orderPlaced: false, checkoutUrl: null,
    } : { status: "storefront_checkout_required", reason: "empty_or_unpriced_basket", cart: snapshot(), orderPlaced: false, checkoutUrl: null };
    gateway.placeInvoiceOrder = async (ref, ceiling) => {
      if (!cart.lines.length || ref !== quoteRef() || ceiling !== undefined)
        throw new CommerceError("checkout_review_required", "Vérifie le récapitulatif.");
      const totalCents = cart.totalCents!;
      writes.push("order:" + slot.slotId);
      cart = { ...cart, lines: [], totalCents: 0 };
      return { orderId: "ESSAI-17", status: "ordered", paymentMethod: "invoice", currency: "CHF", totalCents,
        estimatedDeliveryDate: cart.estimatedDeliveryDate };
    };
  }
  return { gateway, products, writes, snapshot };
}
export function call(name: string, args: object): Step {
  const id = "call-" + name;
  return {
    text: "",
    replay: [
      {
        type: "function_call",
        name,
        call_id: id,
        arguments: JSON.stringify(args),
      },
    ],
    calls: [{ id, name, args: JSON.stringify(args) }],
  };
}
export const answer = (text: string): Step => ({ text, replay: [], calls: [] });
export const search = () => call("search_catalog", { query: "pain", limit: 5 });
export const add = (id: string | null, position: number | null = null) =>
  call("add_cart_item", {
    ref: { productId: id, shownPosition: position },
    quantity: 2,
    optionIds: ["tranche"],
    unitMinCents: null,
    unitMaxCents: null,
    deliveredTotalBelowCents: null,
  });
export function scripted(
  steps: Step[],
  verdict: Authorization = { authorized: true, clarification: "" },
): Reasoner {
  return {
    async next() {
      const s = steps.shift();
      if (!s) throw new Error("Unexpected model request");
      return s;
    },
    async authorize() {
      return verdict;
    },
  };
}
