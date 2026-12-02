import { CommerceError, type Cart, type ItemQuote } from "../commerce/types.js";
import type { ToolContext } from "./tools.js";

interface SelectionLine {
  productId: string;
  quantity: number;
  optionIds: string[];
}
interface SelectionConstraints {
  atomic: boolean;
  deliveredCeilingCents: number | null;
  goodsCeilingCents: number | null;
}
interface ConfirmedLine extends SelectionLine {
  name: string;
}

const validId = (id: string) =>
  typeof id === "string" && /^[a-zA-Z0-9_-]{1,100}$/.test(id);
const sameIds = (left: string[], right: string[]) =>
  left.length === right.length &&
  [...left].sort().every((value, index) => value === right[index]);

async function verifySelection(
  ctx: ToolContext,
  lines: SelectionLine[],
  constraints: SelectionConstraints,
  minLines: number,
) {
  if (
    !constraints ||
    constraints.atomic !== false ||
    constraints.deliveredCeilingCents !== null ||
    constraints.goodsCeilingCents !== null ||
    Object.keys(constraints).some(
      (key) =>
        !["atomic", "deliveredCeilingCents", "goodsCeilingCents"].includes(key),
    )
  ) {
    throw new CommerceError(
      "selection_constraint_unsupported",
      "Ces ajouts sont indépendants. Une condition commune, un plafond ferme ou un achat tout ou rien exige une vérification atomique par la boutique.",
    );
  }
  if (!Array.isArray(lines) || lines.length < minLines || lines.length > 24) {
    throw new CommerceError(
      "invalid_selection",
      `Choisis entre ${minLines} et 24 lignes pour cette sélection.`,
    );
  }
  const seen = new Set<string>();
  const requested = lines.map((line) => {
    if (
      !line ||
      !validId(line.productId) ||
      !ctx.known.get(line.productId) ||
      !Number.isSafeInteger(line.quantity) ||
      line.quantity < 1 ||
      line.quantity > 99 ||
      !Array.isArray(line.optionIds) ||
      line.optionIds.length > 30 ||
      line.optionIds.some((key) => !validId(key)) ||
      new Set(line.optionIds).size !== line.optionIds.length
    ) {
      throw new CommerceError(
        "invalid_selection",
        "Vérifie le produit, ses options et sa quantité avant de l’ajouter.",
      );
    }
    const options = [...line.optionIds].sort();
    const key = JSON.stringify([line.productId, options]);
    if (seen.has(key))
      throw new CommerceError(
        "duplicate_selection_line",
        "La même variante apparaît deux fois. Regroupe sa quantité.",
      );
    seen.add(key);
    return {
      productId: line.productId,
      quantity: line.quantity,
      optionIds: options,
    };
  });

  let quotes: ItemQuote[];
  if (ctx.commerce.quoteItems) {
    quotes = await ctx.commerce.quoteItems(requested, { forBasket: true });
  } else {
    // Alternative adapters may only expose single-item reads. Never pipeline writes.
    quotes = [];
    for (const line of requested)
      quotes.push(
        await ctx.commerce.quoteItem(
          line.productId,
          line.quantity,
          line.optionIds,
          { forBasket: true },
        ),
      );
  }
  if (!Array.isArray(quotes) || quotes.length !== requested.length) {
    throw new CommerceError(
      "selection_quote_invalid",
      "La boutique n’a pas vérifié toutes les lignes.",
    );
  }
  return requested.map((line, index) => {
    const q = quotes[index];
    if (
      !q ||
      q.productId !== line.productId ||
      q.quantity !== line.quantity ||
      q.currency !== "CHF" ||
      typeof q.name !== "string" ||
      !q.name.trim() ||
      q.name !== ctx.known.get(line.productId) ||
      !Array.isArray(q.optionIds) ||
      !sameIds(q.optionIds, line.optionIds)
    ) {
      throw new CommerceError(
        "selection_quote_invalid",
        "Un produit ou une variante a changé. Vérifie à nouveau la sélection.",
      );
    }
    const catalog = ctx.catalog.get(line.productId);
    if (
      catalog &&
      line.optionIds.some(
        (key) => !catalog.options.some((o) => o.optionId === key),
      )
    ) {
      throw new CommerceError(
        "invalid_options",
        "Une option ne figure pas dans la sélection proposée. Vérifie la variante.",
      );
    }
    const labels = line.optionIds.map(
      (key) => catalog?.options.find((o) => o.optionId === key)?.name || key,
    );
    return {
      ...line,
      name: q.name,
      optionNames: labels,
      unitPriceCents: q.unitPriceCents,
      priceBasis: q.priceBasis,
    };
  });
}

type VerifiedLine = Awaited<ReturnType<typeof verifySelection>>[number];

