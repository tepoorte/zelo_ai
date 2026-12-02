import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createApp } from "../src/app.js";
import { metaEnv } from "../src/channels/account/integrations/meta/env.js";
import { WhatsAppReceipts } from "../src/channels/receipts.js";
import { SwissdataCommerce } from "../src/commerce/index.js";
import { meteredResponses, trialLedger } from "./budget-fixture.js";
import { request } from "./http-fixture.js";

const phrase = "Ajoute le lard de Begnins.";
const confirmation = "J’ai ajouté un lard de Begnins à ton panier pour 6,50 CHF.";
const voiceNotice = "La voix de Zélo est générée par intelligence artificielle.";
const product = { id: "lard-1", name: "Lard de Begnins", type: "sell", availableRegions: ["gland"],
  price: { countryCode: "CHE", price: 6.5, vat: 0 }, optionsIds: [], availableOptions: [], categories: [] };
const line = { productId: product.id, name: product.name, quantity: 1, optionIds: [], unitPriceCents: 650 };
const shop = { shopId: "zelo", apiKey: "fixture-shop", country: "CHE", baseUrl: "https://swissdata.fixture.test/api" };
const customerId = "fixture-customer", token = "zw1_" + "1".repeat(64);

function decodeSpokenFixture(ogg: Buffer) {
  const decoded = spawnSync("ffmpeg", ["-v", "error", "-f", "ogg", "-i", "pipe:0",
    "-ar", "24000", "-ac", "1", "-f", "s16le", "pipe:1"], { input: ogg });
  assert.equal(decoded.status, 0, decoded.stderr?.toString() || decoded.error?.message);
  return decoded.stdout;
}

