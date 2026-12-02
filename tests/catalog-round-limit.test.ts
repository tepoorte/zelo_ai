import assert from "node:assert/strict";
import test from "node:test";
import { ShoppingAgent } from "../src/agent/engine.js";
import type { Reasoner } from "../src/agent/provider.js";
import { TurnStore } from "../src/agent/state.js";
import { answer, call, fixtureShop, search } from "./agent-fixture.js";

const inventory = () => call("read_stock", {
  ref: { productId: "pain-1", shownPosition: null }, optionIds: [],
});

test("after the last inventory read a single tool-free selection displays only current shop data and preserves its order", async t => {
  const shop = fixtureShop(), store = new TurnStore(":memory:");
  t.after(() => store.close());
  let calls = 0;
  const model: Reasoner = {
    next: async (input, specs) => {
      if (++calls === 1) return search();
      if (calls <= 14) return inventory();
      assert.equal(calls, 15);
      assert.deepEqual(specs, []);
      assert.match(JSON.stringify(input.at(-1)), /counted/);
      return answer(JSON.stringify(["pain-1"]));
    },
    authorize: async () => assert.fail("Unexpected mutation"),
  };
  const reply = await new ShoppingAgent(model, store).run("buyer", "stock", "Quels pains as-tu en stock ?", shop.gateway);
  assert.deepEqual(shop.writes, []);
  assert.match(reply.message, /Pain de seigle.*en stock/);
  assert.doesNotMatch(reply.message, /Pain de campagne/);
  assert.equal(reply.refreshBasket, false);
  assert.deepEqual(store.memory("buyer").shown.map(p => p.productId), ["pain-1"]);
});

test("a summarizer cannot emit a mutation, arbitrary customer text, or an unknown reference", async t => {
  t.mock.method(console, "warn", () => {});
  for (const rejected of [call("clear_cart", {}), answer("Commande confirmée."), answer('["inventé"]'), answer("[]")]) {
    const shop = fixtureShop(), store = new TurnStore(":memory:");
    t.after(() => store.close());
    let rounds = 0;
    const model: Reasoner = {
      next: async (_, tools) => {
        assert.ok(rounds < 15);
        rounds++;
        return tools.length ? search() : rejected;
      },
      authorize: async () => assert.fail("Unexpected mutation"),
    };
    const reply = await new ShoppingAgent(model, store).run("buyer", "one", "Vérifie les disponibilités.", shop.gateway);
    assert.equal(rounds, 15);
    assert.match(reply.message, /informations vérifiées ne suffisent pas/);
    assert.deepEqual(shop.writes, []);
  }
});

test("catalog finalization is skipped without candidates or after any operation attempt", async t => {
  t.mock.method(console, "warn", () => {});
  for (const scenario of ["no-candidates", "mutation"] as const) {
    const shop = fixtureShop(), store = new TurnStore(":memory:");
    t.after(() => store.close());
    if (scenario === "no-candidates") shop.gateway.searchCatalog = async () => [];
    let rounds = 0;
    const model: Reasoner = {
      next: async (_, tools) => {
        assert.ok(tools.length);
        return ++rounds === 1 && scenario === "mutation" ? call("clear_cart", {}) : search();
      },
      authorize: async () => ({ authorized: true, clarification: "" }),
    };
    const reply = await new ShoppingAgent(model, store).run("buyer", scenario,
      scenario === "mutation" ? "Vide mon panier puis trouve quatre pains." : "Cherche des pains.", shop.gateway);
    assert.equal(rounds, 14);
    assert.equal(reply.refreshBasket, scenario === "mutation");
    assert.deepEqual(shop.writes, scenario === "mutation" ? ["clear"] : []);
  }
});
