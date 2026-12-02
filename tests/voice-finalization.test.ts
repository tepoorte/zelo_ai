import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { RealtimeServerEvent, ResponseCreateEvent } from "openai/resources/realtime/realtime";
import { renderSpokenReply, SpeechRenderError, speechMaxOutputTokens, type ConnectVoice } from "../src/budget/trial-speech.js";
import { trialLedger } from "./budget-fixture.js";

const canonical = "Pour le petit-déjeuner, je te propose du pain anglais, des pommes ou du yogourt nature.";
const transcript = "Pour ton petit-déjeuner, il y a du pain anglais, des pommes ou du yogourt nature.";
const session: RealtimeServerEvent = { type: "session.created", event_id: "session", session: { type: "realtime", model: "gpt-realtime-2.1-mini" } };
const created: RealtimeServerEvent = { type: "response.created", event_id: "created", response: { id: "answer" } };
const location = { response_id: "answer", item_id: "spoken", output_index: 1, content_index: 0 };
const completedPart: RealtimeServerEvent = { type: "response.content_part.done", event_id: "part", ...location, part: { type: "audio", transcript } };
const usage = { input_tokens: 500, input_token_details: { text_tokens: 500, cached_tokens: 50 },
  output_tokens: 935, output_token_details: { text_tokens: 35, audio_tokens: 900 }, total_tokens: 1435 };
const charge = 450 * 600 + 50 * 60 + 35 * 2_400 + 900 * 20_000;
const ceiling = 128_000 * 600 + speechMaxOutputTokens * 20_000;
type FinalResponse = Extract<RealtimeServerEvent, {type: "response.done"}>["response"];

function audio(pcm: Buffer): RealtimeServerEvent {
  return { type: "response.output_audio.delta", event_id: "pcm", ...location, delta: pcm.toString("base64") };
}
function done(replace: Partial<FinalResponse> = {}): RealtimeServerEvent {
  return { type: "response.done", event_id: "done", response: { id: "answer", status: "completed", usage,
    output: [{ type: "message", role: "assistant", id: "spoken", status: "completed", content: [{ type: "output_audio" }] }], ...replace } };
}
function drive(events: RealtimeServerEvent[], inspect?: (request: ResponseCreateEvent) => void): ConnectVoice {
  return (accept, closed) => {
    queueMicrotask(() => accept(session));
    return { close() {}, send(request) { inspect?.(request); queueMicrotask(() => { for (const event of events) accept(event); closed(); }); } };
  };
}
function funds(t: TestContext) { const ledger = trialLedger(t); t.after(() => ledger.close()); return ledger; }

test("a completed 39s recommendation survives omitted reasoning in the final array and the documented part-done envelope", async t => {
  const ledger = funds(t);
  const pcm = Buffer.alloc(39 * 48_000, 0x31);
  let submitted = 0;
  const result = await renderSpokenReply(canonical, ledger, drive([created, audio(pcm), completedPart, done()], req => {
    submitted++; assert.equal(speechMaxOutputTokens, 1000); assert.equal(req.response?.max_output_tokens, speechMaxOutputTokens);
    assert.equal(ledger.status().committedNanoUsd, ceiling);
  }));
  assert.equal(submitted, 1);
  assert.deepEqual(result, pcm);
  assert.equal(ledger.status().committedNanoUsd, charge);
});

