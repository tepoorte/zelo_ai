import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import express from "express";
import { metaEnv } from "../src/channels/account/integrations/meta/env.js";
import { sendWhatsAppReadReceipt, sendWhatsAppTypingIndicator, startWhatsAppTyping } from "../src/channels/account/integrations/meta/whatsapp.send.js";
import { WhatsAppReceipts } from "../src/channels/receipts.js";
import { whatsappRoutes } from "../src/channels/whatsapp.js";
import type { WhatsAppOptions } from "../src/channels/whatsapp.js";
import type { ChannelAgent } from "../src/channels/types.js";
import { trackWhatsAppActivity } from "../src/channels/whatsapp-progress.js";
import { request } from "./http-fixture.js";

const appSecret = "signed-test";
async function post(app: ReturnType<typeof express>, type: "text" | "audio", receiver = "1234", signingKey = appSecret) {
  const message = { type, from: "12025550106", id: "wamid." + type, timestamp: String(Math.floor(Date.now() / 1000)),
    ...(type === "text" ? { text: { body: "Bonjour" } } : { audio: { id: "888", voice: true, mime_type: "audio/ogg; codecs=opus" } }),
  };
  const body = { object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages",
    value: { metadata: { phone_number_id: receiver }, messages: [message] },
  }] }] };
  const signature = createHmac("sha256", signingKey).update(JSON.stringify(body)).digest("hex");
  return (await request(app, "/webhook", body, { "x-hub-signature-256": "sha256=" + signature })).status;
}

test("the native Graph receipt precedes text processing and voice retrieval, and only runs on the original signed delivery", async t => {
  const dir = await mkdtemp(join(tmpdir(), "zelo-wa-typing-"));
  const original = { ...metaEnv };
  Object.assign(metaEnv, { graphBaseUrl: "https://graph.facebook.com", graphVersion: "v25.0", graphToken: "fixture", whatsappPhoneNumberId: "1234" });
  t.after(async () => { Object.assign(metaEnv, original); await rm(dir, { recursive: true }); });
  const events: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    assert.equal(url, "https://graph.facebook.com/v25.0/1234/messages");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    assert.equal(new Headers(options.headers).get("authorization"), "Bearer fixture");
    const body = JSON.parse(String(options.body));
    const receipt = { messaging_product: "whatsapp", status: "read", message_id: body.message_id };
    if (body.message_id === "wamid.audio") {
      assert.deepEqual(body, receipt);
      events.push("read:" + body.message_id);
    } else {
      assert.deepEqual(body, { ...receipt, typing_indicator: { type: "text" } });
      events.push("typing:" + body.message_id);
    }
    return Response.json({ success: true });
  });
  const key = randomBytes(32);
  const app = express().use(whatsappRoutes({
    runTurn: async () => { events.push("turn"); return { message: "Bien reçu." }; },
  }, {
    appSecret, phoneNumberId: "1234", graphToken: "fixture", receipts: new WhatsAppReceipts(dir, key),
    sendTyping: sendWhatsAppTypingIndicator, sendRead: sendWhatsAppReadReceipt,
    identify: async () => ({ principal: { channel: "whatsapp", sessionKey: "s", userId: "u", customerId: "c" } }),
    fetchMedia: async () => { events.push("media"); return new Response(null, { status: 410 }); },
    transcribe: async () => assert.fail("removed fixture media"),
    send: async () => { events.push("reply"); return {}; },
  }));

  assert.equal(await post(app, "audio", "1234", "wrong-key"), 401);
  assert.equal(await post(app, "audio", "wrong-number"), 200);
  assert.deepEqual(events, []);
  assert.equal(await post(app, "text"), 200);
  assert.deepEqual(await Promise.all([post(app, "audio"), post(app, "audio")]), [200, 200]);
  assert.deepEqual(events, ["typing:wamid.text", "turn", "reply", "read:wamid.audio", "media", "reply"]);
});

