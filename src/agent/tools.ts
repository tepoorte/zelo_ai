import { cancellationLabel, cancellationReceipt, type CancellationOrder } from "../commerce/order-cancellation.js";
import { addSelection, replaceSelection } from "./add-selection.js";
import { deliveryAvailability, deliveryDay, deliveryWindowSchema, type DeliveryWindow, type ExactDaySlotRead } from "./delivery-availability.js";
import { z } from "zod";
import type { FunctionTool } from "openai/resources/responses/responses";
import { buildProposals, type Proposal } from "./proposals.js";
import type { HistoryLookup } from "../commerce/order-history.js";
import { catalogImage, type Cart, type CatalogAvailability, type CheckoutStatus, type Commerce, type DeliveryMethod, type DeliverySlot, type ProductPhoto, type ProductSummary } from "../commerce/types.js";
import type { DisplayProduct, OrderSlotOffer, TurnStore } from "./state.js";

export class BadArguments extends Error {}
const id = z.string().min(1).max(200);
const ref = z.strictObject({
  productId: id.nullable(),
  shownPosition: z.int().min(1).max(8).nullable(),
});
const qty = z.int().min(1).max(99);
const options = z.array(id).max(32);
const money = z.int().min(0).max(10_000_000).nullable();

const selectionLines = z.array(z.strictObject({ ref, quantity: qty, optionIds: options })).max(24);
const selectionConstraints = z.strictObject({
  atomic: z.boolean(),
  deliveredCeilingCents: money,
  goodsCeilingCents: money,
});

export type TurnActivity = "thinking" | "planning" | "history" | "catalog" | "stock" | "price" | "proposals" | "basket" | "delivery" | "order" | "past_orders";
export type ActivityListener = (activity: TurnActivity) => void;

export interface ToolContext {
  onActivity?: ActivityListener;
  commerce: Commerce;
  recall(request: {
    query: string | null;
    beforeId: string | null;
    limit: number;
  }): ReturnType<TurnStore["recall"]>;
  readExchange(ref: string): ReturnType<TurnStore["readExchange"]>;
  known: Map<string, string>;
  catalog: Map<string, ProductSummary>;
  catalogAvailability?: Map<string, CatalogAvailability["products"][number]>;
  shown: DisplayProduct[];
  display?: {
    products: DisplayProduct[];
    proposals?: Proposal[];
    photos?: ProductPhoto[];
    message: string;
    continueWithTools: boolean;
  };
  cartDisplay?: { message: string; continueWithTools: boolean };
  deliveryDisplay?: Awaited<ReturnType<typeof deliveryAvailability>> & { window: DeliveryWindow; continueWithTools: boolean };
  exactDaySlotRead?: ExactDaySlotRead;
  slots: Map<string, DeliverySlot>;
  deliveryMethods?: DeliveryMethod[];
  checkout?: CheckoutStatus;
  cancellationCandidates?: Map<number, CancellationOrder>;
  pendingCancellation?: CancellationOrder;
  offeredCancellation?: CancellationOrder;
  offeredCheckoutRef?: string;
  offeredOrderSlots?: OrderSlotOffer;
  authorizeSlotOffer?(effect: object): Promise<void>;
  receipt?: string;
  failedProduct?: { productId: string; quantity: number; optionIds: string[] };
  terminal?: string;
  history?: (date: string | null) => Promise<HistoryLookup>;
  guard(name: string, effect: object): Promise<void>;
}
interface Tool {
  spec: FunctionTool;
  run(args: unknown, ctx: ToolContext): Promise<unknown>;
}
function tool<T extends z.ZodRawShape>(
  name: string,
  activity: TurnActivity | null,
  description: string,
  shape: T,
  run: (args: z.infer<z.ZodObject<T>>, ctx: ToolContext) => Promise<unknown>,
): Tool {
  const schema = z.strictObject(shape);
  const { $schema: _, ...parameters } = z.toJSONSchema(schema);
  return {
    spec: { type: "function", name, description, strict: true, parameters },
    run: (raw, ctx) => {
      const args = schema.safeParse(raw);
      if (!args.success)
        throw new BadArguments("Arguments did not match the tool schema.");
      if (activity) ctx.onActivity?.(activity);
      return run(args.data, ctx);
    },
  };
}
function resolve(r: z.infer<typeof ref>, ctx: ToolContext): string {
  if ((r.productId === null) === (r.shownPosition === null))
    throw new BadArguments("Supply exactly one product reference.");
  const key = r.productId ?? ctx.shown[r.shownPosition! - 1]?.productId;
  if (!key || !ctx.known.has(key))
    throw new BadArguments(
      "Product not in current results, cart or last displayed list. Search or clarify.",
    );
  return key;
}
function rememberCart(cart: Cart, ctx: ToolContext): Cart {
  for (const line of cart.lines) ctx.known.set(line.productId, line.name);
  return cart;
}

