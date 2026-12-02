import assert from "node:assert/strict";
import test from "node:test";
import { createOrderHistory } from "../src/commerce/order-history.js";
import type { CommercePrincipal } from "../src/commerce/types.js";

const config = { baseUrl: "https://shop.example/api/v1/", apiKey: "test-key", shopId: "shi", country: "CHE" };
const customer: CommercePrincipal = { kind: "customer", accessToken: "customer-token" };
const record = {
  id: "ord", orderNb: 100001, status: "paid", estimatedDeliveryDate: "20-11-2026 08:30",
  products: [{ productId: "rye", product: {name: { fr: "Seigle" }}, optionsIds: ["sliced"], quantity: 2 }],
  manualItems: [{ description: "private note" }], billingAddress: "private address", customerId: "private customer"
};

test("dated history uses the scoped front route and preserves lines while removing personal details", async () => {
  const lookup = createOrderHistory(config, customer, async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.pathname, "/api/v1/shop/shi/order");
    assert.equal(url.searchParams.get("estimatedDeliveryDate"), "20-11-2026:20-11-2026");
    assert.equal(url.searchParams.get("autoFetch"), "products");
    assert.equal(url.searchParams.has("customerId"), false);
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer customer-token");
    assert.equal(init?.method, "GET");
    assert.equal(init?.redirect, "error");
    return Response.json([record, {...record, id: "second", estimatedDeliveryDate: "2026-11-19T23:10:00Z"},
      {...record, id: "cancel", status: "canceled"}, {...record, id: "basket", status: "basket"},
      {...record, id: "other-day", estimatedDeliveryDate: "21-11-2026 00:00"}]);
  });
  const result = await lookup("2026-11-20");
  assert.deepEqual(result.orders.map(o => o.orderId), ["ord", "second"]);
  assert.deepEqual(result.orders[0], {orderId: "ord", orderNumber: 100001, deliveryDate: "2026-11-20",
    lines: [{productId: "rye", name: "Seigle", quantity: 2, optionIds: ["sliced"]}], hasManualItems: true});
  assert.equal(JSON.stringify(result).includes("private"), false);
});

test("latest orders are selected by purchase date, exact-date matches disclose truncation", async () => {
  const latest = createOrderHistory(config, customer, async input => {
    const params = new URL(String(input)).searchParams;
    assert.equal(params.get("sort"), "-orderedAt,-orderNb");
    assert.equal(params.get("limit"), "1");
    assert.equal(params.has("estimatedDeliveryDate"), false);
    return Response.json([record]);
  });
  assert.equal((await latest(null)).basis, "latest_order");
  const lookup = createOrderHistory(config, customer, async () =>
    Response.json(Array.from({length: 6}, (_, i) => ({...record, id: "order" + i}))));
  const result = await lookup("2026-11-20");
  assert.equal(result.truncated, true);
  assert.equal(result.orders.length, 5);
});

test("a WhatsApp OTP session reads only its customer's order history through the front shop", async () => {
  const token = "zw1_" + "b".repeat(64);
  const wa = { kind: "customer", channel: "whatsapp", accessToken: token, customerId: record.customerId } as const;
  let owner = record.customerId;
  const lookup = createOrderHistory(config, wa, async (input, init) => {
    assert.equal(new URL(String(input)).pathname, "/api/v1/shop/shi/order");
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), null);
    assert.equal(headers.get("x-zelo-customer-session"), token);
    return Response.json([{ ...record, customerId: owner }]);
  });
  assert.equal((await lookup(null)).orders[0]?.orderId, record.id);
  owner = "unrelated";
  await assert.rejects(lookup(null), /different customer/);
});

test("unlinked users cannot read history; inputs, upstream failure and unavailable options fail safely", async () => {
  const neverFetch: typeof fetch = () => { throw new Error("unexpected HTTP"); };
  for (const principal of [{kind: "guest"}, {kind: "whatsapp", customerId: "id", adminToken: "secret"}] as CommercePrincipal[]) {
    await assert.rejects(createOrderHistory(config, principal, neverFetch)(null), /Connect the customer/);
  }
  await assert.rejects(createOrderHistory(config, customer, neverFetch)("2026-02-30"), /real delivery date/);
  const failed = createOrderHistory(config, customer, async () => new Response("private data", {status: 401}));
  await assert.rejects(failed(null), /could not confirm/);
  for (const row of [{...record, shopId: "other"}, {...record, products: [{ productId: "rye", quantity: 1, optionsIds: [false] }]}]) {
    await assert.rejects(createOrderHistory(config, customer, async () => Response.json([row]))(null));
  }
});
