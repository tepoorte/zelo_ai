import assert from "node:assert/strict";
import test from "node:test";
import { addSelection, replaceSelection } from "../src/agent/add-selection.js";
import { ShoppingAgent } from "../src/agent/engine.js";
import { TurnStore } from "../src/agent/state.js";
import type { ToolContext } from "../src/agent/tools.js";
import { CommerceError } from "../src/commerce/types.js";
import { answer, call, fixtureShop, scripted } from "./agent-fixture.js";

const constraints = {
  atomic: false,
  deliveredCeilingCents: null,
  goodsCeilingCents: null,
};
const lines = [
  { productId: "pain-1", quantity: 2, optionIds: ["tranche"] },
  { productId: "pain-2", quantity: 1, optionIds: [] },
];
function setup() {
  const f = fixtureShop();
  const guards: Array<{ name: string; effect: object }> = [];
  const ctx: ToolContext = {
    commerce: f.gateway,
    known: new Map(f.products.map((p) => [p.productId, p.name])),
    catalog: new Map(f.products.map((p) => [p.productId, p])),
    shown: [],
    slots: new Map(),
    recall: () => {
      throw new Error("Unexpected recall");
    },
    readExchange: () => {
      throw new Error("Unexpected recall");
    },
    guard: async (name, effect) => {
      guards.push({ name, effect });
    },
  };
  return { ...f, guards, ctx };
}
const hasCode = (expected: string) => (e: unknown) =>
  e instanceof CommerceError && e.code === expected;

test("one delegated request clears seven basket lines and adds four chosen articles exactly once", async () => {
  const shop = fixtureShop();
  for (const name of ["Pommes", "Carottes", "Poires", "Poireaux", "Kiwis"]) {
    shop.products.push({ ...shop.products[0]!, productId: name.toLowerCase(), name });
  }
  for (const product of shop.products) await shop.gateway.addItem(product.productId, 2, []);
  const originalWrites = shop.writes.length;
  const readSizes: number[] = [];
  shop.gateway.getCart = async () => {
    const cart = shop.snapshot();
    readSizes.push(cart.lines.length);
    return cart;
  };
  const chosen = shop.products.slice(2, 6).map(p => p.productId);
  const request = "Vide tout le panier, puis ajoute quatre articles différents de ton choix.";
  const model = scripted([
    call("read_cart", {}),
    call("search_catalog", { query: "", limit: 8 }),
    call("clear_cart", {}),
    call("add_cart_selection", {
      lines: chosen.map(productId => ({
        ref: { productId, shownPosition: null }, quantity: 1, optionIds: [],
      })),
      constraints,
    }),
    call("read_cart", {}),
    answer("Ton panier contient les quatre articles."),
  ]);
  const authorizations: string[] = [];
  model.authorize = async ({ text, action }) => {
    assert.equal(text, request);
    authorizations.push(action);
    return { authorized: true, clarification: "" };
  };
  const store = new TurnStore(":memory:");
  try {
    const agent = new ShoppingAgent(model, store);
    const send = () => agent.run("whatsapp-user", "replace-basket", request, shop.gateway);
    const result = await send();
    assert.equal(result.message, "Ton panier contient les quatre articles.");
    assert.deepEqual(await send(), result);
    assert.deepEqual(authorizations, ["clear_cart", "add_cart_selection"]);
    assert.deepEqual(shop.writes.slice(originalWrites), ["clear", ...chosen.map(id => "add:" + id + ":1:")]);
    assert.deepEqual(readSizes, [7, 4]);
    assert.deepEqual(shop.snapshot().lines.map(l => [l.productId, l.quantity]), chosen.map(id => [id, 1]));
  } finally {
    store.close();
  }
});

