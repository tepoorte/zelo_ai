import assert from "node:assert/strict";
import { test } from "node:test";
import { createApp } from "../src/app.js";
import { request } from "./http-fixture.js";
import { costPerResponseNanoUsd, meteredResponses, trialLedger } from "./budget-fixture.js";

test("a signed-in customer can chat when the shop is unconfigured, with only conversation memory available", async (t) => {
  const modelInputs: string[] = [];
  const ledger = trialLedger(t);
  const server = createApp({ ENHANCED_DATA_DIR: ":memory:", OPENAI_API_KEY: "fixture" }, {
    trialLedger: ledger,
    login: async (email) => ({ token: "fixture-token", userId: "user", email }),
    swissdataFetch: async () => assert.fail("A conversational turn must not call the shop"),
    openaiFetch: meteredResponses(async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body.tools.map((tool: { name: string }) => tool.name), ["recall_conversation", "read_exchange", "request_detailed_planning"]);
      assert.equal(body.reasoning.effort, "medium");
      assert.ok(body.input.some((item: { role: string; content: string }) =>
        item.role === "developer" && item.content.includes("La boutique est indisponible")));
      modelInputs.push(body.input.at(-1).content);
      return Response.json({ id: "fixture-social", object: "response", status: "completed",
        output: [{ type: "message", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: "Salut ! Comment vas-tu ?", annotations: [] }] }] });
    }),
  });
  try {
    const readiness = await request(server.app, "/ready");
    assert.equal(readiness.status, 503); // Full operational readiness still includes the shop.
    assert.equal(JSON.parse(readiness.body).reasoningMode, "auto");
    assert.equal(JSON.parse(readiness.body).openaiConfigured, true);
    const login = await request(server.app, "/ai/login", { username: "alice@fixture.test", password: "fixture" });
    assert.equal(login.status, 200);
    const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
    const payload = { text: "Coucou !", requestId: "bonjour" };
    assert.equal((await request(server.app, "/ai/chat", payload)).status, 401);
    const reply = await request(server.app, "/ai/chat", payload, { cookie });
    assert.equal(reply.status, 200);
    assert.equal(JSON.parse(reply.body).message, "Salut ! Comment vas-tu ?");
    assert.equal(JSON.parse(reply.body).refreshBasket, false);
    assert.equal((await request(server.app, "/ai/chat", payload, { cookie })).body, reply.body);
    assert.deepEqual(modelInputs, [payload.text]);
    assert.equal(ledger.status().committedNanoUsd, costPerResponseNanoUsd);
    assert.equal((await request(server.app, "/ai/basket", undefined, { cookie })).status, 503);
  } finally { server.close(); }
});

