import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { ShoppingAgent } from "../src/agent/engine.js";
import type { Authorization, ModelItem, Reasoner, Step } from "../src/agent/provider.js";
import type { Proposal } from "../src/agent/proposals.js";
import { TurnStore } from "../src/agent/state.js";
import { CommerceError } from "../src/commerce/types.js";
import { answer, call, fixtureShop, scripted, search } from "./agent-fixture.js";

const addBread = (quantity = 1) => call("add_cart_item", {
  ref: { productId: "pain-1", shownPosition: null }, quantity, optionIds: [],
  unitMinCents: null, unitMaxCents: null, deliveredTotalBelowCents: null,
});
const addOne = (productId: string, unitMaxCents: number | null = null) => call("add_cart_item", {
  ref: { productId, shownPosition: null }, quantity: 1, optionIds: [],
  unitMinCents: null, unitMaxCents, deliveredTotalBelowCents: null,
});
const showCart = () => call("show_cart", { continueWithTools: true });
const single: Authorization = { authorized: true, clarification: "" };
const repeated = (ordinal: number, customerQuote: string, total = 2): Authorization =>
  ({ ...single, occurrenceAuthorization: { ordinal, total, customerQuote } });

function setup(t: TestContext, model: Reasoner) {
  const shop = fixtureShop();
  const store = new TurnStore(":memory:");
  t.after(() => store.close());
  const agent = new ShoppingAgent(model, store);
  const send = (id: string, text: string, onIntermediate?: (message: string) => Promise<void>) =>
    agent.run("whatsapp/customer", id, text, shop.gateway, undefined, undefined, onIntermediate);
  return { shop, send };
}

test("a clear, empty-cart display, price-based proposal choice, additional item and delivery slot run in order", async t => {
  const request = "Vide le panier, montre-le vide, puis propose deux pains. Ajoute le moins cher uniquement si son prix est sous 5 CHF. Ajoute aussi un lait et prépare le créneau du matin du 27 novembre 2099. Je ne commande pas encore.";
  const milk = "lait";
  const date = "2099-11-27";
  const steps: (Step | ((input: ModelItem[]) => Step))[] = [
    call("clear_cart", {}), showCart(), search(),
    call("show_proposals", {
      proposals: ["pain-2", "pain-1"].map(productId => ({ lines: [{ productId, quantity: 1, optionIds: [] }] })),
      maxGoodsCents: null, requestedConstraints: [], continueWithTools: true,
    }),
    input => {
      const last = input.at(-1);
      assert.ok(last && "type" in last && last.type === "function_call_output" && typeof last.output === "string");
      const { shownProposals } = JSON.parse(last.output) as { shownProposals: Proposal[] };
      assert.deepEqual(shownProposals.map(p => p.goodsTotalCents), [500, 450]);
      const eligible = shownProposals.filter(p => p.goodsTotalCents !== null && p.goodsTotalCents < 500);
      assert.equal(eligible.length, 1);
      return addOne(eligible[0]!.lines[0]!.productId, 499);
    },
    addOne(milk), call("list_delivery_slots", { date }), call("set_delivery_slot", { slotId: "matin" }),
    answer("Le créneau demandé est préparé."),
  ];
  const actions: string[] = [];
  const model: Reasoner = {
    next: async input => {
      const planned = steps.shift();
      assert.ok(planned);
      return typeof planned === "function" ? planned(input) : planned;
    },
    authorize: async ({ text, action, effect, evidence }) => {
      assert.equal(text, request);
      const events = (evidence as { tool?: string }[]).flatMap(e => e.tool ?? []);
      const fields = effect as { productId?: string; unitMaxCents?: number; slotId?: string };
      if (fields.productId === "pain-1") {
        assert.deepEqual(events, ["clear_cart", "show_cart", "search_catalog", "show_proposals"]);
        assert.equal(fields.unitMaxCents, 499);
      }
      if (fields.productId === milk) assert.equal(events.at(-1), "add_cart_item");
      if (action === "set_delivery_slot") {
        assert.equal(events.at(-1), "list_delivery_slots");
        assert.equal(fields.slotId, "matin");
      }
      actions.push(fields.productId ?? action);
      return { ...single, laterStepsRequested: action !== "set_delivery_slot" };
    },
  };
  const { shop, send } = setup(t, model);
  shop.products.push({ ...shop.products[0]!, productId: milk, name: "Lait entier", options: [] });
  await shop.gateway.addItem("pain-2", 3, []);
  const setSlot = shop.gateway.setDeliverySlot;
  shop.gateway.setDeliverySlot = async slotId => ({ ...await setSlot(slotId), estimatedDeliveryDate: date + " 08:00" });
  shop.gateway.placeInvoiceOrder = async () => assert.fail("Only slot preparation was authorized");
  const displayed: string[] = [];
  const run = () => send("groceries", request, async message => {
    assert.deepEqual(shop.writes, ["add:pain-2:3:", "clear"]);
    displayed.push(message);
  });
  const result = await run();
  assert.equal(displayed.length, 2);
  assert.match(displayed[0]!, /Ton panier est vide/);
  assert.match(displayed[1]!, /Proposition 1[\s\S]*Proposition 2/);
  assert.deepEqual(actions, ["clear_cart", "pain-1", milk, "set_delivery_slot"]);
  assert.deepEqual(shop.writes, ["add:pain-2:3:", "clear", "add:pain-1:1:", "add:lait:1:", "slot:matin"]);
  const sections = ["✓ Le panier est vide.", "Panier · étape 1\nTon panier est vide.", "Proposition 1", "Proposition 2",
    "✓ Ajout confirmé au panier pour 1 × Pain de seigle", "✓ Ajout confirmé au panier pour 1 × Lait entier",
    "✓ Créneau enregistré", "Le créneau demandé est préparé."];
  let previous = -1;
  for (const section of sections) {
    const position = result.message.indexOf(section);
    assert.ok(position > previous, section);
    previous = position;
  }
  assert.deepEqual(shop.snapshot().lines.map(l => [l.productId, l.quantity]), [["pain-1", 1], [milk, 1]]);
  assert.equal((await run()).message, result.message);
  assert.equal(displayed.length, 2);
});

