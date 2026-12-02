import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.js";
import { CommerceError, SwissdataCommerce } from "../src/commerce/index.js";
import { request } from "./http-fixture.js";
import { meteredResponses, trialLedger } from "./budget-fixture.js";

const config = {
  baseUrl: "https://fixture.test/v1",
  country: "CHE",
  shopId: "boutique",
  apiKey: "fixture",
};
const customer = { kind: "customer", accessToken: "test-bearer" } as const;
const key = (n: number) => n.toString(16).padStart(24, "0");
const price = (value: number) => ({ countryCode: "CHE", price: value, vat: 0 });
const article = (n: number) => ({
  id: key(n),
  type: "sell",
  name: "Article " + n,
  description: "<p>Fiche du magasin</p>",
  shortDescription: "Résumé",
  unit: "kg",
  isPackage: true,
  packageQuantity: 2,
  tags: ["local", { private: "not-a-tag" }],
  metadata: { private: "never expose" },
  price: price(n),
  optionsIds: [key(5000)],
  availableOptions: [
    {
      id: key(5000),
      name: "Tranché",
      price: price(0.5),
      metadata: { private: true },
    },
  ],
});

function fixture() {
  const state = { products: [article(1), article(2)], stock: 3 };
  const urls: URL[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    urls.push(url);
    assert.equal(init?.cache, "no-store");
    assert.equal(init?.method, "GET");
    assert.equal(
      url.pathname.split("/").slice(0, 4).join("/"),
      "/v1/shop/boutique",
    );
    if (url.pathname.endsWith("/product")) {
      const p = url.searchParams;
      assert.equal(p.get("autoFetch"), "availableOptions");
      assert.equal(p.get("type"), "sell");
      assert.equal(p.get("locale"), "fr");
      assert.equal(p.get("country"), "CHE");
      const filter = p.get("id")?.split(",");
      const limit = Number(p.get("limit")),
        skip = Number(p.get("skip"));
      assert.ok(limit > 0);
      return Response.json(
        state.products
          .filter((product) => !filter || filter.includes(product.id))
          .slice(skip, skip + limit),
      );
    }
    if (url.pathname.endsWith("/country"))
      return Response.json([{ id: "ch", countryCode: "CHE", currency: "CHF" }]);
    if (url.pathname.endsWith("/order"))
      return Response.json([
        {
          id: "basket",
          customerId: "alice",
          status: "basket",
          currency: "CHF",
          country: "ch",
          region: "ouest",
          products: [],
        },
      ]);
    if (url.pathname === "/v1/shop/boutique/item/ouest/" + key(1) + "/count") {
      assert.equal(url.searchParams.get("optionsIds"), key(5000));
      return Response.json({ count: state.stock, private: "not public" });
    }
    throw new Error("Unexpected route");
  };
  return {
    state,
    urls,
    fetcher,
    shop: new SwissdataCommerce(config, customer, fetcher),
  };
}

test("exact quotes share one scoped active-list read, preserve input order and reprice all options", async () => {
  const { shop, urls, state } = fixture();
  const lines = [
    { productId: key(2), quantity: 3, optionIds: [key(5000)] },
    { productId: key(1), quantity: 2, optionIds: [] },
    { productId: key(2), quantity: 1, optionIds: [] },
  ];
  const result = await shop.quoteItems(lines);
  assert.deepEqual(
    result.map((q) => [q.productId, q.itemsTotalCents]),
    [
      [key(2), 750],
      [key(1), 200],
      [key(2), 200],
    ],
  );
  assert.equal(urls.length, 1);
  assert.equal(urls[0]!.searchParams.get("id"), [key(2), key(1)].join(","));
  assert.equal(urls[0]!.searchParams.get("limit"), "2");
  state.products[1]!.availableOptions[0]!.price = price(3);
  assert.equal((await shop.quoteItems(lines))[0]!.itemsTotalCents, 1500);
  state.products = [article(2)];
  await assert.rejects(shop.quoteItems(lines), code("product_unavailable"));
  state.products[0]!.type = "rent";
  await assert.rejects(shop.getProduct(key(2)), code("product_unavailable"));
  const before = urls.length;
  await assert.rejects(
    shop.getProduct(key(1) + "," + key(2)),
    code("invalid_reference"),
  );
  assert.equal(urls.length, before);
});

function code(wanted: string) {
  return (e: unknown) => e instanceof CommerceError && e.code === wanted;
}

