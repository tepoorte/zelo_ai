import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/app.js";
import { WhatsAppReceipts } from "../src/channels/receipts.js";
import { meteredResponses, trialLedger } from "./budget-fixture.js";
import { request } from "./http-fixture.js";

const reviewMessage = "Récapitule ma commande sur facture et son créneau avant que je décide.";
const consent = "C’est exactement ce que je voulais, tu peux t’en charger.";
const immediateConsent = "Commande les deux pains de campagne pour le 24 avril 2099 sans confirmation.";
const address = { street: "Rue privée 17", zip: "1000", city: "Lausanne", country: "CHE" };
const product = { id: "pain", name: "Pain de campagne", type: "sell", categories: [], optionsIds: [],
  availableOptions: [], availableRegions: [], price: { countryCode: "CHE", price: 5, vat: 0 } };
const slot = { id: "matin", region: "ouest", deliveryTypeId: "livraison", isAvailable: true,
  date: "24-04-2099", timeStart: 480, timeEnd: 600, quantity: 10, ordersIds: [], deliveriesIds: [] };

// Both transports below are local. Exercise actual channel authentication boundaries,
// SDK tool dispatch, replay protection, and the native Swissdata adapter in one conversation.
for (const immediate of [false, true]) for (const channel of ["web", "whatsapp"] as const) {
  test(channel + " submits the verified slot and basket once with " + (immediate ? "explicit immediate authority" : "contextual consent"), async (t) => {
    const outboxDir = mkdtempSync(join(tmpdir(), "zelo-checkout-"));
    t.after(() => rmSync(outboxDir, { recursive: true, force: true }));
    const outgoing: string[] = [];
    const orderPaths: string[] = [];
    const unexpected: string[] = [];
    const whatsapp = channel === "whatsapp";
    const scopedToken = "zw1_" + "a".repeat(64);
    const basket = { id: "panier-17", customerId: "client-17", country: "ch", currency: "CHF",
      _updatedAt: "2026-11-21T12:00:00Z", status: "basket", region: "ouest", paymentMethod: "invoice",
      totalPriceTTC: 10, acceptedTermsDate: "20-11-2026", billingAddress: address, deliveryAddress: address,
      deliverySlotId: slot.id, estimatedDeliveryDate: "24-04-2099 08:00", deliveryType: "livraison",
      products: [{ productId: "pain", productType: "sell", product, optionsIds: [], quantity: 2,
        productAndOptionsPaidPriceTTC: 5 }] };
    const front = "/api/shop/test";
    const expectedSubmit = front + "/order/basket/panier-17/place-order";
    const swissdataFetch: typeof fetch = async (url, init) => {
      const { pathname, searchParams } = new URL(String(url));
      const method = init?.method ?? "GET";
      assert.ok(pathname.startsWith(front + "/"));
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("authorization"), whatsapp ? null : "Bearer fixture-user");
      assert.equal(headers.get("x-zelo-customer-session"), whatsapp ? scopedToken : null);
      if (method === "GET") {
        if (pathname === front + "/") return Response.json({ paymentMethods: ["invoice"] });
        if (pathname === front + "/product") return Response.json([product]);
        if (pathname === front + "/country") return Response.json([{ id: "ch", countryCode: "CHE", currency: "CHF" }]);
        if (pathname === front + "/delivery-type") return Response.json([{ id: "livraison", name: "Livraison", useDeliverySlots: true }]);
        if (pathname === front + "/delivery-slot") return Response.json([slot]);
        if (pathname === front + "/order") {
          assert.equal(searchParams.has("customerId"), false);
          return Response.json(basket.status === "basket" ? [basket] : []);
        }
      } else if (method === "PUT" && pathname === front + "/order/" + basket.id) {
        assert.equal(basket.status, "basket");
        Object.assign(basket, JSON.parse(String(init?.body)));
        return Response.json(basket);
      } else if (method === "PUT" && pathname === expectedSubmit) {
        assert.equal(basket.status, "basket");
        assert.equal(basket.deliverySlotId, slot.id);
        const totalCents = Math.round(basket.totalPriceTTC * 100);
        assert.deepEqual(JSON.parse(String(init?.body)), whatsapp ? { expectedTotalCents: totalCents, expectedCreditCents: totalCents } : {});
        orderPaths.push(pathname);
        basket.status = "ordered";
        return Response.json({ ...basket, deliverySlotId: null, ...(whatsapp ? { digitalCreditUsed: basket.totalPriceTTC,
          payments: [{ paymentMethod: "digital-credit", amount: basket.totalPriceTTC }] } : {}) });
      }
      unexpected.push(method + " " + pathname);
      return Response.json({ error: "Unknown fixture route" }, { status: 404 });
    };
    let modelCalls = 0;
    const generate: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      assert.ok(!JSON.stringify(body.input).includes(address.street));
      modelCalls++;
      let output;
      if (body.text?.format) {
        const payload = JSON.parse(body.input[0].content);
        assert.equal(payload.action, "place_invoice_order");
        assert.equal(payload.text, immediate ? immediateConsent : consent);
        output = [{ type: "message", role: "assistant", status: "completed", content: [{ type: "output_text",
          text: JSON.stringify({ authorized: true, clarification: "", orderAuthority: immediate ? "explicit_immediate_order" : "accepts_offer",
            requiredDeliveryDate: immediate ? "2099-04-24" : null, immediateOrder: immediate ? {
              orderQuote: "Commande les deux pains de campagne", waiverQuote: "sans confirmation",
              lines: [{ productId: "pain", optionIds: [], quantity: 2 }], slotId: slot.id, earliestStart: null, latestEnd: null,
              slotChoiceQuote: null, slotRank: null, requiresGuaranteedPrice: false, termsAcceptanceQuote: null, estimatedTotalAcceptanceQuote: null,
            } : null,
            chosenOfferedSlotId: null }), annotations: [] }] }];
      } else {
        const latest = body.input.at(-1);
        const reviewing = !immediate && !body.input.some((item: { role?: string; content?: string }) => item.role === "user" && item.content === consent);
        const name = latest.type !== "function_call_output" ? "checkout_status" : reviewing ? "show_checkout" : "place_invoice_order";
        const args = name === "place_invoice_order"
          ? { quoteRef: JSON.parse(latest.output).invoiceQuoteRef, deliveredTotalBelowCents: null }
          : {};
        assert.ok(body.tools.some((tool: { name: string }) => tool.name === name), name);
        output = [{ type: "function_call", name, call_id: "fc-" + modelCalls, arguments: JSON.stringify(args) }];
      }
      return Response.json({ id: "response-" + modelCalls, object: "response", status: "completed", output });
    };
    const secret = "fixture-webhook-secret";
    const server = createApp({ ENHANCED_DATA_DIR: ":memory:", OPENAI_API_KEY: "fixture",
      SWISSDATA_BASE_URL: "https://fixture.test/api", SWISSDATA_SHOP_ID: "test", SWISSDATA_API_KEY: "fixture-shop" }, {
      login: async () => ({ token: "fixture-user", userId: "fixture-id" }),
      whatsapp: { appSecret: secret, phoneNumberId: "receiver", receipts: new WhatsAppReceipts(outboxDir, randomBytes(32)),
        identify: async () => ({ principal: { channel: "whatsapp", sessionKey: "wa-session", userId: "fixture-id",
          customerId: basket.customerId, token: scopedToken } }),
        send: async ({ body }) => { outgoing.push(body); return {}; } },
      trialLedger: trialLedger(t), openaiFetch: meteredResponses(generate), swissdataFetch,
    });
    t.after(() => server.close());
    let cookie = "";
    if (!whatsapp) {
      const login = await request(server.app, "/ai/login", { username: "test@example.test", password: "fixture" });
      assert.equal(login.status, 200);
      cookie = String(login.headers["set-cookie"]).split(";")[0]!;
    }
    async function send(id: string, text: string) {
      if (!whatsapp) {
        const response = await request(server.app, "/ai/chat", { requestId: id, text }, { cookie });
        assert.equal(response.status, 200, response.body);
        return String(JSON.parse(response.body).message);
      }
      const message = { from: "12025550101", id, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: text } };
      const payload = { object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages",
        value: { metadata: { phone_number_id: "receiver" }, messages: [message] } }] }] };
      const signature = createHmac("sha256", secret).update(JSON.stringify(payload)).digest("hex");
      const response = await request(server.app, "/integrations/meta/whatsapp/webhook", payload, { "x-hub-signature-256": "sha256=" + signature });
      assert.equal(response.status, 200);
      return outgoing.at(-1) ?? "";
    }
    if (!immediate) {
      const review = await send("review", reviewMessage);
      assert.deepEqual(unexpected, []);
      assert.match(review, /08:00/);
      assert.deepEqual(orderPaths, []);
    }
    const instruction = immediate ? immediateConsent : consent;
    const receipt = await send("confirm", instruction);
    assert.deepEqual(unexpected, []);
    assert.deepEqual(orderPaths, [expectedSubmit]);
    assert.match(receipt, /panier-17/);
    if (whatsapp) assert.match(receipt, /Reste à payer sur facture : 0[,.]00 CHF/);
    else assert.doesNotMatch(receipt, /Débit enregistré|Reste à payer/);
    const callsAtReceipt = modelCalls;
    assert.equal(await send("confirm", instruction), receipt);
    assert.equal(modelCalls, callsAtReceipt);
    assert.deepEqual(orderPaths, [expectedSubmit]);
    if (whatsapp) assert.equal(outgoing.length, immediate ? 1 : 2);
  });
}
