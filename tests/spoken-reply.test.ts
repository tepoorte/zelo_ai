import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { RealtimeServerEvent, ResponseCreateEvent } from "openai/resources/realtime/realtime";
import { openTrialClient } from "../src/budget/trial-client.js";
import { initializeTrialLedger, TRIAL_CAP_NANO_USD, TrialLedger } from "../src/budget/trial-ledger.js";
import { renderSpokenReply, type ConnectVoice } from "../src/budget/trial-speech.js";
import { prepareSpokenSource } from "../src/voice/spoken-reply.js";
import { WhatsAppReceipts } from "../src/channels/receipts.js";
import { trialLedger } from "./budget-fixture.js";

const model = "gpt-realtime-2.1-mini", reply = "Il reste 2 pains à 5 francs. Souhaites-tu les ajouter ?";
const words = "Il reste deux pains à cinq francs. Tu veux les ajouter ?";
const pcm = Buffer.from([15, 0, 9, 0, 4, 0]);
const estimate = 128_000 * 600 + 1000 * 20_000;
const usage = { input_tokens: 330, output_tokens: 180, total_tokens: 510,
  input_token_details: { text_tokens: 330, cached_tokens: 100 }, output_token_details: { audio_tokens: 140, text_tokens: 40 } };
const billed = 230 * 600 + 100 * 60 + 140 * 20_000 + 40 * 2400;
const session = { type: "session.created", event_id: "e", session: { type: "realtime", model } } satisfies RealtimeServerEvent;
const created = { type: "response.created", event_id: "r", response: { id: "r" } } satisfies RealtimeServerEvent;
const stream = { response_id: "r", item_id: "i", output_index: 0, content_index: 0 };
const audio: RealtimeServerEvent[] = [
  { type: "response.output_audio.delta", event_id: "data", ...stream, delta: pcm.toString("base64") },
  { type: "response.output_audio.done", event_id: "d", ...stream },
];
function final(transcript = words): Extract<RealtimeServerEvent, {type:"response.done"}> {
  return { type: "response.done", event_id: "last", response: { id: "r", status: "completed", usage,
    output: [{ id: "i", type: "message", role: "assistant", content: [{ type: "output_audio", transcript }] }] } };
}
function scripted(events: RealtimeServerEvent[], onSend?: (request: ResponseCreateEvent) => void): ConnectVoice {
  return (event, closed) => {
    queueMicrotask(() => event(session));
    return { send(request) { onSend?.(request); queueMicrotask(() => { for (const item of events) event(item); closed(); }); }, close() {} };
  };
}

test("preserves everyday French and monetary facts, separates customer references and withholds secrets", () => {
  assert.deepEqual(prepareSpokenSource(reply), { text: reply, hasWrittenDetails: false, writtenDetails: [] });
  const url = "https://app.zelo.example/checkout", privateUrl = "https://app.zelo.example/inscription#token=never-send-123";
  const details = prepareSpokenSource(`Commande confirmée sur facture · Z-312 · 13.40 CHF · 10:30. Code promo HIVER10. Code de connexion : 123456. ${url}. ${privateUrl}`);
  assert.deepEqual(details.writtenDetails, [url, "Z-312", "HIVER10"]);
  assert.match(details.text, /13\.40 CHF · 10:30/);
  assert.doesNotMatch(details.text, /https:|123456|HIVER10|Z-312|never-send/);
  assert.doesNotMatch(details.writtenDetails.join(" "), /123456|never-send/);
  for (const secret of ["Bearer my-private-key", "OTP : 543210", "Ton code est 543210", "543210", "https://shop.example/?%74oken=private"]) {
    const safe = prepareSpokenSource(secret);
    assert.ok(!safe.text.includes("543210") && !safe.text.includes("private"));
    assert.equal(safe.hasWrittenDetails, false);
  }
  assert.deepEqual(prepareSpokenSource("2 articles à 123456 CHF. Livraison le 12.01.2027. Code postal 1196.").writtenDetails, []);
});

