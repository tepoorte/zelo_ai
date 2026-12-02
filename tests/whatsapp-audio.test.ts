import assert from "node:assert/strict";
import { createDecipheriv, createHash, createHmac, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import express from "express";
import { TrialBudgetError } from "../src/budget/trial-ledger.js";
import { originalVoiceMessage, WhatsAppReceipts } from "../src/channels/receipts.js";
import { WhatsAppVoiceSendError } from "../src/channels/whatsapp-voice-send.js";
import type { ChannelAgent } from "../src/channels/types.js";
import { whatsappRoutes, type WhatsAppOptions } from "../src/channels/whatsapp.js";
import { downloadVoiceNote } from "../src/channels/whatsapp-audio.js";
import { clearWhatsAppCustomerSession, getWhatsAppCustomerSession, setWhatsAppCustomerSession } from "../src/channels/account/swissdata/whatsapp-customer-session.js";
import { VoiceInputError, MAX_AUDIO_BYTES } from "../src/voice/transcribe.js";
import { request } from "./http-fixture.js";

const phoneNumberId = "123456";
const mediaId = "789";
const appSecret = "fixture";
const voiceNotice = "La voix de Zélo est générée par intelligence artificielle.";
const principal = { channel: "whatsapp", sessionKey: "session", userId: "user", customerId: "customer" } as const;
const recording = Buffer.from("fixture bytes for mocked decoder");
const expectedHash = createHash("sha256").update(recording).digest();
const audio = {
  id: mediaId, mime_type: "audio/ogg; codecs=opus", voice: true, sha256: expectedHash.toString("base64"),
  url: "https://unused.example/never-used",
};
const metadata = {
  id: mediaId, url: "https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=789",
  file_size: recording.length, sha256: expectedHash.toString("hex"), mime_type: audio.mime_type,
};

const payload = (id: string, number = phoneNumberId) => ({
  object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages",
    value: { metadata: { phone_number_id: number }, messages: [{
      type: "audio", id, timestamp: String(Math.floor(Date.now() / 1000)), from: "12025550106", audio,
    }] },
  }] }],
});

async function setup(t: TestContext, options: WhatsAppOptions, runTurn: ChannelAgent["runTurn"]) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "zelo-wa-audio-"));
  t.after(() => rm(dir, { recursive: true }));
  const key = randomBytes(32);
  const build = () => express().use(whatsappRoutes({ runTurn }, {
    appSecret, phoneNumberId, graphToken: "fixture-graph", graphVersion: "v25.0",
    receipts: new WhatsAppReceipts(dir, key), ...options,
  }));
  let app = build();
  async function postSigned(body: object, secret: string) {
    const sig = createHmac("sha256", secret).update(JSON.stringify(body)).digest("hex");
    return (await request(app, "/webhook", body, { "x-hub-signature-256": "sha256=" + sig })).status;
  }
  return {
    restart() { app = build(); },
    async legacyReceipt(id: string) {
      const aad = phoneNumberId + ":12025550106:" + id;
      const file = path.join(dir, "meta-receipts", createHash("sha256").update(aad).digest("hex"));
      const bytes = await readFile(file);
      const aes = createDecipheriv("aes-256-gcm", createHash("sha256").update("zelo-enhanced/meta-outbox/v1").update(key).digest(),
        bytes.subarray(0, 12));
      aes.setAAD(Buffer.from(aad)); aes.setAuthTag(bytes.subarray(12, 28));
      return JSON.parse(Buffer.concat([aes.update(bytes.subarray(28)), aes.final()]).toString());
    },
    status(tag: string, status: string, patch: Record<string, string> = {}, number = phoneNumberId, secret = appSecret) {
      return postSigned({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: {
        metadata: { phone_number_id: number }, statuses: [{ id: "wamid.out", recipient_id: "12025550106", status,
          timestamp: String(Math.floor(Date.now() / 1000)), biz_opaque_callback_data: tag, ...patch }],
      } }] }] }, secret);
    },
    async post(id: string, number = phoneNumberId, secret = appSecret, text?: string) {
      const inbound = payload(id, number);
      const change = inbound.entry[0]!.changes[0]!;
      const original = change.value.messages[0]!;
      const body = text === undefined ? inbound : {
        object: inbound.object, entry: [{ changes: [{ ...change, value: { ...change.value,
          messages: [{ id, from: original.from, timestamp: original.timestamp, type: "text", text: { body: text } }],
        } }] }],
      };
      return postSigned(body, secret);
    },
  };
}