test("Web login → GPT tools → Swissdata cart → receipt, with private payloads and idempotent redelivery", async (t) => {
  const empty = createApp({ ENHANCED_DATA_DIR: ":memory:" });
  try {
    const readiness = await request(empty.app, "/ready");
    assert.equal(readiness.status, 503);
    assert.equal(JSON.parse(readiness.body).openaiConfigured, false);
    assert.equal(JSON.parse(readiness.body).swissdataConfigured, false);
  } finally { empty.close(); }

  const shopKey = "mock-private-shop-key", modelKey = "mock-private-model-key";
  const aliceToken = "mock-private-alice-token", bobToken = "mock-private-bob-token";
  const password = "mock-private-password";
  const pageUser = "alice@fixture.test", customerId = "private-shop-customer";
  const protectedValues = [shopKey, modelKey, aliceToken, bobToken, password, pageUser, customerId, "Rue de la Fixture 77"];
  const remoteCalls: string[] = [];
  let basketExists = false;
  let basketRegion: string | null = null;
  let orderedQuantity = 0;
  const swissdataFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://swissdata.fixture.test");
    assert.equal(url.searchParams.get("apiKey"), shopKey);
    const auth = new Headers(init?.headers).get("authorization");
    assert.ok(auth === "Bearer "+aliceToken || auth === "Bearer "+bobToken);
    const path = url.pathname;
    remoteCalls.push((init?.method || "GET") + " " + path);
    const isAlice = auth === "Bearer "+aliceToken;
    function basket() {
      return { id: "cart-1", customerId, country: "country-ch", status: "basket", currency: "CHF",
        region: basketRegion,
        totalPriceTTC: orderedQuantity * 4.5, billingAddress: { street: "Rue de la Fixture 77" },
        products: orderedQuantity ? [{ productId: "pain-1", name: "Pain de seigle", optionsIds: [], quantity: orderedQuantity, productAndOptionsPaidPriceTTC: 4.5 }] : [] };
    }
    if (path === "/api/shop/zelo/product") return Response.json([{ id: "pain-1", name: "Pain de seigle", type: "sell",
      availableRegions: ["gland"], price: { countryCode: "CHE", price: 4.5, vat: 0 }, optionsIds: [], availableOptions: [], categories: [] }]);
    if (path === "/api/shop/zelo/country") return Response.json([{ id: "country-ch", countryCode: "CHE", currency: "CHF" }]);
    if (path === "/api/shop/zelo/order") return Response.json(isAlice && basketExists ? [basket()] : []);
    assert.ok(isAlice);
    if (path === "/api/shop/zelo/customer/current") return Response.json({ id: customerId, region: "gland" });
    if (path === "/api/shop/zelo/region") return Response.json([{ id: "gland", name: "Gland" }]);
    if (path === "/api/shop/zelo/order/current-basket") {
      assert.equal(init?.method, "GET");
      basketExists = true;
      return Response.json(basket());
    }
    assert.ok(basketExists);
    if (path === "/api/shop/zelo/order/cart-1") {
      assert.equal(init?.method, "PUT");
      assert.deepEqual(JSON.parse(String(init?.body)), { region: "gland" });
      basketRegion = "gland";
      return Response.json(basket());
    }
    assert.equal(path, "/api/shop/zelo/order/basket/cart-1/add/pain-1/2");
    assert.equal(init?.method, "PUT");
    assert.equal(basketRegion, "gland");
    assert.deepEqual(JSON.parse(String(init?.body)), { optionsIds: [] });
    orderedQuantity += 2;
    return Response.json(basket());
  };

  const modelBodies: string[] = [];
  const modelFetch: typeof fetch = async (input, init) => {
    assert.equal(new URL(String(input)).pathname, "/v1/responses");
    const raw = String(init?.body);
    modelBodies.push(raw);
    for (const privateValue of protectedValues) assert.ok(!raw.includes(privateValue), "Private account values reached model input");
    const body = JSON.parse(raw);
    assert.equal(body.model, "gpt-6.2-sol");
    assert.equal(body.store, false);
    const tool = (name: string, args: object) => [{ type: "function_call", name, call_id: "fc-"+name, arguments: JSON.stringify(args) }];
    const answer = (text: string) => [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] }];
    let output;
    switch (modelBodies.length) {
      case 1: output = tool("search_catalog", { query: "pain", limit: 3 }); break;
      case 2:
        assert.ok(raw.includes("Pain de seigle"));
        output = tool("add_cart_item", { ref: { productId: "pain-1", shownPosition: null }, quantity: 2, optionIds: [],
          unitMinCents: null, unitMaxCents: null, deliveredTotalBelowCents: null });
        break;
      case 3:
        assert.equal(body.text.format.name, "write_authorization");
        output = answer(JSON.stringify({ authorized: true, clarification: "" }));
        break;
      case 4:
        assert.ok(raw.includes("totalCents"));
        output = answer("Tes deux pains de seigle sont dans le panier.");
        break;
      default: throw new Error("Unexpected duplicate model request");
    }
    return Response.json({ id: "r"+modelBodies.length, object: "response", status: "completed", output });
  };
  const ledger = trialLedger(t);
  const server = createApp({ ENHANCED_DATA_DIR: ":memory:", OPENAI_API_KEY: modelKey, SWISSDATA_BASE_URL: "https://swissdata.fixture.test/api",
    SWISSDATA_SHOP_ID: "zelo", SWISSDATA_API_KEY: shopKey }, {
    trialLedger: ledger, openaiFetch: meteredResponses(modelFetch), swissdataFetch, login: async (email, pass) => {
      assert.equal(pass, password);
      return { token: email === pageUser ? aliceToken : bobToken, userId: email === pageUser ? "alice" : "bob", email };
    },
  });
  try {
    assert.equal((await request(server.app, "/ready")).status, 200);
    const signIn = async (username: string) => {
      const login = await request(server.app, "/ai/login", { username, password });
      assert.equal(login.status, 200);
      return String(login.headers["set-cookie"]).split(";")[0]!;
    };
    const cookie = await signIn(pageUser);
    const payload = { text: "Ajoute deux pains de seigle.", requestId: "web-turn-1" };
    const send = () => request(server.app, "/ai/chat", payload, { cookie, "idempotency-key": payload.requestId });
    const response = await send();
    assert.equal(response.status, 200);
    assert.equal(JSON.parse(response.body).message, "Tes deux pains de seigle sont dans le panier.");
    assert.equal(JSON.parse(response.body).requestId, payload.requestId);
    assert.equal(JSON.parse(response.body).refreshBasket, true);
    const sizeBeforeReplay = remoteCalls.length;
    assert.equal((await send()).body, response.body);
    assert.equal(remoteCalls.length, sizeBeforeReplay);
    assert.equal(modelBodies.length, 4);
    assert.equal(ledger.status().committedNanoUsd, 4 * costPerResponseNanoUsd);
    assert.deepEqual(remoteCalls.filter(call => call.startsWith("PUT ") || call.endsWith("/current-basket")), [
      "GET /api/shop/zelo/order/current-basket",
      "PUT /api/shop/zelo/order/cart-1",
      "PUT /api/shop/zelo/order/basket/cart-1/add/pain-1/2",
    ]);
    const result = await request(server.app, "/ai/basket", undefined, { cookie });
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(result.body).basket.lines, [{ productId: "pain-1", name: "Pain de seigle", quantity: 2, optionIds: [], unitPriceCents: 450 }]);
    assert.equal(JSON.parse(result.body).basket.totalCents, 900);
    for (const value of protectedValues) assert.ok(!result.body.includes(value));
    const other = await signIn("bob@fixture.test");
    assert.deepEqual(JSON.parse((await request(server.app, "/ai/basket", undefined, { cookie: other })).body).basket.lines, []);
    assert.deepEqual(JSON.parse((await request(server.app, "/ai/conversation", undefined, { cookie: other })).body).messages, []);
    // Alice's existing calls count against Bob's balance. Simulate the rest of the
    // shop's trial usage and exercise the unmodified Web route with Bob's cookie.
    const remainder = ledger.status().remainingNanoUsd;
    ledger.settle(ledger.reserve(remainder), remainder);
    const beforeBlock = remoteCalls.length;
    const blockedPayload = { text: "Ajoute deux pains, s’il te plaît.", requestId: "bob-budget" };
    const blocked = await request(server.app, "/ai/chat", blockedPayload, { cookie: other });
    assert.equal(blocked.status, 200);
    assert.match(JSON.parse(blocked.body).message, /budget|4 USD/i);
    assert.equal(JSON.parse(blocked.body).refreshBasket, false);
    assert.equal(modelBodies.length, 4);
    assert.equal(remoteCalls.length, beforeBlock);
    assert.equal((await request(server.app, "/ai/chat", blockedPayload, { cookie: other })).body, blocked.body);
    assert.equal(modelBodies.length, 4);
    assert.equal(ledger.status().remainingNanoUsd, 0);
  } finally { server.close(); }
});
