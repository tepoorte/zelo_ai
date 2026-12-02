import type { OrderCancellation } from "./order-cancellation.js";
/** Created by the authenticated channel, never read from model arguments. */
export type CommercePrincipal =
  | { kind: "guest" }
  | { kind: "customer"; accessToken: string; channel?: "web" | "whatsapp"; customerId?: string }
  | { kind: "whatsapp"; customerId: string; adminToken: string | (() => Promise<string>) };

export interface SwissdataConfig {
  baseUrl: string;
  apiKey: string;
  shopId: string;
  country: string;
  storefrontBasketUrl?: string;
  guardedInvoice?: boolean;
}

export interface ProductPhoto {
  productId: string;
  name: string;
  imageUrl: string;
  caption: string;
}

// Display metadata is deliberately absent from JSON tool results sent to the model.
export const catalogImage = Symbol("catalog image");

export interface ProductSummary {
  productId: string;
  [catalogImage]?: string;
  name: string;
  description: string;
  shortDescription?: string;
  supplierName?: string;
  unit?: string;
  packageQuantity?: number;
  isPackage?: boolean;
  tags?: string[];
  size: string;
  unitPriceCents: number | null;
  priceBasis: "piece" | "reference_weight";
  referenceWeight: number | null;
  referenceWeightUnit: string | null;
  options: {
    optionId: string;
    name: string;
    extraCents: number | null;
    groupId: string | null;
  }[];
}

export interface CartLine {
  productId: string;
  name: string;
  optionIds: string[];
  optionNames?: string[];
  quantity: number;
  unitPriceCents: number | null;
}

export interface Cart {
  /** Explicit order-level fees or discounts reported by the shop. */
  adjustments?: { label: string; amountCents: number }[];
  lines: CartLine[];
  currency: "CHF";
  /** Current saved basket total. Delivery-inclusive pricing needs a backend quote. */
  totalCents: number | null;
  /** Portion covered by the customer's shop credit. The total already includes these goods. */
  appliedCreditCents?: number;
  /** All of this order will post to the customer's Zélo account, even if its balance becomes negative. */
  fullAccountDebit?: true;
  estimatedDeliveryDate: string | null;
  paymentMethod: string | null;
}

export interface ItemQuote {
  productId: string;
  name: string;
  quantity: number;
  optionIds: string[];
  currency: "CHF";
  unitPriceCents: number | null;
  itemsTotalCents: number | null;
  priceBasis: ProductSummary["priceBasis"];
  deliveredTotalCents: null;
}

export interface PriceConstraints {
  unitMinCents?: number;
  unitMaxCents?: number;
  deliveredTotalBelowCents?: number;
}

export interface DeliverySlot {
  slotId: string;
  date: string;
  start: string;
  end: string;
}

/** Local shop times. Both limits are inclusive of the complete delivery slot. */
export interface DeliveryTimeBounds {
  earliestStart: string | null;
  latestEnd: string | null;
}

export interface DeliveryMethod {
  methodId: string;
  name: string;
  description: string;
  usesSlots: boolean;
  selected: boolean;
  favorite: boolean;
  clearsSelectedSlot: boolean;
}

export interface StockSnapshot {
  productId: string;
  name: string;
  optionIds: string[];
  status: "counted" | "region_required" | "unavailable";
  /** Storefront inventory records, potentially including equivalent products and partial packs. */
  count: number | null;
  basis: "storefront_inventory";
}

export interface CatalogAvailability {
  matchingProducts: number;
  truncated: boolean;
  products: {
    product: ProductSummary;
    stock: StockSnapshot[];
    furtherOptionCombinations: boolean;
  }[];
}

export interface OrderReceipt {
  orderId: string;
  orderNumber?: number;
  estimatedTotal?: boolean;
  status: string;
  paymentMethod: "invoice";
  totalCents: number;
  appliedCreditCents?: number;
  /** The order exists, but Swissdata is still posting its account settlement (possibly zero). */
  pendingCreditCents?: number;
  /** Verified outstanding amount on this order after the WhatsApp account debit is recorded. */
  invoiceDueCents?: number;
  currency: "CHF";
  estimatedDeliveryDate: string | null;
}

export interface CheckoutStatus {
  status: "storefront_checkout_required" | "invoice_ready";
  invoiceQuoteRef?: string;
  /** Same owned basket and commercial terms, independently of the selected slot. */
  checkoutBasketRef?: string;
  slot?: DeliverySlot;
  termsAcceptanceRequired?: boolean;
  estimatedTotal?: boolean;
  reason?: string;
  checkoutUrl: string | null;
  orderPlaced: false;
  cart: Cart;
}

export interface Commerce {
  cancellation?: Pick<OrderCancellation, "lookup" | "confirm">;
  searchCatalog(query: string, limit?: number): Promise<ProductSummary[]>;
  searchCatalogAvailability?(queries: string[], limit: number): Promise<CatalogAvailability>;
  searchMany?(
    queries: string[],
    limitPerQuery: number,
  ): Promise<{ query: string; products: ProductSummary[] }[]>;
  getProduct?(productId: string): Promise<ProductSummary>;
  quoteItems?(
    lines: { productId: string; quantity: number; optionIds: string[] }[],
    options?: { forBasket: boolean },
  ): Promise<ItemQuote[]>;
  getCart(): Promise<Cart>;
  quoteItem(
    productId: string,
    quantity: number,
    optionIds: string[],
    options?: { forBasket: boolean },
  ): Promise<ItemQuote>;
  addItem(
    productId: string,
    quantity: number,
    optionIds: string[],
    constraints?: PriceConstraints,
  ): Promise<Cart>;
  setItemQuantity(
    productId: string,
    quantity: number,
    optionIds: string[],
  ): Promise<Cart>;
  removeItem(productId: string, optionIds: string[]): Promise<Cart>;
  /** With an expected snapshot, reject a changed basket before sending the reset. */
  clearCart(expected?: Cart): Promise<Cart>;
  getStock(productId: string, optionIds: string[]): Promise<StockSnapshot>;
  listDeliveryMethods?(): Promise<DeliveryMethod[]>;
  setDeliveryMethod?(methodId: string): Promise<Cart>;
  listDeliverySlots(date?: string, window?: DeliveryTimeBounds): Promise<DeliverySlot[]>;
  setDeliverySlot(slotId: string): Promise<Cart>;
  checkoutStatus(): Promise<CheckoutStatus>;
  placeInvoiceOrder(
    quoteRef: string,
    deliveredTotalBelowCents?: number,
  ): Promise<OrderReceipt>;
}

export class CommerceError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CommerceError";
  }
}
