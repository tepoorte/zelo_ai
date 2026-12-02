import type { Commerce } from "../commerce/types.js";
import type { Authorization } from "./provider.js";

const francs = new Intl.NumberFormat("fr-CH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** A refusal can skip only its own add, on fresh facts for that exact variant. */
export async function verifySkippedAdd(
  commerce: Commerce, effect: Record<string, unknown>, scope: string, condition: NonNullable<Authorization["skipCondition"]>,
): Promise<{ productId: string; remainder: string; message: string } | undefined> {
  const { conditionQuote, remainingQuote, threshold, kind } = condition;
  const first = scope.indexOf(conditionQuote);
  if (!conditionQuote.trim() || !remainingQuote.trim() || conditionQuote.trim() === remainingQuote.trim() || first < 0 ||
      scope.indexOf(remainingQuote, first + conditionQuote.length) < 0 || !Number.isSafeInteger(threshold) || threshold < 0)
    return;
  const { productId, optionIds, quantity } = effect;
  if (typeof productId !== "string" || !Array.isArray(optionIds) || !optionIds.every(id => typeof id === "string") ||
      typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity < 1 || effect.deliveredTotalBelowCents != null)
    return;
  const sameVariant = (value: {productId: string; optionIds: string[]}) => value.productId === productId &&
    JSON.stringify([...value.optionIds].sort()) === JSON.stringify([...optionIds].sort());
  let reason: string;
  if (kind === "stock_below_minimum") {
    if (effect.unitMinCents != null || effect.unitMaxCents != null) return;
    const stock = await commerce.getStock(productId, optionIds);
    if (!sameVariant(stock) || stock.status !== "counted" || stock.basis !== "storefront_inventory" ||
        stock.count === null || !Number.isFinite(stock.count) || stock.count < 0 || stock.count >= threshold)
      return;
    reason = "le stock sur place est de " + stock.count + " pour un minimum demandé de " + threshold;
  } else {
    const maximum = kind === "unit_price_above_maximum";
    if (maximum ? effect.unitMaxCents !== threshold || effect.unitMinCents != null :
      effect.unitMinCents !== threshold || effect.unitMaxCents != null) return;
    const quote = await commerce.quoteItem(productId, quantity, optionIds);
    const price = quote.unitPriceCents;
    if (!sameVariant(quote) || quote.quantity !== quantity || quote.currency !== "CHF" || quote.priceBasis !== "piece" ||
        price === null || !Number.isSafeInteger(price) || price < 0 || (maximum ? price <= threshold : price >= threshold))
      return;
    reason = "le prix unitaire vérifié est de " + francs.format(price / 100) + " CHF, " +
      (maximum ? "au-dessus du maximum" : "en dessous du minimum") + " de " + francs.format(threshold / 100) + " CHF";
  }
  const name = typeof effect.name === "string" && effect.name.trim() ? effect.name : productId;
  return { productId, remainder: remainingQuote, message: "Ajout ignoré pour " + name + " car " + reason + "." };
}
