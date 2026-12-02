import { cancellationReceipt } from "../commerce/order-cancellation.js";
import type { Cart, CartLine, ProductSummary } from "../commerce/types.js";
import type { ToolContext } from "./tools.js";

type RecoveryContext = Pick<ToolContext, "commerce" | "history">;
type RecoveryPolicy =
  | "refresh_same_target"
  | "offer_alternatives"
  | "preserve_constraints"
  | "read_only";

const policies: Record<string, RecoveryPolicy> = {
  invalid_reference: "refresh_same_target",
  line_not_found: "refresh_same_target",
  selection_quote_invalid: "refresh_same_target",
  unknown_product: "refresh_same_target",
  invalid_options: "offer_alternatives",
  product_unavailable: "offer_alternatives",
  stock_unavailable: "offer_alternatives",
  out_of_stock: "offer_alternatives",
  slot_unavailable: "offer_alternatives",
  delivery_method_changed: "offer_alternatives",
  binding_price_unavailable: "preserve_constraints",
  delivered_quote_unavailable: "preserve_constraints",
  invalid_constraints: "preserve_constraints",
  price_outside_bounds: "preserve_constraints",
  price_unavailable: "preserve_constraints",
  proposal_over_budget: "preserve_constraints",
  selection_constraint_unsupported: "preserve_constraints",
  unknown_proposal_price: "preserve_constraints",
};

/** Used after a definitive rejection. Ambiguous effects always go to reconciliation. */
export function recoveryPolicy(code: string): RecoveryPolicy {
  return Object.hasOwn(policies, code) ? policies[code] : "read_only";
}

