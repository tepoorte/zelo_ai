import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openTrialClient } from "../src/budget/trial-client.js";
import { createTrialFetch } from "../src/budget/trial-fetch.js";
import { transcriptionEndpoint } from "../src/budget/trial-audio.js";
import { TrialBudgetError, TRIAL_CAP_NANO_USD } from "../src/budget/trial-ledger.js";
import { PCM_BYTES_PER_SECOND, wavHeader } from "../src/voice/pcm.js";
import { MAX_AUDIO_BYTES, VoiceInputError } from "../src/voice/transcribe.js";
import { trialLedger } from "./budget-fixture.js";

function pcm(seconds = 1, silent = false) {
  const bytes = Math.round(seconds * PCM_BYTES_PER_SECOND);
  return Buffer.concat([wavHeader(bytes), Buffer.alloc(bytes, silent ? 0 : 0x10)]);
}

test("WA Ogg/Opus and browser containers go through FFmpeg, the real SDK and the shared ledger", async t => {
  const directory = mkdtempSync(join(tmpdir(), "zelo-test-audio-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const ledger = trialLedger(t);
  t.after(() => ledger.close());
  let requests = 0;
  const trial = openTrialClient("offline", ledger, async (url, options) => {
    assert.equal(url, transcriptionEndpoint);
    const request = new Request(url, options);
    assert.equal(request.redirect, "error");
    assert.equal(request.headers.get("authorization"), "Bearer offline");
    const body = await request.formData();
    assert.deepEqual([...body.keys()].sort(), ["file", "model", "response_format"]);
    assert.equal(body.get("model"), "gpt-transcribe");
    const file = body.get("file") as File;
    assert.equal(file.type, "audio/wav");
    const submitted = Buffer.from(await file.arrayBuffer());
    assert.ok(submitted.subarray(0, 44).equals(wavHeader(submitted.length - 44)));
    const duration = (submitted.length - 44) / PCM_BYTES_PER_SECOND;
    assert.ok(duration >= 6 && duration < 6.2, String(duration));
    assert.equal(ledger.status().committedNanoUsd, ++requests * 4_500_000);
    return Response.json({ text: " Deux pains. ", usage: { type: "duration", seconds: Math.ceil(duration) } });
  });
  // Piped WebM and fragmented MP4 reproduce live browser recordings with no final seek.
  const inputs = [
    { mime: "audio/ogg; codecs=opus", encoder: ["-c:a", "libopus", "-f", "ogg"] },
    { mime: "audio/webm; codecs=opus", encoder: ["-c:a", "libopus", "-f", "webm"] },
    { mime: "audio/mp4", encoder: ["-c:a", "aac", "-movflags", "frag_keyframe+empty_moov", "-f", "mp4"] },
    { mime: "audio/x-m4a", encoder: ["-c:a", "aac", "-b:a", "160k", "-f", "mp4"] },
  ];
  for (const { mime, encoder } of inputs) {
    const target = mime === "audio/x-m4a" ? join(directory, "tail-index.m4a") : "pipe:1";
    const output = execFileSync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=6", ...encoder, target,
    ]);
    const audio = target === "pipe:1" ? output : readFileSync(target);
    assert.equal(await trial.transcribe(audio, mime), "Deux pains.");
  }
  assert.equal(requests, inputs.length);
});

test("invalid, silent, oversized and overlong recordings never reserve funds or reach OpenAI", async t => {
  const ledger = trialLedger(t);
  t.after(() => ledger.close());
  const { transcribe } = openTrialClient("offline", ledger, () => assert.fail("unexpected network"));
  for (const [audio, type, status] of [
    [Buffer.alloc(0), "audio/webm", 422],
    [Buffer.from("invalid audio"), "audio/ogg", 422],
    [pcm(1, true), "audio/wav", 422],
    [pcm(), "text/plain", 415],
    [Buffer.alloc(MAX_AUDIO_BYTES + 1), "audio/wav", 413],
    [pcm(300.25), "audio/wav", 413],
  ] as const) {
    await assert.rejects(transcribe(audio, type), err => err instanceof VoiceInputError && err.status === status);
  }
  assert.equal(ledger.status().committedNanoUsd, 0);
});

test("only one concurrent transcription fits the last fraction of the allowance", async t => {
  const ledger = trialLedger(t);
  t.after(() => ledger.close());
  ledger.reserve(TRIAL_CAP_NANO_USD - 4_500_000);
  let requests = 0;
  const { transcribe } = openTrialClient("offline", ledger, async () => {
    requests++;
    return Response.json({ text: "un", usage: { type: "duration", seconds: 1 } });
  });
  const results = await Promise.allSettled([transcribe(pcm(), "audio/wav"), transcribe(pcm(), "audio/wav")]);
  assert.equal(requests, 1);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.ok(results.some(result => result.status === "rejected" && result.reason instanceof TrialBudgetError));
  assert.equal(ledger.status().remainingNanoUsd, 0);
});

test("timeout, absent usage and empty recognition keep their upper bound without retry", async t => {
  const ledger = trialLedger(t);
  t.after(() => ledger.close());
  let requests = 0;
  const { transcribe } = openTrialClient("offline", ledger, async () => {
    requests++;
    if (requests === 1) throw new Error("offline fixture, uncertain submission");
    return Response.json({ text: requests === 2 ? "bonjour" : "  " });
  });
  await assert.rejects(transcribe(pcm(), "audio/wav"), err => err instanceof VoiceInputError && err.status === 503);
  assert.equal(await transcribe(pcm(60.05), "audio/wav"), "bonjour");
  await assert.rejects(transcribe(pcm(), "audio/wav"), err => err instanceof VoiceInputError && err.status === 422);
  assert.equal(requests, 3);
  assert.equal(ledger.status().committedNanoUsd, 4 * 4_500_000);
});

test("meter rejects malformed WAV headers and unaudited parameters before transport; anomalous billing freezes", async t => {
  const ledger = trialLedger(t);
  t.after(() => ledger.close());
  let calls = 0;
  const guarded = createTrialFetch(ledger, async () => {
    calls++;
    return Response.json({ text: "bonjour", usage: { type: "tokens", input_tokens: 9 } });
  });
  const form = (bytes: Buffer) => {
    const body = new FormData();
    body.set("file", new File([new Uint8Array(bytes)], "voice.wav", { type: "audio/wav" }));
    body.set("model", "gpt-transcribe");
    body.set("response_format", "json");
    return body;
  };
  const send = (body: FormData) => guarded(transcriptionEndpoint, {
    method: "POST", headers: { authorization: "Bearer fake" }, body,
  });
  const altered = pcm();
  altered.writeUInt32LE(120_000, 24);
  await assert.rejects(send(form(altered)), TrialBudgetError);
  const extra = form(pcm());
  extra.append("language", "fr");
  await assert.rejects(send(extra), TrialBudgetError);
  assert.equal(calls, 0);
  assert.equal(ledger.status().committedNanoUsd, 0);
  await assert.rejects(send(form(pcm())), TrialBudgetError);
  assert.equal(calls, 1);
  assert.equal(ledger.status().remainingNanoUsd, 0);
});