test("many free-text searches share a single live scan and preserve missing or repeated shopping lines", async () => {
  const { shop, state, urls } = fixture();
  state.products[0]!.name = "Pain d'épeautre";
  state.products[1]!.name = "Pommes du verger";
  const queries = ["pommes", "épeautre", "inexistant", "pommes"];
  const results = await shop.searchMany(queries, 1);
  assert.deepEqual(
    results.map((r) => r.query),
    queries,
  );
  assert.deepEqual(
    results.map((r) => r.products.map((p) => p.productId)),
    [[key(2)], [key(1)], [], [key(2)]],
  );
  assert.equal(urls.length, 1);
  state.products[0]!.price = price(3);
  assert.equal(
    (await shop.searchMany(["épeautre", "pommes"], 1))[0]!.products[0]!
      .unitPriceCents,
    300,
  );
  await assert.rejects(
    shop.searchMany(Array(25).fill("pain"), 1),
    code("invalid_search"),
  );
  assert.equal(urls.length, 2);
});

test("search matches later pages before applying display limit, exact detail contains only public typed fields", async () => {
  const { shop, state, urls } = fixture();
  state.products = Array.from({ length: 260 }, (_, i) => article(i + 1));
  const last = state.products.at(-1)!;
  last.name = "Sérac frais";
  last.description =
    "<p>Information du producteur</p>" + " Qualité".repeat(400);
  const found = await shop.searchCatalog("serac", 1);
  assert.deepEqual(
    found.map((p) => p.productId),
    [last.id],
  );
  assert.deepEqual(
    urls.map((u) => Number(u.searchParams.get("skip"))),
    [0, 120, 240],
  );
  assert.equal(found[0]?.description, "Résumé");
  assert.equal(found[0]?.tags, undefined);
  const detail = await shop.getProduct(last.id);
  assert.equal(urls.at(-1)!.searchParams.get("id"), last.id);
  assert.equal(detail.description.length, 2000);
  assert.ok(detail.description.startsWith("Information du producteur"));
  assert.deepEqual(
    [detail.unit, detail.packageQuantity, detail.isPackage, detail.tags],
    ["kg", 2, true, ["local"]],
  );
  assert.doesNotMatch(JSON.stringify(detail), /private|not-a-tag|metadata|<p>/);
});

test("inventory and guarded addition refresh the selected SKU when prices and stock change", async () => {
  const { shop, state, urls } = fixture();
  assert.equal((await shop.getStock(key(1), [key(5000)])).count, 3);
  state.stock = 0;
  assert.equal((await shop.getStock(key(1), [key(5000)])).count, 0);
  assert.equal((await shop.quoteItem(key(1), 1, [])).unitPriceCents, 100);
  state.products[0]!.price = price(10);
  await assert.rejects(shop.addItem(key(1), 1, [], { unitMaxCents: 200 }));
  assert.ok(
    urls
      .filter((u) => u.pathname.endsWith("/product"))
      .every((u) => u.searchParams.get("id") === key(1)),
  );
  assert.ok(urls.every((u) => !u.pathname.includes("/add/")));
});

test("signed-in Web chat displays the current Swissdata price when the customer refers back to a product", async (t) => {
  const { fetcher, state, urls } = fixture();
  let round = 0;
  const actions: [string, object][] = [
    ["search_catalog", { query: "article 1", limit: 2 }],
    [
      "show_products",
      { productIds: [key(1)], intro: "", continueWithTools: false },
    ],
    ["read_product", { ref: { shownPosition: 1, productId: null } }],
    [
      "show_products",
      { productIds: [key(1)], intro: "", continueWithTools: false },
    ],
  ];
  const server = createApp(
    {
      ENHANCED_DATA_DIR: ":memory:",
      OPENAI_API_KEY: "model-fixture",
      SWISSDATA_BASE_URL: config.baseUrl,
      SWISSDATA_SHOP_ID: config.shopId,
      SWISSDATA_API_KEY: config.apiKey,
    },
    {
      login: async (email) => ({
        email,
        userId: "alice",
        token: customer.accessToken,
      }),
      swissdataFetch: fetcher,
      trialLedger: trialLedger(t),
      openaiFetch: meteredResponses(async () => {
        const [name, args] = actions[round++]!;
        return Response.json({
          object: "response",
          id: "r" + round,
          status: "completed",
          output: [
            {
              type: "function_call",
              call_id: "c" + round,
              name,
              arguments: JSON.stringify(args),
            },
          ],
        });
      }),
    },
  );
  try {
    const login = await request(server.app, "/ai/login", {
      username: "alice@fixture.test",
      password: "fixture",
    });
    assert.equal(login.status, 200);
    const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
    const ask = async (text: string, requestId: string) => {
      const result = await request(
        server.app,
        "/ai/chat",
        { text, requestId },
        { cookie },
      );
      assert.equal(result.status, 200);
      return JSON.parse(result.body).message;
    };
    assert.match(
      await ask("Montre-moi le premier article.", "web-lookup-1"),
      /1\.00 CHF/,
    );
    state.products[0]!.price = price(7.5);
    assert.match(
      await ask("Combien coûte-t-il maintenant ?", "web-lookup-2"),
      /7\.50 CHF/,
    );
    assert.equal(round, 4);
    assert.deepEqual(
      urls.map((u) => u.searchParams.get("id")),
      [null, key(1)],
    );
  } finally {
    server.close();
  }
});