test("only charged final content failures qualify for recovery; provider error details stay private", async t => {
  const ledger = funds(t), short = audio(Buffer.from([3, 0]));
  const foreign = done({ output: [{ type: "message", role: "assistant", id: "other", content: [{ type: "output_audio", transcript }] }] });
  const incomplete = done({ status: "incomplete", status_details: { reason: "max_output_tokens" } });
  const privateFailure = done({ status: "failed", status_details: { error: { message: "private-example-99" } } });
  const cases = [
    { events: [created, short, completedPart, incomplete], expected: "max_output_tokens", retry: true, debit: charge },
    { events: [created, short, done()], expected: "incomplete_audio", retry: true, debit: charge },
    { events: [created, short, completedPart, foreign], expected: "invalid_envelope", retry: false, debit: charge },
    { events: [created, privateFailure], expected: "provider_failed", retry: false, debit: charge },
    { events: [created, done({ status: "incomplete", status_details: {reason: "content_filter"} })], expected: "content_filter", retry: false, debit: charge },
    { events: [created, done({ usage: undefined })], expected: "invalid_usage", retry: false, debit: ceiling },
    { events: [created, short], expected: "transport", retry: false, debit: ceiling },
  ];
  for (const step of cases) {
    const before = ledger.status().committedNanoUsd;
    await assert.rejects(renderSpokenReply(canonical, ledger, drive(step.events)), err => {
      assert.ok(err instanceof SpeechRenderError);
      assert.equal(err.reason, step.expected); assert.equal(err.recoverable, step.retry);
      assert.doesNotMatch(JSON.stringify(err), /private-example|petit-déjeuner|spoken/);
      assert.equal(err.outputTokens, step.debit === charge ? usage.output_tokens : undefined);
      return true;
    });
    assert.equal(ledger.status().committedNanoUsd - before, step.debit);
  }
});

test("a long PCM stream is discarded, then fully metered before a compact request can be authorized", async t => {
  const ledger = funds(t);
  const long = audio(Buffer.alloc(46 * 48_000, 1));
  await assert.rejects(renderSpokenReply(canonical, ledger, drive([created, long, completedPart, done()])), err => {
    assert.ok(err instanceof SpeechRenderError); assert.equal(err.reason, "audio_length");
    assert.equal(err.recoverable, true); assert.equal(err.pcmMilliseconds, 46000); return true;
  });
  assert.equal(ledger.status().committedNanoUsd, charge);
  const smallUsage = { ...usage, output_tokens: 440, total_tokens: 940, output_token_details: { audio_tokens: 400, text_tokens: 40 } };
  await renderSpokenReply(canonical, ledger, drive([created, audio(Buffer.from([1, 0])), completedPart, done({ usage: smallUsage })], req => {
    assert.equal(req.response?.max_output_tokens, 560);
    assert.match(req.response?.instructions ?? "", /15 à 22 mots/);
    assert.equal(ledger.status().committedNanoUsd, charge + 128_000 * 600 + 560 * 20_000);
  }), "concise");
});

test("unexplained incomplete speech permits one recovery only if final metered output reached its exact cap", async t => {
  const ledger = funds(t);
  for (const [tokens, canRetry] of [[1000, true], [999, false]] as const) {
    const observation = { ...usage, output_tokens: tokens, total_tokens: usage.input_tokens + tokens,
      output_token_details: { audio_tokens: tokens - 35, text_tokens: 35 } };
    await assert.rejects(renderSpokenReply(canonical, ledger, drive([created, done({status: "incomplete", usage: observation})])), error => {
      assert.ok(error instanceof SpeechRenderError); assert.equal(error.reason, "provider_incomplete");
      assert.equal(error.recoverable, canRetry); assert.equal(error.outputTokens, tokens); return true;
    });
  }
});

test("timeout after sending is bounded, sanitized and never authorizes automatic recovery", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const ledger = funds(t);
  let sent = 0;
  const pending = renderSpokenReply(canonical, ledger, accept => {
    queueMicrotask(() => accept(session));
    return { send() { sent++; accept(created); }, close() {} };
  });
  const result = assert.rejects(pending, err => {
    assert.ok(err instanceof SpeechRenderError); assert.equal(err.reason, "timeout");
    assert.equal(err.recoverable, false); assert.equal(err.elapsedMs, 60_000); return true;
  });
  await Promise.resolve(); t.mock.timers.tick(60_000); await result;
  assert.equal(sent, 1); assert.equal(ledger.status().committedNanoUsd, ceiling);
});