async function waitFixture(t: TestContext, options: WhatsAppOptions, runTurn: ChannelAgent["runTurn"]) {
  const dir = await mkdtemp(join(tmpdir(), "zelo-wa-wait-"));
  t.after(() => rm(dir, { recursive: true }));
  return express().use(whatsappRoutes({ runTurn }, {
    appSecret, phoneNumberId: "1234", graphToken: "fixture", receipts: new WhatsAppReceipts(dir, randomBytes(32)),
    identify: async () => ({ principal: { channel: "whatsapp", sessionKey: "s", userId: "u", customerId: "c" } }),
    ...options,
  }));
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

test("a signed slow turn gets exactly one note about the observed work, before its final reply, also on redelivery", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const working = deferred(), finishTurn = deferred(), accepted = deferred();
  let selectedActivity: Parameters<ChannelAgent["runTurn"]>[3];
  const messages: string[] = [];
  const app = await waitFixture(t, {
    send: async ({body, replyToMessageId}, signal) => {
      assert.equal(replyToMessageId, "wamid.text");
      messages.push(body);
      if (body !== "résultat") { assert.ok(signal); await accepted.promise; }
      return {};
    },
  }, async (_principal, _text, _id, onActivity) => {
    selectedActivity = onActivity;
    onActivity?.("catalog");
    working.resolve();
    await finishTurn.promise;
    return { message: "résultat" };
  });
  const response = post(app, "text");
  await working.promise;
  t.mock.timers.tick(14_999);
  assert.deepEqual(messages, []);
  selectedActivity?.("stock");
  t.mock.timers.tick(1);
  assert.deepEqual(messages, ["Je vérifie les disponibilités…"]);
  selectedActivity?.("basket");
  t.mock.timers.tick(60_000);
  finishTurn.resolve();
  await setImmediate();
  assert.equal(messages.length, 1);
  accepted.resolve();
  assert.equal(await response, 200);
  assert.equal(await post(app, "text"), 200);
  assert.deepEqual(messages, ["Je vérifie les disponibilités…", "résultat"]);
});

test("voice preparation reports its actual phase and keeps replying after a failed progress send", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const fetching = deferred(), finishFetch = deferred();
  const messages: string[] = [];
  const app = await waitFixture(t, {
    fetchMedia: async () => { fetching.resolve(); await finishFetch.promise; return new Response(null, { status: 410 }); },
    transcribe: async () => assert.fail("expired test media"),
    send: async ({body}, signal) => {
      messages.push(body);
      if (signal) throw new Error("status send unavailable");
      return {};
    },
  }, async () => assert.fail("unavailable media"));
  const response = post(app, "audio");
  await fetching.promise;
  t.mock.timers.tick(15_000);
  assert.deepEqual(messages, ["Je prépare la transcription de ton message vocal…"]);
  finishFetch.resolve();
  assert.equal(await response, 200);
  assert.equal(messages.length, 2);
  assert.match(messages[1], /vocal/);
});

test("progress starts at first verified activity and is silent during onboarding or after a fast reply", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const messages: string[] = [];
  const track = () => trackWhatsAppActivity(async text => { messages.push(text); });
  const onboarding = track();
  t.mock.timers.tick(45_000);
  await onboarding.close();
  const quick = track();
  quick.update("thinking");
  t.mock.timers.tick(50);
  await quick.close();
  quick.update("order");
  t.mock.timers.tick(30_000);
  assert.deepEqual(messages, []);

  const late = track();
  t.mock.timers.tick(20_000);
  late.update("delivery");
  t.mock.timers.tick(1);
  await late.close();
  assert.deepEqual(messages, ["Je vérifie les possibilités de livraison…"]);
  const personal = track();
  personal.update("thinking");
  t.mock.timers.tick(15_000);
  await personal.close();
  assert.equal(messages.at(-1), "Je prends un moment pour te répondre.");
});

test("long turns have bounded typing renewals; ending a turn aborts presence and a failed request gets no timer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  async function advance() { t.mock.timers.tick(25_000); await setImmediate(); }
  const attempts: AbortSignal[] = [];
  const notify = async (_id: string, signal: AbortSignal) => { attempts.push(signal); };
  const stop = startWhatsAppTyping("slow", notify);
  await setImmediate();
  for (let i = 0; i < 7; i++) await advance();
  assert.equal(attempts.length, 5);
  stop();
  assert.ok(attempts.every(signal => signal.aborted));

  const fast = startWhatsAppTyping("fast", notify);
  await setImmediate();
  fast();
  await advance();
  assert.equal(attempts.length, 6);

  let refused = 0;
  const end = startWhatsAppTyping("refused", async () => { refused++; throw new Error("Graph unavailable"); });
  await setImmediate();
  await advance();
  assert.equal(refused, 1);
  end();
});