function metaResponse(url: URL | RequestInfo, init?: RequestInit) {
  assert.equal(new Headers(init?.headers).get("authorization"), "Bearer fixture-graph");
  assert.equal(init?.redirect, "error");
  assert.ok(init.signal instanceof AbortSignal);
  if (String(url) === "https://graph.facebook.com/v25.0/789?phone_number_id=123456") {
    return Response.json(metadata);
  }
  assert.equal(String(url), metadata.url);
  return new Response(recording, { headers: { "Content-Type": "audio/ogg" } });
}

const basketPhotos = ["Pain", "Lait", "Pommes"].map((name, index) => ({
  productId: "product-" + index, name, caption: (index + 1) + ". " + name,
  imageUrl: "/ai/product-photos/product-" + index + "/" + String(index).repeat(64),
}));

test("a retried text recommendation sends the saved photos in catalogue order after its text; a failed photo doesn't hide the others", async t => {
  const events: string[] = [];
  let turns = 0, attempts = 0;
  const channel = await setup(t, {
    identify: async () => ({ principal }),
    send: async ({ body }) => {
      if (!attempts++) throw new Error("temporary text failure");
      events.push(body); return {};
    },
    sendPhoto: async ({ to, replyToMessageId, photo }) => {
      assert.equal(to, "12025550106");
      assert.equal(replyToMessageId, "wamid.gallery");
      events.push(photo.caption);
      if (photo.name === "Lait") throw new Error("image unavailable");
    },
  }, async () => { turns++; return { message: "Voici ma sélection.", productPhotos: basketPhotos }; });
  const post = () => channel.post("wamid.gallery", phoneNumberId, appSecret, "Des idées ?");
  assert.equal(await post(), 503);
  assert.deepEqual(events, []);
  channel.restart();
  assert.equal(await post(), 200);
  channel.restart();
  assert.equal(await post(), 200);
  assert.equal(turns, 1);
  assert.deepEqual(events, ["Voici ma sélection.", "1. Pain", "2. Lait", "3. Pommes"]);
});

test("photo delivery follows voice acknowledgement or its written fallback, exactly once on callback and webhook redelivery", async t => {
  for (const outcome of ["accepted", "rejected", "ambiguous"] as const) {
    const events: string[] = [];
    let tag = "", turns = 0, syntheses = 0;
    const id = "wamid.photos-" + outcome;
    const canonical = "Je te propose du pain et du lait.";
    const photos = basketPhotos.slice(0, 2);
    const channel = await setup(t, {
      identify: async () => ({ principal }), fetchMedia: async (url, init) => metaResponse(url, init),
      transcribe: async () => "Tu me proposes quoi ?", speakReply: async () => { syntheses++; return Buffer.alloc(2); },
      uploadVoice: async () => "789", sendVoice: async input => {
        tag = input.callbackData!;
        if (outcome !== "accepted") throw new WhatsAppVoiceSendError(outcome === "rejected");
        events.push("audio"); return "wamid.out";
      },
      send: async ({ body }) => { events.push(body); return {}; },
      sendPhoto: async ({ photo }) => { events.push(photo.caption); },
    }, async () => { turns++; return { message: canonical, productPhotos: photos }; });
    assert.equal(await channel.post(id), outcome === "ambiguous" ? 503 : 200);
    if (outcome === "ambiguous") assert.deepEqual(events, [voiceNotice]);
    channel.restart();
    assert.equal(await channel.status(tag, "delivered"), 200);
    assert.equal(await channel.post(id), 200);
    const primary = outcome === "accepted" ? ["audio"] : outcome === "rejected" ? [canonical] : [];
    assert.deepEqual(events, [voiceNotice, ...primary, "1. Pain", "2. Lait"]);
    assert.equal(turns, 1); assert.equal(syntheses, 1);
  }
});

