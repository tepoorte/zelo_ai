import assert from "node:assert/strict";
import test from "node:test";
import {
  findAlternatives,
  recoveryGuidance,
  recoveryPolicy,
  reconcileUnknown,
} from "../src/agent/recovery.js";
import type { Cart, Commerce, ProductSummary } from "../src/commerce/types.js";
import type { HistoryLookup } from "../src/commerce/order-history.js";

const cart: Cart = {
  currency: "CHF",
  totalCents: 1300,
  paymentMethod: "invoice",
  estimatedDeliveryDate: "20-11-2026 09:00",
  lines: [
    {
      productId: "rye",
      name: "Pain de seigle",
      quantity: 1,
      optionIds: [],
      unitPriceCents: 400,
    },
    {
      productId: "rye",
      name: "Pain de seigle",
      quantity: 3,
      optionIds: ["toast", "slice"],
      unitPriceCents: 450,
    },
  ],
};
// Make every other dependency throw, so each test also enforces that no writes were retried.
function context(
  snapshot: Cart | Error,
  history?: (date: string | null) => Promise<HistoryLookup>,
) {
  const calls: string[] = [];
  const commerce = new Proxy({} as Commerce, {
    get: (_, key) => {
      return async () => {
        calls.push(String(key));
        assert.equal(key, "getCart");
        if (snapshot instanceof Error) throw snapshot;
        return snapshot;
      };
    },
  });
  return { ctx: { commerce, history }, calls };
}

test("ambiguous mutation reads the exact product+options and reports observed quantity without claiming authorship", async () => {
  const { ctx, calls } = context(cart);
  const found = await reconcileUnknown(ctx, "add_cart_item", {
    productId: "rye",
    quantity: 2,
    optionIds: ["slice", "toast"],
  });
  assert.match(found, /Pain de seigle/);
  assert.match(found, /enregistrée, 3/);
  assert.doesNotMatch(found, /ajouté|commande confirmée/i);
  const missing = await reconcileUnknown(ctx, "remove_cart_item", {
    ref: { productId: "rye" },
    optionIds: ["crust"],
  });
  assert.match(missing, /d’autres options/);
  assert.match(missing, /variante demandée en est absente/);
  const unresolved = await reconcileUnknown(ctx, "add_cart_item", {
    ref: { shownPosition: 2 },
    optionIds: [],
  });
  assert.match(unresolved, /2 lignes/);
  assert.doesNotMatch(unresolved, /Pain de seigle/);
  assert.deepEqual(calls, ["getCart", "getCart", "getCart"]);
});

test("reads slot, empty product lines and partial batch without re-applying mutations", async () => {
  const { ctx, calls } = context(cart);
  const slot = await reconcileUnknown(ctx, "set_delivery_slot", {
    slotId: "slot-A",
  });
  assert.match(slot, /20-11-2026 09:00/);
  assert.doesNotMatch(slot, /créneau confirmé|slot-A/i);
  const batch = await reconcileUnknown(ctx, "add_cart_selection", {
    lines: [
      { productId: "rye", optionIds: [] },
      { productId: "tea", optionIds: [] },
    ],
  });
  assert.match(batch, /Ligne 1 .*enregistrée, 1/);
  assert.match(batch, /Ligne 2 .*absente/);
  assert.deepEqual(calls, ["getCart", "getCart"]);
  const empty = await reconcileUnknown(
    context({ ...cart, lines: [] }).ctx,
    "clear_cart",
    {},
  );
  assert.match(empty, /aucune ligne de produit/);
  assert.doesNotMatch(empty, /vidé/);
  const blocked = await reconcileUnknown(
    context(new Error("private upstream")).ctx,
    "clear_cart",
    {},
  );
  assert.match(blocked, /indisponible/);
  assert.doesNotMatch(blocked, /private/);
});

