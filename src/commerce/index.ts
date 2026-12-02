import { OrderCancellation } from "./order-cancellation.js";
import { z } from "zod";
import { createHash } from "node:crypto";
import { catalogPhotoPath, photoProductId, readCatalogPhotoBytes } from "./product-photo.js";
import { customerAuthHeaders, isWhatsAppShopToken } from "./customer-auth.js";
import { checkoutBasketFingerprint, completeAddress, hash, orderLines, shopDate, sourceMetadataPatch } from "./checkout.js";
import type { CatalogAvailability, ProductSummary, StockSnapshot } from "./types.js";
import { deliveryMethodChoices, fitsDeliveryWindow, normalizeDeliveryTimestamp, resolveDeliveryType, slotsForBasket, swissdataSlotDateRange, swissTimestamp } from "./delivery.js";
import {
  availabilityDetail,
  cents,
  checkedOptions,
  eligible,
  id,
  ids,
  productDetail,
  quote,
  rankCatalog,
  row,
  rows,
  search,
  summarizeProduct,
  text,
  type Row,
} from "./catalog.js";
import {
  CommerceError,
  type Cart,
  type CartLine,
  type CheckoutStatus,
  type Commerce,
  type CommercePrincipal,
  type DeliveryMethod,
  type DeliverySlot,
  type DeliveryTimeBounds,
  type OrderReceipt,
  type ItemQuote,
  type PriceConstraints,
  type SwissdataConfig,
} from "./types.js";
export * from "./types.js";

// Deco's id filter constructs Mongo ObjectIds and accepts a comma-separated list.
const mongoId = /^[0-9a-f]{24}$/i;
const catalogPageSize = 120;

function cartView(basket: Row | null, fullAccountDebit: boolean): Cart {
  if (
    basket &&
    (basket.currency !== "CHF" || !Array.isArray(basket.products))
  ) {
    throw new CommerceError(
      "invalid_cart",
      "Swissdata returned an unreadable basket.",
    );
  }
  const lines: CartLine[] = rows(basket?.products ?? []).map((line) => {
    const product =
      line.product && typeof line.product === "object" ? row(line.product) : {};
    if (
      !id(line.productId) ||
      typeof line.quantity !== "number" ||
      !Number.isFinite(line.quantity)
    ) {
      throw new CommerceError(
        "invalid_cart",
        "Swissdata returned an unreadable basket line.",
      );
    }
    const optionIds = ids(line.optionsIds).sort();
    const available = Array.isArray(product.availableOptions) ? product.availableOptions : [];
    const optionNames = optionIds.map(optionId => text(available.find(o => id(o) === optionId)?.name));
    return {
      productId: id(line.productId),
      name: text(product.name || line.productName || line.name),
      optionIds,
      ...(optionNames.length && optionNames.every(Boolean) ? { optionNames } : {}),
      quantity: line.quantity,
      unitPriceCents: cents(line.productAndOptionsPaidPriceTTC),
    };
  });
  const adjustments: NonNullable<Cart["adjustments"]> = [];
  for (const fee of Array.isArray(basket?.fees) ? basket.fees : []) {
    const amount = basket?.ignoreTaxes ? fee?.paidPrice : fee?.paidPriceTTC;
    if (typeof amount !== "number" || !Number.isFinite(amount) || !amount) continue;
    const value = cents(Math.abs(amount));
    if (value) adjustments.push({ label: text(fee.name) || "Frais", amountCents: Math.sign(amount) * value });
  }
  const discount = cents(basket?.couponAmount);
  if (basket?.coupon && discount) adjustments.push({ label: "Remise", amountCents: -discount });
  const totalCents = basket ? cents(basket.totalPriceTTC) : 0;
  const appliedCreditCents = fullAccountDebit ? totalCents : cents(basket?.digitalCreditUsed);
  return {
    lines,
    ...(adjustments.length ? { adjustments } : {}),
    ...(appliedCreditCents ? { appliedCreditCents } : {}),
    ...(fullAccountDebit ? { fullAccountDebit: true } : {}),
    currency: "CHF",
    totalCents,
    estimatedDeliveryDate: normalizeDeliveryTimestamp(basket?.estimatedDeliveryDate) ??
      (text(basket?.estimatedDeliveryDate, 40) || null),
    paymentMethod: text(basket?.paymentMethod, 40) || null,
  };
}

function matchingLine(
  cart: Cart,
  productId: string,
  options: string[],
): CartLine | undefined {
  const matches = cart.lines.filter(
    (line) =>
      line.productId === productId &&
      line.optionIds.length === options.length &&
      line.optionIds.every((key, i) => key === options[i]),
  );
  if (matches.length > 1)
    throw new CommerceError(
      "ambiguous_line",
      "Several basket lines have the same product and options. Review them in the shop.",
    );
  return matches[0];
}

function sameOtherLines(before: Cart, after: Cart, productId: string, options: string[]): boolean {
  const target = JSON.stringify([productId, options]);
  const quantities = (cart: Cart) => cart.lines
    .filter(line => JSON.stringify([line.productId, line.optionIds]) !== target)
    .map(line => JSON.stringify([line.productId, line.optionIds, line.quantity]))
    .sort();
  return JSON.stringify(quantities(before)) === JSON.stringify(quantities(after));
}

function confirmedLine(
  cart: Cart,
  productId: string,
  options: string[],
): CartLine | undefined {
  try {
    return matchingLine(cart, productId, options);
  } catch {
    throw new CommerceError(
      "effect_unknown",
      "The returned basket contains ambiguous lines. Read the basket before retrying.",
    );
  }
}

function checkPrice(q: ItemQuote, constraints: PriceConstraints): void {
  const { unitMinCents, unitMaxCents, deliveredTotalBelowCents } = constraints;
  if (
    Object.keys(constraints).some(
      (k) =>
        !["unitMinCents", "unitMaxCents", "deliveredTotalBelowCents"].includes(
          k,
        ),
    ) ||
    Object.values(constraints).some(
      (n) => n !== undefined && (!Number.isSafeInteger(n) || n < 0),
    ) ||
    (unitMinCents !== undefined &&
      unitMaxCents !== undefined &&
      unitMinCents > unitMaxCents)
  ) {
    throw new CommerceError(
      "invalid_constraints",
      "Supply valid CHF cent amounts.",
    );
  }
  if (deliveredTotalBelowCents !== undefined) {
    throw new CommerceError(
      "delivered_quote_unavailable",
      "Swissdata cannot preview this change with delivery fees. The basket was not changed.",
    );
  }
  if (unitMinCents === undefined && unitMaxCents === undefined) return;
  if (q.priceBasis === "reference_weight" || q.unitPriceCents === null) {
    throw new CommerceError(
      "price_unavailable",
      "The final unit price cannot be verified. The basket was not changed.",
    );
  }
  if (
    (unitMinCents !== undefined && q.unitPriceCents < unitMinCents) ||
    (unitMaxCents !== undefined && q.unitPriceCents > unitMaxCents)
  ) {
    throw new CommerceError(
      "price_outside_bounds",
      "The current product price is outside the requested range. The basket was not changed.",
    );
  }
  // The existing add endpoint can reprice while committing. A post-write comparison
  // would discover an over-budget addition only after changing the customer's cart.
  throw new CommerceError(
    "binding_price_unavailable",
    "The catalog price is within the requested range, but Swissdata cannot bind that price to a cart update. Offer the quote or storefront instead.",
  );
}

