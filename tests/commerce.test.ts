import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CommerceError,
  SwissdataCommerce,
  type CommercePrincipal,
} from "../src/commerce/index.js";
import { minimumDeliveryDate } from "../src/commerce/delivery.js";

const config = {
  guardedInvoice: true,
  baseUrl: "https://api.example.test/v1",
  shopId: "shop1",
  apiKey: "test-only",
  country: "CHE",
  storefrontBasketUrl: "https://shop.example.test/checkout",
};
const logged: CommercePrincipal = {
  kind: "customer",
  accessToken: "user-fixture",
};
const price = {
  countryCode: "CHE",
  price: 10,
  discountLabel: "promo",
  discount: 8,
  vat: 0.025,
};
const bread = {
  id: "bread",
  type: "sell",
  name: "Pain de seigle",
  categories: [],
  availableRegions: [],
  optionsIds: ["sliced"],
  availableOptions: [
    {
      id: "sliced",
      name: "Tranché",
      price: { ...price, price: 1, discount: 0.5, vat: 0 },
    },
  ],
  price,
};
const address = { street: "Test", zip: "1000", city: "Test", country: "CHE" };
const fiat = {
  id: "cart",
  _updatedAt: "2026-11-22T08:00:00.000Z",
  country: "ch",
  currency: "CHF",
  status: "basket",
  customerId: "alice",
  region: "west",
  paymentMethod: "invoice",
  totalPriceTTC: 16.4,
  acceptedTermsDate: "20-11-2026",
  billingAddress: address,
  deliveryAddress: address,
  deliverySlotId: "fri",
  estimatedDeliveryDate: "24-04-2099 08:00",
  deliveryType: "delivery",
  products: [
    {
      productId: "bread",
      product: { name: "Pain de seigle" },
      quantity: 2,
      optionsIds: [],
      productAndOptionsPaidPriceTTC: 8.2,
    },
  ],
};
type Data = Record<string, unknown>;
type Call = {
  path: string;
  method: string;
  params: URLSearchParams;
  auth?: string;
  shopSession?: string;
  body?: Data;
};
function setup(
  principal: CommercePrincipal = logged,
  custom?: (call: Call) => unknown,
  guardedInvoice = true,
) {
  const calls: Call[] = [];
  const fetcher: typeof fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const call: Call = {
      path: url.pathname,
      method: init.method ?? "GET",
      params: url.searchParams,
      auth: new Headers(init.headers).get("authorization") || undefined,
      shopSession: new Headers(init.headers).get("x-zelo-customer-session") || undefined,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    assert.equal(call.params.get("apiKey"), config.apiKey);
    let payload: unknown = custom?.(call);
    if (payload === undefined) {
      if (call.path.endsWith("/product"))
        payload = [
          bread,
          { ...bread, id: "banned", categories: ["demo-excluded-category-2"] },
        ];
      else if (call.path.endsWith("/country"))
        payload = [{ id: "ch", countryCode: "CHE", currency: "CHF" }];
      else if (call.path.endsWith("/order") && call.method === "GET")
        payload = [fiat];
      else if (call.path.endsWith("/delivery-slot"))
        payload = [
          {
            id: "fri",
            region: "west",
            deliveryTypeId: "delivery",
            date: "24-04-2099",
            timeStart: 480,
            timeEnd: 600,
            isAvailable: true,
            ordersIds: ["secret"],
          },
          {
            id: "closed",
            region: "west",
            deliveryTypeId: "delivery",
            date: "24-04-2099",
            timeStart: 900,
            timeEnd: 920,
            isAvailable: false,
          },
          {
            id: "wrongRegion",
            region: "east",
            deliveryTypeId: "delivery",
            date: "24-04-2099",
            timeStart: 900,
            timeEnd: 920,
            isAvailable: true,
          },
        ];
      else if (call.path.endsWith("/delivery-type"))
        payload = [{ id: "delivery", useDeliverySlots: true }];
      else if (call.path.endsWith("/review-invoice"))
        payload = {
          expectedStateHash: "a".repeat(64),
          expectedUpdatedAt: "2026-11-22T08:00:00.000Z",
          expectedTotalCents: 1640,
          expectedCurrency: "CHF",
          expectedPaymentMethod: "invoice",
        };
      else if (call.path.endsWith("/shop1/"))
        payload = { paymentMethods: ["invoice", "credit-card"] };
      else throw Error("Unexpected endpoint: " + call.method + " " + call.path);
    }
    return payload instanceof Response ? payload : Response.json(payload);
  };
  return { shop: new SwissdataCommerce({ ...config, guardedInvoice }, principal, fetcher), calls };
}
const code = (expected: string) => (err: unknown) =>
  err instanceof CommerceError && err.code === expected;

test("public search filters store exclusions, returns VAT, discount and option prices and only public fields", async () => {
  const { shop, calls } = setup({ kind: "guest" });
  const found = await shop.searchCatalog("seigle");
  assert.deepEqual(
    found.map((p) => p.productId),
    ["bread"],
  );
  assert.equal(found[0].unitPriceCents, 820);
  assert.deepEqual(found[0].options[0], {
    optionId: "sliced",
    name: "Tranché",
    extraCents: 50,
    groupId: null,
  });
  assert.equal(calls[0].auth, undefined);
  const quote = await shop.quoteItem("bread", 2, ["sliced"]);
  assert.equal(quote.itemsTotalCents, 1740);
  assert.equal(quote.deliveredTotalCents, null);
  assert.ok(
    calls.every(
      (c) => c.method === "GET" && c.path === "/v1/shop/shop1/product",
    ),
  );
  await assert.rejects(shop.getCart(), code("authentication_required"));
});

test("cart reads never initialize a basket, expose addresses or change payment or delivery", async () => {
  const { shop, calls } = setup(logged, (c) =>
    c.path.endsWith("/order") ? [] : undefined,
  );
  assert.deepEqual((await shop.getCart()).lines, []);
  assert.ok(
    calls.every(
      (c) => c.method === "GET" && !c.path.includes("current-basket"),
    ),
  );
  assert.ok(calls.every((c) => c.auth === "Bearer user-fixture"));
});