function matchesSelection(cart: Cart, expected: SelectionLine[]): boolean {
  return cart.lines.length === expected.length && expected.every(line => cart.lines.some(saved =>
    saved.productId === line.productId && saved.quantity === line.quantity && sameIds(saved.optionIds, line.optionIds)));
}

async function appendVerified(
  ctx: ToolContext,
  verified: VerifiedLine[],
  replacement: boolean,
): Promise<{ confirmed: ConfirmedLine[]; cart: Cart }> {
  const confirmed: ConfirmedLine[] = [];
  const receipts: string[] = [];
  let cart: Cart | undefined;
  const precedingReceipt = ctx.receipt ? ctx.receipt + " " : "";
  for (const line of verified) {
    try {
      cart = await ctx.commerce.addItem(
        line.productId,
        line.quantity,
        line.optionIds,
      );
      const saved = cart.lines.filter(
        (l) =>
          l.productId === line.productId &&
          sameIds(l.optionIds, line.optionIds),
      );
      if (saved.length !== 1 || saved[0].quantity < line.quantity ||
          (replacement && saved[0].quantity !== line.quantity)) {
        throw new CommerceError(
          "effect_unknown",
          "La boutique n’a pas confirmé la dernière ligne. Vérifie le panier avant de reprendre.",
        );
      }
    } catch (err) {
      ctx.failedProduct = {
        productId: line.productId,
        quantity: line.quantity,
        optionIds: line.optionIds,
      };
      if (err instanceof CommerceError) throw err;
      throw new CommerceError(
        "effect_unknown",
        "La dernière modification reste à vérifier dans le panier.",
      );
    }
    confirmed.push({
      productId: line.productId,
      name: line.name,
      quantity: line.quantity,
      optionIds: line.optionIds,
    });
    const options = line.optionNames.length
      ? " (" + line.optionNames.join(", ") + ")"
      : "";
    receipts.push(line.quantity + " × " + line.name + options);
    ctx.receipt = precedingReceipt + "Ajouts confirmés : " + receipts.join(" ; ") + ".";
    if (replacement && !matchesSelection(cart, confirmed)) {
      throw new CommerceError("effect_unknown", "Le panier retourné par la boutique diffère de la sélection en cours. Relis son contenu.");
    }
  }
  if (!cart)
    throw new CommerceError("invalid_selection", "Aucune ligne à ajouter.");
  for (const line of cart.lines) ctx.known.set(line.productId, line.name);
  return { confirmed, cart };
}

export async function addSelection(ctx: ToolContext, lines: SelectionLine[], constraints: SelectionConstraints) {
  const verified = await verifySelection(ctx, lines, constraints, 2);
  await ctx.guard("add_cart_selection", { lines: verified, constraints });
  return appendVerified(ctx, verified, false);
}

export async function replaceSelection(
  ctx: ToolContext,
  lines: SelectionLine[],
  constraints: SelectionConstraints,
  excludeCurrentProducts: boolean,
) {
  const verified = await verifySelection(ctx, lines, constraints, 1);
  const previousCart = await ctx.commerce.getCart();
  if (excludeCurrentProducts) {
    const currentIds = new Set(previousCart.lines.map(line => line.productId));
    const overlap = verified.filter(line => currentIds.has(line.productId));
    if (overlap.length) {
      return {
        status: "selection_overlaps_cart", cartChanged: false,
        overlappingProducts: overlap.map(({ productId, name }) => ({ productId, name })),
        excludedProductIds: [...currentIds],
        guidance: "La demande exige des produits différents de ceux du panier actuel. Choisis d’autres références du catalogue en respectant les critères délégués, puis soumets de nouveau la sélection complète.",
      };
    }
  }
  if (matchesSelection(previousCart, verified)) {
    return { status: "already_matches", cart: previousCart };
  }

  ctx.onActivity?.("basket");
  await ctx.guard("replace_cart_selection", { previousCart, lines: verified, constraints, excludeCurrentProducts });
  let empty: Cart;
  try {
    empty = await ctx.commerce.clearCart(previousCart);
  } catch (error) {
    if (error instanceof CommerceError) throw error;
    throw new CommerceError("effect_unknown", "La boutique n’a pas confirmé le vidage. Relis le panier.");
  }
  if (empty.lines.length) {
    throw new CommerceError("effect_unknown", "La boutique n’a pas confirmé le vidage. Relis le panier.");
  }
  if (previousCart.lines.length) ctx.receipt = "Le vidage du panier a été confirmé.";
  const { confirmed } = await appendVerified(ctx, verified, true);
  let cart: Cart;
  try {
    cart = await ctx.commerce.getCart();
  } catch {
    throw new CommerceError("effect_unknown", "La relecture du panier après les ajouts est indisponible.");
  }
  if (!matchesSelection(cart, verified)) {
    throw new CommerceError("effect_unknown", "La boutique a retourné un panier différent des quantités et variantes demandées.");
  }
  return { status: "replaced", confirmed, cart };
}