const invoiceReviewSchema = z.strictObject({
  expectedUpdatedAt: z.string().datetime({ offset: true }),
  expectedStateHash: z.string().regex(/^[a-f0-9]{64}$/),
  expectedTotalCents: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER),
  expectedCurrency: z.literal("CHF"),
  expectedPaymentMethod: z.literal("invoice"),
});
export class SwissdataCommerce implements Commerce {
  readonly cancellation?: OrderCancellation;
  private verifiedInvoice?: {
    basketId: string;
    ref: string;
    guard?: z.infer<typeof invoiceReviewSchema>;
    native?: { patch: Row; fingerprint: string };
  };
  private readonly base: URL;
  private readonly checkoutUrl: string | null;
  private readonly front: string;

  constructor(
    private readonly config: SwissdataConfig,
    private readonly principal: CommercePrincipal,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    if (!config.apiKey || !id(config.shopId) || config.country !== "CHE") {
      throw new CommerceError(
        "configuration",
        "A Swissdata API key, shop and CHE country are required.",
      );
    }
    if (
      (principal.kind === "customer" && !principal.accessToken.trim()) ||
      (principal.kind === "whatsapp" &&
        (!id(principal.customerId) ||
          (typeof principal.adminToken !== "function" && !principal.adminToken.trim())))
    ) {
      throw new CommerceError(
        "authentication_required",
        "Swissdata authentication is required.",
      );
    }
    this.base = new URL(config.baseUrl.replace(/\/?$/, "/"));
    if (
      !["http:", "https:"].includes(this.base.protocol) ||
      this.base.username ||
      this.base.password ||
      this.base.search ||
      this.base.hash
    ) {
      throw new CommerceError(
        "configuration",
        "Invalid Swissdata API base URL.",
      );
    }
    this.checkoutUrl = null;
    if (config.storefrontBasketUrl) {
      const url = new URL(config.storefrontBasketUrl);
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        !url.pathname.replace(/\/$/, "").endsWith("/checkout")
      ) {
        throw new CommerceError(
          "configuration",
          "Configure the HTTPS store checkout route without credentials or parameters.",
        );
      }
      this.checkoutUrl = url.href;
    }
    this.front = "shop/" + config.shopId;
    if (principal.kind === "customer") this.cancellation = new OrderCancellation(this.base, this.front, config.apiKey, principal, this.fetcher);
  }

  private get scopedCheckout(): boolean {
    return this.principal.kind === "customer" && isWhatsAppShopToken(this.principal.accessToken);
  }

  private cartView(basket: Row | null): Cart {
    return cartView(basket, this.scopedCheckout && !this.config.guardedInvoice && basket?.paymentMethod === "invoice");
  }

  /** Request paths and credentials originate here, never from the model. */
  private async request(
    path: string,
    params: Record<string, string> = {},
    method: "GET" | "PUT" = "GET",
    body?: Record<string, unknown>,
    mayInitialize = false,
    ownedAdminBasketId?: string,
  ): Promise<unknown> {
    const url = new URL(path, this.base);
    url.search = new URLSearchParams({
      ...params,
      apiKey: this.config.apiKey,
    }).toString();
    const headers: Record<string, string> = { accept: "application/json" };
    if (path.startsWith("shop/admin/")) {
      const ownedPath = "shop/admin/" + this.config.shopId + "/order/" + ownedAdminBasketId;
      if (this.principal.kind !== "whatsapp" ||
        (method !== "GET" && (!id(ownedAdminBasketId) ||
          (path !== ownedPath && path !== ownedPath + "/validate"))))
        throw new CommerceError(
          "authentication_required",
          "Customer account link required.",
        );
      const credential = this.principal.adminToken;
      let token: string;
      try {
        token = typeof credential === "function" ? await credential() : credential;
      } catch {
        throw new CommerceError("swissdata_unavailable", "Swissdata account access is temporarily unavailable.");
      }
      if (!token.trim())
        throw new CommerceError("authentication_required", "Swissdata authentication is required.");
      headers.authorization = "Bearer " + token;
    } else if (this.principal.kind === "customer") {
      Object.assign(headers, customerAuthHeaders(this.principal));
    }
    if (body !== undefined) headers["content-type"] = "application/json";
    const effect = method !== "GET" || mayInitialize;
    try {
      const res = await this.fetcher(url, {
        method,
        cache: "no-store",
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) {
        if (res.status === 409 && body?.expectedCreditCents !== undefined && path.endsWith("/place-order")) {
          const conflict = await res.json().catch(() => null);
          if (conflict?.code === "checkout_quote_changed")
            throw new CommerceError("checkout_review_required", "The total or applied credit changed before submission. Review the updated basket.");
        }
        if (res.status === 401 || res.status === 403)
          throw new CommerceError(
            "authentication_required",
            "Access denied. Please reconnect the shop account.",
          );
        if (effect)
          throw new CommerceError(
            "effect_unknown",
            "Swissdata could not confirm the change. Check the basket before retrying.",
          );
        throw new CommerceError(
          "swissdata_rejected",
          "Swissdata rejected the request (HTTP " + res.status + ").",
        );
      }
      return await res.json();
    } catch (error) {
      if (error instanceof CommerceError) throw error;
      throw new CommerceError(
        effect ? "effect_unknown" : "swissdata_unavailable",
        effect
          ? "The basket change could not be confirmed. Check the basket before retrying."
          : "Swissdata is temporarily unavailable.",
      );
    }
  }

  private async catalog(productIds: string[] = [], includeSupplier = false): Promise<Row[]> {
    const params: Record<string, string> = {
      country: this.config.country,
      locale: "fr",
      autoFetch: includeSupplier ? "availableOptions,defaultSupplier" : "availableOptions",
      type: "sell",
    };
    const unique = [...new Set(productIds)];
    if (unique.length && unique.every((key) => mongoId.test(key))) {
      // At most one active document per _id. Keep options and country pricing on the list route.
      params.id = unique.join(",");
      params.limit = String(unique.length);
      return rows(await this.request(this.front + "/product", params));
    }
    // Free-text ranking uses names, tags and descriptions, including accent-folded partial words.
    // Its public result limit must not truncate the catalog before matching and ranking.
    const records: Row[] = [];
    const seen = new Set<string>();
    params.limit = String(catalogPageSize);
    params.sort = "_createdAt,sku";
    while (true) {
      params.skip = String(records.length);
      const response = await this.request(this.front + "/product", params);
      const page = rows(response);
      const total = Array.isArray(response) ? undefined : row(response).total;
      const hasMore =
        typeof total === "number" && total > records.length + page.length;
      if (!page.length && hasMore) {
        throw new CommerceError(
          "catalog_changed",
          "The catalog could not be read consistently. Refresh and try again.",
        );
      }
      for (const p of page) {
        const key = id(p);
        if (!key || seen.has(key))
          throw new CommerceError(
            "catalog_changed",
            "The catalog could not be read consistently. Refresh and try again.",
          );
        seen.add(key);
        records.push(p);
      }
      if (page.length < catalogPageSize && !hasMore) return records;
    }
  }

  async searchCatalog(query: string, limit = 8) {
    return search(
      await this.catalog(mongoId.test(query) ? [query] : []),
      query,
      limit,
      this.config.country,
    );
  }

  async searchCatalogAvailability(queries: string[], limit: number): Promise<CatalogAvailability> {
    if (!Array.isArray(queries) || queries.length < 1 || queries.length > 4 ||
        queries.some(q => typeof q !== "string" || !q.trim() || q.length > 150) ||
        !Number.isInteger(limit) || limit < 1 || limit > 8) {
      throw new CommerceError("invalid_search", "Choose 1 to 4 catalog terms and a limit of 1 to 8 products.");
    }
    const catalog = await this.catalog(queries.every(q => mongoId.test(q)) ? queries : [], true);
    const ranked = rankCatalog(catalog, queries, { withDetails: true });
    const matches = ranked.slice(0, limit);
    const products: CatalogAvailability["products"] = matches.map(raw => {
      const product = availabilityDetail(raw, this.config.country);
      return { product, stock: [], furtherOptionCombinations: product.options.length > 1 };
    });
    if (matches.length) {
      const region = await this.inventoryRegion();
      // Swissdata counts an exact option set. Inspect the base and up to three public
      // single-option variants per product; other combinations need an explicit read.
      const checks = products.flatMap(entry => {
        const singleOptions = [...new Set(entry.product.options.map(option => option.optionId))].slice(0, 3);
        return [[], ...singleOptions.map(optionId => [optionId])].map(selected => ({ entry, selected }));
      });
      for (let index = 0; index < checks.length; index += 4) {
        const chunk = checks.slice(index, index + 4);
        const counts = await Promise.all(chunk.map(({ entry, selected }) =>
          this.inventoryCount(entry.product, selected, region)));
        chunk.forEach(({ entry }, i) => entry.stock.push(counts[i]));
      }
    }
    return { products, matchingProducts: ranked.length, truncated: products.length < ranked.length };
  }

  async searchMany(queries: string[], limitPerQuery: number) {
    if (
      !Array.isArray(queries) ||
      queries.length < 1 ||
      queries.length > 24 ||
      queries.some((q) => typeof q !== "string" || q.length > 300) ||
      !Number.isInteger(limitPerQuery) ||
      limitPerQuery < 1 ||
      limitPerQuery > 25
    )
      throw new CommerceError(
        "invalid_search",
        "Choose 1 to 24 catalog searches and a limit of 1 to 25 per search.",
      );
    const records = await this.catalog(
      queries.every((q) => mongoId.test(q)) ? queries : [],
    );
    return queries.map((query) => ({
      query,
      products: search(records, query, limitPerQuery, this.config.country),
    }));
  }

  private checkProductId(productId: string): void {
    if (typeof productId !== "string" || !id(productId))
      throw new CommerceError(
        "invalid_reference",
        "Choose a product from the catalog.",
      );
  }

  private requireProduct(records: Map<string, Row>, productId: string): Row {
    const p = records.get(productId);
    if (!p)
      throw new CommerceError(
        "product_unavailable",
        "The product is no longer listed or eligible.",
      );
    return p;
  }

  private async products(productIds: string[]): Promise<Map<string, Row>> {
    productIds.forEach((key) => this.checkProductId(key));
    const requested = new Set(productIds);
    const records = await this.catalog(productIds);
    return new Map(
      records
        .filter((p) => requested.has(id(p)) && eligible(p))
        .map((p) => [id(p), p]),
    );
  }

  private async product(productId: string): Promise<Row> {
    return this.requireProduct(await this.products([productId]), productId);
  }

  async getProduct(productId: string) {
    return productDetail(await this.product(productId), this.config.country);
  }

  /** Resolve only a current public catalog picture. The shop key stays on this server. */
  async readProductPhoto(imageUrl: string) {
    const productId = photoProductId(imageUrl);
    if (!productId) throw new CommerceError("invalid_reference", "Invalid catalog photo.");
    const path = this.front + "/product/" + productId;
    const product = row(await this.request(path, { country: this.config.country, locale: "fr" }));
    if (id(product) !== productId || (product.shopId != null && id(product.shopId) !== this.config.shopId) ||
        !eligible(product) || !Array.isArray(product.pictures))
      throw new CommerceError("product_unavailable", "Catalog photo unavailable.");
    const picture = product.pictures.find(p => p && typeof p.filename === "string" &&
      catalogPhotoPath(productId, p.filename) === imageUrl);
    if (!picture) throw new CommerceError("product_unavailable", "Catalog photo unavailable.");
    const url = new URL(path, this.base);
    url.search = new URLSearchParams({ apiKey: this.config.apiKey, country: this.config.country, locale: "fr",
      download: "pictures", preview: "640:640", fileId: picture.filename }).toString();
    return readCatalogPhotoBytes(await this.fetcher(url, {
      headers: { accept: "image/jpeg, image/png" }, redirect: "error", signal: AbortSignal.timeout(8_000),
    }));
  }

  async quoteItems(
    lines: { productId: string; quantity: number; optionIds: string[] }[],
    _options?: { forBasket: boolean },
  ): Promise<ItemQuote[]> {
    if (
      !Array.isArray(lines) ||
      lines.length > 50 ||
      lines.some((line) => !line || typeof line !== "object")
    )
      throw new CommerceError(
        "invalid_selection",
        "Supply up to 50 catalog lines.",
      );
    if (!lines.length) return [];
    const records = await this.products(lines.map((line) => line.productId));
    return lines.map((line) => {
      const product = this.requireProduct(records, line.productId);
      return quote(summarizeProduct(product, this.config.country), line.quantity, line.optionIds);
    });
  }

  async quoteItem(
    productId: string,
    quantity: number,
    optionIds: string[],
    options?: { forBasket: boolean },
  ): Promise<ItemQuote> {
    const [quoted] = await this.quoteItems([{ productId, quantity, optionIds }], options);
    return quoted;
  }

  private requireCustomer(): void {
    if (this.principal.kind === "guest")
      throw new CommerceError(
        "authentication_required",
        "Sign in to your shop account to manage its basket.",
      );
  }

  private requireWriteIdentity(): void {
    this.requireCustomer();
    if (this.principal.kind === "whatsapp") {
      throw new CommerceError(
        "customer_link_required",
        "In WhatsApp, send «connexion sécurisée» and link your shop account to modify its basket.",
      );
    }
  }

  private async savedBasket(): Promise<Row | null> {
    this.requireCustomer();
    // GET /current-basket creates an empty basket. Use the scoped list for genuinely read-only turns.
    const countries = rows(
      await this.request(this.front + "/country", {
        countryCode: this.config.country,
      }),
    );
    const countryId = id(
      countries.find(
        (c) => c.countryCode === this.config.country && c.currency === "CHF",
      ),
    );
    if (!countryId)
      throw new CommerceError(
        "configuration",
        "The requested Swissdata shop country is unavailable.",
      );
    const admin = this.principal.kind === "whatsapp" ? this.principal : null;
    const prefix = admin ? "shop/admin/" + this.config.shopId : this.front;
    const params: Record<string, string> = {
      status: "basket",
      country: countryId,
      sort: "-_updatedAt",
      autoFetch: "products",
    };
    if (admin) params.customerId = admin.customerId;
    const baskets = rows(await this.request(prefix + "/order", params)).filter(
      (b) =>
        id(b) &&
        b.status === "basket" &&
        (b.recurringId == null || b.recurringId === "") &&
        id(b.customerId) &&
        (!this.boundCustomerId || id(b.customerId) === this.boundCustomerId) &&
        id(b.country) === countryId &&
        b.currency === "CHF",
    );
    // Align with front/current-basket: latest nonempty basket, otherwise latest empty basket.
    return (
      baskets.find((b) => Array.isArray(b.products) && b.products.length > 0) ??
      baskets[0] ??
      null
    );
  }

  private get boundCustomerId(): string | undefined {
    return this.principal.kind === "guest" ? undefined : this.principal.customerId;
  }

  private checkOwnedBasket(basket: Row): void {
    this.requireCustomer();
    if (!id(basket) || !id(basket.customerId) || basket.status !== "basket" || basket.recurringId ||
      (this.boundCustomerId && id(basket.customerId) !== this.boundCustomerId)) {
      throw new CommerceError("checkout_review_required", "The authenticated customer's basket has changed.");
    }
  }

  private async currentCustomer(basket: Row | null): Promise<Row> {
    this.requireCustomer();
    if (basket) this.checkOwnedBasket(basket);
    const path = this.principal.kind === "whatsapp"
      ? "shop/admin/" + this.config.shopId + "/customer/" + this.principal.customerId
      : this.front + "/customer/current";
    const customer = row(await this.request(path));
    const expectedId = basket ? id(basket.customerId) : this.boundCustomerId;
    if (!id(customer) || (expectedId && id(customer) !== expectedId))
      throw new CommerceError("checkout_review_required", "The current customer does not own this basket.");
    return customer;
  }

  private async profileRegion(customer: Row): Promise<string> {
    const region = id(customer.region);
    if (!region) return "";
    const active = rows(await this.request(this.front + "/region", { id: region, limit: "1" }));
    return active.some((entry) => id(entry) === region) ? region : "";
  }

  private async updateOwnedBasket(basket: Row, patch: Row): Promise<Row> {
    this.checkOwnedBasket(basket);
    const basketId = id(basket);
    const admin = this.principal.kind === "whatsapp";
    const prefix = admin ? "shop/admin/" + this.config.shopId : this.front;
    const value = await this.request(prefix + "/order/" + basketId,
      { country: this.config.country }, "PUT", patch, false, admin ? basketId : undefined);
    try {
      const updated = row(value);
      this.checkOwnedBasket(updated);
      if (id(updated) !== basketId || id(updated.customerId) !== id(basket.customerId) ||
          !Array.isArray(updated.products) || hash(orderLines(updated.products)) !== hash(orderLines(basket.products)))
        throw new Error();
      return updated;
    } catch {
      throw new CommerceError("effect_unknown", "Swissdata did not confirm the update on this customer's basket.");
    }
  }

  private readonly basketSnapshots = new WeakMap<Cart, string>();

  private basketRevision(basket: Row | null, cart: Cart): string {
    return hash([id(basket), basket?._updatedAt, id(basket?.region), id(basket?.deliveryType),
      id(basket?.deliverySlotId), cart]);
  }

  async getCart(): Promise<Cart> {
    const basket = await this.savedBasket();
    const cart = this.cartView(basket);
    this.basketSnapshots.set(cart, this.basketRevision(basket, cart));
    return cart;
  }

  private async apply(
    basket: Row,
    suffix: string,
    body: Record<string, unknown>,
    exact = false,
  ): Promise<Cart> {
    const basketId = id(basket);
    const params: Record<string, string> = { country: this.config.country };
    if (exact) params.quantityMode = "exact";
    const value = await this.request(
      this.front + "/order/basket/" + basketId + "/" + suffix,
      params,
      "PUT",
      body,
    );
    try {
      const changed = row(value);
      if (
        id(changed) !== basketId ||
        changed.status !== "basket" ||
        id(changed.customerId) !== id(basket.customerId)
      ) {
        throw new Error("Mismatched basket");
      }
      return this.cartView(changed);
    } catch {
      throw new CommerceError(
        "effect_unknown",
        "Swissdata returned an unexpected basket. Read the basket before retrying.",
      );
    }
  }

  private async changeQuantity(
    productId: string,
    quantity: number,
    optionIds: string[],
    exact: boolean,
    constraints: PriceConstraints,
  ): Promise<Cart> {
    this.requireWriteIdentity();
    const p = await this.product(productId);
    const q = quote(
      summarizeProduct(p, this.config.country),
      quantity,
      optionIds,
    );
    checkPrice(q, constraints);
    const saved = await this.savedBasket();
    if (exact && !matchingLine(this.cartView(saved), productId, q.optionIds))
      throw new CommerceError(
        "line_not_found",
        "This product and variant are not in the basket.",
      );
    const basket = await this.prepareItemBasket(saved);
    const before = this.cartView(basket);
    const previous = matchingLine(before, productId, q.optionIds);
    const result = await this.apply(
      basket,
      "add/" + productId + "/" + quantity,
      { optionsIds: q.optionIds },
      exact,
    );
    const updated = confirmedLine(result, productId, q.optionIds);
    const expected = exact ? quantity : (previous?.quantity ?? 0) + quantity;
    if (!updated || updated.quantity !== expected || !sameOtherLines(before, result, productId, q.optionIds)) {
      throw new CommerceError(
        "effect_unknown",
        "The returned quantity differs from the expected change. Read the basket before retrying.",
      );
    }
    return result;
  }

  private async prepareItemBasket(basket: Row | null): Promise<Row> {
    // Editing products on an existing basket must not rewrite its delivery choices:
    // the Swissdata settings endpoint can remove lines when applying a region.
    const hasDeliveryOrItems = (b: Row) => !!(b.region || b.deliveryType || b.deliverySlotId ||
      !Array.isArray(b.products) || b.products.length || (Array.isArray(b.manualItems) && b.manualItems.length));
    if (basket && hasDeliveryOrItems(basket)) return basket;
    const customer = await this.currentCustomer(basket);
    if (!basket) {
      basket = row(await this.request(this.front + "/order/current-basket",
        { country: this.config.country }, "GET", undefined, true));
      if (!id(basket) || id(basket.customerId) !== id(customer) || basket.status !== "basket" ||
          basket.recurringId || basket.currency !== "CHF" || basket.guestAccessToken) {
        throw new CommerceError("invalid_cart", "Could not verify the authenticated customer basket.");
      }
    }
    if (hasDeliveryOrItems(basket)) return basket;
    const region = await this.profileRegion(customer);
    if (!region) return basket;
    const updated = await this.updateOwnedBasket(basket, { region });
    if (id(updated.region) !== region || updated.deliveryType || updated.deliverySlotId) {
      throw new CommerceError("effect_unknown", "Swissdata did not confirm the initial delivery settings. Read the basket before retrying.");
    }
    return updated;
  }

  addItem(
    productId: string,
    quantity: number,
    optionIds: string[],
    constraints: PriceConstraints = {},
  ): Promise<Cart> {
    return this.changeQuantity(
      productId,
      quantity,
      optionIds,
      false,
      constraints,
    );
  }

  setItemQuantity(
    productId: string,
    quantity: number,
    optionIds: string[],
  ): Promise<Cart> {
    return this.changeQuantity(productId, quantity, optionIds, true, {});
  }

  async removeItem(productId: string, optionIds: string[]): Promise<Cart> {
    this.requireWriteIdentity();
    const options = checkedOptions(optionIds);
    const basket = await this.savedBasket();
    if (
      !basket ||
      typeof productId !== "string" ||
      !id(productId) ||
      !matchingLine(this.cartView(basket), productId, options)
    ) {
      throw new CommerceError(
        "line_not_found",
        "This product and variant are not in the basket.",
      );
    }
    const result = await this.apply(basket, "remove/" + productId, { options });
    if (confirmedLine(result, productId, options) || !sameOtherLines(this.cartView(basket), result, productId, options))
      throw new CommerceError(
        "effect_unknown",
        "The item removal was not confirmed. Read the basket.",
      );
    return result;
  }

  async clearCart(expected?: Cart): Promise<Cart> {
    this.requireWriteIdentity();
    const basket = await this.savedBasket();
    const current = this.cartView(basket);
    if (expected && this.basketSnapshots.get(expected) !== this.basketRevision(basket, current)) {
      throw new CommerceError("basket_needs_review", "Le panier a changé pendant la préparation du remplacement. Relis son contenu.");
    }
    if (!basket) return current;
    if (
      (basket.manualItems != null && (!Array.isArray(basket.manualItems) || basket.manualItems.length > 0)) ||
      basket.coupon || (basket.couponAmount != null && basket.couponAmount !== 0)
    ) {
      throw new CommerceError(
        "basket_needs_review",
        "The shop reset would also clear a coupon or manual lines. Review the basket in the shop.",
      );
    }
    if (!current.lines.length) return current;
    const result = await this.apply(basket, "reset", {});
    if (result.lines.length)
      throw new CommerceError(
        "effect_unknown",
        "Swissdata did not confirm an empty basket. Read the basket.",
      );
    return result;
  }

  // A gateway serves a single turn. Bind a listed slot to the basket and the
  // advertised interval so a rescheduled slot ID cannot silently change dates.
  private readonly offeredSlots = new Map<string, {
    basketId: string; region: string; type: string; slot: DeliverySlot;
  }>();

  private offeredMethods?: { basketId: string; region: string; previousType: string; previousSlot: string; methods: DeliveryMethod[] };

  private async readDeliveryMethods(basket: Row) {
    const customer = await this.currentCustomer(basket);
    const region = id(basket.region) || id(customer.region);
    if (!region) throw new CommerceError("delivery_setup_required", "Choose a delivery region in the shop first.");
    const types = rows(await this.request(this.front + "/delivery-type", {locale: "fr"}));
    return {
      basketId: id(basket), region, previousType: id(basket.deliveryType), previousSlot: id(basket.deliverySlotId),
      methods: deliveryMethodChoices(types, basket, customer),
    };
  }

  async listDeliveryMethods(): Promise<DeliveryMethod[]> {
    const basket = await this.savedBasket();
    if (!basket) throw new CommerceError("delivery_setup_required", "Prepare a basket first.");
    this.offeredMethods = await this.readDeliveryMethods(basket);
    return this.offeredMethods.methods;
  }

  async setDeliveryMethod(methodId: string): Promise<Cart> {
    const offered = this.offeredMethods;
    const basket = await this.savedBasket();
    const original = offered?.methods.find((method) => method.methodId === methodId);
    if (!basket || !offered || !original || offered.basketId !== id(basket)) {
      throw new CommerceError("delivery_method_changed", "Read delivery methods for this basket before choosing.");
    }
    const latest = await this.readDeliveryMethods(basket);
    const selected = latest.methods.find((method) => method.methodId === methodId);
    if (!selected || JSON.stringify(selected) !== JSON.stringify(original) || offered.region !== latest.region ||
        offered.previousType !== latest.previousType || offered.previousSlot !== latest.previousSlot) {
      throw new CommerceError("delivery_method_changed", "The delivery choices have changed. Review them before selecting.");
    }
    const patch: Row = {};
    if (id(basket.region) !== latest.region) {
      patch.region = latest.region;
    }
    if (!selected.selected) {
      patch.deliveryType = methodId;
      if (basket.deliverySlotId) patch.deliverySlotId = null;
      if (basket.estimatedDeliveryDate) patch.estimatedDeliveryDate = null;
    }
    if (!Object.keys(patch).length) return this.cartView(basket);
    this.verifiedInvoice = undefined;
    const updated = await this.updateOwnedBasket(basket, patch);
    if (id(updated.region) !== latest.region || id(updated.deliveryType) !== methodId ||
        (!selected.selected && (updated.deliverySlotId || updated.estimatedDeliveryDate))) {
      throw new CommerceError("effect_unknown", "Check the basket. Swissdata did not confirm the delivery method.");
    }
    this.offeredMethods = undefined;
    this.offeredSlots.clear();
    return this.cartView(updated);
  }

  private async deliveryContext(basket: Row, customer?: Row, knownTypes?: Row[]): Promise<Row> {
    const types = knownTypes ?? rows(await this.request(this.front + "/delivery-type", {locale: "fr"}));
    const method = types.find((type) => id(type) === id(basket.deliveryType));
    const address = basket.deliveryAddress as Row | undefined;
    const needsProfile = !id(basket.region) || !id(basket.deliveryType) || (!!method?.zones && !address?.zip);
    const profile = customer ?? (needsProfile ? await this.currentCustomer(basket) : {});
    const region = id(basket.region) || id(profile.region);
    return { ...basket, region, deliveryType: resolveDeliveryType(types, basket, profile) };
  }

  private async slots(basket: Row, date?: string): Promise<DeliverySlot[]> {
    const region = id(basket.region),
      type = id(basket.deliveryType);
    if (!region || !type)
      throw new CommerceError(
        region ? "delivery_method_required" : "delivery_setup_required",
        region ? "Read the compatible delivery methods and select the customer's choice." : "Choose a delivery region in the shop first.",
      );
    const raw = await this.request(this.front + "/delivery-slot", {
      region,
      deliveryTypeId: type,
      ...(date ? {date: swissdataSlotDateRange(date)} : {}),
      sort: "date,timeStart",
      onlyAvailable: "1",
    });
    return slotsForBasket(raw, basket, date, new Date());
  }

  private async checkedBasketSlot(basket: Row): Promise<DeliverySlot | undefined> {
    const slotId = id(basket.deliverySlotId);
    if (!slotId || !basket.estimatedDeliveryDate) return;
    const offered = this.offeredSlots.get(slotId);
    const stamp = normalizeDeliveryTimestamp(basket.estimatedDeliveryDate);
    if (!stamp) return;
    const date = stamp.slice(0, 10).split("-").reverse().join("-");
    return (await this.slots(basket, date)).find((slot) =>
      slot.slotId === slotId && swissTimestamp(slot) === stamp &&
      (!offered || offered.slot.end === slot.end)
    );
  }

  async listDeliverySlots(date?: string, window?: DeliveryTimeBounds): Promise<DeliverySlot[]> {
    const basket = await this.savedBasket();
    if (!basket)
      throw new CommerceError(
        "delivery_setup_required",
        "Select a delivery region and delivery method in the shop first.",
      );
    const context = await this.deliveryContext(basket);
    const available = await this.slots(context, date);
    const matching = window ? available.filter(slot => fitsDeliveryWindow(slot, window)) : available;
    const result = date ? matching : matching.slice(0, 30);
    for (const slot of result) {
      this.offeredSlots.set(slot.slotId, {
        basketId: id(basket), region: id(context.region), type: id(context.deliveryType), slot,
      });
    }
    return result;
  }

  async getStock(
    productId: string,
    optionIds: string[],
  ): Promise<StockSnapshot> {
    const raw = await this.product(productId);
    const product = summarizeProduct(raw, this.config.country);
    const selected = quote(product, 1, optionIds).optionIds;
    return this.inventoryCount(product, selected, await this.inventoryRegion());
  }

  private async inventoryRegion(): Promise<string> {
    if (this.principal.kind === "guest") return "";
    const basket = await this.savedBasket();
    return id(basket?.region) || await this.profileRegion(await this.currentCustomer(basket));
  }

  private async inventoryCount(
    product: ProductSummary, selected: string[], region: string,
  ): Promise<StockSnapshot> {
    const snapshot = (
      status: StockSnapshot["status"],
      count: number | null = null,
    ): StockSnapshot => ({
      productId: product.productId,
      name: product.name,
      optionIds: selected,
      status,
      count,
      basis: "storefront_inventory",
    });
    if (!region) return snapshot("region_required");
    const params: Record<string, string> = {};
    if (selected.length) params.optionsIds = selected.join(",");
    try {
      const { count } = row(
        await this.request(
          this.front + "/item/" + region + "/" + product.productId + "/count",
          params,
        ),
      );
      if (
        typeof count !== "number" ||
        !Number.isSafeInteger(count) ||
        count < 0
      )
        return snapshot("unavailable");
      return snapshot("counted", count);
    } catch (error) {
      if (
        error instanceof CommerceError &&
        error.code === "authentication_required"
      )
        throw error;
      return snapshot("unavailable");
    }
  }

  async setDeliverySlot(slotId: string): Promise<Cart> {
    this.requireCustomer();
    const basket = await this.savedBasket();
    if (!basket)
      throw new CommerceError(
        "delivery_setup_required",
        "Prepare a basket and choose a delivery method first.",
      );
    const context = await this.deliveryContext(basket);
    const offered = this.offeredSlots.get(slotId);
    const selected = (await this.slots(context, offered?.slot.date)).find(
      (s) => s.slotId === slotId,
    );
    if (!selected || (offered && (
      offered.basketId !== id(basket) || offered.region !== id(context.region) ||
      offered.type !== id(context.deliveryType) || offered.slot.start !== selected.start ||
      offered.slot.end !== selected.end
    )))
      throw new CommerceError(
        "slot_unavailable",
        "The requested slot is no longer available for this basket.",
      );
    const stamp = swissTimestamp(selected);
    if (
      id(basket.region) === id(context.region) &&
      id(basket.deliveryType) === id(context.deliveryType) &&
      id(basket.deliverySlotId) === slotId &&
      normalizeDeliveryTimestamp(basket.estimatedDeliveryDate) === stamp
    )
      return this.cartView(basket);
    const patch: Row = { deliverySlotId: slotId, estimatedDeliveryDate: stamp };
    if (id(basket.region) !== id(context.region)) {
      patch.region = id(context.region);
    }
    if (id(basket.deliveryType) !== id(context.deliveryType)) patch.deliveryType = id(context.deliveryType);
    const changed = await this.updateOwnedBasket(basket, patch);
    try {
      const b = row(changed);
      if (
        id(b) !== id(basket) ||
        id(b.customerId) !== id(basket.customerId) ||
        b.status !== "basket" ||
        id(b.region) !== id(context.region) ||
        id(b.deliveryType) !== id(context.deliveryType) ||
        id(b.deliverySlotId) !== slotId ||
        normalizeDeliveryTimestamp(b.estimatedDeliveryDate) !== stamp
      )
        throw new Error();
      return this.cartView(b);
    } catch {
      throw new CommerceError(
        "effect_unknown",
        "The selected delivery slot was not confirmed by Swissdata. Read the basket before retrying.",
      );
    }
  }

  private async review(basket: Row | null): Promise<CheckoutStatus> {
    const cart = this.cartView(basket);
    const handoff = (reason: string): CheckoutStatus => ({
      status: "storefront_checkout_required",
      checkoutUrl: this.checkoutUrl,
      orderPlaced: false,
      cart,
      reason,
    });
    if (basket?.manualItems != null &&
        (!Array.isArray(basket.manualItems) || basket.manualItems.length))
      return handoff("manual_lines_require_review");
    if (!basket || !cart.lines.length || cart.totalCents === null)
      return handoff("empty_or_unpriced_basket");
    this.checkOwnedBasket(basket);
    if (!this.config.guardedInvoice) return this.nativeReview(basket, handoff);
    if (this.principal.kind !== "customer") return handoff("customer_link_required");
    if (basket.paymentMethod !== "invoice")
      return handoff("shop_payment_required");
    if (
      !text(basket.acceptedTermsDate) ||
      !id(basket.region) ||
      !id(basket.deliveryType)
    )
      return handoff("incomplete_checkout");
    const addressComplete = (value: unknown) =>
      typeof value === "object" &&
      value !== null &&
      ["street", "city", "zip", "country"].every(
        (k) => !!text((value as Row)[k]),
      );
    if (
      !addressComplete(basket.deliveryAddress) ||
      !addressComplete(basket.billingAddress)
    )
      return handoff("address_required");
    if (basket.deliverySlotId) return handoff("storefront_slot_reservation");
    const settings = row(await this.request(this.front + "/"));
    if (
      !Array.isArray(settings.paymentMethods) ||
      !settings.paymentMethods.includes("invoice")
    )
      return handoff("invoice_unavailable");
    const type = rows(await this.request(this.front + "/delivery-type")).find(
      (dt) => id(dt) === id(basket.deliveryType),
    );
    if (!type || typeof type.useDeliverySlots !== "boolean")
      return handoff("delivery_setup_required");
    if (type.useDeliverySlots) return handoff("storefront_slot_reservation");
    // Hash the state behind the review (including address, coupon and fees) without exposing it to GPT.
    // Queueing and a final server-side state check happen again during place-order.
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          this.config.shopId,
          id(basket),
          id(basket.customerId),
          basket._updatedAt,
          cart,
          basket.acceptedTermsDate,
          basket.deliveryAddress,
          basket.billingAddress,
          basket.region,
          basket.deliveryType,
          basket.deliverySlotId,
          basket.coupon,
          basket.digitalCreditUsed,
          basket.fees,
          basket.manualItems,
        ]),
      )
      .digest("hex");
    const path = this.front + "/order/basket/" + id(basket) + "/review-invoice";
    let verified;
    try {
      verified = invoiceReviewSchema.safeParse(
        await this.request(path, { country: this.config.country }),
      );
    } catch (e) {
      if (e instanceof CommerceError && e.code === "swissdata_rejected")
        return handoff("reviewed_invoice_unavailable");
      throw e;
    }
    const basketRevision =
      typeof basket._updatedAt === "string"
        ? Date.parse(basket._updatedAt)
        : NaN;
    if (
      !verified.success ||
      verified.data.expectedTotalCents !== cart.totalCents ||
      Date.parse(verified.data.expectedUpdatedAt) !== basketRevision
    )
      return handoff("review_changed");
    const quoteRef = createHash("sha256")
      .update(fingerprint)
      .update(JSON.stringify(verified.data))
      .digest("hex");
    this.verifiedInvoice = {
      ref: quoteRef,
      basketId: id(basket),
      guard: verified.data,
    };
    return {
      status: "invoice_ready",
      invoiceQuoteRef: quoteRef,
      checkoutUrl: this.checkoutUrl,
      orderPlaced: false,
      cart,
    };
  }

  private async nativeReview(
    basket: Row,
    handoff: (reason: string) => CheckoutStatus,
  ): Promise<CheckoutStatus> {
    const needsProfile = !basket.paymentMethod || !completeAddress(basket.deliveryAddress) ||
      !completeAddress(basket.billingAddress) || !id(basket.region) || !id(basket.deliveryType);
    const customer = needsProfile ? await this.currentCustomer(basket) : undefined;
    const payment = basket.paymentMethod ?? customer?.paymentType ?? "invoice";
    if (payment !== "invoice") return handoff("shop_payment_required");
    const settings = row(await this.request(this.front + "/"));
    if (!Array.isArray(settings.paymentMethods) || !settings.paymentMethods.includes(payment))
      return handoff("invoice_unavailable");
    if (this.principal.kind === "whatsapp" && basket.digitalCreditUsed)
      return handoff("customer_link_required");

    const types = rows(await this.request(this.front + "/delivery-type", { locale: "fr" }));
    const effective = { ...await this.deliveryContext(basket, customer, types) };
    const patch: Row = {};
    if (!basket.paymentMethod) patch.paymentMethod = payment;
    const primary = Array.isArray(customer?.addresses) ? customer.addresses[0] : undefined;
    if (!completeAddress(basket.deliveryAddress)) {
      if (!completeAddress(primary)) return handoff("address_required");
      patch.deliveryAddress = primary;
    }
    if (!completeAddress(basket.billingAddress)) {
      const billing = primary ?? basket.deliveryAddress;
      if (!completeAddress(billing)) return handoff("address_required");
      patch.billingAddress = billing;
    }
    if (!id(effective.region)) return handoff("delivery_setup_required");
    if (!id(effective.deliveryType)) return handoff("delivery_method_required");
    if (!id(basket.region)) patch.region = id(effective.region);
    if (!id(basket.deliveryType)) patch.deliveryType = id(effective.deliveryType);

    const type = types.find((dt) => id(dt) === id(effective.deliveryType));
    if (!type || typeof type.useDeliverySlots !== "boolean") return handoff("delivery_setup_required");
    const requiresTerms = !text(basket.acceptedTermsDate);
    if (requiresTerms) patch.acceptedTermsDate = shopDate();
    Object.assign(effective, patch);
    const cart = this.cartView(effective);
    const products = await this.products([...new Set(cart.lines.map((line) => line.productId))]);
    const rawLines = rows(effective.products);
    let estimatedTotal = false;
    for (const [index, line] of cart.lines.entries()) {
      if (!Number.isSafeInteger(line.quantity) || line.quantity < 1 || line.unitPriceCents === null ||
          new Set(line.optionIds).size !== line.optionIds.length)
        return handoff("basket_line_review_required");
      const product = products.get(line.productId);
      if (!product) return handoff("product_unavailable");
      const detail = summarizeProduct(product, this.config.country);
      const choices = new Map(detail.options.map((option) => [option.optionId, option]));
      const selected = line.optionIds.map((key) => choices.get(key));
      if (selected.some((option) => !option)) return handoff("product_unavailable");
      line.optionNames = selected.map((option) => option!.name);
      line.name = detail.name;
      const raw = rawLines[index];
      if (detail.priceBasis === "reference_weight" || Number(raw.refWeightInGram) > 0 ||
          Number(raw.pricePerGramTTC) > 0 || Number(raw.pricePerGram) > 0)
        estimatedTotal = true;
    }
    const checkoutBasketRef = hash([checkoutBasketFingerprint(this.config.shopId, effective, cart, this.scopedCheckout), estimatedTotal]);
    let slot: DeliverySlot | undefined;
    if (type.useDeliverySlots || id(effective.deliverySlotId)) {
      slot = await this.checkedBasketSlot(effective);
      if (!slot || !type.useDeliverySlots) {
        return { ...handoff("delivery_slot_required"), cart, checkoutBasketRef, estimatedTotal, termsAcceptanceRequired: requiresTerms };
      }
    }
    const channel = this.principal.kind === "customer" ? this.principal.channel ?? "web" : "whatsapp";
    Object.assign(patch, sourceMetadataPatch(basket.metadata, channel));
    const fingerprint = hash([checkoutBasketRef, cart.estimatedDeliveryDate, slot ?? null]);
    const ref = hash([fingerprint, basket._updatedAt ?? null, requiresTerms, payment]);
    this.verifiedInvoice = { basketId: id(basket), ref, native: { patch, fingerprint } };
    return { status: "invoice_ready", invoiceQuoteRef: ref, checkoutBasketRef, estimatedTotal, termsAcceptanceRequired: requiresTerms, slot,
      checkoutUrl: this.checkoutUrl, orderPlaced: false, cart };
  }

  private consumeReviewedInvoice() {
    const prepared = this.verifiedInvoice;
    this.verifiedInvoice = undefined;
    return prepared;
  }

  async checkoutStatus(): Promise<CheckoutStatus> {
    this.verifiedInvoice = undefined;
    return this.review(await this.savedBasket());
  }

  private async submitCustomerInvoice(basket: Row, review: CheckoutStatus): Promise<unknown> {
    const expected = this.scopedCheckout
      ? { expectedTotalCents: review.cart.totalCents, expectedCreditCents: review.cart.totalCents }
      : {};
    try {
      return await this.request(this.front + "/order/basket/" + id(basket) + "/place-order",
        { country: this.config.country }, "PUT", expected);
    } catch (error) {
      if (!this.scopedCheckout || !(error instanceof CommerceError) || error.code !== "effect_unknown") throw error;
      // A committed order keeps its basket ID. Only a matching owned record can stand in for the lost receipt.
      const match = await this.request(this.front + "/order", { sort: "-_updatedAt", limit: "10" })
        .then(recent => rows(recent).find(order => id(order) === id(basket) && id(order.customerId) === id(basket.customerId)))
        .catch(() => undefined);
      if (match) return match;
      throw error;
    }
  }

  async placeInvoiceOrder(
    quoteRef: string,
    deliveredTotalBelowCents?: number,
  ): Promise<OrderReceipt> {
    this.requireCustomer();
    if (deliveredTotalBelowCents !== undefined) {
      throw new CommerceError(
        "delivered_quote_unavailable",
        "Swissdata recalculates at order submission and cannot enforce a ceiling. No order sent.",
      );
    }
    // Capture and consume the read from this turn before the first await. The next read
    // independently revalidates the owner, reference, eligibility, total and live slot.
    const previous = this.consumeReviewedInvoice();
    if (!previous || previous.ref !== quoteRef)
      throw new CommerceError("checkout_review_required", "Review the order before submitting.");
    const basket = await this.savedBasket();
    const review = await this.review(basket);
    const requested = this.consumeReviewedInvoice();
    if (!basket || !requested || review.status !== "invoice_ready" || review.invoiceQuoteRef !== quoteRef ||
        requested.basketId !== id(basket)) {
      throw new CommerceError("checkout_review_required", "The basket, delivery or payment changed. Review it again.");
    }
    let response: unknown;
    const country = { country: this.config.country };
    if (requested.guard) {
      response = await this.request(this.front + "/order/basket/" + id(basket) + "/place-reviewed-invoice",
        country, "PUT", requested.guard);
    } else if (requested.native) {
      let finalBasket = basket;
      if (Object.keys(requested.native.patch).length) {
        await this.updateOwnedBasket(basket, requested.native.patch);
        const prepared = await this.savedBasket();
        // The setup PUT may recalculate fees or remove a region-ineligible line. Observe its actual result.
        const after = await this.review(prepared);
        const verified = this.consumeReviewedInvoice()?.native;
        if (!prepared || after.status !== "invoice_ready" || !verified ||
          verified.fingerprint !== requested.native.fingerprint || Object.keys(verified.patch).length) {
          throw new CommerceError("checkout_review_required", "The prepared basket changed. Review the new details before ordering.");
        }
        finalBasket = prepared;
      }
      // The admin validate route lacks the front route's slot capacity check. Refresh as
      // the last read for both channels; Swissdata owns the reservation during submission.
      if (review.slot) {
        const available = await this.checkedBasketSlot(finalBasket);
        if (!available || hash(available) !== hash(review.slot))
          throw new CommerceError("slot_unavailable", "The selected delivery slot just changed. Choose another available time.");
      }
      if (this.principal.kind === "whatsapp") {
        const basketId = id(basket);
        response = await this.request("shop/admin/" + this.config.shopId + "/order/" + basketId + "/validate",
          country, "PUT", { validationDate: shopDate() }, false, basketId);
      } else {
        response = await this.submitCustomerInvoice(basket, review);
      }
    } else {
      throw new CommerceError("checkout_review_required", "Review the order before submitting.");
    }
    try {
      const order = row(response);
      const totalCents = cents(order.totalPriceTTC);
      const appliedCreditCents = cents(order.digitalCreditUsed ?? 0);
      const fullAccountDebit = !!requested.native && this.scopedCheckout;
      const payments = rows(order.payments ?? []);
      const creditPayments = payments.filter(payment => payment.paymentMethod === "digital-credit");
      if (
        id(order) !== id(basket) ||
        id(order.customerId) !== id(basket.customerId) ||
        order.currency !== "CHF" ||
        !["ordered", "getting-ready", "invoiced", "paid"].includes(
          text(order.status),
        ) ||
        order.paymentMethod !== "invoice" ||
        totalCents === null ||
        totalCents !== review.cart.totalCents ||
        (order.creditSettlementPending !== undefined && typeof order.creditSettlementPending !== "boolean") ||
        appliedCreditCents !== (review.cart.appliedCreditCents ?? 0) ||
        (fullAccountDebit && (appliedCreditCents !== totalCents ||
          payments.some(payment => payment.paymentMethod !== "digital-credit" && cents(payment.amount) !== 0))) ||
        (appliedCreditCents ? creditPayments.length !== 1 || cents(creditPayments[0].amount) !== appliedCreditCents
          : creditPayments.some(payment => cents(payment.amount) !== 0)) ||
        (order.manualItems != null && (!Array.isArray(order.manualItems) || order.manualItems.length > 0)) ||
        hash(orderLines(order.products)) !== hash(orderLines(basket.products)) ||
        (requested.native && rows(order.products).some((line, index) =>
          cents(line.productAndOptionsPaidPriceTTC) !== review.cart.lines[index].unitPriceCents)) ||
        (review.slot && (normalizeDeliveryTimestamp(order.estimatedDeliveryDate) !== swissTimestamp(review.slot) ||
          (id(order.deliverySlotId) && id(order.deliverySlotId) !== review.slot.slotId)))
      )
        throw new Error();
      return {
        orderId: id(order),
        orderNumber: typeof order.orderNb === "number" && Number.isSafeInteger(order.orderNb) && order.orderNb > 0
          ? order.orderNb : undefined,
        status: text(order.status),
        totalCents,
        ...(order.creditSettlementPending === true ? { pendingCreditCents: appliedCreditCents } :
          appliedCreditCents ? { appliedCreditCents } : {}),
        ...(fullAccountDebit && order.creditSettlementPending !== true ? { invoiceDueCents: totalCents - appliedCreditCents } : {}),
        currency: "CHF",
        paymentMethod: "invoice",
        estimatedTotal: review.estimatedTotal,
        estimatedDeliveryDate: normalizeDeliveryTimestamp(order.estimatedDeliveryDate),
      };
    } catch {
      throw new CommerceError(
        "effect_unknown",
        "Swissdata did not confirm the invoice order. Check its status before retrying.",
      );
    }
  }
}