test("a read-only saved basket preserves fetched option names in the order of its selected IDs", async () => {
  const product = { ...bread, availableOptions: [...bread.availableOptions, { id: "half", name: "Demi-pain" }] };
  const { shop, calls } = setup(logged, c => c.path.endsWith("/order")
    ? [{ ...fiat, products: [{ ...fiat.products[0], product, optionsIds: ["sliced", "half"] }] }]
    : undefined);
  const { lines: [line] } = await shop.getCart();
  assert.deepEqual(line.optionIds, ["half", "sliced"]);
  assert.deepEqual(line.optionNames, ["Demi-pain", "Tranché"]);
  assert.ok(calls.every(c => c.method === "GET"));
});

test("legacy WhatsApp identities without customer credentials cannot write product changes", async () => {
  let authorizations = 0;
  const wa: CommercePrincipal = {
    kind: "whatsapp",
    customerId: "alice",
    adminToken: async () => { authorizations++; return "server-test"; },
  };
  const { shop, calls } = setup(wa, (c) =>
    c.path.endsWith("/order")
      ? [
          { ...fiat, customerId: "bob", totalPriceTTC: 999 },
          { ...fiat, recurringId: "repeat", totalPriceTTC: 999 },
          fiat,
        ]
      : undefined,
  );
  assert.equal(authorizations, 0);
  await shop.searchCatalog("pain");
  assert.equal(authorizations, 0);
  assert.ok(calls.every((call) => call.auth === undefined));
  const beforeCart = calls.length;
  const cart = await shop.getCart();
  assert.equal(cart.totalCents, 1640);
  assert.ok(!JSON.stringify(cart).includes("billingAddress"));
  assert.equal(authorizations, 1);
  assert.equal(calls[beforeCart].auth, undefined);
  assert.equal(calls[beforeCart + 1].params.get("customerId"), "alice");
  assert.equal(calls[beforeCart + 1].auth, "Bearer server-test");
  await assert.rejects(
    shop.addItem("bread", 1, []),
    code("customer_link_required"),
  );
  assert.ok(calls.every((c) => c.method === "GET"));
});

test("a verified WhatsApp customer adds to their own basket using native customer pricing and a scoped session", async () => {
  const token = "zw1_" + "a".repeat(64);
  const principal: CommercePrincipal = { kind: "customer", channel: "whatsapp", customerId: "alice", accessToken: token };
  const { shop, calls } = setup(principal, c => {
    assert.equal(c.shopSession, token);
    assert.equal(c.auth, undefined);
    if (c.path.endsWith("/order")) return [{ ...fiat, id: "other-cart", customerId: "bob" }, fiat];
    if (c.method === "PUT") {
      assert.match(c.path, /\/order\/basket\/cart\/add\/bread\/1$/);
      return { ...fiat, products: [{ ...fiat.products[0], quantity: 3 }] };
    }
  });
  assert.equal((await shop.addItem("bread", 1, [])).lines[0]?.quantity, 3);
  assert.equal(calls.filter(c => c.method === "PUT").length, 1);
  assert.ok(calls.every(c => !c.path.includes("/admin/")));
});

test("a missing variant or an unverified delivered ceiling causes no writes, including basket initialization", async () => {
  const { shop, calls } = setup();
  await assert.rejects(
    shop.addItem("bread", 1, ["invalid"]),
    code("invalid_options"),
  );
  await assert.rejects(
    shop.addItem("bread", 1, [], { unitMaxCents: 819 }),
    code("price_outside_bounds"),
  );
  await assert.rejects(
    shop.addItem("bread", 1, [], { deliveredTotalBelowCents: 6000 }),
    code("delivered_quote_unavailable"),
  );
  await assert.rejects(
    shop.addItem("bread", 1, [], { unitMaxCents: 900 }),
    code("binding_price_unavailable"),
  );
  assert.ok(calls.every((c) => c.path.endsWith("/product")));
});

test("add uses the returned current customer basket and verified variant receipt", async () => {
  const { shop, calls } = setup(logged, (c) =>
    c.method === "PUT"
      ? {
          ...fiat,
          products: [
            ...fiat.products,
            {
              ...fiat.products[0],
              optionsIds: ["sliced"],
              quantity: 3,
              productAndOptionsPaidPriceTTC: 8.7,
            },
          ],
        }
      : undefined,
  );
  const result = await shop.addItem("bread", 3, ["sliced"]);
  assert.equal(result.lines[1].quantity, 3);
  const last = calls.at(-1)!;
  assert.equal(last.path, "/v1/shop/shop1/order/basket/cart/add/bread/3");
  assert.deepEqual(last.body, { optionsIds: ["sliced"] });
});

test("a physical inventory of zero still permits a regional catalog item to be quoted and added", async () => {
  for (const channel of ["web", "whatsapp"] as const) {
    const { shop, calls } = setup({ kind: "customer", accessToken: "user-fixture", channel }, c => {
      if (c.path.endsWith("/product")) return [{ ...bread, availableRegions: ["west"] }];
      if (c.path.endsWith("/count")) return { count: 0 };
      if (c.path.endsWith("/add/bread/3")) return {
        ...fiat,
        products: [...fiat.products, { ...fiat.products[0], optionsIds: ["sliced"], quantity: 3 }],
      };
    });
    assert.equal((await shop.getStock("bread", ["sliced"])).count, 0);
    const quoted = await shop.quoteItems([{ productId: "bread", quantity: 3, optionIds: ["sliced"] }], { forBasket: true });
    assert.equal(quoted[0]?.quantity, 3);
    const added = await shop.addItem("bread", 3, ["sliced"]);
    assert.deepEqual(added.lines.map(line => [line.productId, line.optionIds, line.quantity]), [["bread", [], 2], ["bread", ["sliced"], 3]]);
    assert.equal(calls.filter(c => c.path.endsWith("/count")).length, 1);
    assert.deepEqual(calls.filter(c => c.method === "PUT").map(c => c.path), ["/v1/shop/shop1/order/basket/cart/add/bread/3"]);
  }
});

