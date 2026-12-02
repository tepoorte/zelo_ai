import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { createApp } from "../src/app.js";
import { createChannelRouter } from "../src/channels/index.js";
import { SAMPLE_RATE, wavHeader } from "../src/voice/pcm.js";
import { trialLedger } from "./budget-fixture.js";
import { request } from "./http-fixture.js";

const login = async () => ({ userId: "voice-customer", token: "fixture-only" });
const mime = { "content-type": "audio/wav" };
function tone(): Buffer {
  const pcm = Buffer.alloc(2 * SAMPLE_RATE);
  for (let i = 0; i < SAMPLE_RATE; i++) {
    pcm.writeInt16LE(Math.round(5000 * Math.sin(i * 2 * Math.PI * 440 / SAMPLE_RATE)), i * 2);
  }
  return Buffer.concat([wavHeader(pcm.length), pcm]);
}

test("web dictation returns an editable transcript using the shared ledger without starting a shopping turn", async (t) => {
  const ledger = trialLedger(t);
  const calls: string[] = [];
  const text = "Ajoute deux pains. Anzi, aspetta un attimo.";
  const app = createApp({ OPENAI_API_KEY: "fixture", ENHANCED_DATA_DIR: ":memory:" }, {
    trialLedger: ledger, login, swissdataFetch: async () => assert.fail("Dictation must not access the shop"),
    openaiFetch: async (input, init) => {
      const req = new Request(input, init);
      calls.push(new URL(req.url).pathname);
      assert.ok(ledger.status().committedNanoUsd > 0, "Reserve the estimated cost before sending audio");
      const form = await req.formData();
      assert.equal(form.get("model"), "gpt-transcribe");
      assert.ok(form.get("file") instanceof Blob);
      return Response.json({ text, usage: { type: "duration", seconds: 1 } });
    },
  });
  t.after(() => app.close());
  const audio = tone();
  assert.equal((await request(app.app, "/ai/transcribe", audio, mime)).status, 401);
  const signedIn = await request(app.app, "/ai/login", { username: "user@fixture.test", password: "fixture" });
  const cookie = String(signedIn.headers["set-cookie"]).split(";")[0];
  const who = JSON.parse((await request(app.app, "/ai/whoami", undefined, { cookie })).body);
  const headers = { ...mime, cookie, "x-zelo-principal": who.principal };
  assert.equal((await request(app.app, "/ai/transcribe", audio, { ...headers, "sec-fetch-site": "cross-site" })).status, 403);
  assert.equal((await request(app.app, "/ai/transcribe", audio, { ...headers, "x-zelo-principal": "other" })).status, 412);
  assert.equal((await request(app.app, "/ai/transcribe", audio, { ...headers, "content-type": "image/jpeg" })).status, 415);
  assert.deepEqual(calls, []);
  const result = await request(app.app, "/ai/transcribe", audio, headers);
  assert.equal(result.status, 200, result.body);
  assert.deepEqual(JSON.parse(result.body), { ok: true, text });
  assert.deepEqual(JSON.parse((await request(app.app, "/ai/conversation", undefined, { cookie })).body).messages, []);
  assert.deepEqual(calls, ["/v1/audio/transcriptions"]);
  const remaining = ledger.status().remainingNanoUsd;
  ledger.settle(ledger.reserve(remaining), remaining);
  const denied = await request(app.app, "/ai/transcribe", audio, headers);
  assert.equal(denied.status, 402);
  assert.equal(calls.length, 1);
});

test("web dictation reports an unconfigured transcription service and enforces the upload limit", async () => {
  const channel = { runTurn: async () => assert.fail("No shopping turn") };
  for (const configured of [false, true]) {
    const app = express().use(createChannelRouter(channel, {
      login, transcribe: configured ? async () => assert.fail("The rejected body must not be transcribed") : undefined,
    }));
    const session = await request(app, "/ai/login", { username: "test", password: "test" });
    const cookie = String(session.headers["set-cookie"]).split(";")[0];
    const headers = { ...mime, cookie, ...(configured ? { "content-length": String(17 * 1024 * 1024) } : {}) };
    const result = await request(app, "/ai/transcribe", tone(), headers);
    assert.equal(result.status, configured ? 413 : 503);
  }
});
