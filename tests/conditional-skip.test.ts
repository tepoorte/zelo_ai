import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { ShoppingAgent } from "../src/agent/engine.js";
import type { Authorization, Step } from "../src/agent/provider.js";
import { TurnStore } from "../src/agent/state.js";
import { CommerceError } from "../src/commerce/types.js";
import { answer, call, fixtureShop, scripted } from "./agent-fixture.js";

const stockCondition = "Ajoute quatre jus de pomme seulement si les quatre sont en stock";
const remaining = "ajoute un savon de Marseille";
const reason = "Le stock vérifié est insuffisant pour les quatre jus demandés.";
const ref = (productId: string) => ({ productId, shownPosition: null });
const line = (productId: string, quantity = 1, optionIds: string[] = []) => ({ ref: ref(productId), quantity, optionIds });
const add = (productId: string, quantity = 1, optionIds: string[] = [], min: number | null = null, max: number | null = null) =>
  call("add_cart_item", { ...line(productId, quantity, optionIds), unitMinCents: min, unitMaxCents: max, deliveredTotalBelowCents: null });
const search = () => call("search_catalog", { query: "jus, savon", limit: 5 });
const showCart = () => call("show_cart", { continueWithTools: false });
const stockSkip = () => ({
  authorized: false, clarification: reason, skipCondition: {
    kind: "stock_below_minimum" as const, threshold: 4, conditionQuote: stockCondition, remainingQuote: remaining,
  },
});
const ordinaryDenial = { authorized: false, clarification: "Il reste une condition à clarifier." };

function setup(t: TestContext, steps: Step[]) {
  const shop = fixtureShop({ checkout: true });
  Object.assign(shop.products[0]!, { productId: "jus", name: "Jus de pomme", size: "1 l",
    options: [{ optionId: "trouble", name: "Trouble", extraCents: 0, groupId: null }] });
  Object.assign(shop.products[1]!, { productId: "savon", name: "Savon de Marseille", size: "100 g" });
  const model = scripted(steps);
  const store = new TurnStore(":memory:");
  t.after(() => store.close());
  const agent = new ShoppingAgent(model, store);
  const run = (message = stockCondition + ". Dans tous les cas, " + remaining + " et montre le panier.") =>
    agent.run("client", "sequence", message, shop.gateway);
  return { ...shop, model, store, run };
}

test("skipping a verified false condition preserves its reason, separately authorizes an unrelated line and replays once", async t => {
  const f = setup(t, [search(), add("jus", 4), add("savon"), showCart()]);
  const reads: string[] = [], guards: string[] = [];
  const stock = f.gateway.getStock;
  f.gateway.getStock = async (id, opts) => {
    reads.push(id);
    assert.deepEqual(opts, []);
    assert.deepEqual(f.writes, []);
    return stock(id, opts);
  };
  f.model.authorize = async ({ effect, action, independentRemainder }) => {
    assert.equal(action, "add_cart_item");
    const { productId } = effect as { productId: string };
    guards.push(productId);
    if (productId === "jus") return stockSkip();
    assert.equal(independentRemainder, remaining);
    return { authorized: true, clarification: "" };
  };
  const result = await f.run();
  assert.deepEqual(reads, ["jus"]);
  assert.deepEqual(guards, ["jus", "savon"]);
  assert.deepEqual(f.writes, ["add:savon:1:"]);
  assert.deepEqual(f.snapshot().lines.map(l => [l.productId, l.quantity]), [["savon", 1]]);
  assert.match(result.message, /Jus de pomme/i);
  assert.match(result.message, /\b3\b/);
  assert.match(result.message, /Ajout confirmé[\s\S]*1 × Savon de Marseille[\s\S]*Total du panier/);
  assert.equal((await f.run()).message, result.message);
  assert.deepEqual(guards, ["jus", "savon"]);
  assert.deepEqual(f.writes, ["add:savon:1:"]);
});

test("unit price predicates require the shop quote for the attempted variant and its matching bound", async t => {
  for (const kind of ["unit_price_above_maximum", "unit_price_below_minimum"] as const) {
    const high = kind === "unit_price_above_maximum";
    const threshold = high ? 400 : 500;
    const conditionQuote = high ? "Ajoute un jus si son prix est au plus 4 CHF" : "Ajoute un jus si son prix est au moins 5 CHF";
    const f = setup(t, [search(), add("jus", 1, ["trouble"], high ? null : threshold, high ? threshold : null), add("savon"), showCart()]);
    const calls: string[] = [];
    const quote = f.gateway.quoteItem;
    f.gateway.quoteItem = async (id, qty, opts, options) => {
      calls.push(id);
      assert.equal(qty, 1);
      assert.deepEqual(opts, ["trouble"]);
      return quote(id, qty, opts, options);
    };
    f.model.authorize = async ({ effect, independentRemainder }) => {
      if ((effect as {productId: string}).productId === "jus") return {
        authorized: false, clarification: "Le prix du jus est hors de la limite demandée.",
        skipCondition: { kind, threshold, conditionQuote, remainingQuote: remaining },
      };
      assert.equal(independentRemainder, remaining);
      return { authorized: true, clarification: "" };
    };
    await f.run(conditionQuote + ". Dans tous les cas, " + remaining + ".");
    assert.deepEqual(calls, ["jus"]);
    assert.deepEqual(f.writes, ["add:savon:1:"]);
  }
});