test("one isolated voice rendition shares the ledger and can spend old prepaid credits after trial expiry", async t => {
  const dir = mkdtempSync(join(tmpdir(), "zelo-speech-prepaid-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "funds.sqlite"); initializeTrialLedger(path);
  const ledger = new TrialLedger(path, () => Date.parse("2026-11-25T00:00:00Z"));
  t.after(() => ledger.close());
  // Fingerprint of the previously deployed text/transcription pricing and existing purchased grant.
  ledger.creditPurchase("invoice:fixture-original", "10.00", "2027-11-23T12:00:00Z", "36ac682ab11a13216d437eec39089abbd24d193650a39da82164d77af0755cba");
  let sends = 0;
  const generate = scripted([created, ...audio, final()], req => {
    sends++; assert.equal(req.type, "response.create");
    assert.equal(ledger.status().committedNanoUsd, estimate);
    assert.deepEqual(req.response?.tools, []); assert.equal(req.response?.tool_choice, "none");
    assert.equal(req.response?.conversation, "none"); assert.equal(req.response?.max_output_tokens, 1000);
    assert.deepEqual(req.response?.audio?.output?.format, { type: "audio/pcm", rate: 24_000 });
    assert.ok(JSON.stringify(req.response?.input).includes("Il reste 2 pains"));
    assert.doesNotMatch(JSON.stringify(req.response), /123456|https:\/\//);
  });
  const app = openTrialClient("offline", ledger, () => assert.fail("unexpected HTTP call"), generate);
  assert.deepEqual(await app.speakReply(reply + " Code de connexion : 123456."), pcm);
  assert.equal(sends, 1);
  assert.equal(ledger.status().remainingNanoUsd, 10_000_000_000 - billed);
});

test("missing, oversized, private or incomplete transcripts are rejected; an uncertain charge is retained without retry", async t => {
  const ledger = trialLedger(t); t.after(() => ledger.close());
  let previous = 0;
  for (const result of [final(" "), final("Voici un lien https://example.test/checkout"),
    final("a".repeat(801)), { ...final(), response: { ...final().response, status: "incomplete" as const } }]) {
    await assert.rejects(renderSpokenReply(reply, ledger, scripted([created, ...audio, result])));
    previous += billed; assert.equal(ledger.status().committedNanoUsd, previous);
  }
  const bad = final(); bad.response.usage = undefined;
  await assert.rejects(renderSpokenReply(reply, ledger, scripted([created, ...audio, bad])));
  assert.equal(ledger.status().committedNanoUsd, previous + estimate);
  let sends = 0;
  await assert.rejects(renderSpokenReply(reply, ledger, scripted([], () => { sends++; })));
  assert.equal(sends, 1); assert.equal(ledger.status().committedNanoUsd, previous + 2 * estimate);
  // Connection failures before submission cost nothing; fixtures cannot accidentally contact the real WS.
  await assert.rejects(renderSpokenReply(reply, ledger, (_event, closed) => { queueMicrotask(closed); return { send() { assert.fail(); }, close() {} }; }));
  await assert.rejects(openTrialClient("offline", ledger, () => assert.fail()).speakReply(reply));
  assert.equal(ledger.status().committedNanoUsd, previous + 2 * estimate);
});

test("oversized sources, an unknown model and insufficient funds never send a generation", async t => {
  const ledger = trialLedger(t); t.after(() => ledger.close());
  await assert.rejects(renderSpokenReply("é".repeat(9000), ledger, () => assert.fail("large input")));
  await assert.rejects(renderSpokenReply(reply, ledger, handler => {
    queueMicrotask(() => handler({ ...session, session: { type: "realtime", model: "other" } }));
    return { send() { assert.fail(); }, close() {} };
  }));
  assert.equal(ledger.status().committedNanoUsd, 0);
  ledger.reserve(TRIAL_CAP_NANO_USD - estimate + 1);
  await assert.rejects(renderSpokenReply(reply, ledger, () => assert.fail("insufficient funds")));
});

test("one complete rendition of a product list is returned directly without another model call", async t => {
  const ledger = trialLedger(t); t.after(() => ledger.close());
  const canonical = "Pour le petit-déjeuner, il y a du pain, du fromage à 7,40 CHF et des pommes.";
  const transcript = "Je te propose du pain, du fromage à sept francs quarante, ou des pommes.";
  let generations = 0;
  const trial = openTrialClient("offline", ledger, () => assert.fail("unexpected HTTP call"),
    scripted([created, ...audio, final(transcript)], request => {
      assert.equal(request.response?.input?.length, 1);
      assert.ok(JSON.stringify(request.response.input).includes(canonical));
      generations++;
    }));
  assert.deepEqual(await trial.speakReply(canonical), pcm);
  assert.equal(generations, 1); assert.equal(ledger.status().committedNanoUsd, billed);
});

test("accepts a separate reasoning item and transcript event from the same spoken answer", async t => {
  const ledger = trialLedger(t); t.after(() => ledger.close());
  const end = final();
  const message = end.response.output![0]!;
  assert.ok(message.type === "message" && message.role === "assistant");
  delete message.content[0]!.transcript;
  end.response.output = [{ type: "reasoning" } as unknown as typeof message, message];
  const events = [created, ...audio.map(e => ({ ...e, output_index: 1 })), {
    type: "response.output_audio_transcript.done" as const, event_id: "transcript", ...stream, output_index: 1,
    transcript: "Le gruyère est à sept francs quarante.",
  }, end];
  const result = await renderSpokenReply("Le gruyère est à 7,40 CHF.", ledger, scripted(events));
  assert.deepEqual(result, pcm);
});

test("the production SDK path opens one model socket and decodes signed PCM without HTTP inference", async t => {
  const ledger = trialLedger(t); t.after(() => ledger.close());
  t.mock.method(globalThis, "fetch", () => assert.fail("unexpected HTTP call"));
  let opened = 0, sent = 0, closed = 0;
  const SavedSocket = globalThis.WebSocket;
  class OfflineWebSocket extends EventTarget {
    constructor(address: string) {
      super(); opened++;
      const endpoint = new URL(address);
      assert.equal(endpoint.origin, "wss://api.openai.com");
      assert.equal(endpoint.pathname, "/v1/realtime");
      assert.equal(endpoint.searchParams.get("model"), model);
      queueMicrotask(() => this.dispatch(session));
    }
    dispatch(event: RealtimeServerEvent) { this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) })); }
    send(frame: string) {
      const request = JSON.parse(frame);
      assert.equal(request.type, "response.create"); sent++;
      queueMicrotask(() => { for (const result of [created, ...audio, final()]) this.dispatch(result); });
    }
    close() { closed++; this.dispatchEvent(new Event("close")); }
  }
  Object.defineProperty(globalThis, "WebSocket", { value: OfflineWebSocket, configurable: true, writable: true });
  t.after(() => Object.defineProperty(globalThis, "WebSocket", {value: SavedSocket, configurable: true, writable: true}));
  const result = await openTrialClient("fake-offline-key", ledger).speakReply(reply);
  assert.deepEqual(result, pcm); assert.equal(opened, 1); assert.equal(sent, 1); assert.equal(closed, 1);
  assert.equal(ledger.status().committedNanoUsd, billed);
});

