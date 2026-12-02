import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test, type TestContext } from "node:test";
import { metaEnv } from "../src/channels/account/integrations/meta/env.js";
import { sendWhatsAppVoiceNote, uploadWhatsAppVoiceNote, WhatsAppVoiceSendError } from "../src/channels/whatsapp-voice-send.js";
import { encodeVoiceNote } from "../src/voice/ogg-opus.js";

function setup(t: TestContext) {
  const before = { ...metaEnv };
  Object.assign(metaEnv, {
    graphBaseUrl: "https://graph.facebook.com", graphVersion: "v25.0", whatsappPhoneNumberId: "777",
    graphToken: "fixture-token",
  });
  t.after(() => Object.assign(metaEnv, before));
}

const message = { to: "12025550100", mediaId: "123456", replyToMessageId: "wamid.incoming", callbackData: "fixture-voice-correlation" };
const fixture = new Int16Array(24_000);
for (let i = 0; i < fixture.length; i++) fixture[i] = Math.round(2_000 * Math.sin(2 * Math.PI * 440 * i / 24_000));
const pcm = new Uint8Array(fixture.buffer);

test("speech uploads in a decodable mono Ogg/Opus file and a separate send quotes the original voice message", async t => {
  setup(t);
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    requests.push(url.href);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer fixture-token");
    if (url.pathname.endsWith("/media")) {
      assert.equal(new Headers(init.headers).get("Content-Type"), null); // fetch supplies the multipart boundary.
      const request = new Request(url, init);
      const form = await request.formData();
      assert.equal(form.get("messaging_product"), "whatsapp");
      assert.equal(form.get("type"), "audio/ogg; codecs=opus");
      const file = form.get("file");
      assert.ok(file instanceof File);
      assert.equal(file.name, "zelo.ogg");
      assert.ok(file.size < 512_000);
      const bytes = Buffer.from(await file.arrayBuffer());
      assert.equal(bytes.toString("ascii", 0, 4), "OggS");
      const probe = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_name,channels",
        "-print_format", "json", "pipe:0"], { input: bytes });
      assert.equal(probe.status, 0, probe.stderr?.toString() || probe.error?.message);
      assert.deepEqual(JSON.parse(probe.stdout.toString()).streams, [{ codec_name: "opus", channels: 1 }]);
      const decoded = spawnSync("ffmpeg", ["-v", "error", "-f", "ogg", "-i", "pipe:0", "-ac", "1", "-ar", "24000",
        "-f", "s16le", "pipe:1"], { input: bytes });
      assert.equal(decoded.status, 0, decoded.stderr?.toString());
      assert.equal(decoded.stdout.length, pcm.length);
      assert.ok(decoded.stdout.some(byte => byte !== 0));
      return Response.json({ id: message.mediaId });
    }
    assert.deepEqual(JSON.parse(String(init.body)), {
      messaging_product: "whatsapp", recipient_type: "individual", to: message.to, type: "audio",
      context: { message_id: message.replyToMessageId }, biz_opaque_callback_data: message.callbackData,
      audio: { id: message.mediaId, voice: true },
    });
    return Response.json({ messages: [{ id: "wamid.outgoing" }] });
  });
  const id = await uploadWhatsAppVoiceNote(pcm);
  assert.deepEqual(requests, ["https://graph.facebook.com/v25.0/777/media"]);
  assert.equal(await sendWhatsAppVoiceNote({ ...message, mediaId: id }), "wamid.outgoing");
  assert.deepEqual(requests, ["https://graph.facebook.com/v25.0/777/media", "https://graph.facebook.com/v25.0/777/messages"]);
});

test("only an explicit permanent refusal is safe to replace with a text message after dispatch", async t => {
  setup(t);
  const cases: Array<[Response | Error, boolean]> = [
    [Response.json({ error: { code: 131009 } }, { status: 400 }), true],
    [Response.json({ error: { code: 131009, is_transient: true } }, { status: 400 }), false],
    [Response.json({ error: { code: 131016 } }, { status: 400 }), false],
    [Response.json({ error: { code: 131009 } }, { status: 503 }), false],
    [Response.json({ error: { code: 130429 } }, { status: 429 }), false],
    [Response.json({ messages: [] }), false], [new Response("not json"), false], [new Error("timeout"), false],
  ];
  let current: Response | Error;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; if (current instanceof Error) throw current; return current; });
  for (const [reply, definite] of cases) {
    current = reply;
    await assert.rejects(sendWhatsAppVoiceNote(message),
      (err: unknown) => err instanceof WhatsAppVoiceSendError && err.definitelyNotSent === definite);
  }
  assert.equal(calls, cases.length);
});

test("invalid or cancelled preparations cannot start a customer-visible send or disclose a token to another host", async t => {
  setup(t);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => { calls++; return Response.json({ id: "unexpected media id" }); });
  for (const bad of [new Uint8Array(), new Uint8Array(3), new Uint8Array(48_000)]) await assert.rejects(uploadWhatsAppVoiceNote(bad));
  await assert.rejects(encodeVoiceNote(pcm, AbortSignal.abort()));
  const definitelyRejected = (err: unknown) => err instanceof WhatsAppVoiceSendError && err.definitelyNotSent;
  await assert.rejects(sendWhatsAppVoiceNote(message, AbortSignal.abort()), definitelyRejected);
  await assert.rejects(sendWhatsAppVoiceNote({ ...message, mediaId: "https://other.test/17" }), definitelyRejected);
  assert.equal(calls, 0);
  await assert.rejects(uploadWhatsAppVoiceNote(pcm), /did not acknowledge/);
  assert.equal(calls, 1);
  metaEnv.graphBaseUrl = "https://other.test";
  await assert.rejects(uploadWhatsAppVoiceNote(pcm), /configuration/);
  await assert.rejects(sendWhatsAppVoiceNote(message), definitelyRejected);
  assert.equal(calls, 1);
});