test("a signed native voice note runs the existing turn exactly once, including Meta redelivery and restart", async t => {
  const transcript = "Finalement, ajoute deux pains et garde mon créneau de vendredi.";
  const calls: string[] = [], delivered: string[] = [];
  const turnId = "wamid.native-voice";
  let sends = 0;
  const channel = await setup(t, {
    identify: async () => ({ principal }),
    fetchMedia: async (url, options) => { calls.push("meta"); return metaResponse(url, options); },
    transcribe: async (bytes, mime) => {
      calls.push("transcribe"); assert.equal(mime, "audio/ogg"); assert.deepEqual(bytes, recording);
      return " " + transcript + "\n";
    },
    send: async ({ body, replyToMessageId }) => {
      assert.equal(replyToMessageId, turnId);
      if (!sends++) throw new Error("simulated send failure");
      delivered.push(body); return {};
    },
  }, async (customer, text, id) => {
    assert.deepEqual(customer, principal); assert.equal(text, transcript); assert.equal(id, turnId);
    calls.push("turn"); return { message: "C’est ajouté." };
  });
  assert.equal(await channel.post(turnId, phoneNumberId, "bad signature"), 401);
  assert.equal(await channel.post(turnId, "000"), 200);
  assert.deepEqual(calls, []);
  assert.equal(await channel.post(turnId), 503);
  channel.restart();
  assert.deepEqual(await Promise.all([channel.post(turnId), channel.post(turnId)]), [200, 200]);
  assert.deepEqual(calls, ["meta", "meta", "transcribe", "turn"]);
  assert.deepEqual(delivered, ["C’est ajouté."]);
});

test("the first voice for each verified customer gets one written notice before audio across turns and restarts", async t => {
  const canonical = "*Panier*\n2 × Pain — CHF 5,00\nLait indisponible.\nTotal : CHF 5,00";
  const pcm = Buffer.from([12, 0, 3, 0]);
  const events: string[] = [];
  let customerId: string = principal.customerId;
  let sessionKey: string = principal.sessionKey;
  const channel = await setup(t, {
    identify: async () => ({ principal: { ...principal, customerId, sessionKey } }),
    fetchMedia: async (url, init) => metaResponse(url, init),
    transcribe: async () => "Deux pains et du lait, s’il te plaît.",
    speakReply: async answer => {
      assert.equal(answer, canonical); events.push("speak"); return pcm;
    },
    uploadVoice: async bytes => {
      assert.deepEqual(bytes, pcm); events.push("upload"); return "123";
    },
    sendVoice: async input => {
      assert.equal(originalVoiceMessage(input.callbackData), input.replyToMessageId);
      assert.equal(input.to, "12025550106");
      assert.equal(input.mediaId, "123");
      events.push("voice"); return "wamid.out";
    },
    send: async ({ body }) => { events.push(body); return {}; },
  }, async () => { events.push("turn"); return { message: canonical }; });

  assert.equal(await channel.post("wamid.typed", phoneNumberId, appSecret, "Mon panier ?"), 200);
  assert.deepEqual(events.splice(0), ["turn", canonical]);
  assert.equal(await channel.post("wamid.spoken"), 200);
  assert.deepEqual(events.splice(0), ["turn", "speak", "upload", voiceNotice, "voice"]);
  sessionKey = "new-login";
  channel.restart();
  assert.equal(await channel.post("wamid.spoken"), 200);
  assert.deepEqual(events, []);
  assert.equal(await channel.post("wamid.next"), 200);
  assert.deepEqual(events.splice(0), ["turn", "speak", "upload", "voice"]);
  customerId = "second-customer";
  sessionKey = "second-login";
  assert.equal(await channel.post("wamid.second-customer"), 200);
  assert.deepEqual(events, ["turn", "speak", "upload", voiceNotice, "voice"]);
});

test("voice delivery keeps a checkout URL tappable without duplicating the spoken answer", async t => {
  const url = "https://app.zelo-epicerie.ch/checkout";
  const canonical = "Il reste à valider le paiement dans la boutique. " + url;
  const events: string[] = [];
  const channel = await setup(t, {
    identify: async () => ({ principal }), fetchMedia: async (url, init) => metaResponse(url, init),
    transcribe: async () => "Je veux commander.", speakReply: async () => Buffer.alloc(2),
    uploadVoice: async () => "456", sendVoice: async () => { events.push("audio"); return "wamid.out"; },
    send: async ({ body }) => { events.push(body); return {}; },
  }, async () => ({ message: canonical }));
  assert.equal(await channel.post("wamid.checkout-link"), 200);
  assert.deepEqual(events, [voiceNotice, "audio", url]);
});