export function recoveryGuidance(code: string): string {
  switch (recoveryPolicy(code)) {
    case "refresh_same_target":
      return "Relis le panier et le catalogue. Une nouvelle tentative exige un refus définitif avant toute écriture et une identification certaine du même article, de la même variante et de la même quantité, dans les conditions déjà autorisées. Une correspondance incertaine demande une précision du client.";
    case "offer_alternatives":
      if (code === "delivery_method_changed")
        return "Relis les modes de livraison compatibles et laisse le client choisir parmi les options actuelles.";
      return code === "slot_unavailable"
        ? "Consulte les créneaux actuels de la région, présente les choix compatibles et laisse le client sélectionner le nouveau créneau."
        : "Consulte le catalogue actuel et, pour une question de disponibilité, le stock régional de la variante. Présente les options trouvées avec leurs prix et demande au client de choisir avant toute substitution.";
    case "preserve_constraints":
      return "Garde le plafond, la livraison, les quantités et les autres conditions du client. Consulte les prix actuels pour présenter une solution compatible. Toute modification des conditions ou opération que la boutique ne peut pas garantir demande une nouvelle décision du client.";
    case "read_only":
      if (
        code === "customer_link_required" ||
        code === "authentication_required"
      ) {
        return "Indique comment reconnecter le compte sur le parcours sécurisé. Les actions sur ce panier reprennent après authentification.";
      }
      if (
        code === "checkout_review_required" ||
        code === "basket_needs_review"
      ) {
        return "Relis le panier et sa préparation au paiement. Présente les changements au client avant une nouvelle décision de commande.";
      }
      if (code === "ambiguous_line" || code === "invalid_quantity") {
        return "Relis les lignes du panier et demande la variante ou la quantité exacte. Attends la précision du client.";
      }
      return "Vérifie uniquement les données accessibles en lecture. Indique le point bloquant et demande la précision nécessaire pour poursuivre.";
  }
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(value);
const clean = (s: string) =>
  s
    .replace(/[\p{Cc}\p{Cf}«»]+/gu, " ")
    .trim()
    .slice(0, 100);
const uncertain = "La boutique n’a pas confirmé l’issue de cette demande.";
const unverified =
  "La relecture du panier est indisponible. Vérifie son état avant une nouvelle tentative.";

function cartOverview(cart: Cart): string {
  if (!cart.lines.length)
    return "Le panier relu ne contient aucune ligne de produit.";
  return cart.lines.length === 1
    ? "Le panier relu contient une ligne de produit."
    : "Le panier relu contient " + cart.lines.length + " lignes de produits.";
}

function quantityObservation(
  lines: CartLine[],
  raw: unknown,
): string | undefined {
  const args = object(raw);
  const productId = args.productId ?? object(args.ref).productId;
  const optionIds = args.optionIds;
  if (
    !identifier(productId) ||
    !Array.isArray(optionIds) ||
    optionIds.length > 32 ||
    !optionIds.every(identifier) ||
    new Set(optionIds).size !== optionIds.length
  )
    return undefined;
  const selected = [...optionIds].sort();
  const variants = lines.filter((line) => line.productId === productId);
  const matching = variants.filter(
    (line) =>
      line.optionIds.length === selected.length &&
      [...line.optionIds].sort().every((id, i) => id === selected[i]),
  );
  const name = clean(variants[0]?.name || "");
  const label = name ? "« " + name + " »" : "Cet article";
  if (!matching.length)
    return name
      ? label +
          " figure dans le panier avec d’autres options. La variante demandée en est absente."
      : "La variante demandée est absente du panier relu.";
  if (matching.length > 1)
    return (
      label +
      " correspond à plusieurs lignes pour ces options. Le détail du panier permettra de les distinguer."
    );
  return (
    label +
    (selected.length ? ", avec les options demandées" : "") +
    " : quantité actuellement enregistrée, " +
    matching[0].quantity +
    "."
  );
}

async function observedInvoice(ctx: RecoveryContext): Promise<string> {
  const prefix = "La boutique n’a pas confirmé cette tentative de commande.";
  if (ctx.history) {
    try {
      const result = await ctx.history(null);
      if (result.basis === "latest_order" && result.orders.length === 1) {
        const latest = result.orders[0];
        const number = Number.isSafeInteger(latest.orderNumber)
          ? String(latest.orderNumber)
          : identifier(latest.orderId)
            ? latest.orderId
            : null;
        const date =
          latest.deliveryDate && /^\d{4}-\d{2}-\d{2}$/.test(latest.deliveryDate)
            ? " (livraison prévue le " + latest.deliveryDate + ")"
            : "";
        const reference = number
          ? " porte le numéro " + number
          : " figure dans ton historique";
        return (
          prefix +
          " La dernière commande enregistrée sur ton compte" +
          reference +
          date +
          ". Son lien avec cette tentative reste à vérifier avant tout nouvel envoi."
        );
      }
      if (result.basis === "latest_order" && result.orders.length === 0) {
        return (
          prefix +
          " Aucune commande n’apparaît dans l’historique consulté. Vérifie son évolution avant tout nouvel envoi."
        );
      }
    } catch {
      // A checkout can have reached the shop even if a different read service is unavailable.
    }
  }
  try {
    const cart = await ctx.commerce.getCart();
    return (
      prefix +
      " " +
      cartOverview(cart) +
      " La situation de la commande reste à vérifier dans ton historique avant tout nouvel envoi."
    );
  } catch {
    return (
      prefix +
      " Le panier et l’historique sont indisponibles. Vérifie tes commandes avant tout nouvel envoi."
    );
  }
}

/** Only customer-scoped reads. A matching current state cannot prove which writer produced it. */
export async function reconcileUnknown(
  ctx: RecoveryContext,
  name: string,
  args: unknown,
): Promise<string> {
  if (name === "confirm_order_cancellation") {
    const target = object(args);
    try {
      if (ctx.commerce.cancellation && typeof target.orderNumber === "number") {
        const seen = await ctx.commerce.cancellation.lookup({orderNumber: target.orderNumber, deliveryDate: null});
        const exact = seen.orders.find(o => o.orderNumber === target.orderNumber && o.orderId === target.orderId);
        if (exact?.status === "canceled") return cancellationReceipt(exact);
      }
    } catch { /* The order mutation is never replayed on an uncertain acknowledgement. */ }
    return "Je n’ai pas pu confirmer l’annulation de la commande. Je peux revérifier son état.";
  }
  if (name === "place_invoice_order") return observedInvoice(ctx);
  let cart: Cart;
  try {
    cart = await ctx.commerce.getCart();
  } catch {
    return uncertain + " " + unverified;
  }

  if (name === "set_delivery_slot") {
    const date =
      cart.estimatedDeliveryDate && clean(cart.estimatedDeliveryDate);
    return (
      uncertain +
      " " +
      (date
        ? "La livraison actuellement inscrite dans le panier est le " +
          date +
          "."
        : "Le panier relu n’indique aucune date de livraison.")
    );
  }
  if (
    name === "add_cart_item" ||
    name === "remove_cart_item" ||
    name === "set_cart_quantity"
  ) {
    const observation = quantityObservation(cart.lines, args);
    return uncertain + " " + (observation ?? cartOverview(cart));
  }
  if (name === "add_cart_selection" || name === "replace_cart_selection") {
    const lines = object(args).lines;
    if (Array.isArray(lines) && lines.length > 0 && lines.length <= 24) {
      const observations = lines.map(
        (line, i) =>
          "Ligne " +
          (i + 1) +
          " — " +
          (quantityObservation(cart.lines, line) ?? "Variante à préciser."),
      );
      return [
        uncertain,
        cartOverview(cart),
        "État actuel des produits de la sélection :",
        ...observations,
      ].join("\n");
    }
  }
  return uncertain + " " + cartOverview(cart);
}

const catalogueFailures = new Set([
  "invalid_options",
  "product_unavailable",
  "stock_unavailable",
  "out_of_stock",
  "line_not_found",
  "invalid_reference",
  "unknown_product",
]);

/** Return current menu choices. The live catalogue establishes eligibility for display,
 * while facts such as regional stock still require their own read before being claimed. */
export async function findAlternatives(
  ctx: Pick<ToolContext, "commerce" | "catalog" | "known" | "onActivity">,
  code: string,
  effect: Record<string, unknown> | undefined,
): Promise<ProductSummary[]> {
  if (!effect || !catalogueFailures.has(code)) return [];
  const sources = Array.isArray(effect.lines)
    ? effect.lines.map(object)
    : [effect];
  const ids = sources.map(
    (line) => line.productId ?? object(line.ref).productId,
  );
  if (!ids.length || !ids.every(identifier) || new Set(ids).size !== 1)
    return [];
  const original = ids[0];
  // The supplied effect may contain free text. Retrieve the name by its known ID.
  const name = (
    ctx.catalog.get(original)?.name || ctx.known.get(original)
  )?.trim();
  if (!name) return [];
  let current: ProductSummary[];
  try {
    ctx.onActivity?.("catalog");
    current = await ctx.commerce.searchCatalog(name, 6);
  } catch {
    return [];
  }
  const candidates: ProductSummary[] = [];
  const seen = new Set<string>();
  for (const product of current) {
    if (
      !identifier(product.productId) ||
      !product.name.trim() ||
      seen.has(product.productId)
    )
      continue;
    // An unavailable option is best resolved by showing this SKU's freshly verified options.
    if (product.productId === original && code !== "invalid_options") continue;
    seen.add(product.productId);
    ctx.catalog.set(product.productId, product);
    ctx.known.set(product.productId, product.name);
    candidates.push(product);
    if (candidates.length === 5) break;
  }
  return candidates;
}