test("an ordinary refusal, indivisibility, a missing quote, or evidence that fails to prove the condition false stops the turn", async t => {
  for (const mode of ["ordinary", "indivisible", "unknown", "wrong-variant", "enough-stock", "forged-remainder", "missing-price-bound", "equal-price"]) {
    const price = mode === "missing-price-bound" || mode === "equal-price";
    const ceiling = mode === "missing-price-bound" ? 400 : 450;
    const conditionQuote = price ? "Ajoute quatre jus au prix maximal de " + (ceiling / 100) + " CHF chacun" : stockCondition;
    const f = setup(t, [search(), add("jus", 4, [], null, mode === "equal-price" ? 450 : null), add("savon"), showCart()]);
    const stock = f.gateway.getStock;
    f.gateway.getStock = async (id, opts) => {
      const value = await stock(id, opts);
      if (mode === "unknown") return { ...value, status: "unavailable", count: null };
      if (mode === "wrong-variant") return { ...value, optionIds: ["trouble"] };
      return mode === "enough-stock" ? { ...value, count: 4 } : value;
    };
    const guards: string[] = [];
    f.model.authorize = async ({ effect }): Promise<Authorization> => {
      const id = (effect as { productId: string }).productId;
      guards.push(id);
      if (id === "savon") return { authorized: true, clarification: "" };
      if (mode === "ordinary" || mode === "indivisible") return ordinaryDenial;
      if (price) return { authorized: false, clarification: "Prix à vérifier.", skipCondition: {
        kind: "unit_price_above_maximum", threshold: ceiling, conditionQuote, remainingQuote: remaining,
      } };
      const skip = stockSkip();
      if (mode === "forged-remainder") skip.skipCondition.remainingQuote = "ajoute aussi plusieurs savons";
      return skip;
    };
    const text = conditionQuote + ". Ensuite, " + remaining + (mode === "indivisible" ? ", seulement si tout est possible." : ".");
    await f.run(text);
    assert.deepEqual(guards, ["jus"], mode);
    assert.deepEqual(f.writes, [], mode);
  }
});

test("changing quantity, variant, tool, or submitting a basket cannot turn a skipped product into a write", async t => {
  const constraints = { atomic: false, deliveredCeilingCents: null, goodsCeilingCents: null };
  const bulk = { lines: [line("jus"), line("savon")], constraints };
  const forbidden = [
    add("jus", 1), add("jus", 4, ["trouble"]), call("set_cart_quantity", line("jus", 1)),
    call("remove_cart_item", { ref: ref("jus"), optionIds: [] }), call("clear_cart", {}),
    call("add_cart_selection", bulk), call("replace_cart_selection", { ...bulk, excludeCurrentProducts: false }),
  ];
  for (const blocked of [...forbidden, undefined]) {
    const steps = [search(), add("jus", 4)];
    const f = setup(t, steps);
    await f.gateway.addItem("savon", 1, []);
    f.writes.length = 0;
    const ref = (await f.gateway.checkoutStatus()).invoiceQuoteRef!;
    if (!blocked) steps.push(call("checkout_status", {}));
    steps.push(blocked ?? call("place_invoice_order", { quoteRef: ref, deliveredTotalBelowCents: null }), answer("Terminé."));
    let guards = 0;
    f.model.authorize = async () => ++guards === 1 ? stockSkip() : { authorized: true, clarification: "", orderAuthority: "direct_request" };
    await f.run();
    assert.equal(guards, 1, blocked?.calls[0]?.name ?? "place_invoice_order");
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.snapshot().lines.map(l => [l.productId, l.quantity]), [["savon", 1]]);
  }
});

test("a second refusal for the remaining product does not spend the first refusal as authority", async t => {
  const f = setup(t, [search(), add("jus", 4), add("savon")]);
  const guards: string[] = [];
  f.model.authorize = async ({ effect, independentRemainder }) => {
    const id = (effect as { productId: string }).productId;
    guards.push(id);
    if (id === "jus") return stockSkip();
    assert.equal(independentRemainder, remaining);
    return { authorized: false, clarification: "La variante de savon doit être précisée." };
  };
  const result = await f.run();
  assert.deepEqual(guards, ["jus", "savon"]);
  assert.deepEqual(f.writes, []);
  assert.match(result.message, /Jus de pomme/i);
  assert.match(result.message, /\b3\b/);
  assert.match(result.message, /variante de savon/);
});