function stockObservations(ctx: ToolContext) {
  return ctx.catalogAvailability ??= new Map<string, CatalogAvailability["products"][number]>();
}

function photoFor(ctx: ToolContext, productId: string, caption: string): ProductPhoto[] {
  const product = ctx.catalog.get(productId);
  const imageUrl = product?.[catalogImage];
  return product && imageUrl ? [{ productId, name: product.name, imageUrl, caption }] : [];
}

function availabilityLabel(entry: CatalogAvailability["products"][number]): string {
  const variants = entry.stock.map(({ optionIds, status, count }) => {
    const available = status === "counted" && count !== null
      ? count > 0 ? "en stock" : "sur commande (stock physique à zéro)"
      : "stock à vérifier";
    if (!optionIds.length && entry.stock.length === 1) return available;
    const label = optionIds.length
      ? optionIds.map(id => entry.product.options.find(option => option.optionId === id)?.name).filter(Boolean).join(" + ")
      : entry.product.size || "format de base";
    return label ? label + " : " + available : available;
  });
  if (entry.furtherOptionCombinations) variants.push("autres variantes à vérifier");
  return variants.join(", ");
}

const francs = new Intl.NumberFormat("fr-CH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
function creditBreakdown(cents?: number): string[] {
  return cents ? ["Dont " + francs.format(cents / 100) + " CHF en crédit Zélo."] : [];
}
function basketCredit(cart: Cart): string[] {
  if (cart.fullAccountDebit && cart.totalCents !== null && cart.totalCents > 0)
    return ["Si tu commandes, ce montant sera débité en totalité de ton compte Zélo, même si ton solde devient négatif."];
  return creditBreakdown(cart.appliedCreditCents);
}
function deliveryWindow(slot: DeliverySlot): string {
  return deliveryDay(slot.date) + " de " + slot.start + " à " + slot.end;
}
const quantities = new Intl.NumberFormat("fr-CH");
function cartContents(c: ToolContext, cart: Cart, showUnitPrices: boolean): string[] {
  const lines = cart.lines.map((line) => {
    const product = c.catalog.get(line.productId);
    const options = line.optionIds.map((id, i) =>
      line.optionNames?.[i] ?? product?.options.find((o) => o.optionId === id)?.name ??
      (showUnitPrices ? "option sans libellé" : id));
    const variant = options.length ? " (" + options.join(", ") + ")" : "";
    const price = !showUnitPrices ? "" : line.unitPriceCents === null ? " · prix à confirmer"
      : " · " + francs.format(line.unitPriceCents / 100) + " CHF l’unité";
    const name = line.name || product?.name || (showUnitPrices ? "Article sans libellé" : line.productId);
    return "• " + quantities.format(line.quantity) + " × " + name + variant + price;
  });
  return [...(lines.length ? lines : ["Ton panier est vide."]),
    ...(cart.adjustments ?? []).map(a => a.label + " : " + francs.format(a.amountCents / 100) + " CHF")];
}
export async function basketPresentation(c: ToolContext): Promise<{cart: Cart; message: string}> {
  const cart = rememberCart(await c.commerce.getCart(), c);
  const total = cart.totalCents === null ? "Total du panier à confirmer."
    : "Total du panier : " + francs.format(cart.totalCents / 100) + " CHF.";
  return { cart, message: [...cartContents(c, cart, true), total, ...basketCredit(cart)].join("\n") };
}
function checkoutSummary(c: ToolContext, review: CheckoutStatus): string[] {
  if (!review.cart.lines.length || review.cart.totalCents === null)
    throw new BadArguments("Le contenu et le total de la commande doivent être connus.");
  return [...cartContents(c, review.cart, false),
    (review.estimatedTotal ? "Total estimé selon le poids à la préparation" : "Total du panier") +
      (review.cart.appliedCreditCents ? "" : " sur facture") + " : " + francs.format(review.cart.totalCents / 100) + " CHF.",
    ...basketCredit(review.cart),
    ...(review.termsAcceptanceRequired ? ["En confirmant, tu acceptes les conditions de vente de la boutique."] : []),
  ];
}

/** Only this server-rendered invitation can be accepted with a contextual assent. */
export function offerCheckout(c: ToolContext, intro?: string): string {
  const review = c.checkout;
  if (review?.status !== "invoice_ready" || !review.invoiceQuoteRef)
    throw new BadArguments("Relis le checkout du panier pour présenter la commande.");
  const slot = review.slot;
  const delivery = slot
    ? deliveryWindow(slot)
    : review.cart.estimatedDeliveryDate;
  const message = [
    intro ?? "Voici la commande que je peux transmettre à Zélo.",
    ...checkoutSummary(c, review),
    delivery && "Livraison : " + delivery + ".",
    "Veux-tu que je passe cette commande ?",
  ].filter(Boolean).join("\n");
  c.offeredCheckoutRef = review.invoiceQuoteRef;
  return message;
}

export const conversationTools = [
  tool(
    "recall_conversation",
    "history",
    "Search this customer's complete stored conversation, including closed topics and older proposals. Null query browses by recency. Use the cursor to page. Results describe past turns, never a new authorization or a current price.",
    {
      query: z.string().max(160).nullable(),
      beforeId: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .nullable(),
      limit: z.int().min(1).max(6),
    },
    async (a, c) => c.recall(a),
  ),
  tool(
    "read_exchange",
    "history",
    "Open the exact archived customer message, assistant reply and the selections displayed in that exchange. Use a source ref from recall or a compacted summary, then check current shop facts.",
    {
      ref: z.string().regex(/^[a-f0-9]{64}$/),
    },
    async (a, c) => {
      const previous = c.readExchange(a.ref);
      if (!previous)
        throw new BadArguments("Échange introuvable dans cette conversation.");
      for (const p of [
        ...previous.shown,
        ...previous.proposals.flatMap((p) => p.lines),
      ])
        c.known.set(p.productId, p.name);
      return { historicalOnly: true, exchange: previous };
    },
  ),
];

export const tools = [
  ...conversationTools,
  tool(
    "search_catalog",
    "catalog",
    "Find eligible catalogue products by short keywords for shopping and recommendations. Use search_catalog_availability when the customer asks about physical inventory. Internal results have not yet been shown.",
    { query: z.string().max(150), limit: z.int().min(1).max(8) },
    async (a, c) => {
      const products = await c.commerce.searchCatalog(a.query, a.limit);
      for (const p of products) {
        c.catalog.set(p.productId, p);
        c.known.set(p.productId, p.name);
      }
      return products;
    },
  ),
  tool(
    "search_catalog_availability",
    "stock",
    "Find a product family and check regional physical inventory, variants and shop descriptions in one read. Supply 1–4 alternative short names for the same family, including singular or spelling variants. A zero count is compatible with ordering an eligible product. Counts may include equivalents or partial packs.",
    {
      queries: z.array(z.string().trim().min(1).max(150)).min(1).max(4),
      limit: z.int().min(1).max(8).describe("Use 8 for a broad availability question."),
    },
    async (a, c) => {
      if (!c.commerce.searchCatalogAvailability)
        throw new BadArguments("La recherche groupée est indisponible. Utilise search_catalog puis read_stock pour les références pertinentes.");
      const result = await c.commerce.searchCatalogAvailability(a.queries, a.limit);
      const observations = stockObservations(c);
      const products = result.products.map(entry => {
        const { product, stock, furtherOptionCombinations } = entry;
        c.catalog.set(product.productId, product);
        c.known.set(product.productId, product.name);
        observations.set(product.productId, entry);
        return {
          product,
          stock: stock.map(({ optionIds, status, count }) => ({ optionIds, status, count })),
          furtherOptionCombinations,
        };
      });
      return { ...result, products };
    },
  ),
  tool(
    "search_catalog_many",
    null,
    "Resolve independent shopping-list descriptions in one current catalog read. Preserve the results per requested line; clarify ambiguous targets before any changes.",
    {
      queries: z.array(z.string().min(1).max(150)).min(2).max(24),
      limitPerQuery: z.int().min(1).max(4),
    },
    async (a, c) => {
      if (!c.commerce.searchMany)
        throw new BadArguments("Utilise search_catalog pour ces recherches.");
      c.onActivity?.("catalog");
      const groups = await c.commerce.searchMany(a.queries, a.limitPerQuery);
      for (const group of groups)
        for (const product of group.products) {
          c.catalog.set(product.productId, product);
          c.known.set(product.productId, product.name);
        }
      return groups;
    },
  ),
  tool(
    "read_product",
    null,
    "Read a single known product entry for details or a changed variant. search_catalog_availability already returns descriptions and regional stock for a product family.",
    { ref },
    async (a, c) => {
      const id = resolve(a.ref, c);
      if (!c.commerce.getProduct)
        throw new BadArguments("La fiche de ce produit est indisponible.");
      c.onActivity?.("catalog");
      const product = await c.commerce.getProduct(id);
      c.catalog.set(product.productId, product);
      c.known.set(product.productId, product.name);
      return product;
    },
  ),
  tool(
    "show_products",
    "proposals",
    "Present an ordered list the customer will actually see. Choose IDs from this turn's search. The server renders names, base prices and any regional availability checked by search_catalog_availability. Use the French intro for relevant qualifications. Set continueWithTools when another operation is requested afterwards.",
    {
      productIds: z.array(id).min(1).max(8),
      intro: z.string().max(360),
      continueWithTools: z.boolean(),
    },
    async (a, c) => {
      if (new Set(a.productIds).size !== a.productIds.length)
        throw new BadArguments("Repeated product.");
      const products = a.productIds.map((key) => {
        const p = c.catalog.get(key);
        if (!p) throw new BadArguments("Search before presenting a product.");
        const { productId, name, size, priceBasis, unitPriceCents } = p;
        return { productId, name, size, priceBasis, unitPriceCents };
      });
      const formatted = products.map((p, i) => {
        const availability = c.catalogAvailability?.get(p.productId);
        const price =
          p.unitPriceCents === null
            ? "prix à vérifier"
            : (p.unitPriceCents / 100).toFixed(2) + " CHF";
        return (
          i +
          1 +
          ". " +
          p.name +
          (p.size ? " · " + p.size : "") +
          " · " +
          (p.priceBasis === "piece" ? price : "prix selon le poids") +
          (availability ? " · " + availabilityLabel(availability) : "")
        );
      });
      c.display = {
        products,
        photos: products.flatMap((p, i) => photoFor(c, p.productId,
          `${i + 1}. ${p.name}${p.size ? " · " + p.size : ""}`)),
        continueWithTools: a.continueWithTools,
        message: [a.intro, ...formatted].filter(Boolean).join("\n"),
      };
      return { displayed: true };
    },
  ),
  tool(
    "show_proposals",
    "proposals",
    "Present 1–4 ordered shopping proposals with exact quantities/options. Prices, comparison and goods cap computed from products found this turn. Delivery is excluded. Set continueWithTools when another requested operation follows. For strict dietary requirements, verify labels before proposing; do not imply a guarantee without evidence.",
    {
      proposals: z
        .array(
          z.strictObject({
            lines: z
              .array(
                z.strictObject({
                  productId: id,
                  quantity: qty,
                  optionIds: options,
                }),
              )
              .min(1)
              .max(12),
          }),
        )
        .min(1)
        .max(4),
      continueWithTools: z.boolean(),
      maxGoodsCents: money,
      requestedConstraints: z.array(z.string().max(160)).max(8),
    },
    async (a, c) => {
      const display = buildProposals(
        c.catalog,
        a.proposals,
        a.maxGoodsCents,
        a.requestedConstraints,
      );
      c.display = {
        products: [],
        ...display,
        photos: display.proposals.flatMap((proposal, i) => proposal.lines.flatMap((line, j) => {
          const variant = line.optionNames.length ? " (" + line.optionNames.join(", ") + ")" : "";
          return photoFor(c, line.productId,
            `Proposition ${i + 1} · Article ${j + 1} · ${line.quantity} × ${line.name}${variant}`.slice(0, 1000));
        })),
        continueWithTools: a.continueWithTools,
      };
      return { displayed: true };
    },
  ),
  tool(
    "read_cart",
    "basket",
    "Read the current cart for internal checks. To present a cart the customer asks to see, call show_cart at that point in the sequence. A saved cart total is not necessarily a delivery-inclusive quote.",
    {},
    async (_, c) => rememberCart(await c.commerce.getCart(), c),
  ),
  tool(
    "show_cart",
    "basket",
    "Read and display the authenticated customer's current basket at this exact step. The server presents and retains all its lines, quantities, prices, adjustments and saved total. Call separately at each requested view. Set continueWithTools to true when more shopping steps are requested after this view.",
    { continueWithTools: z.boolean() },
    async (a, c) => {
      const { cart, message } = await basketPresentation(c);
      c.cartDisplay = { message, continueWithTools: a.continueWithTools };
      return cart;
    },
  ),
  tool(
    "read_stock",
    "stock",
    "Read on-hand regional inventory for one known product and option combination. A zero or unknown count does not prevent adding an eligible product. Use search_catalog_availability for several products. Counts can include equivalents and partial packs.",
    { ref, optionIds: options },
    async (a, c) => {
      const key = resolve(a.ref, c);
      const snapshot = await c.commerce.getStock(key, a.optionIds);
      const product = c.catalog.get(key);
      if (product) {
        const observations = stockObservations(c);
        const previous = observations.get(key);
        const stock = (previous?.stock ?? []).filter(row =>
          row.optionIds.length !== snapshot.optionIds.length || row.optionIds.some(id => !snapshot.optionIds.includes(id)));
        stock.push(snapshot);
        observations.set(key, {
          product, stock,
          furtherOptionCombinations: previous?.furtherOptionCombinations ?? product.options.length > 0,
        });
      }
      return snapshot;
    },
  ),
  tool(
    "quote_item",
    "price",
    "Get the current Swissdata price for the specified quantity and options. Use it to compare an accepted offer's displayed price before adding. A null delivered total is unknown. This read does not lock the price.",
    { ref, quantity: qty, optionIds: options },
    async (a, c) =>
      c.commerce.quoteItem(resolve(a.ref, c), a.quantity, a.optionIds),
  ),
  tool(
    "add_cart_item",
    "basket",
    "Add the agreed quantity of one identified item when the customer requests it or accepts a specific offer to add it. Returns the verified updated cart, including existing lines. Eligible products can be ordered even with zero on-hand stock. Use null price bounds for an ordinary displayed price. Encode actual customer price conditions in cents. Delivered ceiling is exclusive: under CHF 60 = 6000; at most CHF 60 = 6001. Unverifiable conditions block the write.",
    {
      ref,
      quantity: qty,
      optionIds: options,
      unitMinCents: money,
      unitMaxCents: money,
      deliveredTotalBelowCents: money,
    },
    async (a, c) => {
      const productId = resolve(a.ref, c);
      if (
        a.unitMinCents !== null &&
        a.unitMaxCents !== null &&
        a.unitMinCents > a.unitMaxCents
      )
        throw new BadArguments("Invalid unit price interval.");
      const constraints = {
        unitMinCents: a.unitMinCents ?? undefined,
        unitMaxCents: a.unitMaxCents ?? undefined,
        deliveredTotalBelowCents: a.deliveredTotalBelowCents ?? undefined,
      };
      await c.guard("add_cart_item", {
        ...a,
        productId,
        name: c.known.get(productId),
      });
      const cart = rememberCart(
        await c.commerce.addItem(
          productId,
          a.quantity,
          a.optionIds,
          constraints,
        ),
        c,
      );
      c.receipt = "Ajout confirmé au panier pour " + a.quantity + " × " + c.known.get(productId) + ".";
      return cart;
    },
  ),
  tool(
    "add_cart_selection",
    "basket",
    "Add several explicitly authorized independent lines using one verification of the selection. Every line and option is checked before any write. Disclose any confirmed prefix if Swissdata fails partway. Set the constraints to the actual customer's conditions; atomic and capped writes require a stronger backend guarantee.",
    { lines: selectionLines.min(2), constraints: selectionConstraints },
    async (a, c) => {
      const result = await addSelection(
        c,
        a.lines.map((line) => ({
          productId: resolve(line.ref, c),
          quantity: line.quantity,
          optionIds: line.optionIds,
        })),
        a.constraints,
      );
      rememberCart(result.cart, c);
      return result;
    },
  ),
  tool(
    "replace_cart_selection",
    "basket",
    "Replace the entire current basket with the chosen catalog lines in one operation. Use for an explicit reset-and-refill request, including delegated choices, when no step is requested between clearing and refilling. Verifies catalog eligibility, options and prices before clearing and adding. Never promises an atomic replacement or a binding price ceiling. If a line fails preflight, the basket stays intact; choose a different line only within the customer's delegation.",
    {
      lines: selectionLines.min(1),
      constraints: selectionConstraints,
      excludeCurrentProducts: z.boolean().describe("True when the customer wants products different from those already in the basket. Distinct lines in the new selection alone do not require excluding previous products."),
    },
    async (a, c) => replaceSelection(c, a.lines.map(line => ({
      productId: resolve(line.ref, c), quantity: line.quantity, optionIds: line.optionIds,
    })), a.constraints, a.excludeCurrentProducts),
  ),
  tool(
    "set_cart_quantity",
    "basket",
    "Set the absolute quantity of an existing exact cart line including its options. Read the cart first. Only unconditional quantities are supported.",
    { ref, quantity: qty, optionIds: options },
    async (a, c) => {
      const productId = resolve(a.ref, c);
      await c.guard("set_cart_quantity", {
        ...a,
        productId,
        name: c.known.get(productId),
      });
      const cart = rememberCart(
        await c.commerce.setItemQuantity(productId, a.quantity, a.optionIds),
        c,
      );
      c.receipt =
        "Quantité confirmée pour " +
        c.known.get(productId) +
        " : " +
        a.quantity +
        ".";
      return cart;
    },
  ),
  tool(
    "remove_cart_item",
    "basket",
    "Remove the exact existing line and options. Read the cart first. Other lines stay in the cart.",
    { ref, optionIds: options },
    async (a, c) => {
      const productId = resolve(a.ref, c);
      await c.guard("remove_cart_item", {
        ...a,
        productId,
        name: c.known.get(productId),
      });
      const cart = rememberCart(
        await c.commerce.removeItem(productId, a.optionIds),
        c,
      );
      c.receipt = "Ligne retirée : " + c.known.get(productId) + ".";
      return cart;
    },
  ),
  tool(
    "clear_cart",
    "basket",
    "Empty the entire cart on explicit request. If the customer requests a view or an action on the empty cart before refilling it, use this tool first, then perform the intervening step. For a single complete replacement use replace_cart_selection.",
    {},
    async (_, c) => {
      await c.guard("clear_cart", { entireCart: true });
      const cart = rememberCart(await c.commerce.clearCart(), c);
      c.receipt = "Le panier est vide.";
      return cart;
    },
  ),
  tool(
    "find_orders_for_cancellation", "past_orders",
    "Read only this customer's placed orders, latest first. Narrow by exact public order number and/or local delivery date. If several could match, ask which order. A canceled order is already complete. A request to empty a basket or stop the current task differs from a request to cancel an order.",
    { orderNumber: z.int().positive().nullable(), deliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable() },
    async (a, c) => {
      if (!c.commerce.cancellation) throw new BadArguments("Connecte le compte client pour consulter ses commandes.");
      const result = await c.commerce.cancellation.lookup(a);
      c.cancellationCandidates = new Map(result.orders.map(o => [o.orderNumber, o]));
      return {orders: result.orders.map(({orderNumber, deliveryAt, placedAt, totalCents, status}) =>
        ({orderNumber, deliveryAt, placedAt, totalCents, status})), truncated: result.truncated};
    },
  ),
  tool(
    "offer_order_cancellation", "order",
    "Ask the customer to confirm canceling one exact order returned by find_orders_for_cancellation in this turn. Only issue an offer when the request identifies the target. The order remains placed until a separate confirming turn.",
    { orderNumber: z.int().positive() },
    async (a, c) => {
      const order = c.cancellationCandidates?.get(a.orderNumber);
      if (!order) throw new BadArguments("Recherche d’abord la commande de cette personne.");
      if (order.status === "canceled") {
        c.terminal = "Ta commande n° " + order.orderNumber + " est déjà annulée.";
      } else {
        c.offeredCancellation = order;
        c.terminal = "Souhaites-tu annuler " + cancellationLabel(order) + " ?";
      }
      return {offered: !!c.offeredCancellation};
    },
  ),
  tool(
    "confirm_order_cancellation", "order",
    "Cancel only the exact order offered for cancellation in the immediately preceding reply, after explicit contextual acceptance in the new message. No target can be supplied or changed here.",
    {},
    async (_, c) => {
      const order = c.pendingCancellation;
      if (!order || !c.commerce.cancellation) throw new BadArguments("Présente d’abord la commande précise à annuler et attends la confirmation.");
      await c.guard("confirm_order_cancellation", {orderNumber: order.orderNumber, deliveryAt: order.deliveryAt,
        totalCents: order.totalCents, orderId: order.orderId});
      const result = await c.commerce.cancellation.confirm(order);
      c.terminal = cancellationReceipt(result);
      return {status: result.status, orderNumber: result.orderNumber};
    },
  ),
  tool(
    "lookup_orders",
    "past_orders",
    "Look up the customer's own purchased items and options, by exact local DELIVERY date or last placed order. Clarify order date versus delivery date when necessary. Recheck current catalog eligibility, prices and options before reordering.",
    {
      deliveryDate: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .nullable(),
    },
    async (a, c) => {
      if (!c.history)
        throw new BadArguments("Order history unavailable on this channel.");
      try {
        const result = await c.history(a.deliveryDate);
        return result;
      } catch {
        throw new BadArguments(
          "L’historique de ce compte est indisponible. Vérifie la date et la connexion au compte.",
        );
      }
    },
  ),
  tool(
    "list_delivery_methods",
    "delivery",
    "List the official delivery and collection methods eligible for the basket's region and postal code. Selected/favorite reflect the actual basket and account. Use when the method is unresolved, or the customer explicitly asks to change it.",
    {},
    async (_, c) => {
      if (!c.commerce.listDeliveryMethods) throw new BadArguments("Les modes de livraison sont indisponibles.");
      c.deliveryMethods = await c.commerce.listDeliveryMethods();
      return c.deliveryMethods;
    },
  ),
  tool(
    "set_delivery_method",
    "delivery",
    "Select the exact currently listed method requested by the customer. If multiple match, ask which one. Changing method clears the preceding delivery window and can change fees. Then list slots as needed and obtain a new checkout review.",
    { methodId: id },
    async (a, c) => {
      const method = c.deliveryMethods?.find((option) => option.methodId === a.methodId);
      if (!method || !c.commerce.setDeliveryMethod) throw new BadArguments("Consulte les modes disponibles pour ce panier.");
      await c.guard("set_delivery_method", { ...method, previous: c.deliveryMethods?.find((option) => option.selected)?.name ?? null });
      const cart = rememberCart(await c.commerce.setDeliveryMethod(a.methodId), c);
      c.checkout = undefined;
      c.slots.clear();
      c.receipt = "Mode choisi pour ce panier : " + method.name + ".";
      return cart;
    },
  ),
  tool(
    "list_delivery_slots",
    "delivery",
    "Read available delivery slots for internal planning. To show the customer available delivery times, use show_delivery_slots. Times use the shop's local time zone. Supply exact date or null for upcoming.",
    {
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .nullable(),
    },
    async (a, c) => {
      c.exactDaySlotRead = undefined;
      const slots = await c.commerce.listDeliverySlots(a.date ?? undefined);
      if (a.date) c.exactDaySlotRead = { date: a.date, slots };
      for (const s of slots) c.slots.set(s.slotId, s);
      return slots;
    },
  ),
  tool(
    "show_delivery_slots",
    "delivery",
    "Fetch and show live delivery windows as information. Use the requested shop-local date or null for upcoming days. Set inclusive earliestStart and latestEnd in HH:mm to match the customer's time preference, or null when unspecified. This does not reserve a slot or place an order. Set continueWithTools to true for further requested steps, including a final basket display.",
    { ...deliveryWindowSchema.shape, continueWithTools: z.boolean() },
    async ({ continueWithTools, ...window }, c) => {
      if (!deliveryWindowSchema.safeParse(window).success)
        throw new BadArguments("Supply a valid shop date and a start before the end of the delivery window.");
      const result = await deliveryAvailability(c, window);
      c.deliveryDisplay = { ...result, window, continueWithTools };
      return { status: result.status, slots: result.slots };
    },
  ),
  tool(
    "set_delivery_slot",
    "delivery",
    "Set only a delivery slot checked in this turn. If several slots fit, clarify or apply the customer's explicit preference.",
    { slotId: id },
    async (a, c) => {
      const slot = c.slots.get(a.slotId);
      if (!slot)
        throw new BadArguments(
          "List this customer's eligible delivery slots first.",
        );
      await c.guard("set_delivery_slot", slot);
      const cart = rememberCart(await c.commerce.setDeliverySlot(a.slotId), c);
      c.receipt = "Créneau enregistré : " + cart.estimatedDeliveryDate + ".";
      return cart;
    },
  ),
  tool(
    "checkout_status",
    "order",
    "Inspect the customer's current order including delivery, total and payment method. For a requested day list its available slots. Use show_checkout for normal final confirmation. If the current message explicitly orders immediate submission and waives further confirmation, use place_invoice_order on the verified matching basket and delivery.",
    {},
    async (_, c) => {
      const review = await c.commerce.checkoutStatus();
      c.checkout = review;
      if (review.status === "storefront_checkout_required" &&
          review.reason !== "delivery_slot_required" && review.reason !== "delivery_method_required") {
        const next = review.checkoutUrl
          ? "Tu peux poursuivre dans la boutique : " + review.checkoutUrl
          : "Ouvre le panier de ta boutique Zélo pour poursuivre.";
        const explanations: Record<string, string> = {
          shop_payment_required: "Ton mode de paiement doit être validé dans la boutique.",
          invoice_unavailable: "La boutique ne propose pas le règlement sur facture pour ce panier.",
          address_required: "Complète ton adresse de livraison ou de facturation dans ton compte Zélo.",
          customer_link_required: "La connexion sécurisée à ton compte client Zélo est nécessaire pour transmettre ce panier.",
          delivery_setup_required: "La région ou les paramètres de livraison du panier restent à compléter dans la boutique.",
          product_unavailable: "Un article ou une variante du panier est devenu indisponible.",
          manual_lines_require_review: "Ce panier contient des lignes manuelles à vérifier dans la boutique.",
          basket_line_review_required: "Vérifie dans la boutique le détail, la quantité ou le prix des articles du panier.",
          empty_or_unpriced_basket: "Le total de ce panier reste à vérifier dans la boutique.",
        };
        const reason = review.cart.lines.length
          ? explanations[review.reason ?? ""] ?? "Ta commande reste à confirmer."
          : "Ton panier est vide.";
        c.terminal = reason + " " + next;
      }
      return review;
    },
  ),
  tool(
    "show_checkout_slots",
    "delivery",
    "When the customer has asked you to place this order and only their delivery window is unresolved, display a numbered list of live compatible slots. A selection prepares the final review for confirmation. Keep any day or time already specified. First read checkout_status and list_delivery_slots. For informational delivery inquiries use show_delivery_slots.",
    { slotIds: z.array(id).min(1).max(12) },
    async (a, c) => {
      const review = c.checkout;
      if (!review?.checkoutBasketRef || !c.authorizeSlotOffer ||
          (review.status !== "invoice_ready" && review.reason !== "delivery_slot_required"))
        throw new BadArguments("Relis la préparation du panier avant de proposer les créneaux de sa commande.");
      if (new Set(a.slotIds).size !== a.slotIds.length)
        throw new BadArguments("Présente chaque créneau une seule fois.");
      const slots = a.slotIds.map((id) => {
        const slot = c.slots.get(id);
        if (!slot) throw new BadArguments("Consulte d’abord les créneaux disponibles pour ce panier.");
        return slot;
      });
      const summary = checkoutSummary(c, review);
      await c.authorizeSlotOffer({ cart: review.cart, slots, paymentMethod: "invoice",
        termsAcceptanceRequired: review.termsAcceptanceRequired === true,
        estimatedTotal: review.estimatedTotal === true });
      c.offeredOrderSlots = { basketRef: review.checkoutBasketRef, slots };
      c.terminal = [
        "Voici le panier à commander.", ...summary,
        ...slots.flatMap((s, i) => [
          ...(s.date !== slots[i - 1]?.date ? ["", deliveryDay(s.date)] : []),
          (i + 1) + ". " + s.start + " à " + s.end,
        ]),
        "Quel créneau te convient pour cette commande ?",
      ].join("\n");
      return { offered: true };
    },
  ),
  tool(
    "show_checkout",
    "order",
    "Present the exact current basket, invoice total and delivery slot as an order the customer can accept in the next message. Read checkout_status first. This ends the turn without placing an order. Use this when offering to order or when the terms of a previous offer have changed.",
    {},
    async (_, c) => {
      c.terminal = offerCheckout(c);
      return { offered: true };
    },
  ),
  tool(
    "place_invoice_order",
    "order",
    "Submit the freshly verified invoice basket after acceptance of its last displayed review, or when the current message explicitly orders it now and waives further confirmation. For immediate submission verify the exact requested lines, delivery choice, total, invoice method and required consents. A request only to prepare a basket or delivery never submits. Monetary ceilings block submission.",
    {
      quoteRef: id,
      deliveredTotalBelowCents: money,
    },
    async (a, c) => {
      const review = c.checkout;
      if (review?.status !== "invoice_ready" || review.invoiceQuoteRef !== a.quoteRef)
        throw new BadArguments("Get a fresh invoice quote for this basket.");
      await c.guard("place_invoice_order", {
        ...a,
        cart: review.cart,
        slot: review.slot ?? null,
        paymentMethod: "invoice",
        termsAcceptanceRequired: review.termsAcceptanceRequired === true,
        estimatedTotal: review.estimatedTotal === true,
      });
      const receipt = await c.commerce.placeInvoiceOrder(
        a.quoteRef,
        a.deliveredTotalBelowCents ?? undefined,
      );
      const delivery = review.slot ? deliveryWindow(review.slot) : receipt.estimatedDeliveryDate;
      const reference = receipt.orderNumber ? "n° " + receipt.orderNumber : "(réf. " + receipt.orderId + ")";
      const pendingCredit = receipt.pendingCreditCents !== undefined;
      c.terminal = [
        "✅ Ta commande " + reference + " a bien été envoyée à Zélo. Merci !",
        delivery && (pendingCredit ? "Créneau demandé : " : "Livraison ") + delivery + ".",
        (receipt.estimatedTotal ? "Total estimé" : "Total") + (receipt.appliedCreditCents || pendingCredit ? "" : " sur facture") + " : " +
          francs.format(receipt.totalCents / 100) + " CHF" +
          (receipt.estimatedTotal ? ", selon le poids à la préparation." : "."),
        ...(receipt.invoiceDueCents === undefined ? creditBreakdown(receipt.appliedCreditCents) : [
          "Débit enregistré sur ton compte Zélo : " + francs.format((receipt.appliedCreditCents ?? 0) / 100) + " CHF.",
          "Reste à payer sur facture : " + francs.format(receipt.invoiceDueCents / 100) + " CHF.",
        ]),
        pendingCredit && (receipt.pendingCreditCents
          ? "La boutique finalise l’enregistrement de " + francs.format(receipt.pendingCreditCents / 100) + " CHF en crédit Zélo."
          : "La boutique finalise la mise à jour de ton compte Zélo.") + " Tu n’as rien à refaire.",
      ].filter(Boolean).join("\n");
      return receipt;
    },
  ),
];
export const toolMap = new Map(tools.map((t) => [t.spec.name, t]));