function regionalBasket(principal: CommercePrincipal, initial: Data | null, initialized: Data = {}, profileRegion: string | null = "west") {
  const empty = { id: "cart", customerId: "alice", country: "ch", currency: "CHF", status: "basket", region: null, products: [] };
  let saved: Data | null = initial === null ? null : { ...empty, ...initial };
  return setup(principal, c => {
    if (c.path.endsWith("/product")) return [
      { ...bread, availableRegions: ["west"] }, { ...bread, id: "east-only", availableRegions: ["east"] },
    ];
    if (c.path.endsWith("/customer/current")) return { id: "alice", region: profileRegion };
    if (c.path.endsWith("/region")) return [{ id: "west", name: "Ouest" }];
    if (c.path.endsWith("/order")) return saved ? [saved] : [];
    if (c.path.endsWith("/current-basket")) return saved ??= { ...empty, ...initialized };
    if (c.path.endsWith("/order/cart") && c.method === "PUT" && saved) {
      Object.assign(saved, c.body);
      return saved;
    }
    const addition = /\/order\/basket\/cart\/add\/(bread|east-only)\/1$/.exec(c.path);
    if (addition && c.method === "PUT" && saved) {
      saved.products = [...(saved.products as Data[]), { ...fiat.products[0], productId: addition[1], quantity: 1 }];
      return saved;
    }
    return undefined;
  });
}

test("cart preflight prices every sellable product without regional filtering or inventory calls", async () => {
  const { shop, calls } = regionalBasket(logged, null);
  const lines = ["bread", "east-only"].map(productId => ({ productId, quantity: 1, optionIds: [] }));
  assert.equal((await shop.quoteItems(lines)).length, 2);
  assert.equal((await shop.quoteItems(lines, { forBasket: true })).length, 2);
  assert.ok(calls.every(c => c.path.endsWith("/product")));
  assert.ok(calls.every(c => c.method === "GET" && !c.path.endsWith("/count") && !c.path.endsWith("/current-basket")));
  const unrestricted = setup();
  assert.equal((await unrestricted.shop.quoteItem("bread", 1, [], { forBasket: true })).quantity, 1);
  await assert.rejects(unrestricted.shop.quoteItem("banned", 1, [], { forBasket: true }), code("product_unavailable"));
  assert.ok(unrestricted.calls.every(c => c.path.endsWith("/product")));
});

test("first regional item uses the profile and sets only the basket region before adding", async () => {
  for (const channel of ["web", "whatsapp"] as const) {
    for (const initial of [null, {}]) {
      const { shop, calls } = regionalBasket({ kind: "customer", accessToken: "user-fixture", channel }, initial);
      const cart = await shop.addItem("bread", 1, []);
      assert.equal(cart.lines[0]?.quantity, 1);
      assert.ok(calls.some(c => c.path.endsWith("/customer/current")));
      const effects = calls.filter(c => c.method === "PUT" || c.path.endsWith("/current-basket"));
      assert.deepEqual(effects.map(c => c.path.replace("/v1/shop/shop1/", "")), [
        ...(initial ? [] : ["order/current-basket"]), "order/cart", "order/basket/cart/add/bread/1",
      ]);
      assert.deepEqual(effects.at(-2)?.body, { region: "west" });
      assert.ok(calls.every(c => c.auth === "Bearer user-fixture"));
    }
  }
});

test("a missing or different region never prevents adding a catalog product or changes existing delivery choices", async () => {
  for (const [initial, product] of [[null, "east-only"], [{ region: "east" }, "bread"]] as const) {
    const { shop, calls } = regionalBasket(logged, initial);
    assert.equal((await shop.addItem(product, 1, [])).lines[0].productId, product);
    if (initial) assert.ok(!calls.some(c => c.path.endsWith("/order/cart")));
  }
  for (const profileRegion of [null, "stale"]) {
    const { shop, calls } = regionalBasket(logged, null, {}, profileRegion);
    assert.equal((await shop.addItem("bread", 1, [])).lines[0].quantity, 1);
    assert.ok(!calls.some(c => c.path.endsWith("/order/cart")));
  }
  for (const initial of [
    { products: [{ ...fiat.products[0], productId: "east-only" }] },
    { deliveryType: "east-home", deliverySlotId: "slot" },
  ]) {
    const { shop, calls } = regionalBasket(logged, initial);
    const cart = await shop.addItem("bread", 1, []);
    assert.deepEqual(cart.lines.map(line => line.productId), initial.products ? ["east-only", "bread"] : ["bread"]);
    assert.ok(!calls.some(c => c.path.endsWith("/order/cart") || c.path.endsWith("/customer/current")));
  }
});

test("new baskets must belong to the customer and keep delivery choices set by a concurrent client", async () => {
  const wrongOwner = regionalBasket(logged, null, { customerId: "bob" });
  await assert.rejects(wrongOwner.shop.addItem("bread", 1, []));
  assert.ok(wrongOwner.calls.some(c => c.path.endsWith("/current-basket")));
  assert.ok(wrongOwner.calls.every(c => c.method === "GET"));

  const competingBasket = regionalBasket(logged, null, { region: "east" });
  await competingBasket.shop.addItem("bread", 1, []);
  assert.ok(competingBasket.calls.some(c => c.path.endsWith("/current-basket")));
  assert.ok(!competingBasket.calls.some(c => c.path.endsWith("/order/cart")));
});

test("a product mutation cannot silently lose a different variant even when the target quantity is correct", async () => {
  for (const exact of [true, false]) {
    const { shop, calls } = setup(logged, c => {
      if (c.path.endsWith("/order")) return [{ ...fiat, products: [
        ...fiat.products, { ...fiat.products[0], optionsIds: ["sliced"] },
      ] }];
      if (c.method === "PUT") return { ...fiat, products: [{ ...fiat.products[0], quantity: exact ? 1 : 3 }] };
    });
    await assert.rejects(exact ? shop.setItemQuantity("bread", 1, []) : shop.addItem("bread", 1, []), code("effect_unknown"));
    assert.equal(calls.filter(c => c.method === "PUT").length, 1);
  }
});

test("exact quantity and removal keep the exact variant contract; ambiguous failures never retry PUT", async () => {
  const set = setup(logged, (c) =>
    c.method === "PUT"
      ? { ...fiat, products: [{ ...fiat.products[0], quantity: 4 }] }
      : undefined,
  );
  await set.shop.setItemQuantity("bread", 4, []);
  assert.equal(set.calls.at(-1)!.params.get("quantityMode"), "exact");
  const remove = setup(logged, (c) =>
    c.method === "PUT" ? { ...fiat, products: [] } : undefined,
  );
  await remove.shop.removeItem("bread", []);
  assert.deepEqual(remove.calls.at(-1)?.body, { options: [] });
  const unknown = setup(logged, (c) =>
    c.method === "PUT" ? new Response("error", { status: 503 }) : undefined,
  );
  await assert.rejects(
    unknown.shop.addItem("bread", 1, []),
    code("effect_unknown"),
  );
  assert.equal(unknown.calls.filter((c) => c.method === "PUT").length, 1);
});

