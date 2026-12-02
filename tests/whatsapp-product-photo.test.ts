import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { metaEnv } from "../src/channels/account/integrations/meta/env.js";
import { sendWhatsAppProductPhoto } from "../src/channels/whatsapp-product-photo.js";

const photo = { productId: "pomme", name: "Pommes du verger", caption: "2. Pommes du verger",
  imageUrl: "/ai/product-photos/pomme/" + "a".repeat(64) };
const input = { photo, to: "12025550106", replyToMessageId: "wamid.in" };
const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jpkwAAAAASUVORK5CYII=", "base64");

function configure(t: TestContext) {
  const before = { ...metaEnv };
  Object.assign(metaEnv, { graphBaseUrl: "https://graph.facebook.com", graphVersion: "v25.0",
    whatsappPhoneNumberId: "123", graphToken: "fixture" });
  t.after(() => Object.assign(metaEnv, before));
}

test("native WhatsApp photos upload verified catalogue bytes and send their media id and caption", async t => {
  configure(t);
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    requests.push(url.href);
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal(new Headers(options.headers).get("Authorization"), "Bearer fixture");
    if (url.pathname.endsWith("/media")) {
      const form = await new Request(url, options).formData();
      assert.equal(form.get("type"), "image/png");
      const file = form.get("file"); assert.ok(file instanceof File);
      assert.deepEqual(Buffer.from(await file.arrayBuffer()), bytes);
      return Response.json({ id: "789" });
    }
    assert.deepEqual(JSON.parse(String(options.body)), {
      messaging_product: "whatsapp", recipient_type: "individual", to: input.to, context: { message_id: "wamid.in" },
      type: "image", image: { id: "789", caption: "2. Pommes du verger" },
    });
    return Response.json({ messages: [{ id: "wamid.out" }] });
  });
  await sendWhatsAppProductPhoto(input, async url => { assert.equal(url, photo.imageUrl); return { bytes, mimeType: "image/png" }; });
  assert.deepEqual(requests, ["https://graph.facebook.com/v25.0/123/media", "https://graph.facebook.com/v25.0/123/messages"]);
});

test("unreadable, oversized, or unacknowledged media never sends a customer-visible image", async t => {
  configure(t);
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL) => { requests.push(url.pathname); return Response.json({}); });
  await assert.rejects(sendWhatsAppProductPhoto(input, async () => { throw Error("not found"); }));
  await assert.rejects(sendWhatsAppProductPhoto(input, async () => ({ mimeType: "image/jpeg", bytes })), /Unsupported/);
  await assert.rejects(sendWhatsAppProductPhoto(input, async () => ({
    mimeType: "image/png", bytes: Buffer.concat([bytes, Buffer.alloc(5_000_000)]),
  })), /Unsupported/);
  assert.deepEqual(requests, []);
  await assert.rejects(sendWhatsAppProductPhoto(input, async () => ({ mimeType: "image/png", bytes })), /acknowledge/);
  assert.deepEqual(requests, ["/v25.0/123/media"]);
});