test("two independently authorized lines use one current catalog quote and one group authorization", async () => {
  const { ctx, gateway, guards, writes } = setup();
  let quotes = 0;
  const single = gateway.quoteItem;
  gateway.quoteItems = async (requested, context) => {
    quotes++;
    assert.deepEqual(requested, lines);
    assert.deepEqual(context, { forBasket: true });
    assert.equal(writes.length, 0);
    return Promise.all(
      requested.map((l) => single(l.productId, l.quantity, l.optionIds)),
    );
  };
  gateway.quoteItem = async () => {
    throw new Error("Expected a single bulk quote");
  };
  const result = await addSelection(ctx, lines, constraints);
  assert.equal(quotes, 1);
  assert.equal(guards.length, 1);
  assert.equal(guards[0].name, "add_cart_selection");
  assert.deepEqual(writes, ["add:pain-1:2:tranche", "add:pain-2:1:"]);
  assert.equal(result.confirmed.length, 2);
  assert.equal(result.cart.totalCents, 1400);
  assert.match(
    ctx.receipt!,
    /2 × Pain de seigle \(Tranché\).*1 × Pain de campagne/,
  );
});

test("an invalid second live quote stops the selection before authorization or writes", async () => {
  const { ctx, gateway, guards, writes } = setup();
  const single = gateway.quoteItem;
  gateway.quoteItems = undefined;
  gateway.quoteItem = async (...args) => {
    const q = await single(...args);
    return q.productId === "pain-2" ? { ...q, optionIds: ["tranche"] } : q;
  };
  await assert.rejects(
    addSelection(ctx, lines, constraints),
    hasCode("selection_quote_invalid"),
  );
  gateway.quoteItem = single;
  await assert.rejects(
    addSelection(
      ctx,
      [lines[0], { ...lines[1], optionIds: ["unlisted"] }],
      constraints,
    ),
    hasCode("invalid_options"),
  );
  assert.equal(guards.length, 0);
  assert.equal(writes.length, 0);
  assert.equal(ctx.receipt, undefined);
});

test("a failed second write reports the verified prefix, stops and never rolls back or retries", async () => {
  const { ctx, gateway, writes } = setup();
  const add = gateway.addItem;
  let attempts = 0;
  gateway.addItem = async (...args) => {
    attempts++;
    if (attempts === 2) throw new CommerceError("effect_unknown", "timeout");
    return add(...args);
  };
  const third = { productId: "pain-1", quantity: 3, optionIds: [] };
  await assert.rejects(
    addSelection(ctx, [...lines, third], constraints),
    hasCode("effect_unknown"),
  );
  assert.equal(attempts, 2);
  assert.deepEqual(writes, ["add:pain-1:2:tranche"]);
  assert.match(ctx.receipt!, /Pain de seigle/);
  assert.doesNotMatch(ctx.receipt!, /campagne/);
});

test("duplicate identical variants and basket-level conditions are rejected without any write", async () => {
  const { ctx, guards, writes } = setup();
  const a = { ...lines[0], optionIds: ["a", "b"] },
    b = { ...lines[0], quantity: 3, optionIds: ["b", "a"] };
  await assert.rejects(
    addSelection(ctx, [a, b], constraints),
    hasCode("duplicate_selection_line"),
  );
  for (const guard of [
    { ...constraints, atomic: true },
    { ...constraints, deliveredCeilingCents: 6000 },
    { ...constraints, goodsCeilingCents: 6000 },
  ]) {
    await assert.rejects(
      addSelection(ctx, lines, guard),
      hasCode("selection_constraint_unsupported"),
    );
  }
  assert.equal(guards.length, 0);
  assert.equal(writes.length, 0);
});

test("a denied group authorization leaves every line untouched", async () => {
  const { ctx, writes } = setup();
  ctx.guard = async () => {
    throw new Error("clarification requise");
  };
  await assert.rejects(
    addSelection(ctx, lines, constraints),
    /clarification requise/,
  );
  assert.equal(writes.length, 0);
  assert.equal(ctx.receipt, undefined);
});

test("two variants of the same product remain separate lines", async () => {
  const { ctx, writes } = setup();
  const result = await addSelection(
    ctx,
    [lines[0], { ...lines[0], quantity: 1, optionIds: [] }],
    constraints,
  );
  assert.deepEqual(writes, ["add:pain-1:2:tranche", "add:pain-1:1:"]);
  assert.equal(result.cart.lines.length, 2);
  assert.equal(result.cart.totalCents, 1350);
});