test("clear uses one reset; cart coupons are preserved", async () => {
  const noCoupon = setup(logged, (c) =>
    c.method === "PUT" ? { ...fiat, products: [] } : undefined,
  );
  assert.deepEqual((await noCoupon.shop.clearCart()).lines, []);
  assert.equal(
    noCoupon.calls.at(-1)!.path,
    "/v1/shop/shop1/order/basket/cart/reset",
  );
  const coupon = setup(logged, (c) =>
    c.path.endsWith("/order") ? [{ ...fiat, coupon: "promo" }] : undefined,
  );
  await assert.rejects(coupon.shop.clearCart(), code("basket_needs_review"));
  assert.ok(coupon.calls.every((c) => c.method === "GET"));
  const legacyCoupon = setup(logged, c =>
    c.path.endsWith("/order") ? [{ ...fiat, coupon: null, couponAmount: 5 }] : undefined);
  const expected = await legacyCoupon.shop.getCart();
  await assert.rejects(legacyCoupon.shop.clearCart(expected), code("basket_needs_review"));
  assert.ok(legacyCoupon.calls.every(c => c.method === "GET"));
});

test("replacement only resets the same reviewed basket at the same revision", async () => {
  for (const changed of [{ id: "another-cart" }, { region: "east" }, { products: [] }, { totalPriceTTC: 13 }]) {
    let saved = fiat;
    const { shop, calls } = setup(logged, c => c.path.endsWith("/order") ? [saved] : undefined);
    const preview = await shop.getCart();
    saved = { ...fiat, ...changed };
    await assert.rejects(shop.clearCart(preview), code("basket_needs_review"));
    assert.ok(calls.every(c => c.method === "GET"));
  }
});

test("slot list excludes unavailable and other regions; Zurich cutoff is evaluated with local DST", async () => {
  const { shop } = setup();
  assert.deepEqual(await shop.listDeliverySlots("2099-04-24"), [
    { slotId: "fri", date: "2099-04-24", start: "08:00", end: "10:00" },
  ]);
  assert.equal(
    minimumDeliveryDate(new Date("2027-04-23T13:59Z")),
    "2027-04-24",
  );
  assert.equal(
    minimumDeliveryDate(new Date("2027-04-23T14:00Z")),
    "2027-04-25",
  );
  await assert.rejects(
    shop.setDeliverySlot("closed"),
    code("slot_unavailable"),
  );
});

test("the upcoming list applies a requested time window before limiting results", async () => {
  const common = { region: "west", deliveryTypeId: "delivery", date: "24-04-2099", isAvailable: true };
  const { shop, calls } = setup(logged, c => c.path.endsWith("/delivery-slot") ? [
    ...Array.from({ length: 31 }, (_, i) => ({ ...common, id: "morning-" + i, timeStart: 420 + i, timeEnd: 480 + i })),
    { ...common, id: "afternoon", date: "25-04-2099", timeStart: 900, timeEnd: 960 },
  ] : undefined);
  assert.equal((await shop.listDeliverySlots()).length, 30);
  assert.deepEqual(await shop.listDeliverySlots(undefined, { earliestStart: "12:00", latestEnd: null }), [
    { slotId: "afternoon", date: "2099-04-25", start: "15:00", end: "16:00" },
  ]);
  assert.ok(calls.every(call => call.method === "GET"));
});

test("slot change sends only the verified slot and the Swissdata wall-clock timestamp", async () => {
  const { shop, calls } = setup(logged, (c) =>
    c.path.endsWith("/order")
      ? [{ ...fiat, deliverySlotId: null, estimatedDeliveryDate: null }]
      : c.method === "PUT"
        ? fiat
        : undefined,
  );
  const result = await shop.setDeliverySlot("fri");
  assert.equal(result.estimatedDeliveryDate, "24-04-2099 08:00");
  assert.deepEqual(calls.at(-1)?.body, {
    deliverySlotId: "fri",
    estimatedDeliveryDate: "24-04-2099 08:00",
  });
});

function invoiceSetup(
  principal: CommercePrincipal,
  custom?: (call: Call) => unknown,
) {
  return setup(principal, (c) => {
    const value = custom?.(c);
    if (c.path.endsWith("/order") && c.method === "GET")
      return ((value ?? [fiat]) as Data[]).map((b) => ({
        ...b,
        deliverySlotId: null,
      }));
    if (c.path.endsWith("/delivery-type"))
      return [{ id: "delivery", useDeliverySlots: false }];
    return value;
  });
}

test("prepared invoice submits once against the reviewed owned basket and confirms actual receipt", async () => {
  const { shop, calls } = invoiceSetup(logged, (c) =>
    c.method === "PUT"
      ? { ...fiat, status: "ordered", totalPriceTTC: 16.4 }
      : undefined,
  );
  const review = await shop.checkoutStatus();
  assert.equal(review.status, "invoice_ready");
  const receipt = await shop.placeInvoiceOrder(review.invoiceQuoteRef!);
  assert.equal(receipt.paymentMethod, "invoice");
  assert.equal(receipt.status, "ordered");
  assert.equal(receipt.totalCents, 1640);
  assert.equal(calls.filter((c) => c.method === "PUT").length, 1);
  assert.equal(
    calls.at(-1)?.path,
    "/v1/shop/shop1/order/basket/cart/place-reviewed-invoice",
  );
  assert.equal(calls.at(-1)?.body?.expectedStateHash, "a".repeat(64));
});

