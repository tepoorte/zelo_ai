import { readFileSync } from "node:fs";
import { z } from "zod";

const idList = z
  .array(z.string().regex(/^[A-Za-z0-9_-]{1,100}$/))
  .refine(
    (ids) => new Set(ids).size === ids.length,
    "Les identifiants doivent être uniques.",
  );
const leadDays = z.number().int().min(0).max(365);
const policySchema = z.strictObject({
  catalog: z.strictObject({
    excludedCategoryIds: idList,
    excludedProductIds: idList,
  }),
  delivery: z.strictObject({
    timeZone: z.string().min(1),
    cutoffLocalTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    leadDaysBeforeCutoff: leadDays,
    leadDaysAtOrAfterCutoff: leadDays,
  }),
});

export function parseShopPolicy(input: unknown) {
  const result = policySchema.safeParse(input);
  if (!result.success) {
    const fields = result.error.issues.map(
      (issue) => issue.path.join(".") || "racine",
    );
    throw new Error(
      "Configuration de la boutique invalide : " + fields.join(", "),
    );
  }
  const { catalog, delivery } = result.data;
  if (delivery.leadDaysAtOrAfterCutoff < delivery.leadDaysBeforeCutoff) {
    throw new Error(
      "Le délai après l’heure limite doit être au moins égal au délai précédent.",
    );
  }
  let localClock: Intl.DateTimeFormat;
  try {
    localClock = new Intl.DateTimeFormat("en-GB", {
      timeZone: delivery.timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  } catch {
    throw new Error(
      "Fuseau horaire invalide dans la configuration de la boutique.",
    );
  }

  const [hour, minute] = delivery.cutoffLocalTime.split(":").map(Number);
  const excludedProducts = new Set(catalog.excludedProductIds);
  const excludedCategories = new Set(catalog.excludedCategoryIds);
  return Object.freeze({
    excludesProduct: (id: string) => excludedProducts.has(id),
    excludesCategory: (id: string) => excludedCategories.has(id),
    delivery: Object.freeze({
      ...delivery,
      localClock,
      cutoffMinute: hour * 60 + minute,
    }),
  });
}

export type ShopPolicy = ReturnType<typeof parseShopPolicy>;

export function loadShopPolicy(file: string | URL): ShopPolicy {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(
      "Fichier de configuration de la boutique illisible ou JSON invalide : " +
        file.toString(),
    );
  }
  return parseShopPolicy(json);
}

// Fail at startup on missing or malformed policy. Empty, explicitly configured
// exclusions are valid. No fallback can silently expose a prohibited category.
export const shopPolicy = loadShopPolicy(
  process.env.ZELO_SHOP_POLICY_FILE?.trim() ||
    new URL("../../config/shop-policy.json", import.meta.url),
);
