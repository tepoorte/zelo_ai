import assert from "node:assert/strict";
import { test } from "node:test";
import { ShoppingAgent } from "../src/agent/engine.js";
import type { Reasoner } from "../src/agent/provider.js";
import { TurnStore } from "../src/agent/state.js";
import { catalogImage, CommerceError } from "../src/commerce/types.js";
import { add, call, fixtureShop, scripted, search } from "./agent-fixture.js";

const instructions = "Ajoute un pain tranché, montre le panier, puis ajoute deux autres du même pain et montre le résultat.";
const oneBread = call("add_cart_item", {
  ref: { productId: "pain-1", shownPosition: null }, quantity: 1, optionIds: ["tranche"],
  unitMinCents: null, unitMaxCents: null, deliveredTotalBelowCents: null,
});
const showCart = (continueWithTools: boolean) => call("show_cart", { continueWithTools });
const authorizeStages: Reasoner["authorize"] = async ({ text, occurrence }) => ({
  authorized: true, clarification: "",
  occurrenceAuthorization: { ordinal: occurrence!.ordinal, total: 2, customerQuote: text },
});

for (const live of [false, true]) {
  test("fresh basket snapshots survive the two requested bread additions " + (live ? "with live delivery" : "in one reply"), async () => {
    const shop = fixtureShop(), store = new TurnStore(":memory:");
    const read = shop.gateway.getCart;
    let reads = 0;
    shop.gateway.getCart = async () => {
      const cart = await read();
      reads++;
      return { ...cart, adjustments: [{ label: "Remise fidélité", amountCents: -25 }], totalCents: cart.totalCents! - 25 };
    };
    const sent: string[] = [];
    const model = scripted([search(), oneBread, showCart(true), add("pain-1"), showCart(false)]);
    model.authorize = authorizeStages;
    try {
      const reply = await new ShoppingAgent(model, store).run("alice", "bread", instructions, shop.gateway, undefined, undefined,
        live ? async text => { assert.deepEqual(shop.writes, ["add:pain-1:1:tranche"]); sent.push(text); } : undefined);
      assert.equal(reads, 2);
      assert.deepEqual(shop.writes, ["add:pain-1:1:tranche", "add:pain-1:2:tranche"]);
      const [first, second] = reply.message.split("Panier · étape 2");
      assert.match(first, /Panier · étape 1\n• 1 × Pain de seigle \(Tranché\) · 4,50 CHF l’unité/);
      assert.match(first, /Remise fidélité : -0,25 CHF\nTotal du panier : 4,25 CHF/);
      assert.match(second, /3 × Pain de seigle \(Tranché\).*\nRemise fidélité : -0,25 CHF\nTotal du panier : 13,25 CHF/);
      assert.equal(store.memory("alice").dialogue.at(-1)?.content, reply.message);
      if (live) {
        assert.equal(sent.length, 1);
        assert.ok(reply.message.startsWith(sent[0]));
        assert.ok(reply.remainingMessage?.includes("Panier · étape 2"));
        assert.doesNotMatch(reply.remainingMessage!, /étape 1|1 × Pain de seigle/);
      } else assert.equal(reply.remainingMessage, undefined);
    } finally { store.close(); }
  });
}

test("a failed intermediate delivery preserves the observed state and stops dependent writes", async () => {
  const shop = fixtureShop(), store = new TurnStore(":memory:");
  const model = scripted([search(), oneBread, showCart(true), add("pain-1")]);
  model.authorize = authorizeStages;
  try {
    const reply = await new ShoppingAgent(model, store).run("alice", "failed-send", instructions, shop.gateway,
      undefined, undefined, async () => { throw new Error("send failed"); });
    assert.deepEqual(shop.writes, ["add:pain-1:1:tranche"]);
    assert.match(reply.message, /Panier · étape 1[\s\S]*1 × Pain de seigle[\s\S]*arrêté la suite/);
    assert.equal(reply.remainingMessage, undefined);
  } finally { store.close(); }
});

test("a later planning failure keeps the last observed basket in the canonical reply", async () => {
  const shop = fixtureShop(), store = new TurnStore(":memory:");
  const model = scripted([search(), oneBread, showCart(true)]);
  try {
    const reply = await new ShoppingAgent(model, store).run("alice", "failed-plan", instructions, shop.gateway,
      undefined, undefined, async () => {});
    assert.match(reply.message, /Panier · étape 1[\s\S]*1 × Pain de seigle[\s\S]*pas pu terminer/);
    assert.match(reply.remainingMessage!, /pas pu terminer/);
    assert.doesNotMatch(reply.remainingMessage!, /Panier · étape/);
    assert.deepEqual(shop.writes, ["add:pain-1:1:tranche"]);
  } finally { store.close(); }
});

test("a failure to read the requested view stops before the next mutation", async () => {
  const shop = fixtureShop(), store = new TurnStore(":memory:");
  shop.gateway.getCart = async () => { throw new CommerceError("invalid_cart", "invalid snapshot"); };
  const model = scripted([search(), oneBread, showCart(true), add("pain-1")]);
  model.authorize = authorizeStages;
  try {
    const reply = await new ShoppingAgent(model, store).run("alice", "failed-read", instructions, shop.gateway);
    assert.match(reply.message, /1 × Pain de seigle[\s\S]*arrêté là/);
    assert.doesNotMatch(reply.message, /Panier · étape|Total du panier/);
    assert.deepEqual(shop.writes, ["add:pain-1:1:tranche"]);
  } finally { store.close(); }
});