test("card checkout stays in storefront; invoice does not accept stale, conditional or unconsented purchases", async () => {
  const card = invoiceSetup(logged, (c) =>
    c.path.endsWith("/order")
      ? [{ ...fiat, paymentMethod: "credit-card" }]
      : undefined,
  );
  assert.equal(
    (await card.shop.checkoutStatus()).checkoutUrl,
    config.storefrontBasketUrl,
  );
  await assert.rejects(
    card.shop.placeInvoiceOrder("fake"),
    code("checkout_review_required"),
  );
  let changed = false;
  const stale = invoiceSetup(logged, (c) =>
    c.path.endsWith("/order")
      ? [{ ...fiat, totalPriceTTC: changed ? 50 : 16.4 }]
      : undefined,
  );
  const ref = (await stale.shop.checkoutStatus()).invoiceQuoteRef!;
  changed = true;
  await assert.rejects(
    stale.shop.placeInvoiceOrder(ref),
    code("checkout_review_required"),
  );
  await assert.rejects(
    stale.shop.placeInvoiceOrder(ref, 6000),
    code("delivered_quote_unavailable"),
  );
  const terms = invoiceSetup(logged, (c) =>
    c.path.endsWith("/order")
      ? [{ ...fiat, acceptedTermsDate: null }]
      : undefined,
  );
  assert.equal(
    (await terms.shop.checkoutStatus()).status,
    "storefront_checkout_required",
  );
  assert.ok(
    [...stale.calls, ...card.calls, ...terms.calls].every(
      (c) => c.method === "GET",
    ),
  );
});

test("existing backend hands off without a purchase when reviewed invoice endpoint is missing", async () => {
  const legacy = invoiceSetup(logged, (c) =>
    c.path.endsWith("/review-invoice")
      ? new Response("", { status: 404 })
      : undefined,
  );
  assert.equal(
    (await legacy.shop.checkoutStatus()).status,
    "storefront_checkout_required",
  );
  await assert.rejects(
    legacy.shop.placeInvoiceOrder("bogus"),
    code("checkout_review_required"),
  );
  assert.ok(legacy.calls.every((c) => c.method === "GET"));
});

test("slotted invoices, changed revisions and totals cannot generate a verified receipt", async () => {
  const slotted = setup();
  assert.equal(
    (await slotted.shop.checkoutStatus()).reason,
    "storefront_slot_reservation",
  );
  const revision = invoiceSetup(logged, (c) =>
    c.path.endsWith("/order")
      ? [{ ...fiat, _updatedAt: "2026-11-22T08:01:00.000Z" }]
      : undefined,
  );
  assert.equal((await revision.shop.checkoutStatus()).reason, "review_changed");
  const bad = invoiceSetup(logged, (c) =>
    c.method === "PUT"
      ? { ...fiat, status: "ordered", totalPriceTTC: 700 }
      : undefined,
  );
  const review = await bad.shop.checkoutStatus();
  await assert.rejects(
    bad.shop.placeInvoiceOrder(review.invoiceQuoteRef!),
    code("effect_unknown"),
  );
});

const otp: CommercePrincipal = { kind: "whatsapp", customerId: "alice", adminToken: "server-test" };
const shopSession = "zw1_" + "a".repeat(64);
const scopedCustomer: CommercePrincipal = { kind: "customer", channel: "whatsapp", customerId: "alice", accessToken: shopSession };
function nativeShop(principal: CommercePrincipal, basket: Data = {}, override?: (call: Call) => unknown) {
  let saved: Data = { ...fiat, ...basket };
  const { shop, calls } = setup(principal, (c) => {
    const custom = override?.(c);
    if (custom !== undefined) return custom;
    if (c.method === "GET" && c.path.endsWith("/order"))
      return [{ ...saved, customerId: "someone-else", id: "unrelated", status: "ordered" }, saved];
    if (c.method === "GET" && (c.path.endsWith("/customer/current") || c.path.endsWith("/customer/alice")))
      return { id: "alice", region: "west", paymentType: "invoice", addresses: [address] };
    if (c.method === "PUT" && c.path.endsWith("/order/cart")) {
      saved = { ...saved, ...c.body, _updatedAt: "2026-11-22T08:03:00.000Z" };
      return saved;
    }
    if (c.method === "PUT" && (c.path.endsWith("/place-order") || c.path.endsWith("/validate"))) {
      saved = { ...saved, status: "ordered", orderNb: 194, deliverySlotId: null };
      if (c.shopSession) saved.digitalCreditUsed = saved.totalPriceTTC;
      if (saved.digitalCreditUsed) saved.payments = [{ paymentMethod: "digital-credit", amount: saved.digitalCreditUsed }];
      return saved;
    }
    return undefined;
  }, false);
  return { shop, calls, change: (patch: Data) => { saved = { ...saved, ...patch }; } };
}

for (const principal of [logged, otp, { ...logged, channel: "whatsapp" } as CommercePrincipal]) {
  const admin = principal.kind === "whatsapp";
  const channel = principal.kind === "customer" ? principal.channel ?? "web" : "whatsapp";
  test("native invoice places the authenticated basket in its reviewed slot — " + channel + "/" + principal.kind, async () => {
    const { shop, calls } = nativeShop(principal, {
      paymentMethod: null, deliveryAddress: null, billingAddress: null, acceptedTermsDate: null,
      metadata: [{ key: "origin", value: "test" }],
    });
    const review = await shop.checkoutStatus();
    assert.equal(review.status, "invoice_ready");
    assert.equal(review.termsAcceptanceRequired, true);
    assert.equal(review.slot?.slotId, "fri");
    assert.equal(review.cart.paymentMethod, "invoice");
    assert.ok(calls.every((c) => c.method === "GET"));
    const receipt = await shop.placeInvoiceOrder(review.invoiceQuoteRef!);
    assert.equal(receipt.orderId, "cart");
    assert.equal(receipt.orderNumber, 194);
    assert.equal(receipt.totalCents, 1640);
    assert.equal(receipt.estimatedDeliveryDate, fiat.estimatedDeliveryDate);
    const writes = calls.filter((c) => c.method === "PUT");
    assert.deepEqual(writes.map((c) => c.path), admin
      ? ["/v1/shop/admin/shop1/order/cart", "/v1/shop/admin/shop1/order/cart/validate"]
      : ["/v1/shop/shop1/order/cart", "/v1/shop/shop1/order/basket/cart/place-order"]);
    assert.equal(writes[1].auth, admin ? "Bearer server-test" : "Bearer user-fixture");
    assert.deepEqual(writes[0].body?.deliveryAddress, address);
    assert.deepEqual(writes[0].body?.billingAddress, address);
    assert.equal(writes[0].body?.paymentMethod, "invoice");
    assert.equal(writes[0].body?.deliverySlotId, undefined);
    assert.deepEqual(writes[0].body?.metadata, [
      { key: "origin", value: "test" },
      { key: "Source commande", value: "Assistant Zelo " + (channel === "web" ? "Web" : "WhatsApp") },
      { key: "zeloAiChannel", value: channel },
    ]);
    assert.match(String(writes[0].body?.acceptedTermsDate), /^\d{2}-\d{2}-\d{4}$/);
    if (admin) {
      assert.equal(writes[1].body?.validationDate, writes[0].body?.acceptedTermsDate);
      assert.ok(calls.filter((c) => c.path.endsWith("/order")).every((c) => c.params.get("customerId") === "alice"));
    }
    await assert.rejects(shop.placeInvoiceOrder(review.invoiceQuoteRef!), code("checkout_review_required"));
    assert.equal(calls.filter((c) => c.method === "PUT").length, 2);
  });
}