test("a refused notice delivers the completed answer as text, and the next voice retries the notice", async t => {
  const added = "J’ai ajouté un pain à ton panier.";
  const contents = "Tu as un pain dans ton panier.";
  const events: string[] = [];
  const turns: string[] = [];
  let noticeAttempts = 0;
  const channel = await setup(t, {
    identify: async () => ({ principal }), fetchMedia: async (url, init) => metaResponse(url, init),
    transcribe: async () => turns.length ? "Qu’y a-t-il dans mon panier ?" : "Ajoute un pain.",
    speakReply: async () => Buffer.alloc(2),
    uploadVoice: async () => { events.push("upload"); return "123"; },
    send: async ({ body }) => {
      events.push(body);
      if (body === voiceNotice && ++noticeAttempts === 1) throw new Error("notice refused");
      return {};
    },
    sendVoice: async () => { events.push("voice"); return "wamid.out"; },
  }, async (_customer, text) => {
    turns.push(text);
    return { message: text === "Ajoute un pain." ? added : contents };
  });
  assert.equal(await channel.post("wamid.add"), 200);
  assert.deepEqual(events.splice(0), ["upload", voiceNotice, added]);
  channel.restart();
  assert.equal(await channel.post("wamid.add"), 200);
  assert.deepEqual(events, []);
  assert.equal(await channel.post("wamid.read"), 200);
  assert.deepEqual(events, ["upload", voiceNotice, "voice"]);
  assert.deepEqual(turns, ["Ajoute un pain.", "Qu’y a-t-il dans mon panier ?"]);
});

test("a slow outbound rendition reports the actual phase once before playing the answer", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
  }
  const started = deferred(), resume = deferred();
  const events: string[] = [];
  const channel = await setup(t, {
    identify: async () => ({ principal }), fetchMedia: async (url, init) => metaResponse(url, init),
    transcribe: async () => "Bonjour.",
    speakReply: async () => { started.resolve(); await resume.promise; return Buffer.alloc(2); },
    uploadVoice: async () => "123", sendVoice: async () => { events.push("audio"); return "wamid.out"; },
    send: async ({ body }) => { events.push(body); return {}; },
  }, async () => ({ message: "Comment vas-tu ?" }));
  const reply = channel.post("wamid.waiting-speech");
  await started.promise;
  t.mock.timers.tick(15_000);
  assert.deepEqual(events, ["🎙️ Je prépare ma réponse vocale…"]);
  resume.resolve();
  assert.equal(await reply, 200);
  assert.deepEqual(events, ["🎙️ Je prépare ma réponse vocale…", voiceNotice, "audio"]);
});

test("a speech, upload, or definite audio refusal delivers the saved exact text without repeating the turn", async t => {
  for (const stage of ["speak", "upload", "sendVoice"]) {
    const events: string[] = [];
    const canonical = "Les deux pains sont ajoutés. Le lait reste à confirmer.";
    let textAttempts = 0;
    function step(name: string) {
      events.push(name);
      if (name === stage) throw name === "sendVoice" ? new WhatsAppVoiceSendError(true) : new Error("unavailable");
    }
    const channel = await setup(t, {
      identify: async () => ({ principal }), fetchMedia: async (url, init) => metaResponse(url, init),
      transcribe: async () => "Ajoute ces articles.",
      speakReply: async () => { step("speak"); return Buffer.alloc(2); },
      uploadVoice: async () => { step("upload"); return "123"; },
      sendVoice: async () => { step("sendVoice"); return "wamid.out"; },
      send: async ({ body }) => {
        if (body === voiceNotice) { step("notice"); return {}; }
        assert.equal(body, canonical);
        if (!textAttempts++) throw new Error("retry via webhook");
        return {};
      },
    }, async () => { events.push("turn"); return { message: canonical }; });
    const id = "wamid." + stage;
    assert.equal(await channel.post(id), 503);
    channel.restart();
    assert.equal(await channel.post(id), 200);
    assert.equal(await channel.post(id), 200);
    const expected = ["turn", "speak", "upload", "notice", "sendVoice"];
    assert.deepEqual(events, expected.slice(0, expected.indexOf(stage) + 1));
    assert.equal(textAttempts, 2);
  }
});

