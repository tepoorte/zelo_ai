import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { SwissdataCommerce, type CommercePrincipal } from "../src/commerce/index.js";

const config = { baseUrl: "https://fixture.test/api", apiKey: "fixture", shopId: "shop", country: "CHE" };
const customer: CommercePrincipal = { kind: "customer", accessToken: "fixture" };
const prices = { countryCode: "CHE", price: 12, vat: 0 };
const options = ["small", "medium", "large", "extra"].map(id => ({ id, name: id, price: prices }));
const original = { id: "cake", type: "sell", name: "Panettone", availableRegions: ["centre"], price: prices,
  shortDescription: "Spécialité de saison", description: "<p>Fabriqué artisanalement.</p>",
  tags: ["Noël"], optionsIds: options.map(o => o.id), availableOptions: options,
  defaultSupplier: { isCompany: true, companyName: "Fournil", metadata: "private-marker" } };

function fixture(principal: CommercePrincipal = customer) {
  const products = [original, { ...original, id: "cake2", name: "Panettone amandes", availableRegions: ["est"] },
    { ...original, id: "cake3", name: "Panettone fruits" }, { ...original, id: "inactive", active: false },
    { ...original, id: "non-sale", type: "buy" }];
  const calls: URL[] = [];
  const metrics = { count: 2, concurrency: 0, peak: 0 };
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(init?.method, "GET");
    assert.equal(init?.cache, "no-store");
    const url = new URL(String(input));
    calls.push(url);
    if (url.pathname.endsWith("/product")) {
      assert.equal(url.searchParams.get("autoFetch"), "availableOptions,defaultSupplier");
      return Response.json(products);
    }
    if (url.pathname.endsWith("/country")) return Response.json([{ id: "ch", countryCode: "CHE", currency: "CHF" }]);
    if (url.pathname.endsWith("/order")) return Response.json([
      { id: "basket", customerId: "me", status: "basket", currency: "CHF", country: "ch", region: "centre", products: [] },
    ]);
    if (url.pathname.endsWith("/count")) {
      assert.ok(url.pathname.includes("/centre/"));
      ++metrics.concurrency;
      metrics.peak = Math.max(metrics.peak, metrics.concurrency);
      await setImmediate();
      --metrics.concurrency;
      const option = url.searchParams.get("optionsIds");
      if (option === "medium") return Response.json({}, { status: 503 });
      return Response.json({ count: option === "small" ? 0 : metrics.count, metadata: "private-marker" });
    }
    throw new Error("Unexpected route");
  };
  return { shop: new SwissdataCommerce(config, principal, fetcher), calls, metrics };
}

test("regional availability ranks eligible products once and shares region resolution across all variants", async () => {
  const { shop, calls, metrics } = fixture();
  const found = await shop.searchCatalogAvailability(["panettoni", "panettone", "fournil"], 2);
  assert.equal(found.matchingProducts, 3);
  assert.equal(found.truncated, true);
  assert.deepEqual(found.products.map(entry => entry.product.productId), ["cake", "cake2"]);
  const [first, restricted] = found.products;
  assert.equal(first.product.description, "Fabriqué artisanalement.");
  assert.equal(first.product.shortDescription, "Spécialité de saison");
  assert.equal(first.product.supplierName, "Fournil");
  assert.deepEqual(first.product.tags, ["Noël"]);
  assert.equal(first.furtherOptionCombinations, true);
  assert.deepEqual(first.stock.map(s => [s.optionIds, s.status, s.count]), [
    [[], "counted", 2], [["small"], "counted", 0], [["medium"], "unavailable", null], [["large"], "counted", 2],
  ]);
  assert.deepEqual(restricted.stock.map(s => [s.status, s.count]), first.stock.map(s => [s.status, s.count]));
  assert.equal(calls.filter(url => url.pathname.endsWith("/product")).length, 1);
  assert.equal(calls.filter(url => url.pathname.endsWith("/order")).length, 1);
  assert.equal(calls.filter(url => url.pathname.endsWith("/count")).length, 8);
  assert.doesNotMatch(JSON.stringify(found), /private-marker/);
  metrics.count = 9;
  const fresh = await shop.searchCatalogAvailability(["fabriqué artisanalement"], 8);
  assert.equal(fresh.truncated, false);
  assert.equal(fresh.products[0].stock[0].count, 9);
  assert.equal(metrics.peak, 4);
});

test("unknown regions and absent candidates do not trigger inventory or create a basket", async () => {
  const { shop, calls } = fixture({ kind: "guest" });
  const missing = await shop.searchCatalogAvailability(["introuvable"], 8);
  assert.deepEqual(missing, { products: [], matchingProducts: 0, truncated: false });
  const result = await shop.searchCatalogAvailability(["fournil"], 8);
  assert.equal(result.products.length, 3);
  assert.ok(result.products.every(entry => entry.stock.every(s => s.status === "region_required" && s.count === null)));
  assert.ok(calls.every(url => url.pathname.endsWith("/product")));
  const total = calls.length;
  for (const terms of [[], [""], ["a", "b", "c", "d", "e"]]) {
    await assert.rejects(shop.searchCatalogAvailability(terms, 8), { code: "invalid_search" });
  }
  await assert.rejects(shop.searchCatalogAvailability(["cake"], 9), { code: "invalid_search" });
  assert.equal(calls.length, total);
});