test("native invoice can order a catalog item whose distribution tag differs from the customer's delivery region", async () => {
  const { shop } = nativeShop(logged, {}, c => {
    if (c.path.endsWith("/product")) return [{ ...bread, availableRegions: ["east"] }];
  });
  const review = await shop.checkoutStatus();
  assert.equal(review.status, "invoice_ready");
  assert.equal(review.slot?.slotId, "fri");
  const receipt = await shop.placeInvoiceOrder(review.invoiceQuoteRef!);
  assert.equal(receipt.orderNumber, 194);
});

test("a delivery settings response losing a basket line never leads to an incomplete order", async () => {
  const { shop, calls } = nativeShop(logged, { acceptedTermsDate: null }, c => {
    if (c.method === "PUT" && c.path.endsWith("/order/cart")) return { ...fiat, products: [] };
  });
  const review = await shop.checkoutStatus();
  assert.equal(review.status, "invoice_ready");
  await assert.rejects(shop.placeInvoiceOrder(review.invoiceQuoteRef!), code("effect_unknown"));
  assert.ok(!calls.some(c => c.path.endsWith("/place-order")));
});

test("native checkout preserves a changed cart and never substitutes a closed delivery slot", async () => {
  for (const change of [
    { products: [{ ...fiat.products[0], quantity: 1 }] }, { totalPriceTTC: 30 },
    { estimatedDeliveryDate: "25-04-2099 08:00" }, { paymentMethod: "credit-card" },
    { deliverySlotId: null }, { id: "replacement" }, { _updatedAt: "2026-11-23T00:00:00Z" },
  ]) {
    const { shop, change: set, calls } = nativeShop(logged);
    const quote = await shop.checkoutStatus();
    set(change);
    await assert.rejects(shop.placeInvoiceOrder(quote.invoiceQuoteRef!), code("checkout_review_required"));
    assert.ok(calls.every((c) => c.method === "GET"));
  }
  let closed = false;
  const { shop, calls } = nativeShop(otp, {}, (c) =>
    closed && c.path.endsWith("/delivery-slot") ? [] : undefined);
  const review = await shop.checkoutStatus();
  closed = true;
  assert.equal((await shop.checkoutStatus()).reason, "delivery_slot_required");
  await assert.rejects(shop.placeInvoiceOrder(review.invoiceQuoteRef!), code("checkout_review_required"));
  assert.ok(calls.every((c) => c.method === "GET"));
});

test("OTP invoice checkout charges the entire order independent of the basket credit preset", async () => {
  for (const [total, credit] of [[123.45, 6.70], [16.4, undefined], [16.4, 0], [16.4, 16.4], [16.4, 30], [0, 30]] as const) {
    const totalCents = Math.round(total * 100);
    const { shop, calls } = nativeShop(scopedCustomer, { digitalCreditUsed: credit, totalPriceTTC: total });
    const review = await shop.checkoutStatus();
    assert.equal(review.status, "invoice_ready");
    assert.equal(review.cart.appliedCreditCents ?? 0, totalCents);
    assert.ok(calls.every(call => call.method === "GET"));
    const receipt = await shop.placeInvoiceOrder(review.invoiceQuoteRef!);
    assert.equal(receipt.orderNumber, 194);
    assert.equal(receipt.totalCents, totalCents);
    assert.equal(receipt.appliedCreditCents ?? 0, totalCents);
    assert.equal(receipt.invoiceDueCents, 0);
    await assert.rejects(shop.placeInvoiceOrder(review.invoiceQuoteRef!), code("checkout_review_required"));
    const writes = calls.filter(c => c.method === "PUT");
    assert.ok(writes.every(c => c.shopSession === shopSession && !c.auth && !c.path.includes("/admin/")));
    assert.equal(writes.filter(c => c.path.endsWith("/place-order")).length, 1);
    assert.deepEqual(writes.at(-1)?.body, { expectedTotalCents: totalCents, expectedCreditCents: totalCents });
  }
});

test("OTP checkout ignores stale credit presets, detects repricing and never repeats an unverified charge", async () => {
  const changed = nativeShop(scopedCustomer, { digitalCreditUsed: 5 });
  const quote = await changed.shop.checkoutStatus();
  changed.change({ totalPriceTTC: 17 });
  await assert.rejects(changed.shop.placeInvoiceOrder(quote.invoiceQuoteRef!), code("checkout_review_required"));
  assert.ok(changed.calls.every(c => c.method === "GET"));
  const fresh = await changed.shop.checkoutStatus();
  changed.change({ digitalCreditUsed: 9, payments: [{ paymentMethod: "digital-credit", amount: 9 }] });
  assert.equal((await changed.shop.placeInvoiceOrder(fresh.invoiceQuoteRef!)).appliedCreditCents, 1700);

  for (const [result, expected] of [
    [Response.json({ code: "checkout_quote_changed" }, { status: 409 }), "checkout_review_required"],
    [Response.json({}, { status: 409 }), "effect_unknown"],
    [{ ...fiat, status: "ordered", digitalCreditUsed: 4 }, "effect_unknown"],
    [{ ...fiat, status: "ordered", digitalCreditUsed: 16.4, payments: [] }, "effect_unknown"],
    [{ ...fiat, status: "ordered", digitalCreditUsed: 16.4, payments: [{ paymentMethod: "digital-credit", amount: 4 }] }, "effect_unknown"],
    [{ ...fiat, status: "ordered", digitalCreditUsed: 16.4, payments: [{ paymentMethod: "digital-credit", amount: 16.4 }, { paymentMethod: "card", amount: 1 }] }, "effect_unknown"],
  ] as const) {
    const { shop, calls } = nativeShop(scopedCustomer, { digitalCreditUsed: 5 }, c => c.path.endsWith("/place-order") ? result : undefined);
    const review = await shop.checkoutStatus();
    await assert.rejects(shop.placeInvoiceOrder(review.invoiceQuoteRef!), code(expected));
    await assert.rejects(shop.placeInvoiceOrder(review.invoiceQuoteRef!), code("checkout_review_required"));
    assert.equal(calls.filter(c => c.path.endsWith("/place-order")).length, 1);
  }
});

