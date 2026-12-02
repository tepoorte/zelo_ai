import { shopPolicy, type ShopPolicy } from "./policy.js";
import { catalogPhotoPath } from "./product-photo.js";
import { catalogImage, CommerceError, type ItemQuote, type ProductSummary } from "./types.js";

export type Row = Record<string, unknown>;

export function row(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new CommerceError(
      "invalid_response",
      "Swissdata returned an invalid record.",
    );
  }
  return value as Row;
}

export function rows(value: unknown): Row[] {
  const items = Array.isArray(value) ? value : row(value).items;
  if (!Array.isArray(items))
    throw new CommerceError(
      "invalid_response",
      "Swissdata returned an invalid list.",
    );
  return items.map(row);
}

export function text(value: unknown, length = 180): string {
  return typeof value === "string" ? value.trim().slice(0, length) : "";
}

export function id(value: unknown): string {
  const candidate =
    typeof value === "object" && value !== null
      ? ((value as Row).id ?? (value as Row)._id)
      : value;
  return typeof candidate === "string" &&
    /^[a-zA-Z0-9_-]{1,100}$/.test(candidate)
    ? candidate
    : "";
}

export function ids(value: unknown): string[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some((v) => !id(v))) {
    throw new CommerceError(
      "invalid_reference",
      "Swissdata returned invalid references.",
    );
  }
  return value.map(id);
}

export function cents(amount: unknown): number | null {
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0)
    return null;
  const result = Math.round(amount * 100);
  return Number.isSafeInteger(result) ? result : null;
}

function grossPrice(value: unknown, country: string): number | null {
  if (!value || typeof value !== "object") return null;
  const p = row(value);
  if (
    p.countryCode !== country ||
    typeof p.vat !== "number" ||
    !Number.isFinite(p.vat) ||
    p.vat < 0
  )
    return null;
  const net = cents(
    p.discountLabel && p.discount != null ? p.discount : p.price,
  );
  if (net === null) return null;
  // Mirrors shop-common.ttc: round the net and VAT components separately.
  const gross = net + Math.round(net * p.vat);
  return Number.isSafeInteger(gross) ? gross : null;
}

export function eligible(p: Row, policy: ShopPolicy = shopPolicy): boolean {
  return Boolean(
    id(p) &&
    text(p.name) &&
    p.active !== false &&
    p.type === "sell" &&
    !policy.excludesProduct(id(p)) &&
    (p.categories == null ||
      (Array.isArray(p.categories) &&
        p.categories.every((c) => id(c) && !policy.excludesCategory(id(c))))),
  );
}

function description(value: unknown, length: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, length);
}

export function summarizeProduct(p: Row, country: string): ProductSummary {
  const linked = new Set(ids(p.optionsIds));
  const opts = Array.isArray(p.availableOptions)
    ? p.availableOptions.map(row)
    : [];
  const product: ProductSummary = {
    productId: id(p),
    name: text(p.name),
    description:
      description(p.shortDescription, 300) || description(p.description, 300),
    size: text(p.size),
    unitPriceCents: grossPrice(p.price, country),
    priceBasis: p.priceType === "per-weight" ? "reference_weight" : "piece",
    referenceWeight:
      typeof p.refWeight === "number" && p.refWeight > 0 ? p.refWeight : null,
    referenceWeightUnit: text(p.refWeightUnit, 8) || null,
    options: opts
      .filter((o) => linked.has(id(o)) && text(o.name))
      .map((o) => ({
        optionId: id(o),
        name: text(o.name),
        extraCents: grossPrice(o.price, country),
        groupId: id(o.groupId) || null,
      })),
  };
  for (const picture of Array.isArray(p.pictures) ? p.pictures : []) {
    if (typeof picture?.filename !== "string") continue;
    const image = catalogPhotoPath(product.productId, picture.filename);
    if (image) {
      product[catalogImage] = image;
      break;
    }
  }
  return product;
}

export function productDetail(p: Row, country: string): ProductSummary {
  const detail = summarizeProduct(p, country);
  detail.description = description(p.description, 2000) || detail.description;
  if (typeof p.isPackage === "boolean") detail.isPackage = p.isPackage;
  if (
    typeof p.packageQuantity === "number" &&
    Number.isFinite(p.packageQuantity) &&
    p.packageQuantity > 0
  )
    detail.packageQuantity = p.packageQuantity;
  const unit = text(p.unit, 32);
  if (unit) detail.unit = unit;
  if (Array.isArray(p.tags))
    detail.tags = p.tags
      .map((tag) => text(tag, 100))
      .filter(Boolean)
      .slice(0, 40);
  return detail;
}

