import assert from "node:assert/strict";
import test from "node:test";
import { normalizeDeliveryTimestamp, resolveDeliveryType, slotsForBasket, swissdataSlotDateRange } from "../src/commerce/delivery.js";
import { CommerceError, SwissdataCommerce, type CommercePrincipal } from "../src/commerce/index.js";

const basket = {
  id: "basket-a", customerId: "alice", status: "basket", country: "ch", currency: "CHF",
  products: [], region: "west", deliveryType: "home",
};
const slot = {
  id: "morning", region: "west", deliveryTypeId: "home", date: "24-04-2099",
  timeStart: 480, timeEnd: 600, quantity: 2, ordersIds: [], deliveriesIds: [], isAvailable: true,
};

test("a saved delivery preference must serve the customer's region and postal code; alternatives are never picked silently", () => {
  const home = { id: "home", availableRegions: ["west"], zones: "1000, 1200" };
  const pickup = { id: "pickup", availableRegions: ["west"] };
  const profile = { region: "west", addresses: [{zip: "1000"}] };
  assert.equal(resolveDeliveryType([home, pickup], {}, { ...profile, favoriteDeliveryType: "home" }), "home");
  assert.equal(resolveDeliveryType([home, pickup], {}, profile), undefined);
  assert.equal(resolveDeliveryType([home, pickup], { deliveryAddress: {zip: "1201"} }, {
    ...profile, favoriteDeliveryType: "home",
  }), undefined);
  assert.equal(resolveDeliveryType([home], {}, { ...profile, region: "east" }), undefined);
  assert.equal(resolveDeliveryType([home], {}, profile), "home");
});

test("a full requested date returns no alternative; order and delivery allocations share capacity", () => {
  const full = { ...slot, deliveriesIds: ["a"], ordersIds: ["b"] };
  const later = { ...slot, id: "later", date: "25-04-2099" };
  const now = new Date("2099-04-20T12:00:00Z");
  assert.deepEqual(slotsForBasket([full, later], basket, "2099-04-24", now), []);
  assert.equal(slotsForBasket([full, later], basket, undefined, now)[0].slotId, "later");
});

test("Deco wall-clock dates and ISO instants agree across Zurich midnight and DST", () => {
  assert.equal(normalizeDeliveryTimestamp("27-03-2027 08:00"), "27-03-2027 08:00");
  assert.equal(normalizeDeliveryTimestamp("2027-03-27T07:00:00Z"), "27-03-2027 08:00");
  assert.equal(normalizeDeliveryTimestamp("2027-03-28T06:00:00Z"), "28-03-2027 08:00");
  assert.equal(normalizeDeliveryTimestamp("2027-03-28T22:15:00.000Z"), "29-03-2027 00:15");
  assert.equal(normalizeDeliveryTimestamp("2027-03-28T23:15:00+01:00"), "29-03-2027 00:15");
  assert.equal(normalizeDeliveryTimestamp("2027-03-28T08:00"), "28-03-2027 08:00");
  assert.equal(normalizeDeliveryTimestamp("2027-02-30T22:30:00Z"), null);
  const midnight = { ...slot, date: "2027-03-28T22:00:00.000Z" };
  const now = new Date("2027-03-24T10:00:00Z");
  assert.equal(slotsForBasket([midnight], basket, "2027-03-29", now)[0].date, "2027-03-29");
  assert.deepEqual(slotsForBasket([midnight], basket, "2027-03-28", now), []);
  assert.equal(swissdataSlotDateRange("2027-03-29"), "29-03-2027:29-03-2027");
});