test("a later clarification resumes from a verified first receipt even when the planner only asked a question", async t => {
  const request = "Ajoute un pain de seigle, puis demande-moi quel lait je souhaite ajouter.";
  const choice = "Une bouteille de lait entier.";
  const question = "Quel lait souhaites-tu ?";
  const model = scripted([search(), addBread(), answer(question), call("read_cart", {}), search(), addOne("lait"), answer("Le lait est ajouté.")]);
  model.authorize = async ({ text, effect, memory, evidence }) => {
    const { productId } = effect as { productId: string };
    if (text === request) {
      assert.equal(productId, "pain-1");
      return { ...single, laterStepsRequested: true };
    }
    assert.equal(text, choice);
    assert.equal(productId, "lait");
    assert.deepEqual(memory.dialogue.map(m => m.content), [request, "✓ Ajout confirmé au panier pour 1 × Pain de seigle.\n\n" + question]);
    const read = (evidence as { tool?: string; result?: { lines?: { productId: string; quantity: number }[] } }[])
      .find(e => e.tool === "read_cart");
    assert.deepEqual(read?.result?.lines?.map(l => [l.productId, l.quantity]), [["pain-1", 1]]);
    return single;
  };
  const { shop, send } = setup(t, model);
  shop.products.push({ ...shop.products[0]!, productId: "lait", name: "Lait entier", options: [] });
  const first = await send("part-one", request);
  assert.match(first.message, /✓ Ajout confirmé au panier pour 1 × Pain de seigle[\s\S]*Quel lait/);
  const second = await send("part-two", choice);
  assert.equal(second.message, "Le lait est ajouté.");
  assert.deepEqual(await send("part-one", request), first);
  assert.deepEqual(await send("part-two", choice), second);
  assert.deepEqual(shop.writes, ["add:pain-1:1:", "add:lait:1:"]);
});

test("two distinct additions survive a product clarification and a replay, with the original limit enforced", async t => {
  const request = "Ajoute un pain, montre le panier, ajoute encore un exemplaire du même pain, puis montre le panier à nouveau.";
  const choice = "Le pain de seigle.";
  const ordinals: number[] = [];
  const model = scripted([answer("Quel pain souhaites-tu ?"), search(), addBread(), showCart(), addBread(), showCart(), addBread()]);
  model.authorize = async ({ text, memory, evidence, effect, occurrence }) => {
    assert.equal(text, choice);
    assert.ok(memory.dialogue.some(m => m.role === "user" && m.content === request));
    assert.ok(occurrence);
    ordinals.push(occurrence.ordinal);
    assert.equal((effect as { quantity: number }).quantity, 1);
    if (occurrence.ordinal === 2) {
      assert.equal(occurrence.remainingIncludingProposed, 1);
      const events = evidence as { tool?: string; confirmedWrite?: { action: string; effect: object; ordinal: number } }[];
      const prior = events.findIndex(e => e.confirmedWrite?.action === "add_cart_item");
      assert.ok(prior >= 0);
      assert.deepEqual(events[prior]!.confirmedWrite, { action: "add_cart_item", effect, ordinal: 1 });
      assert.ok(events.findIndex(e => e.tool === "show_cart") > prior);
    } else assert.equal(occurrence.remainingIncludingProposed, null);
    return repeated(occurrence.ordinal, choice);
  };
  const { shop, send } = setup(t, model);
  await send("first", request);
  const [result, retry] = await Promise.all([send("choice", choice), send("choice", choice)]);
  assert.match(result.message, /déjà été traitée/);
  assert.deepEqual(retry, result);
  assert.deepEqual(ordinals, [1, 2]);
  assert.deepEqual(shop.writes, ["add:pain-1:1:", "add:pain-1:1:"]);
  assert.equal(shop.snapshot().lines[0]?.quantity, 2);
});