test("showing the basket between recommendations and a selected addition preserves product ordinals and photos", async () => {
  const shop = fixtureShop(), store = new TurnStore(":memory:");
  shop.products[1][catalogImage] = "https://images.invalid/pain.jpg";
  // structuredClone drops symbol-keyed metadata, whereas the shop adapter supplies it directly.
  shop.gateway.searchCatalog = async () => shop.products;
  try {
    const model = scripted([
      search(), call("show_products", { productIds: ["pain-2", "pain-1"], intro: "Les deux pains", continueWithTools: true }),
      showCart(true), add(null, 1), showCart(false),
    ]);
    const reply = await new ShoppingAgent(model, store).run("alice", "choices",
      "Montre les pains et le panier, puis ajoute deux du premier, tranchés, et remontre le panier.", shop.gateway);
    assert.match(reply.message, /Les deux pains[\s\S]*Panier · étape 1\nTon panier est vide.[\s\S]*Panier · étape 2\n• 2 × Pain de campagne/);
    assert.deepEqual(shop.writes, ["add:pain-2:2:tranche"]);
    assert.equal(store.memory("alice").shown[0].productId, "pain-2");
    assert.equal(reply.productPhotos?.[0].productId, "pain-2");
  } finally { store.close(); }
});

const recommendationPanels = [
  { tool: "show_products", heading: "Voici le pain de campagne", step: call("show_products", {
    productIds: ["pain-2"], intro: "Voici le pain de campagne", continueWithTools: true,
  }) },
  { tool: "show_proposals", heading: "Proposition 1", step: call("show_proposals", {
    proposals: [{ lines: [{ productId: "pain-2", quantity: 1, optionIds: [] }] }],
    continueWithTools: true, maxGoodsCents: null, requestedConstraints: [],
  }) },
];
for (const panel of recommendationPanels) {
  test(panel.tool + " delivers the earlier receipt and the recommendation before the next basket display and addition", async () => {
    const shop = fixtureShop(), store = new TurnStore(":memory:");
    shop.products[1][catalogImage] = "https://images.invalid/campagne.jpg";
    shop.gateway.searchCatalog = async () => shop.products;
    const model = scripted([search(), oneBread, panel.step, showCart(true), add("pain-2"), showCart(false)]);
    const sent: string[] = [];
    try {
      const reply = await new ShoppingAgent(model, store).run("alice", "ordered-panels",
        "Ajoute un pain de seigle tranché, propose un autre pain, montre mon panier, puis ajoute deux pains de campagne tranchés et remontre-moi le panier.",
        shop.gateway, undefined, undefined, async text => {
          assert.deepEqual(shop.writes, ["add:pain-1:1:tranche"]);
          sent.push(text);
        });
      assert.equal(sent.length, 2);
      assert.match(sent[0], /^✓ Ajout confirmé au panier pour 1 × Pain de seigle/);
      assert.ok(sent[0].indexOf(panel.heading) > sent[0].indexOf("Ajout confirmé"));
      assert.doesNotMatch(sent[0], /Panier · étape/);
      assert.match(sent[1], /^Panier · étape 1\n• 1 × Pain de seigle/);
      assert.doesNotMatch(sent[1], /Pain de campagne|Ajout confirmé/);
      assert.match(reply.remainingMessage!, /^✓ Ajout confirmé au panier pour 2 × Pain de campagne[\s\S]*Panier · étape 2/);
      assert.equal(reply.message, [...sent, reply.remainingMessage].join("\n\n"));
      assert.equal(store.memory("alice").dialogue.at(-1)?.content, reply.message);
      assert.deepEqual(reply.productPhotos?.map(p => p.productId), ["pain-2"]);
    } finally { store.close(); }
  });
}

test("a failed recommendation delivery stops the requested addition, keeping only the undelivered portion for the final send", async () => {
  const shop = fixtureShop(), store = new TurnStore(":memory:");
  const model = scripted([search(), showCart(true), recommendationPanels[0].step, add("pain-2")]);
  let deliveries = 0;
  try {
    const reply = await new ShoppingAgent(model, store).run("alice", "failed-recommendation",
      "Montre le panier, recommande un pain, puis ajoute deux pains de campagne tranchés.", shop.gateway,
      undefined, undefined, async () => { if (++deliveries === 2) throw new Error("send failed"); });
    assert.equal(deliveries, 2);
    assert.deepEqual(shop.writes, []);
    assert.match(reply.message, /Panier · étape 1[\s\S]*Voici le pain de campagne[\s\S]*arrêté la suite/);
    assert.match(reply.remainingMessage!, /^Voici le pain de campagne[\s\S]*arrêté la suite/);
    assert.doesNotMatch(reply.remainingMessage!, /Panier · étape 1/);
  } finally { store.close(); }
});