test("a specific future date queries the Swissdata date range and includes later times beyond the initial 30 suggestions", async () => {
  const shop = new SwissdataCommerce({
    apiKey: "fixture", baseUrl: "https://example.test/v1", shopId: "shop", country: "CHE",
  }, { kind: "customer", accessToken: "alice-token" }, async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/country")) return Response.json([{ id: "ch", countryCode: "CHE", currency: "CHF" }]);
    if (url.pathname.endsWith("/order")) return Response.json([basket]);
    if (url.pathname.endsWith("/delivery-type")) return Response.json([{id: "home", useDeliverySlots: true}]);
    assert.ok(url.pathname.endsWith("/delivery-slot"));
    assert.equal(url.searchParams.get("date"), "24-04-2099:24-04-2099");
    return Response.json(Array.from({ length: 45 }, (_, i) => ({
      ...slot, id: "s-" + i, timeStart: 480 + i * 10, timeEnd: 490 + i * 10,
    })));
  });
  const available = await shop.listDeliverySlots("2099-04-24");
  assert.equal(available.length, 45);
  assert.equal(available.at(-1)?.start, "15:20");
});

test("an existing delivery method that has stopped serving the basket's address must be reselected", async () => {
  const called: string[] = [];
  const shop = new SwissdataCommerce({
    apiKey: "fixture", baseUrl: "https://example.test/v1", shopId: "shop", country: "CHE",
  }, { kind: "customer", accessToken: "alice-token" }, async (input) => {
    const path = new URL(String(input)).pathname;
    called.push(path);
    if (path.endsWith("/country")) return Response.json([{ id: "ch", countryCode: "CHE", currency: "CHF" }]);
    if (path.endsWith("/order")) return Response.json([{...basket, deliveryAddress: {zip: "1200"}}]);
    if (path.endsWith("/delivery-type")) return Response.json([
      {id: "home", useDeliverySlots: true, zones: "1000"}, {id: "pickup", useDeliverySlots: true},
    ]);
    throw new Error("An alternative must not be selected silently");
  });
  await assert.rejects(shop.listDeliverySlots("2099-04-24"),
    (err: unknown) => err instanceof CommerceError && err.code === "delivery_method_required");
  assert.ok(called.every((path) => !path.endsWith("/delivery-slot")));
});

for (const change of [{ date: "25-04-2099" }, { timeEnd: 660 }, { ordersIds: ["one", "two"] }]) {
  test("changing an offered slot before selection never grants a different interval: " + JSON.stringify(change), async () => {
    const calls: string[] = [];
    let read = 0;
    const shop = new SwissdataCommerce({
      apiKey: "fixture", baseUrl: "https://example.test/v1", shopId: "shop", country: "CHE",
    }, {kind: "customer", accessToken: "alice"}, async (input, init) => {
      const path = new URL(String(input)).pathname;
      calls.push(init?.method ?? "GET");
      if (path.endsWith("/country")) return Response.json([{ id: "ch", countryCode: "CHE", currency: "CHF" }]);
      if (path.endsWith("/order")) return Response.json([basket]);
      if (path.endsWith("/delivery-type")) return Response.json([{id: "home", useDeliverySlots: true}]);
      if (path.endsWith("/delivery-slot")) return Response.json([read++ ? { ...slot, ...change } : slot]);
      throw new Error("Unexpected endpoint");
    });
    assert.equal((await shop.listDeliverySlots("2099-04-24")).length, 1);
    await assert.rejects(shop.setDeliverySlot("morning"),
      (error: unknown) => error instanceof CommerceError && error.code === "slot_unavailable");
    assert.ok(calls.every((method) => method === "GET"));
  });
}