for (const delivery of ["voice", "text after voice refusal"] as const) {
  test("signed WhatsApp voice adds an eligible zero-stock item once and confirms by " + delivery, async t => {
    // An actual 1.33-second recording of the French request, synthesized offline.
    // The Ogg fixtures contain generated tones. Speech recognition and synthesis are mocked.
    const recording = await readFile(new URL("./fixtures/ajoute-le-lard-de-begnins.ogg", import.meta.url));
    const spokenConfirmation = decodeSpokenFixture(await readFile(new URL("./fixtures/lard-de-begnins-ajoute.ogg", import.meta.url)));
    const hash = createHash("sha256").update(recording).digest();
    const dir = await mkdtemp(join(tmpdir(), "zelo-voice-cart-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const ledger = trialLedger(t);
    const incoming = "wamid.lard", phone = "12025550106", business = "123456", secret = "fixture-signature";
    let quantity = 0, turns = 0, transcripts = 0, counts = 0, uploads = 0, voiceAttempts = 0, textAttempts = 0;
    const writes: string[] = [], rendered: string[] = [], delivered: string[] = [];
    const swissdataFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, "https://swissdata.fixture.test");
      assert.equal(url.searchParams.get("apiKey"), shop.apiKey);
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("x-zelo-customer-session"), token);
      assert.equal(headers.has("authorization"), false);
      const prefix = "/api/shop/zelo";
      assert.ok(url.pathname.startsWith(prefix + "/"));
      const path = url.pathname.slice(prefix.length);
      function basket() {
        return { id: "cart-1", customerId, country: "country-ch", currency: "CHF", region: "gland", status: "basket",
          totalPriceTTC: 6.5 * quantity, products: quantity ? [{ productId: product.id, name: product.name,
            quantity, optionsIds: [], productAndOptionsPaidPriceTTC: 6.5 }] : [] };
      }
      if (init?.method === "PUT") {
        writes.push(path);
        assert.equal(path, "/order/basket/cart-1/add/lard-1/1");
        assert.deepEqual(JSON.parse(String(init.body)), { optionsIds: [] });
        quantity++;
        return Response.json(basket());
      }
      assert.equal(init?.method, "GET");
      switch (path) {
        case "/product": return Response.json([product]);
        case "/country": return Response.json([{ id: "country-ch", countryCode: "CHE", currency: "CHF" }]);
        case "/order": return Response.json([basket()]);
        case "/item/gland/lard-1/count": counts++; return Response.json({ count: 0 });
        default: assert.fail("Unexpected Swissdata route " + path);
      }
    };

    // Script the provider's tool selections. The application resolves the registered tools,
    // checks write authorization and sends the mutation through SwissdataCommerce.
    const responses = meteredResponses(async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      const tool = (name: string, args: object) => [{ type: "function_call", name, call_id: "fc-" + name, arguments: JSON.stringify(args) }];
      const answer = (text: string) => [{ type: "message", role: "assistant", status: "completed",
        content: [{ type: "output_text", text, annotations: [] }] }];
      let output;
      switch (++turns) {
        case 1:
          assert.equal(body.input.at(-1).content, phrase);
          output = tool("search_catalog_availability", { queries: ["lard de Begnins"], limit: 3 }); break;
        case 2: {
          const { products } = JSON.parse(body.input.at(-1).output);
          assert.equal(products[0].product.productId, product.id);
          assert.deepEqual(products[0].stock, [{ optionIds: [], status: "counted", count: 0 }]);
          output = tool("add_cart_item", { ref: { productId: product.id, shownPosition: null }, quantity: 1, optionIds: [],
            unitMinCents: null, unitMaxCents: null, deliveredTotalBelowCents: null }); break;
        }
        case 3:
          assert.equal(body.text.format.name, "write_authorization");
          assert.ok(JSON.stringify(body.input).includes(phrase));
          assert.equal(quantity, 0);
          output = answer(JSON.stringify({ authorized: true, clarification: "" })); break;
        case 4: {
          const cart = JSON.parse(body.input.at(-1).output);
          assert.deepEqual(cart.lines, [line]);
          assert.equal(cart.totalCents, 650);
          output = answer(confirmation); break;
        }
        default: assert.fail("Duplicate shopping or authorization call");
      }
      return Response.json({ id: "r" + turns, object: "response", status: "completed", output });
    });
    const originalMeta = { ...metaEnv };
    Object.assign(metaEnv, { graphToken: "fixture-meta", graphBaseUrl: "https://graph.facebook.com", graphVersion: "v25.0", whatsappPhoneNumberId: business });
    t.after(() => Object.assign(metaEnv, originalMeta));
    const mediaUrl = "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=789";
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-meta");
      if (url.href === mediaUrl) return new Response(recording, { headers: { "content-type": "audio/ogg" } });
      assert.equal(url.origin, "https://graph.facebook.com");
      if (url.pathname === "/v25.0/789") return Response.json({ id: "789", url: mediaUrl, file_size: recording.length,
        sha256: hash.toString("hex"), mime_type: "audio/ogg; codecs=opus" });
      if (url.pathname === "/v25.0/" + business + "/media") {
        const file = (await new Request(input, init).formData()).get("file");
        assert.ok(file instanceof File);
        const uploaded = decodeSpokenFixture(Buffer.from(await file.arrayBuffer()));
        assert.equal(uploaded.length, spokenConfirmation.length);
        uploads++; return Response.json({ id: "456" });
      }
      assert.equal(url.pathname, "/v25.0/" + business + "/messages");
      const data = JSON.parse(String(init?.body));
      if (data.status === "read") return Response.json({ success: true });
      assert.equal(data.to, phone);
      if (data.type === "audio") {
        assert.equal(data.context.message_id, incoming);
        assert.deepEqual(delivered, [voiceNotice]);
        voiceAttempts++;
        assert.deepEqual(data.audio, { id: "456", voice: true });
        if (delivery !== "voice") return Response.json({ error: { code: 131009 } }, { status: 400 });
      } else {
        assert.equal(data.type, "text");
        if (data.text.body !== voiceNotice) {
          assert.equal(data.context.message_id, incoming);
          textAttempts++;
          if (textAttempts === 1) return Response.json({ error: { code: 131016 } }, { status: 503 });
        }
        delivered.push(data.text.body);
      }
      return Response.json({ messages: [{ id: "wamid.sent" }] });
    });

    const app = createApp({ ENHANCED_DATA_DIR: ":memory:", OPENAI_API_KEY: "fixture-model", SWISSDATA_BASE_URL: shop.baseUrl,
      SWISSDATA_SHOP_ID: shop.shopId, SWISSDATA_API_KEY: shop.apiKey }, {
      swissdataFetch, trialLedger: ledger,
      openaiFetch: async (input, init) => {
        if (String(input) !== "https://api.openai.com/v1/audio/transcriptions") return responses(input, init);
        const file = (await new Request(input, init).formData()).get("file");
        assert.ok(file instanceof File && file.type === "audio/wav" && file.size > 32_000);
        transcripts++; return Response.json({ text: phrase, usage: { type: "duration", seconds: 1.33 } });
      },
      whatsapp: { appSecret: secret, phoneNumberId: business, receipts: new WhatsAppReceipts(dir, randomBytes(32)),
        identify: async () => ({ principal: { channel: "whatsapp", sessionKey: "test-session", userId: "fixture-user", customerId, token } }),
        speakReply: async canonical => {
          assert.equal(canonical, confirmation);
          assert.equal(quantity, 1);
          rendered.push(canonical);
          return spokenConfirmation;
        },
      },
    });
    t.after(() => app.close());
    const body = { object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: {
      metadata: { phone_number_id: business }, messages: [{ from: phone, id: incoming, timestamp: String(Math.floor(Date.now() / 1000)),
        type: "audio", audio: { id: "789", voice: true, mime_type: "audio/ogg; codecs=opus", sha256: hash.toString("base64") } }],
    } }] }] };
    const signature = createHmac("sha256", secret).update(JSON.stringify(body)).digest("hex");
    const post = () => request(app.app, "/integrations/meta/whatsapp/webhook", body, { "x-hub-signature-256": "sha256=" + signature });
    assert.equal((await post()).status, delivery === "voice" ? 200 : 503);
    assert.deepEqual((await Promise.all([post(), post()])).map(r => r.status), [200, 200]);
    const commerce = new SwissdataCommerce(shop, { kind: "customer", channel: "whatsapp", customerId, accessToken: token }, swissdataFetch);
    const verified = await commerce.getCart();
    assert.deepEqual(verified.lines, [line]);
    assert.equal(verified.totalCents, 650);
    assert.deepEqual(writes, ["/order/basket/cart-1/add/lard-1/1"]);
    assert.deepEqual([transcripts, counts, turns, uploads, voiceAttempts], [1, 1, 4, 1, 1]);
    assert.deepEqual(rendered, [confirmation]);
    assert.deepEqual(delivered, delivery === "voice" ? [voiceNotice] : [voiceNotice, confirmation]);
    assert.equal(textAttempts, delivery === "voice" ? 0 : 2);
  });
}