test("an OTP order with unfinished credit settlement is reported separately, even for zero or a lost acknowledgement", async () => {
  for (const [amount, lostAck, pending] of [[0, true, true], [5, true, true], [5, false, true], [5, true, false]] as const) {
    const order = { ...fiat, status: "ordered", orderNb: 224, totalPriceTTC: amount, digitalCreditUsed: amount,
      creditSettlementPending: pending || undefined, payments: amount ? [{paymentMethod: "digital-credit", amount}] : [] };
    const { shop, calls } = nativeShop(scopedCustomer, { totalPriceTTC: amount, digitalCreditUsed: 0 }, c => {
      if (c.path.endsWith("/place-order")) return lostAck ? new Response("", {status: 503}) : order;
      if (c.path.endsWith("/order") && !c.params.has("status")) return [{ ...order, id: "different" }, order];
    });
    const review = await shop.checkoutStatus();
    const receipt = await shop.placeInvoiceOrder(review.invoiceQuoteRef!);
    assert.equal(receipt.orderNumber, 224);
    assert.equal(receipt.pendingCreditCents, pending ? amount * 100 : undefined);
    assert.equal(receipt.appliedCreditCents, pending ? undefined : amount * 100);
    assert.equal(receipt.invoiceDueCents, pending ? undefined : 0);
    await assert.rejects(shop.placeInvoiceOrder(review.invoiceQuoteRef!), code("checkout_review_required"));
    assert.equal(calls.filter(c => c.path.endsWith("/place-order")).length, 1);
    assert.equal(calls.filter(c => c.path.endsWith("/order") && !c.params.has("status")).length, Number(lostAck));
  }
  const uncertain = nativeShop(scopedCustomer, { digitalCreditUsed: 5 }, c => {
    if (c.path.endsWith("/place-order")) return new Response("", {status: 503});
    if (c.path.endsWith("/order") && !c.params.has("status")) return [
      { ...fiat, id: "older", status: "ordered" }, { ...fiat, customerId: "other", status: "ordered" },
    ];
  });
  const review = await uncertain.shop.checkoutStatus();
  await assert.rejects(uncertain.shop.placeInvoiceOrder(review.invoiceQuoteRef!), code("effect_unknown"));
  assert.equal(uncertain.calls.filter(c => c.path.endsWith("/place-order")).length, 1);
});

test("native review uses the customer's actual account, basket method, credit path and catalog restrictions", async () => {
  for (const [basket, reason] of [
    [{ paymentMethod: "credit-card" }, "shop_payment_required"],
    [{ digitalCreditUsed: 10 }, "customer_link_required"],
    [{ deliverySlotId: null }, "delivery_slot_required"],
    [{ products: [{ ...fiat.products[0], productId: "banned" }] }, "product_unavailable"],
  ] as const) {
    const { shop, calls } = nativeShop(otp, basket);
    assert.equal((await shop.checkoutStatus()).reason, reason);
    assert.ok(calls.every((c) => c.method === "GET"));
  }
  const card = nativeShop(logged, { paymentMethod: null }, (c) =>
    c.path.endsWith("/customer/current") ? { id: "alice", paymentType: "credit-card" } : undefined);
  assert.equal((await card.shop.checkoutStatus()).reason, "shop_payment_required");
  const wrong = nativeShop(otp, { paymentMethod: null }, (c) =>
    c.path.endsWith("/customer/alice") ? { id: "bob", paymentType: "invoice" } : undefined);
  await assert.rejects(wrong.shop.checkoutStatus(), code("checkout_review_required"));
  const foreign = nativeShop(otp, { customerId: "bob" });
  assert.equal((await foreign.shop.checkoutStatus()).reason, "empty_or_unpriced_basket");
  assert.ok([...card.calls, ...wrong.calls, ...foreign.calls].every((c) => c.method === "GET"));
});

test("native checkout aborts on preparation repricing and verifies the actual receipt after a single submission", async () => {
  let afterPrep = false;
  const repriced = nativeShop(logged, {}, (c) => {
    if (c.method === "PUT" && c.path.endsWith("/order/cart")) {
      afterPrep = true;
      return { ...fiat, ...c.body, totalPriceTTC: 30 };
    }
    if (afterPrep && c.method === "GET" && c.path.endsWith("/order")) return [{ ...fiat, totalPriceTTC: 30 }];
  });
  const preview = await repriced.shop.checkoutStatus();
  await assert.rejects(repriced.shop.placeInvoiceOrder(preview.invoiceQuoteRef!), code("checkout_review_required"));
  assert.ok(!repriced.calls.some((c) => c.path.endsWith("/place-order")));
  for (const bad of [
    new Response("", { status: 502 }), { ...fiat, status: "basket" },
    { ...fiat, status: "ordered", customerId: "bob" },
    { ...fiat, status: "ordered", estimatedDeliveryDate: "25-04-2099 08:00" },
    { ...fiat, status: "ordered", products: [] },
  ]) {
    const { shop, calls } = nativeShop(logged, {}, (c) => c.path.endsWith("/place-order") ? bad : undefined);
    const review = await shop.checkoutStatus();
    await assert.rejects(shop.placeInvoiceOrder(review.invoiceQuoteRef!), code("effect_unknown"));
    await assert.rejects(shop.placeInvoiceOrder(review.invoiceQuoteRef!), code("checkout_review_required"));
    assert.equal(calls.filter((c) => c.path.endsWith("/place-order")).length, 1);
  }
});