const channels: CommercePrincipal[] = [
  { kind: "customer", accessToken: "alice-token" },
  { kind: "whatsapp", customerId: "alice", adminToken: "api-token" },
];
for (const principal of channels) {
  test(principal.kind + ": listing reads saved preferences; selection writes the verified slot to the owner's cart", async () => {
    const admin = principal.kind === "whatsapp";
    const pathPrefix = admin ? "/v1/shop/admin/shop" : "/v1/shop/shop";
    const profilePath = pathPrefix + (admin ? "/customer/alice" : "/customer/current");
    const current = { ...basket, region: "", deliveryType: "" };
    const writes: unknown[] = [];
    const shop = new SwissdataCommerce({
      apiKey: "fixture", baseUrl: "https://example.test/v1", shopId: "shop", country: "CHE",
    }, principal, async (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname;
      if (path.startsWith(pathPrefix + "/customer") || path.startsWith(pathPrefix + "/order")) {
        assert.equal(new Headers(init?.headers).get("authorization"), admin ? "Bearer api-token" : "Bearer alice-token");
      }
      if (path.endsWith("/country")) return Response.json([{ id: "ch", countryCode: "CHE", currency: "CHF" }]);
      if (path === pathPrefix + "/order") {
        if (admin) assert.equal(url.searchParams.get("customerId"), "alice");
        return Response.json([current]);
      }
      if (path === profilePath) return Response.json({ id: "alice", region: "west", favoriteDeliveryType: "home" });
      if (path.endsWith("/delivery-type")) return Response.json([{ id: "home", useDeliverySlots: true }]);
      if (path.endsWith("/delivery-slot")) {
        assert.equal(url.searchParams.get("region"), "west");
        assert.equal(url.searchParams.get("deliveryTypeId"), "home");
        assert.equal(url.searchParams.get("onlyAvailable"), "1");
        return Response.json([slot]);
      }
      if (path === pathPrefix + "/order/basket-a" && init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        writes.push(body);
        return Response.json({ ...current, ...body });
      }
      throw new Error("Unexpected endpoint " + path);
    });
    assert.equal((await shop.listDeliverySlots("2099-04-24")).length, 1);
    assert.deepEqual(writes, []);
    const updated = await shop.setDeliverySlot("morning");
    assert.equal(updated.estimatedDeliveryDate, "24-04-2099 08:00");
    assert.deepEqual(writes, [{
      deliverySlotId: "morning", estimatedDeliveryDate: "24-04-2099 08:00", region: "west", deliveryType: "home",
    }]);
  });
}

for (const principal of channels) {
  test(principal.kind + ": a chosen delivery method clears the preceding slot, uses regional options and returns the new total", async () => {
    const prefix = principal.kind === "whatsapp" ? "/v1/shop/admin/shop" : "/v1/shop/shop";
    const current = { ...basket, deliveryType: "pickup", deliverySlotId: "old-window", estimatedDeliveryDate: "24-04-2099 08:00", totalPriceTTC: 12 };
    const writes: unknown[] = [];
    let available = true;
    const shop = new SwissdataCommerce({
      apiKey: "fixture", baseUrl: "https://example.test/v1", shopId: "shop", country: "CHE",
    }, principal, async (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname;
      if (path.endsWith("/country")) return Response.json([{ id: "ch", countryCode: "CHE", currency: "CHF" }]);
      if (path === prefix + "/order") return Response.json([current]);
      if (path.includes("/customer/")) return Response.json({ id: "alice", region: "west", addresses: [{zip: "1200"}] });
      if (path.endsWith("/delivery-type")) {
        assert.equal(url.searchParams.get("locale"), "fr");
        return Response.json([
          { id: "home", name: "À domicile", zones: available ? "1200" : "1001", useDeliverySlots: true },
          { id: "pickup", name: "Retrait au magasin", useDeliverySlots: true },
          { id: "other", name: "Autre région", availableRegions: ["east"], useDeliverySlots: true },
        ]);
      }
      if (path === prefix + "/order/basket-a" && init?.method === "PUT") {
        const body = JSON.parse(String(init.body));
        writes.push(body);
        Object.assign(current, body, { totalPriceTTC: 15 });
        return Response.json(current);
      }
      throw new Error("Unexpected endpoint " + path);
    });
    const listed = await shop.listDeliveryMethods();
    assert.deepEqual(listed.map((m) => [m.methodId, m.selected, m.clearsSelectedSlot]),
      [["home", false, true], ["pickup", true, false]]);
    available = false;
    await assert.rejects(shop.setDeliveryMethod("home"),
      (err: unknown) => err instanceof CommerceError && err.code === "delivery_method_changed");
    assert.deepEqual(writes, []);
    available = true;
    await shop.listDeliveryMethods();
    const result = await shop.setDeliveryMethod("home");
    assert.deepEqual(writes, [{ deliveryType: "home", deliverySlotId: null, estimatedDeliveryDate: null }]);
    assert.equal(result.totalCents, 1500);
    assert.equal(result.estimatedDeliveryDate, null);
  });
}