test("a replacement preflights the complete selection, authorizes reset and adds together, and reconciles the exact cart", async () => {
  const { ctx, gateway, guards, writes, snapshot } = setup();
  await gateway.addItem("pain-2", 3, []);
  const original = snapshot(), checked: string[] = [];
  const quote = gateway.quoteItem;
  gateway.quoteItem = async (id, quantity, options, context) => {
    assert.deepEqual(writes, ["add:pain-2:3:"]);
    assert.deepEqual(context, { forBasket: true });
    checked.push(id);
    return quote(id, quantity, options, context);
  };
  gateway.getStock = async () => assert.fail("Warehouse inventory is not a requirement for a replacement");
  const result = await replaceSelection(ctx, lines, constraints, false);
  assert.equal(result.status, "replaced");
  assert.deepEqual(checked, lines.map(l => l.productId));
  assert.equal(guards.length, 1);
  assert.equal(guards[0]?.name, "replace_cart_selection");
  assert.deepEqual((guards[0]?.effect as {previousCart: unknown}).previousCart, original);
  assert.deepEqual(writes, ["add:pain-2:3:", "clear", "add:pain-1:2:tranche", "add:pain-2:1:"]);
  assert.deepEqual(snapshot().lines.map(l => l.quantity), [2, 1]);
  assert.match(ctx.receipt!, /vidage.+Ajouts confirmés.+Pain de seigle.+campagne/);
  gateway.quoteItem = quote;
  const unchanged = await replaceSelection(ctx, lines, constraints, false);
  assert.equal(unchanged.status, "already_matches");
  assert.equal(writes.length, 4);
  assert.equal(guards.length, 1);
});

test("replacement leaves the old basket intact on an unavailable line, indivisible conditions or denied authorization", async () => {
  const { ctx, gateway, guards, writes, snapshot } = setup();
  await gateway.addItem("pain-2", 5, []);
  const original = snapshot(), quote = gateway.quoteItem;
  gateway.quoteItem = async (id, quantity, options, context) => {
    if (id === "pain-2" && context?.forBasket) throw new CommerceError("product_unavailable", "Produit retiré du catalogue.");
    return quote(id, quantity, options, context);
  };
  await assert.rejects(replaceSelection(ctx, lines, constraints, false), hasCode("product_unavailable"));
  gateway.quoteItem = quote;
  await assert.rejects(replaceSelection(ctx, lines, { ...constraints, atomic: true }, false), hasCode("selection_constraint_unsupported"));
  await assert.rejects(replaceSelection(ctx, lines, { ...constraints, goodsCeilingCents: 100 }, false), hasCode("selection_constraint_unsupported"));
  assert.equal(guards.length, 0);
  ctx.guard = async () => { throw new Error("Client only asked for suggestions"); };
  await assert.rejects(replaceSelection(ctx, lines, constraints, false), /suggestions/);
  assert.deepEqual(writes, ["add:pain-2:5:"]);
  assert.deepEqual(snapshot(), original);
});

test("on a lost add response during replacement, retains the reset and earlier confirmed quantities", async () => {
  const { ctx, gateway, writes, snapshot } = setup();
  await gateway.addItem("pain-2", 7, []);
  const add = gateway.addItem;
  gateway.addItem = async (...params) => {
    const cart = await add(...params);
    if (params[0] === "pain-2") throw new Error("connection closed after commit");
    return cart;
  };
  await assert.rejects(replaceSelection(ctx, lines, constraints, false), hasCode("effect_unknown"));
  assert.deepEqual(writes, ["add:pain-2:7:", "clear", "add:pain-1:2:tranche", "add:pain-2:1:"]);
  assert.match(ctx.receipt!, /vidage.+Pain de seigle/);
  assert.doesNotMatch(ctx.receipt!, /campagne/);
  assert.deepEqual(snapshot().lines.map(l => l.quantity), [2, 1]);
});

test("replacement supports one chosen line and detects extra items on the final independent read", async () => {
  const { ctx, gateway, writes } = setup();
  await gateway.addItem("pain-2", 2, []);
  const get = gateway.getCart;
  let reads = 0;
  gateway.getCart = async () => {
    reads++;
    if (reads === 2) await gateway.addItem("pain-2", 4, []);
    return get();
  };
  await assert.rejects(replaceSelection(ctx, [lines[0]], constraints, false), hasCode("effect_unknown"));
  assert.deepEqual(writes, ["add:pain-2:2:", "clear", "add:pain-1:2:tranche", "add:pain-2:4:"]);
  assert.match(ctx.receipt!, /vidage.+Pain de seigle/);
});