test("the same checkout survives the slot choice, while a different cart or changing prices needs a new review", async () => {
  const { shop, change } = nativeShop(logged, { deliverySlotId: null, estimatedDeliveryDate: null });
  const start = await shop.checkoutStatus();
  assert.equal(start.reason, "delivery_slot_required");
  assert.ok(start.checkoutBasketRef);
  change({ deliverySlotId: "fri", estimatedDeliveryDate: fiat.estimatedDeliveryDate, _updatedAt: "2026-11-23T08:00:00Z" });
  const slotted = await shop.checkoutStatus();
  assert.equal(slotted.status, "invoice_ready");
  assert.equal(slotted.checkoutBasketRef, start.checkoutBasketRef);
  change({ totalPriceTTC: 20 });
  assert.notEqual((await shop.checkoutStatus()).checkoutBasketRef, start.checkoutBasketRef);
  change({ totalPriceTTC: fiat.totalPriceTTC, id: "anotherBasket" });
  assert.notEqual((await shop.checkoutStatus()).checkoutBasketRef, start.checkoutBasketRef);
});

test("a slot disappearing on the final pre-submit read prevents the admin validate call", async () => {
  let reads = 0;
  const { shop, calls } = nativeShop(otp, {}, (c) => {
    if (c.path.endsWith("/delivery-slot") && ++reads >= 4) return [];
  });
  const review = await shop.checkoutStatus();
  await assert.rejects(shop.placeInvoiceOrder(review.invoiceQuoteRef!), code("slot_unavailable"));
  assert.ok(!calls.some((c) => c.path.endsWith("/validate")));
});

test("native checkout preserves applied credit on the customer route and supports a delivery method without slots", async () => {
  const { shop, calls } = nativeShop(logged, {
    digitalCreditUsed: 5, deliverySlotId: null, estimatedDeliveryDate: null,
  }, (c) => c.path.endsWith("/delivery-type") ? [{ id: "delivery", useDeliverySlots: false }] : undefined);
  const review = await shop.checkoutStatus();
  assert.equal(review.status, "invoice_ready");
  assert.equal(review.slot, undefined);
  await assert.rejects(shop.placeInvoiceOrder(review.invoiceQuoteRef!, 1800), code("delivered_quote_unavailable"));
  assert.ok(calls.every((c) => c.method === "GET"));
  const receipt = await shop.placeInvoiceOrder(review.invoiceQuoteRef!);
  assert.equal(receipt.orderNumber, 194);
  assert.equal(receipt.estimatedDeliveryDate, null);
  assert.ok(!calls.some((c) => c.path.endsWith("/delivery-slot") || c.body?.digitalCreditUsed !== undefined));
});

test("checkout cannot omit manual charges, invalid quantities, options or unreadable line prices from review", async () => {
  for (const [changes, reason] of [
    [{ manualItems: [{ name: "Divers", quantity: 1, paidPriceTTC: 10 }] }, "manual_lines_require_review"],
    [{ products: [], manualItems: [{ name: "Divers", quantity: 1, paidPriceTTC: 10 }] }, "manual_lines_require_review"],
    [{ products: [{ ...fiat.products[0], productAndOptionsPaidPriceTTC: null }] }, "basket_line_review_required"],
    [{ products: [{ ...fiat.products[0], quantity: 0 }] }, "basket_line_review_required"],
    [{ products: [{ ...fiat.products[0], quantity: 0.5 }] }, "basket_line_review_required"],
    [{ products: [{ ...fiat.products[0], optionsIds: ["sliced", "sliced"] }] }, "basket_line_review_required"],
    [{ products: [{ ...fiat.products[0], optionsIds: ["missing"] }] }, "product_unavailable"],
  ] as const) {
    const { shop, calls } = nativeShop(logged, changes);
    assert.equal((await shop.checkoutStatus()).reason, reason);
    assert.ok(calls.every((c) => c.method === "GET"));
  }
  const { shop } = nativeShop(logged, { products: [{ ...fiat.products[0], optionsIds: ["sliced"] }] });
  assert.deepEqual((await shop.checkoutStatus()).cart.lines[0].optionNames, ["Tranché"]);
});

test("weight-based orders label basket and receipt estimates, invalidate a fixed-price offer and still block ceilings", async () => {
  let variable = false;
  const { shop, calls } = nativeShop(logged, {}, (c) => c.path.endsWith("/product")
    ? [{ ...bread, priceType: variable ? "per-weight" : "fixed" }] : undefined);
  const fixed = await shop.checkoutStatus();
  assert.equal(fixed.estimatedTotal, false);
  variable = true;
  await assert.rejects(shop.placeInvoiceOrder(fixed.invoiceQuoteRef!), code("checkout_review_required"));
  const estimated = await shop.checkoutStatus();
  assert.equal(estimated.estimatedTotal, true);
  assert.notEqual(fixed.checkoutBasketRef, estimated.checkoutBasketRef);
  await assert.rejects(shop.placeInvoiceOrder(estimated.invoiceQuoteRef!, 1700), code("delivered_quote_unavailable"));
  assert.ok(calls.every((c) => c.method === "GET"));
  const receipt = await shop.placeInvoiceOrder(estimated.invoiceQuoteRef!);
  assert.equal(receipt.estimatedTotal, true);
  const lineWeight = nativeShop(logged, { products: [{ ...fiat.products[0], refWeightInGram: 500, pricePerGramTTC: 0.1 }] });
  assert.equal((await lineWeight.shop.checkoutStatus()).estimatedTotal, true);
});

test("a receipt with different unit prices or hidden manual lines cannot confirm a reviewed checkout", async () => {
  for (const patch of [
    { products: [{ ...fiat.products[0], productAndOptionsPaidPriceTTC: 1.20 }] },
    { manualItems: [{ name: "Autre", quantity: 1, paidPriceTTC: 0 }] },
  ]) {
    const { shop, calls } = nativeShop(logged, {}, (c) => c.path.endsWith("/place-order")
      ? { ...fiat, ...patch, status: "ordered" } : undefined);
    const review = await shop.checkoutStatus();
    await assert.rejects(shop.placeInvoiceOrder(review.invoiceQuoteRef!), code("effect_unknown"));
    assert.equal(calls.filter((c) => c.path.endsWith("/place-order")).length, 1);
  }
});

test("cart exposes only documented fees and the actual applied coupon without inferring a discount", async () => {
  const {shop} = setup(logged, call => call.path.endsWith("/order") ? [{
    ...fiat, coupon: "shop-coupon", couponAmount: 0.95, fees: [{ name: "Livraison", paidPriceTTC: 2 }],
  }] : undefined);
  assert.deepEqual((await shop.getCart()).adjustments, [
    { label: "Livraison", amountCents: 200 }, { label: "Remise", amountCents: -95 },
  ]);
});