test("a confirmed truncation gets at most one shorter delivery attempt without repeating the cart turn", async t => {
  const cut = final(); cut.response.status = "incomplete";
  cut.response.status_details = { type: "incomplete", reason: "max_output_tokens" };
  for (const canFinish of [true, false]) {
    const ledger = trialLedger(t); t.after(() => ledger.close());
    const dir = mkdtempSync(join(tmpdir(), "zelo-voice-outbox-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const source = "Les pommes sont dans ton panier. Le fromage n’a pas pu être ajouté.";
    const retained = final("Les pommes sont ajoutées, mais pas le fromage.");
    const received: string[] = [], requests: ResponseCreateEvent[] = [];
    let turns = 0;
    const app = openTrialClient("fixture", ledger, () => assert.fail("unexpected HTTP call"), (event, closed) => {
      const response = canFinish && requests.length === 1 ? retained : cut;
      return scripted([created, ...audio, response], request => { requests.push(request); })(event, closed);
    });
    async function deliver() {
      const receipts = new WhatsAppReceipts(dir, Buffer.alloc(32, 0x91));
      await receipts.deliver("recipient:fixture", async () => {
        turns++;
        return { customerId: "fixture-customer", canonicalText: source, parts: [source], writtenDetails: [] };
      }, async text => { received.push(text); }, {
        incomingId: "wamid.fixture",
        prepare: async text => { assert.deepEqual(await app.speakReply(text), pcm); return "media"; },
        send: async () => { received.push("voice"); return "wamid.voice"; },
      });
    }
    await deliver(); await deliver();
    assert.deepEqual(received, [canFinish ? "voice" : source]);
    assert.equal(turns, 1); assert.equal(requests.length, 2);
    assert.deepEqual(requests[0]!.response?.input, requests[1]!.response?.input);
    assert.notEqual(requests[0]!.response?.instructions, requests[1]!.response?.instructions);
    for (const request of requests) {
      const instructions = request.response?.instructions ?? "";
      assert.match(instructions, /Réponds dès les premiers mots/);
      assert.match(instructions, /seulement si la réponse porte sur son origine/);
      assert.doesNotMatch(instructions, /Indique brièvement, avec tes propres mots|en conservant la mention de la voix IA/);
    }
    assert.equal(ledger.status().committedNanoUsd, billed * 2);
  }
});

test("a privacy rejection never triggers a second billable voice generation", async t => {
  const ledger = trialLedger(t); t.after(() => ledger.close());
  let sends = 0;
  const trial = openTrialClient("fixture", ledger, () => assert.fail(), scripted([created, ...audio,
    final("Code de connexion : 123456.")], () => { sends++; }));
  await assert.rejects(trial.speakReply(reply));
  assert.equal(sends, 1); assert.equal(ledger.status().committedNanoUsd, billed);
});

test("no second generation when the first voice request has an unknown cost", async t => {
  const ledger = trialLedger(t); t.after(() => ledger.close());
  let sends = 0;
  const trial = openTrialClient("fixture", ledger, () => assert.fail(), scripted([created], () => { sends++; }));
  await assert.rejects(trial.speakReply(reply));
  assert.equal(sends, 1);
  assert.equal(ledger.status().committedNanoUsd, estimate);
});