test("a skip verdict cannot simultaneously authorize the add or suggest a replacement write", async t => {
  for (const contradictory of [{ authorized: true }, { retryWith: "replace_cart_selection" as const }]) {
    const f = setup(t, [search(), add("jus", 4), add("savon"), showCart()]);
    let guards = 0;
    f.model.authorize = async () => { guards++; return { ...stockSkip(), ...contradictory }; };
    const result = await f.run();
    assert.match(result.message, /suspendu/);
    assert.deepEqual(f.writes, []);
    assert.equal(guards, 1);
  }
});

test("an acknowledged earlier addition survives a false condition and an independently authorized later addition", async t => {
  const f = setup(t, [search(), add("riz"), add("jus", 4), add("savon"), showCart()]);
  f.products.push({ ...f.products[0]!, productId: "riz", name: "Riz complet", options: [] });
  const guards: string[] = [];
  f.model.authorize = async ({ effect, independentRemainder }) => {
    const id = (effect as { productId: string }).productId;
    guards.push(id);
    assert.equal(independentRemainder, id === "savon" ? remaining : undefined);
    return id === "jus" ? stockSkip() : { authorized: true, clarification: "" };
  };
  const run = () => f.run("Ajoute un riz complet. " + stockCondition + ". Dans tous les cas, " + remaining + " et montre le panier.");
  const result = await run();
  assert.match(result.message, /Ajout confirmé[^\n]*Riz complet[\s\S]*Ajout ignoré pour Jus de pomme[\s\S]*Ajout confirmé[^\n]*Savon de Marseille[\s\S]*Ton panier/);
  assert.deepEqual(f.snapshot().lines.map(l => [l.productId, l.quantity]), [["riz", 1], ["savon", 1]]);
  assert.equal((await run()).message, result.message);
  assert.deepEqual(f.writes, ["add:riz:1:", "add:savon:1:"]);
  assert.deepEqual(guards, ["riz", "jus", "savon"]);
});

test("a prior single-occurrence grant cannot add the same item a second time after a skip", async t => {
  const f = setup(t, [search(), add("savon"), add("jus", 4), add("savon"), showCart()]);
  const guards: string[] = [];
  f.model.authorize = async ({ effect }) => {
    const id = (effect as { productId: string }).productId;
    guards.push(id);
    return id === "jus" ? stockSkip() : { authorized: true, clarification: "" };
  };
  const result = await f.run("Ajoute un premier savon. " + stockCondition + ". Ensuite, " + remaining + ".");
  assert.deepEqual(guards, ["savon", "jus"]);
  assert.deepEqual(f.writes, ["add:savon:1:"]);
  assert.match(result.message, /Ajout confirmé[\s\S]*Ajout ignoré pour Jus de pomme[\s\S]*déjà été traitée/);
});

test("an uncertain earlier write stops before the conditional step and any subsequent addition", async t => {
  const f = setup(t, [search(), add("riz"), add("jus", 4), add("savon"), showCart()]);
  f.products.push({ ...f.products[0]!, productId: "riz", name: "Riz complet", options: [] });
  const addItem = f.gateway.addItem;
  f.gateway.addItem = async (...args) => {
    await addItem(...args);
    throw new CommerceError("effect_unknown", "Acknowledgement lost.");
  };
  const guards: string[] = [];
  f.model.authorize = async ({ effect }) => {
    const id = (effect as { productId: string }).productId;
    guards.push(id);
    return id === "jus" ? stockSkip() : { authorized: true, clarification: "" };
  };
  const run = () => f.run("Ajoute un riz complet. " + stockCondition + ". Ensuite, " + remaining + ".");
  const result = await run();
  assert.equal((await run()).message, result.message);
  assert.deepEqual(guards, ["riz"]);
  assert.deepEqual(f.writes, ["add:riz:1:"]);
  assert.doesNotMatch(result.message, /Ajout ignoré pour Jus de pomme/);
});

test("successive false predicates retain every skipped product and narrow the remaining customer instruction", async t => {
  const secondCondition = "ajoute quatre savons si les quatre sont en stock";
  const last = "montre le panier";
  const secondScope = secondCondition + ", puis " + last;
  const f = setup(t, [search(), add("jus", 4), add("savon", 4), add("jus"), answer("Terminé.")]);
  const remainderScopes: (string | undefined)[] = [];
  f.model.authorize = async ({ effect, independentRemainder }) => {
    remainderScopes.push(independentRemainder);
    const skip = stockSkip();
    if ((effect as {productId: string}).productId === "jus") skip.skipCondition.remainingQuote = secondScope;
    else {
      skip.skipCondition.conditionQuote = secondCondition;
      skip.skipCondition.remainingQuote = last;
    }
    return skip;
  };
  const result = await f.run(stockCondition + ". Dans tous les cas, " + secondScope + ".");
  assert.deepEqual(remainderScopes, [undefined, secondScope]);
  assert.deepEqual(f.writes, []);
  assert.match(result.message, /Jus de pomme[\s\S]*Savon de Marseille/i);
});
