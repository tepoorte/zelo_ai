import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { ShoppingAgent } from "../src/agent/engine.js";
import { TurnStore } from "../src/agent/state.js";
import type { RequestedView, Step } from "../src/agent/provider.js";
import { CommerceError, type DeliverySlot } from "../src/commerce/types.js";
import { add, call, fixtureShop, scripted, search } from "./agent-fixture.js";

const day = "2026-11-30";
const window = { date: day, earliestStart: "12:00", latestEnd: "18:00" };
const delivery: RequestedView = { kind: "delivery", window };
const cart: RequestedView = { kind: "cart" };
const readSlots = call("list_delivery_slots", { date: day });
const showSlots = (more: boolean) => call("show_delivery_slots", { ...window, continueWithTools: more });
const showCart = (more: boolean) => call("show_cart", { continueWithTools: more });
const slots: DeliverySlot[] = [
  { slotId: "morning", date: day, start: "07:00", end: "08:00" },
  { slotId: "afternoon", date: day, start: "16:00", end: "17:00" },
];
const quote = "propose-moi les créneaux de lundi après-midi puis montre-moi le panier final";
const request = "Ajoute deux articles, " + quote;
function scenario(t: TestContext, steps: Step[], views: RequestedView[], customerQuote: string = quote) {
  const store = new TurnStore(":memory:");
  t.after(() => store.close());
  const shop = fixtureShop();
  const dates: (string | undefined)[] = [];
  shop.gateway.listDeliverySlots = async date => { dates.push(date); return slots; };
  const planner = scripted(steps, { authorized: true, clarification: "", laterStepsRequested: true,
    closingViews: { views, customerQuote } });
  const agent = new ShoppingAgent(planner, store);
  const shown: string[] = [];
  const run = (text = request) => agent.run("customer", "once", text, shop.gateway, undefined, undefined, async s => { shown.push(s); });
  return { store, shop, dates, shown, run };
}

test("a full-day Swissdata read followed by a terminal basket still presents the requested afternoon", async t => {
  const f = scenario(t, [search(), add("pain-1"), readSlots, showCart(false)], [delivery, cart]);
  const reply = await f.run();
  assert.match(reply.message, /lundi,? 30 novembre 2026[\s\S]*16:00 à 17:00[\s\S]*Ton panier[\s\S]*2 × Pain de seigle/);
  assert.doesNotMatch(reply.message, /07:00|Commande confirmée/);
  assert.deepEqual(f.dates, [day]);
  assert.deepEqual(f.shop.writes, ["add:pain-1:2:tranche"]);
  assert.equal(f.store.memory("customer").orderSlotOffer, undefined);
  assert.equal((await f.run()).message, reply.message);
  assert.deepEqual(f.dates, [day]);
  assert.equal(f.shop.writes.length, 1);
});

test("explicit streamed availability is shown once and the basket remains in the final message", async t => {
  const f = scenario(t, [search(), add("pain-1"), showSlots(true), showCart(false)], [delivery, cart]);
  const reply = await f.run();
  assert.equal(f.shown.length, 1);
  assert.match(f.shown[0]!, /16:00 à 17:00/);
  assert.doesNotMatch(reply.remainingMessage!, /16:00/);
  assert.match(reply.remainingMessage!, /Ton panier/);
  assert.equal(reply.message.split("16:00").length - 1, 1);
  assert.deepEqual(f.dates, [day]);
});

test("the customer's presentation order also works when the basket precedes the choices", async t => {
  const reversed = "montre le panier et ensuite les disponibilités du 30 novembre après midi";
  const f = scenario(t, [search(), add("pain-1"), showSlots(false)], [cart, delivery], reversed);
  const reply = await f.run("Ajoute les deux articles puis " + reversed);
  assert.match(reply.message, /2 × Pain de seigle[\s\S]*16:00 à 17:00/);
  assert.deepEqual(f.dates, [day]);
  assert.equal(f.shop.writes.length, 1);
});

test("a cart mutation invalidates an older day read, and empty or unverifiable slots still leave the basket visible", async t => {
  for (const serviceDown of [false, true]) {
    const f = scenario(t, [readSlots, search(), add("pain-1"), showCart(false)], [delivery, cart]);
    let reads = 0;
    f.shop.gateway.listDeliverySlots = async () => {
      if (++reads === 1) return slots;
      if (serviceDown) throw new CommerceError("unavailable", "unavailable");
      return [slots[0]!];
    };
    const reply = await f.run();
    assert.equal(reads, 2);
    assert.match(reply.message, serviceDown ? /pas pu vérifier[\s\S]*Ton panier/ : /Aucun créneau[\s\S]*Ton panier/);
    assert.doesNotMatch(reply.message, /16:00|07:00/);
    assert.equal(f.shop.writes.length, 1);
  }
});

test("an internal lookup without a grounded request to present it stays internal", async t => {
  const f = scenario(t, [search(), add("pain-1"), readSlots, showCart(false)], [delivery, cart]);
  const reply = await f.run("Ajoute deux articles, montre-moi mon panier.");
  assert.match(reply.message, /Ton panier/);
  assert.doesNotMatch(reply.message, /Créneaux|16:00|07:00/);
  assert.deepEqual(f.dates, [day]);
});