test("a single instruction cannot be replayed by altering the proposed quantity", async t => {
  for (const quantity of [1, 2]) {
    const model = scripted([search(), addBread(), addBread(quantity)]);
    let checks = 0;
    model.authorize = async () => { checks++; return single; };
    const { shop, send } = setup(t, model);
    const result = await send("single", "Ajoute un pain.");
    assert.equal(checks, 1);
    assert.match(result.message, /déjà été traitée/);
    assert.deepEqual(shop.writes, ["add:pain-1:1:"]);
  }
});

test("a repeat needs its own grounded approval for the exact ordinal and original total", async t => {
  const text = "Ajoute un pain puis ajoute un second pain.";
  for (const verdict of [single, repeated(1, text), repeated(2, text, 3), repeated(2, "des mots inventés")]) {
    const model = scripted([search(), addBread(), addBread()]);
    model.authorize = async ({ occurrence }) => occurrence?.ordinal === 1 ? repeated(1, text) : verdict;
    const { shop, send } = setup(t, model);
    const result = await send("repeat", text);
    assert.match(result.message, /déjà été traitée/);
    assert.deepEqual(shop.writes, ["add:pain-1:1:"]);
  }
});

test("the second authorization can reject a skipped requested display even after a cart read", async t => {
  const text = "Ajoute un pain, montre-moi le panier et ensuite ajoute un deuxième pain.";
  const model = scripted([search(), addBread(), call("read_cart", {}), addBread()]);
  let checks = 0;
  model.authorize = async ({ occurrence, evidence }) => {
    checks++;
    if (occurrence?.ordinal === 1) return repeated(1, text);
    const events = evidence as { tool?: string }[];
    assert.ok(events.some(e => e.tool === "read_cart"));
    assert.ok(!events.some(e => e.tool === "show_cart"));
    return { authorized: false, clarification: "Le premier panier doit être affiché." };
  };
  const { shop, send } = setup(t, model);
  const result = await send("missing", text);
  assert.equal(checks, 2);
  assert.match(result.message, /premier panier doit être affiché/);
  assert.deepEqual(shop.writes, ["add:pain-1:1:"]);
});

test("an authorized repeated selection cannot be replayed as overlapping single and bulk additions", async t => {
  const text = "Répète cette sélection deux fois.";
  const bulk = call("add_cart_selection", {
    lines: ["pain-1", "pain-2"].map(productId => ({ ref: { productId, shownPosition: null }, quantity: 2, optionIds: [] })),
    constraints: { atomic: false, goodsCeilingCents: null, deliveredCeilingCents: null },
  });
  for (const bulkFirst of [true, false]) {
    const model = scripted([search(), ...(bulkFirst ? [bulk, addBread()] : [addBread(), bulk])]);
    let checks = 0;
    model.authorize = async () => { checks++; return repeated(1, text); };
    const { shop, send } = setup(t, model);
    const result = await send("overlap", text);
    assert.match(result.message, /déjà été traitée/);
    assert.equal(checks, 1);
    assert.deepEqual(shop.writes, bulkFirst ? ["add:pain-1:2:", "add:pain-2:2:"] : ["add:pain-1:1:"]);
  }
});

test("an uncertain first addition stops all remaining occurrences and repeated webhooks", async t => {
  const text = "Ajoute un pain deux fois séparément.";
  for (const failure of [new CommerceError("effect_unknown", "ack lost"), new SyntaxError("truncated shop response")]) {
    const model = scripted([search(), addBread(), addBread()]);
    let checks = 0;
    model.authorize = async () => { checks++; return repeated(1, text); };
    const { shop, send } = setup(t, model);
    const add = shop.gateway.addItem;
    shop.gateway.addItem = async (...args) => { await add(...args); throw failure; };
    const result = await send("lost", text);
    assert.deepEqual(await send("lost", text), result);
    assert.equal(checks, 1);
    assert.equal(result.refreshBasket, true);
    assert.deepEqual(shop.writes, ["add:pain-1:1:"]);
  }
});