test("an unrelated latest order is never attributed to an ambiguous purchase", async () => {
  let historyReads = 0;
  const { ctx, calls } = context(cart, async (date) => {
    historyReads++;
    assert.equal(date, null);
    return {
      basis: "latest_order",
      deliveryDate: null,
      truncated: false,
      orders: [
        {
          orderId: "other",
          orderNumber: 102,
          deliveryDate: "2026-11-20",
          hasManualItems: false,
          lines: [],
        },
      ],
    };
  });
  const reply = await reconcileUnknown(ctx, "place_invoice_order", {
    quoteRef: "other",
    orderId: "other",
  });
  assert.match(reply, /dernière commande enregistrée.*102/);
  assert.match(reply, /lien avec cette tentative reste à vérifier/);
  assert.doesNotMatch(
    reply,
    /confirmée sur facture|commande passée|paiement confirmé/i,
  );
  assert.equal(historyReads, 1);
  assert.deepEqual(calls, []);
  const failed = context(cart, async () => {
    throw new Error("hidden");
  });
  assert.match(
    await reconcileUnknown(failed.ctx, "place_invoice_order", {}),
    /situation de la commande reste à vérifier/,
  );
  assert.deepEqual(failed.calls, ["getCart"]);
});

test("definitive refusals preserve commercial constraints and require live checks for alternatives", () => {
  assert.equal(recoveryPolicy("line_not_found"), "refresh_same_target");
  assert.match(
    recoveryGuidance("line_not_found"),
    /même article.*même variante.*même quantité/,
  );
  for (const code of [
    "out_of_stock",
    "invalid_options",
  ]) {
    assert.equal(recoveryPolicy(code), "offer_alternatives");
    assert.match(
      recoveryGuidance(code),
      /catalogue actuel.*stock régional.*choisir/,
    );
  }
  assert.match(recoveryGuidance("slot_unavailable"), /créneaux actuels/);
  for (const code of [
    "delivered_quote_unavailable",
    "binding_price_unavailable",
    "selection_constraint_unsupported",
  ]) {
    assert.equal(recoveryPolicy(code), "preserve_constraints");
    assert.match(recoveryGuidance(code), /plafond.*livraison/);
  }
  assert.equal(recoveryPolicy("unknown_code"), "read_only");
  assert.equal(recoveryPolicy("__proto__"), "read_only");
});

test("a definitive refusal searches current options by verified former name and exposes actual alternatives", async () => {
  const base: ProductSummary = {
    productId: "rye",
    name: "Pain de seigle",
    description: "",
    size: "",

    priceBasis: "piece",
    unitPriceCents: 500,
    referenceWeight: null,
    referenceWeightUnit: null,
    options: [],
  };
  const alt = {
    ...base,
    productId: "campagne",
    name: "Pain de campagne",
    options: [
      { optionId: "fin", name: "Tranche fine", groupId: null, extraCents: 10 },
    ],
  };
  const q: string[] = [];
  const { ctx, calls } = context(cart);
  const commerce = {
    ...ctx.commerce,
    searchCatalog: async (term: string, limit?: number) => {
      q.push(term);
      assert.equal(limit, 6);
      return [base, alt, alt];
    },
  } as Commerce;
  const scope = {
    commerce,
    known: new Map([["rye", base.name]]),
    catalog: new Map<string, ProductSummary>(),
  };
  const result = await findAlternatives(scope, "out_of_stock", {
    productId: "rye",
    name: "texte arbitraire",
  });
  assert.deepEqual(q, ["Pain de seigle"]);
  assert.deepEqual(result, [alt]);
  assert.deepEqual(scope.catalog.get("campagne")?.options, alt.options);
  assert.equal(scope.known.get("campagne"), "Pain de campagne");
  assert.deepEqual(
    await findAlternatives(scope, "invalid_options", { productId: "rye" }),
    [base, alt],
  );
  assert.deepEqual(calls, []);
});

test("unverified names, hard ceilings, mixed selections and failed searches yield no fabricated alternative", async () => {
  const { ctx } = context(cart);
  let reads = 0;
  const scope = {
    commerce: {
      ...ctx.commerce,
      searchCatalog: async () => {
        reads++;
        throw new Error("x");
      },
    } as Commerce,
    known: new Map([["rye", "Pain de seigle"]]),
    catalog: new Map<string, ProductSummary>(),
  };
  for (const [code, effect] of [
    ["delivered_quote_unavailable", { productId: "rye" }],
    ["slot_unavailable", { productId: "rye" }],
    ["out_of_stock", { name: "Abricots", productId: "unknown" }],
    ["out_of_stock", { lines: [{ productId: "rye" }, { productId: "x" }] }],
  ] as const)
    assert.deepEqual(await findAlternatives(scope, code, effect), []);
  assert.equal(reads, 0);
  assert.deepEqual(
    await findAlternatives(scope, "out_of_stock", { productId: "rye" }),
    [],
  );
  assert.equal(reads, 1);
  assert.equal(scope.catalog.size, 0);
});
