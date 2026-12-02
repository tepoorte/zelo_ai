import assert from "node:assert/strict";
import test from "node:test";
import { BadArguments, tools, type ToolContext } from "../src/agent/tools.js";
import { deliveryAvailability } from "../src/agent/delivery-availability.js";
import { CommerceError, type Commerce, type DeliverySlot } from "../src/commerce/types.js";
import { fixtureShop } from "./agent-fixture.js";

const date = "2099-04-24";
const show = tools.find(tool => tool.spec.name === "show_delivery_slots")!;
const slot = (slotId: string, start: string, end: string, day = date): DeliverySlot =>
  ({ slotId, date: day, start, end });
const window = { date, earliestStart: "12:00", latestEnd: "18:00" };

function context(listDeliverySlots: Commerce["listDeliverySlots"]): ToolContext {
  return {
    commerce: { ...fixtureShop().gateway, listDeliverySlots },
    known: new Map(), catalog: new Map(), slots: new Map(), shown: [],
    guard: () => assert.fail("Reading delivery dates requested a write"),
    recall: () => assert.fail(), readExchange: () => assert.fail(),
  };
}

test("informational delivery presentation includes only full windows on the requested day and never offers an order", async () => {
  const midday = slot("midday", "12:00", "13:00"), evening = slot("evening", "17:00", "18:00");
  const ctx = context(async (day, hours) => {
    assert.equal(day, date);
    assert.deepEqual(hours, { earliestStart: "12:00", latestEnd: "18:00" });
    return [slot("overlap", "11:30", "12:30"), midday, evening,
      slot("late", "17:30", "18:30"), slot("tomorrow", "13:00", "14:00", "2099-04-25")];
  });
  const result = await show.run({ ...window, continueWithTools: true }, ctx);
  assert.deepEqual(result, { status: "available", slots: [midday, evening] });
  assert.deepEqual([...ctx.slots.keys()], ["midday", "evening"]);
  assert.deepEqual(ctx.deliveryDisplay?.window, window);
  assert.equal(ctx.deliveryDisplay?.continueWithTools, true);
  assert.match(ctx.deliveryDisplay!.message, /24 avril 2099[\s\S]*12:00 à 13:00[\s\S]*17:00 à 18:00/);
  assert.doesNotMatch(ctx.deliveryDisplay!.message, /11:30|17:30|25 avril|commande/);
  assert.equal(ctx.offeredOrderSlots, undefined);
  assert.equal(ctx.offeredCheckoutRef, undefined);
  assert.equal(ctx.terminal, undefined);
});

test("an empty time window and a failed lookup get distinct scoped responses", async () => {
  for (const unavailable of [false, true]) {
    const ctx = context(async () => {
      if (unavailable) throw new CommerceError("swissdata_unavailable", "unavailable");
      return [slot("morning", "08:00", "09:00")];
    });
    const result = await show.run({ ...window, continueWithTools: true }, ctx);
    assert.deepEqual(result, { status: unavailable ? "unavailable" : "empty", slots: [] });
    assert.match(ctx.deliveryDisplay!.message, unavailable ? /pas pu vérifier/ : /Aucun créneau/);
    assert.match(ctx.deliveryDisplay!.message, /24 avril 2099 entre 12:00 et 18:00/);
    assert.equal(ctx.deliveryDisplay?.continueWithTools, true);
    assert.equal(ctx.slots.size, 0);
  }
});

test("undated availability supports an open bound and an end at midnight", async () => {
  const ctx = context(async day => {
    assert.equal(day, undefined);
    return [slot("night", "23:00", "24:00")];
  });
  await show.run({ date: null, earliestStart: null, latestEnd: "24:00", continueWithTools: false }, ctx);
  assert.match(ctx.deliveryDisplay!.message, /23:00 à 24:00/);
  assert.equal(ctx.deliveryDisplay?.continueWithTools, false);
});

test("presenting a scoped day can reuse its complete read; other days and upcoming windows query again", async () => {
  const requests: (string | undefined)[] = [];
  const ctx = context(async day => {
    requests.push(day);
    return [slot("early", "08:00", "10:00", day), slot("late", "14:00", "16:00", day)];
  });
  const list = tools.find(tool => tool.spec.name === "list_delivery_slots")!;
  await list.run({ date }, ctx);
  const completeRead = ctx.exactDaySlotRead;
  assert.equal(completeRead?.slots.length, 2);
  const same = await deliveryAvailability(ctx, window, completeRead);
  assert.deepEqual(requests, [date]);
  assert.deepEqual(same.slots.map(s => s.slotId), ["late"]);
  // Explicit presentations always check again, even if an internal read exists.
  await show.run({ ...window, continueWithTools: false }, ctx);
  await deliveryAvailability(ctx, { ...window, date: "2099-04-25" }, completeRead);
  await deliveryAvailability(ctx, { ...window, date: null }, completeRead);
  assert.deepEqual(requests, [date, date, "2099-04-25", undefined]);
  await list.run({ date: null }, ctx);
  assert.equal(ctx.exactDaySlotRead, undefined);
  await list.run({ date }, ctx);
  ctx.commerce.listDeliverySlots = async () => { throw new CommerceError("swissdata_unavailable", "offline"); };
  await assert.rejects(list.run({ date }, ctx), CommerceError);
  assert.equal(ctx.exactDaySlotRead, undefined);
});

test("an impossible date or time window can be replanned before reaching the shop", async () => {
  for (const invalid of [{ date: "2099-02-30" }, { latestEnd: "11:00" }, { latestEnd: "12:00" },
    { earliestStart: "24:00" }, { earliestStart: "14:65" }]) {
    const ctx = context(async () => assert.fail("Invalid window reached the shop"));
    await assert.rejects(async () => show.run({ ...window, ...invalid, continueWithTools: false }, ctx), BadArguments);
  }
});