test("a lost reset acknowledgement halts the replacement before any add or retry", async () => {
  const { ctx, gateway, writes } = setup();
  await gateway.addItem("pain-2", 5, []);
  const clear = gateway.clearCart;
  gateway.clearCart = async expected => {
    await clear(expected);
    throw new Error("connection closed after reset");
  };
  await assert.rejects(replaceSelection(ctx, lines, constraints, false), hasCode("effect_unknown"));
  assert.deepEqual(writes, ["add:pain-2:5:", "clear"]);
  assert.equal(ctx.receipt, undefined);
});

test("the same turn cannot clear the basket a second time after a verified replacement", async () => {
  const f = fixtureShop();
  await f.gateway.addItem("pain-2", 7, []);
  const model = scripted([
    call("search_catalog", { query: "", limit: 8 }),
    call("replace_cart_selection", {
      excludeCurrentProducts: false,
      lines: lines.map(line => ({
        ref: { productId: line.productId, shownPosition: null }, quantity: line.quantity, optionIds: line.optionIds,
      })),
      constraints,
    }),
    call("clear_cart", {}),
  ]);
  const authorized: string[] = [];
  model.authorize = async ({ action }) => {
    authorized.push(action);
    return { authorized: true, clarification: "" };
  };
  const store = new TurnStore(":memory:");
  try {
    const agent = new ShoppingAgent(model, store);
    const send = () => agent.run("web-user", "turn-1", "Remplace le panier par ces deux pains.", f.gateway);
    const first = await send();
    assert.match(first.message, /déjà été traitée/);
    assert.deepEqual(await send(), first);
    assert.deepEqual(authorized, ["replace_cart_selection"]);
    assert.deepEqual(f.writes, ["add:pain-2:7:", "clear", "add:pain-1:2:tranche", "add:pain-2:1:"]);
  } finally {
    store.close();
  }
});

test("four new products exclude every SKU in the original basket, including a different variant of one", async () => {
  const { ctx, products, gateway, guards, writes, snapshot } = setup();
  for (const name of ["Carotte", "Poire", "Pomme", "Betterave", "Kiwi", "Chou"]) {
    const product = { ...products[0]!, productId: name.toLowerCase(), name };
    products.push(product);
    ctx.catalog.set(product.productId, product);
    ctx.known.set(product.productId, name);
  }
  const original = products.slice(0, 4), alternatives = products.slice(4, 8);
  for (const p of original) await gateway.addItem(p.productId, 1, []);
  const input = (p: typeof products[number]) => ({ productId: p.productId, quantity: 1, optionIds: [] as string[] });
  const originalCart = snapshot();

  const identical = await replaceSelection(ctx, original.map(input), constraints, true);
  assert.equal(identical.status, "selection_overlaps_cart");
  const mixed = [{ ...input(original[0]!), optionIds: ["tranche"] }, ...alternatives.slice(1).map(input)];
  const rejected = await replaceSelection(ctx, mixed, constraints, true);
  assert.deepEqual(rejected.overlappingProducts, [{ productId: original[0]!.productId, name: original[0]!.name }]);
  assert.deepEqual(rejected.excludedProductIds, original.map(p => p.productId));
  assert.deepEqual(snapshot(), originalCart);
  assert.equal(writes.length, 4);
  assert.equal(guards.length, 0);

  const accepted = await replaceSelection(ctx, alternatives.map(input), constraints, true);
  assert.equal(accepted.status, "replaced");
  assert.deepEqual(snapshot().lines.map(l => l.productId), alternatives.map(p => p.productId));
  assert.equal((guards[0]?.effect as { excludeCurrentProducts: boolean }).excludeCurrentProducts, true);

  // A later replacement that explicitly keeps three SKUs is valid.
  const keepThree = await replaceSelection(ctx, mixed, constraints, false);
  assert.equal(keepThree.status, "replaced");
  assert.deepEqual(snapshot().lines.map(l => l.productId), mixed.map(l => l.productId));
});