test("signed status callbacks reconcile successful and ambiguous sends, including restarts and failed text delivery", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const outcome of ["accepted_failed", "ambiguous_delivered", "no_ack", "sent_failed", "read", "played"]) {
    const id = "wamid.status-" + outcome, canonical = "La quantité du produit a été actualisée.";
    let tag = "", actions = 0, synthesis = 0, audioSends = 0, textAttempts = 0;
    const text: string[] = [];
    const channel = await setup(t, {
      identify: async () => ({ principal }), fetchMedia: async (url, init) => metaResponse(url, init),
      transcribe: async () => "Un de plus.", speakReply: async () => { synthesis++; return Buffer.alloc(2); },
      uploadVoice: async () => "321", sendVoice: async input => {
        audioSends++; tag = input.callbackData!;
        if (outcome !== "accepted_failed") throw new WhatsAppVoiceSendError(false);
        return "wamid.out";
      },
      send: async message => {
        assert.equal(message.to, "12025550106");
        if (message.body === voiceNotice) return {};
        assert.equal(message.replyToMessageId, id);
        if (!textAttempts++ && outcome === "accepted_failed") throw new Error("unavailable");
        text.push(message.body); return {};
      },
    }, async () => { actions++; return { message: canonical }; });
    assert.equal(await channel.post(id), outcome === "accepted_failed" ? 200 : 503);
    assert.equal(originalVoiceMessage(tag), id);
    const old = await channel.legacyReceipt(id);
    // The previous released reader recognizes 'sending'/parts/next and cannot rerun the agent.
    assert.equal(old.state, "sending"); assert.ok(Array.isArray(old.parts)); assert.equal(old.next, 0);
    assert.deepEqual(text, []);
    channel.restart();
    assert.equal(await channel.status(tag, "failed", {}, phoneNumberId, "invalid"), 401);
    assert.equal(await channel.status(tag, "failed", {}, "0000"), 200);
    assert.equal(await channel.status(tag, "failed", { recipient_id: "12025550107" }), 200);
    assert.equal(await channel.status(tag.replace(/^zv1\.[^.]+/, "zv1." + "a".repeat(32)), "failed"), 200);
    assert.deepEqual(text, []);
    if (outcome === "accepted_failed") {
      assert.equal(await channel.status(tag, "failed", { id: "wamid.different" }), 200);
      assert.equal(textAttempts, 0);
      assert.equal(await channel.status(tag, "failed"), 503);
      channel.restart();
      assert.deepEqual(await Promise.all([channel.status(tag, "failed"), channel.status(tag, "failed")]), [200, 200]);
    } else if (outcome === "no_ack") {
      assert.equal(await channel.post(id), 503);
      now += 121_000;
      assert.equal(await channel.post(id), 200);
      assert.equal(await channel.status(tag, "failed"), 200);
    } else if (outcome === "sent_failed") {
      assert.equal(await channel.status(tag, "sent"), 200);
      now += 121_000;
      assert.equal(await channel.post(id), 200);
      assert.deepEqual(text, []);
      assert.equal(await channel.status(tag, "failed"), 200);
    } else {
      const status = outcome === "ambiguous_delivered" ? "delivered" : outcome;
      assert.equal(await channel.status(tag, status), 200);
      assert.equal(await channel.status(tag, "failed"), 200);
    }
    assert.equal(await channel.post(id), 200);
    assert.deepEqual(text, ["accepted_failed", "no_ack", "sent_failed"].includes(outcome) ? [canonical] : []);
    assert.deepEqual(await channel.legacyReceipt(id), { state: "delivered" });
    assert.deepEqual([actions, synthesis, audioSends], [1, 1, 1]);
  }
});

test("an unverified voice sender starts the email login before download or transcription", async t => {
  const replies: string[] = [];
  let accesses = 0;
  const channel = await setup(t, {
    authenticate: async ({text}) => { assert.equal(text, ""); return {ok:false,message:"Code envoyé par e-mail."}; },
    fetchMedia: async () => { accesses++; throw new Error(); },
    transcribe: async () => { accesses++; return "texte"; },
    send: async ({ body }) => { replies.push(body); return {}; },
  }, async () => { accesses++; return { message: "incorrect" }; });
  assert.equal(await channel.post("wamid.no-session"), 200);
  assert.equal(accesses, 0);
  assert.equal(replies[0], "Code envoyé par e-mail.");
});

