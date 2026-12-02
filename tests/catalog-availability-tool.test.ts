import assert from "node:assert/strict";
import test from "node:test";
import { ShoppingAgent } from "../src/agent/engine.js";
import type { Reasoner } from "../src/agent/provider.js";
import { TurnStore } from "../src/agent/state.js";
import type { CatalogAvailability, ProductSummary, StockSnapshot } from "../src/commerce/types.js";
import { answer, call, fixtureShop, scripted } from "./agent-fixture.js";

function counted(p: ProductSummary, count: number, optionIds: string[] = []): StockSnapshot {
  return { productId: p.productId, name: p.name, optionIds, status: "counted", count, basis: "storefront_inventory" };
}
const findStock = call("search_catalog_availability", { queries: ["pains", "pain"], limit: 8 });
const show = (ids: string[]) => call("show_products", {
  productIds: ids, intro: "Voici les formats disponibles.", continueWithTools: false,
});

test("a stock family lookup supplies descriptions and exact regional variant counts in one read and preserves the customer's displayed order", async () => {
  const { products, gateway, writes } = fixtureShop();
  const [rye, country] = products;
  rye!.description = "Pétri à la main par la boulangerie.";
  country!.description = "Cuit par la même boulangerie.";
  const live: CatalogAvailability = { matchingProducts: 2, truncated: false, products: [
    { product: rye!, stock: [counted(rye!, 0), counted(rye!, 4, ["tranche"])], furtherOptionCombinations: false },
    { product: country!, stock: [counted(country!, 3)], furtherOptionCombinations: true },
  ] };
  let reads = 0;
  gateway.searchCatalogAvailability = async (queries, limit) => {
    assert.deepEqual(queries, ["pains", "pain"]);
    assert.equal(limit, 8);
    reads++;
    return live;
  };
  const store = new TurnStore(":memory:");
  try {
    let round = 0;
    const model: Reasoner = {
      async next(input) {
        if (round++ === 0) return findStock;
        const result = input.at(-1);
        assert.ok(result && "type" in result && result.type === "function_call_output");
        const observation = JSON.parse(String(result.output));
        assert.equal(observation.matchingProducts, 2);
        assert.equal(observation.products[0].product.description, rye!.description);
        assert.deepEqual(observation.products[0].stock[1], { optionIds: ["tranche"], status: "counted", count: 4 });
        return show([country!.productId, rye!.productId]);
      },
      async authorize() { throw new Error("A catalogue question must only read"); },
    };
    const activity: string[] = [];
    const reply = await new ShoppingAgent(model, store).run("customer", "stock", "Quels pains avez-vous en stock ?", gateway, undefined, event => activity.push(event));
    assert.match(reply.message, /1\. Pain de campagne.*en stock, autres variantes à vérifier/);
    assert.match(reply.message, /2\. Pain de seigle.*500 g : sur commande \(stock physique à zéro\), Tranché : en stock/);
    assert.equal(reply.refreshBasket, false);
    assert.equal(reads, 1);
    assert.deepEqual(writes, []);
    assert.deepEqual(activity, ["thinking", "stock", "proposals"]);
    assert.deepEqual(store.memory("customer").shown.map(p => p.productId), [country!.productId, rye!.productId]);
  } finally { store.close(); }
});

test("an orderable article with no stock on hand can be displayed and then added on the customer's instruction", async (t) => {
  const { products, gateway, writes, snapshot } = fixtureShop();
  const lard = { ...products[0]!, productId: "lard", name: "Lard de Begnins" };
  products.push(lard);
  gateway.searchCatalogAvailability = async () => ({
    matchingProducts: 1, truncated: false,
    products: [{ product: lard, stock: [counted(lard, 0)], furtherOptionCombinations: false }],
  });
  const store = new TurnStore(":memory:");
  t.after(() => store.close());
  const model = scripted([
    call("search_catalog_availability", { queries: ["lard"], limit: 1 }),
    call("show_products", { productIds: [lard.productId], intro: "", continueWithTools: false }),
    call("add_cart_item", { ref: { productId: null, shownPosition: 1 }, optionIds: [], quantity: 2,
      unitMinCents: null, unitMaxCents: null, deliveredTotalBelowCents: null }),
    answer("Deux portions ont été ajoutées au panier."),
  ]);
  model.authorize = async ({ text, action }) => {
    assert.equal(action, "add_cart_item");
    assert.equal(text, "Oui, ajoutes-en deux au panier.");
    return { authorized: true, clarification: "" };
  };
  const agent = new ShoppingAgent(model, store);
  const lookup = await agent.run("customer", "stock", "Tu as du lard de Begnins en stock ?", gateway);
  assert.match(lookup.message, /Lard de Begnins.*sur commande \(stock physique à zéro\)/);
  assert.equal(writes.length, 0);
  await agent.run("customer", "add", "Oui, ajoutes-en deux au panier.", gateway);
  assert.deepEqual(snapshot().lines.map(({ productId, quantity }) => ({ productId, quantity })), [{ productId: "lard", quantity: 2 }]);
  assert.deepEqual(writes, ["add:lard:2:"]);
});

test("a subsequent read for the same variant replaces its observation and keeps the other variants", async () => {
  const { products, gateway } = fixtureShop();
  const p = products[0]!;
  gateway.searchCatalogAvailability = async () => ({ matchingProducts: 1, truncated: false, products: [
    { product: p, stock: [counted(p, 7), counted(p, 0, ["tranche"])], furtherOptionCombinations: false },
  ] });
  gateway.getStock = async () => ({ ...counted(p, 0, ["tranche"]), count: null, status: "unavailable" });
  const store = new TurnStore(":memory:");
  try {
    const model = scripted([findStock, call("read_stock", { ref: { productId: p.productId, shownPosition: null }, optionIds: ["tranche"] }), show([p.productId])]);
    const reply = await new ShoppingAgent(model, store).run("customer", "variant", "Quels formats de pain sont disponibles ?", gateway);
    assert.match(reply.message, /500 g : en stock, Tranché : stock à vérifier/);
    assert.doesNotMatch(reply.message, /épuisé/);
  } finally { store.close(); }
});