function normalized(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function search(
  catalog: Row[],
  query: string,
  limit: number,
  country: string,
  policy: ShopPolicy = shopPolicy,
): ProductSummary[] {
  if (
    typeof query !== "string" ||
    query.length > 300 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 25
  ) {
    throw new CommerceError(
      "invalid_search",
      "Supply a search term of up to 300 characters and a limit between 1 and 25.",
    );
  }
  return rankCatalog(catalog, [query], { policy })
    .slice(0, limit)
    .map((p) => summarizeProduct(p, country));
}

function supplierName(product: Row): string {
  const value = product.defaultSupplier;
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  const supplier = row(value);
  return supplier.isCompany === true
    ? text(supplier.companyName)
    : [text(supplier.firstname), text(supplier.lastname)].filter(Boolean).join(" ");
}

/** The same eligible catalog as the storefront. Synonyms are alternatives, so each product appears once. */
export function rankCatalog(
  catalog: Row[],
  queries: string[],
  { policy = shopPolicy, withDetails = false }: { policy?: ShopPolicy; withDetails?: boolean } = {},
): Row[] {
  const terms = queries.map((query) => {
    const normalizedQuery = normalized(query);
    return { query, normalizedQuery, words: [...new Set(normalizedQuery.split(" ").filter(w => w.length > 1))] };
  });
  return catalog
    .filter(p => eligible(p, policy))
    .map(p => {
      const name = normalized(text(p.name));
      const tags = Array.isArray(p.tags) ? p.tags.map(t => text(t)).join(" ") : "";
      const details = [p.shortDescription, p.size, tags].map(v => text(v, 500));
      if (withDetails) details.push(description(p.description, 2000), supplierName(p));
      const searchable = normalized(details.join(" "));
      const score = Math.max(...terms.map(({ query, normalizedQuery: q, words }) => {
        if (!q) return 1;
        if (id(p) === query || name === q) return 100;
        if (name.includes(q)) return 40;
        return words.reduce((n, w) => n + (name.includes(w) ? 4 : searchable.includes(w) ? 1 : 0), 0);
      }));
      return { p, score };
    })
    .filter(hit => hit.score > 0)
    .sort((a, b) => b.score - a.score)
    .map(hit => hit.p);
}

export function availabilityDetail(raw: Row, country: string): ProductSummary {
  const detail = productDetail(raw, country);
  const short = description(raw.shortDescription, 300);
  if (short && short !== detail.description) detail.shortDescription = short;
  const supplier = supplierName(raw);
  if (supplier) detail.supplierName = supplier;
  return detail;
}

export function checkedOptions(optionIds: string[]): string[] {
  if (
    !Array.isArray(optionIds) ||
    optionIds.length > 30 ||
    optionIds.some((key) => typeof key !== "string" || !id(key)) ||
    new Set(optionIds).size !== optionIds.length
  ) {
    throw new CommerceError(
      "invalid_options",
      "Choose unique option identifiers from the product listing.",
    );
  }
  return [...optionIds].sort();
}

export function quote(
  p: ProductSummary,
  quantity: number,
  optionIds: string[],
): ItemQuote {
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10000) {
    throw new CommerceError(
      "invalid_quantity",
      "Quantity must be a whole number of sale units between 1 and 10000.",
    );
  }
  const options = checkedOptions(optionIds);
  let unit = p.unitPriceCents;
  for (const key of options) {
    const option = p.options.find((o) => o.optionId === key);
    if (!option)
      throw new CommerceError(
        "invalid_options",
        "The option is no longer available for this product.",
      );
    unit =
      unit === null || option.extraCents === null
        ? null
        : unit + option.extraCents;
  }
  return {
    productId: p.productId,
    name: p.name,
    quantity,
    optionIds: options,
    currency: "CHF",
    unitPriceCents: unit,
    itemsTotalCents:
      unit !== null && Number.isSafeInteger(unit * quantity)
        ? unit * quantity
        : null,
    priceBasis: p.priceBasis,
    deliveredTotalCents: null,
  };
}