test("empty, oversized, unreadable and budget-blocked transcripts do not create an assistant turn", async t => {
  const replies: string[] = [];
  let turns = 0;
  const results = ["   ", "a".repeat(5001), new Error("DO_NOT_SHOW"), new TrialBudgetError("La limite de 4 USD est atteinte.")];
  const channel = await setup(t, {
    identify: async () => ({ principal }),
    fetchMedia: async (url, init) => metaResponse(url, init),
    transcribe: async () => { const current = results.shift()!; if (current instanceof Error) throw current; return current; },
    send: async ({ body }) => { replies.push(body); return {}; },
  }, async () => { turns++; return { message: "incorrect" }; });
  for (let i = 0; i < 4; i++) assert.equal(await channel.post("wamid.err" + i), 200);
  assert.equal(turns, 0);
  assert.match(replies[0]!, /répéter/);
  assert.match(replies[1]!, /plusieurs messages/);
  assert.match(replies[2]!, /Renvoie-le/);
  assert.doesNotMatch(replies.join(), /DO_NOT_SHOW/);
  assert.match(replies[3]!, /4 USD/);
});

test("a change of authenticated account during transcription blocks the action", async t => {
  let replies = "", turns = 0;
  const channel = await setup(t, {
    identify: async ({ text }) => ({ principal: text ? { ...principal, customerId: "changed" } : principal }),
    fetchMedia: async (url, init) => metaResponse(url, init),
    transcribe: async () => "Commande tout.",
    send: async ({ body }) => { replies = body; return {}; },
  }, async () => { turns++; return { message: "incorrect" }; });
  assert.equal(await channel.post("wamid.changed"), 200);
  assert.equal(turns, 0);
  assert.match(replies, /connexion a changé/);
});

test("a delayed spoken logout cannot disconnect a newly linked account", async t => {
  const phone = "12025550106", userRef = "wa:" + phone;
  const link = (id: string) => setWhatsAppCustomerSession({
    userRef, phone, customerId: id, userId: id, email: id + "@example.test", accessToken: "fixture-" + id,
  });
  link("first");
  t.after(() => clearWhatsAppCustomerSession(userRef));
  let reply = "";
  const channel = await setup(t, {
    fetchMedia: async (url, init) => metaResponse(url, init),
    transcribe: async () => { link("second"); return "logout"; },
    send: async ({ body }) => { reply = body; return {}; },
  }, async () => assert.fail("Changed account"));
  assert.equal(await channel.post("wamid.changed-logout"), 200);
  assert.match(reply, /connexion a changé/);
  assert.equal(getWhatsAppCustomerSession(userRef)?.customerId, "second");
});

test("media ownership, digest, allowlisted HTTPS download, size and native voice MIME are enforced", async () => {
  async function rejected(meta: object, status: number, maxFetches: number, bytes = recording) {
    let fetches = 0;
    await assert.rejects(downloadVoiceNote(audio, phoneNumberId, "v25.0", "test", async () => {
      if (++fetches === 1) return Response.json({ ...metadata, ...meta });
      return new Response(bytes);
    }), (err: unknown) => err instanceof VoiceInputError && err.status === status);
    assert.equal(fetches, maxFetches);
  }
  await rejected({ id: "999" }, 422, 1);
  await rejected({ url: "https://other.example/media" }, 502, 1);
  await rejected({ url: "http://lookaside.fbsbx.com/media" }, 502, 1);
  await rejected({ sha256: Buffer.alloc(32).toString("hex") }, 422, 1);
  await rejected({ file_size: MAX_AUDIO_BYTES + 1 }, 413, 1);
  await rejected({ file_size: 2 }, 413, 2);
  await rejected({}, 422, 2, Buffer.alloc(recording.length));
  for (const invalid of [{ ...audio, voice: false }, { ...audio, mime_type: "audio/mpeg" }]) {
    await assert.rejects(downloadVoiceNote(invalid, phoneNumberId, "v25.0", "test", async () => assert.fail("unexpected download")),
      (err: unknown) => err instanceof VoiceInputError && err.status === 415);
  }
});
