import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

// Load the actual browser controller. The fake recorder emits the same ordered
// dataavailable/stop events without requesting a device or touching the network.
const { setupDictation } = await import(new URL("../public/dictation.js", import.meta.url).href);

class Control extends EventTarget {
  value = "";
  textContent = "";
  hidden = false;
  disabled = false;
  maxLength = 5000;
  selectionStart = 0;
  selectionEnd = 0;
  attributes = new Map<string, string>();
  setAttribute(key: string, value: string) { this.attributes.set(key, value); }
  focus() {}
  click() { if (!this.disabled) this.dispatchEvent(new Event("click")); }
  setRangeText(replacement: string, start: number, end: number) {
    this.value = this.value.slice(0, start) + replacement + this.value.slice(end);
    this.selectionStart = this.selectionEnd = start + replacement.length;
  }
}

function fixture(t: TestContext, mime = "audio/webm;codecs=opus") {
  const field = new Control();
  const mic = new Control();
  const status = new Control();
  const cancel = new Control();
  const overflow = new Control();
  const elements: Record<string, Control> = {
    question: field, dictate: mic, "dictation-status": status, "dictation-cancel": cancel, "dictation-overflow": overflow,
  };
  const doc = Object.assign(new EventTarget(), { getElementById: (id: string) => elements[id] });
  let requested = 0, released = 0, signIns = 0;
  const stream = { getTracks: () => [{ stop() { released++; } }] };
  const device = { async getUserMedia() { requested++; return stream; } };
  const settings = { principal: "alice", version: 0, voiceConfigured: true, busy: false, ready: true };
  const recordings: Recorder[] = [];
  class Recorder {
    mimeType: string;
    state = "inactive";
    ondataavailable?: (data: { data: Blob }) => void;
    onstop?: () => void;
    constructor(_stream: unknown, options: { mimeType: string }) { this.mimeType = options.mimeType; recordings.push(this); }
    static isTypeSupported(type: string) { return type === mime; }
    start() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      queueMicrotask(() => {
        this.ondataavailable?.({ data: new Blob(["audio-fixture"], { type: this.mimeType }) });
        this.onstop?.();
      });
    }
  }
  const win = Object.assign(new EventTarget(), { isSecureContext: true, MediaRecorder: Recorder });
  function inject(name: string, value: unknown) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  inject("document", doc);
  inject("navigator", { mediaDevices: device });
  inject("window", win);
  inject("MediaRecorder", Recorder);
  const uploads: Array<{ blob: Blob; owner: string; signal: AbortSignal; resolve: (reply: { text: string }) => void }> = [];
  const dictation = setupDictation({
    state: () => settings,
    openAccount: () => { signIns++; },
    changed: () => dictation.refresh(),
    transcribe: (blob: Blob, owner: string, signal: AbortSignal) => new Promise(resolve => uploads.push({ blob, owner, signal, resolve })),
  });
  t.after(() => dictation.reset());
  return { field, mic, status, cancel, overflow, device, stream, win, settings, recordings, uploads, dictation,
    counters: () => ({ requested, released, signIns }) };
}

for (const mime of ["audio/webm;codecs=opus", "audio/mp4", "audio/ogg;codecs=opus"]) {
  test("dictation inserts only the transcript at the saved selection: " + mime, async t => {
    const f = fixture(t, mime);
    f.field.value = "Achète 4 tomates";
    f.field.selectionStart = 7; f.field.selectionEnd = 8;
    f.mic.click(); await setImmediate();
    assert.equal(f.mic.attributes.get("aria-pressed"), "true");
    assert.equal(f.uploads.length, 0);
    f.mic.click(); await setImmediate();
    assert.equal(f.uploads.length, 1);
    assert.equal(f.uploads[0].owner, "alice");
    assert.equal(f.uploads[0].blob.type, mime);
    assert.equal(f.counters().released, 1);
    assert.equal(f.field.value, "Achète 4 tomates");
    f.uploads[0].resolve({ text: "trois" }); await setImmediate();
    assert.equal(f.field.value, "Achète trois tomates");
    assert.equal(f.dictation.active, false);
    assert.equal(f.counters().released, 1);
  });
}

test("cancel while permission is pending releases the late microphone and never uploads", async t => {
  const f = fixture(t);
  let grant!: (stream: typeof f.stream) => void;
  const permission = new Promise<typeof f.stream>(resolve => { grant = resolve; });
  f.device.getUserMedia = () => permission;
  f.mic.click();
  assert.equal(f.dictation.active, true);
  f.cancel.click();
  grant(f.stream); await setImmediate();
  assert.equal(f.counters().released, 1);
  assert.equal(f.recordings.length, 0);
  assert.equal(f.uploads.length, 0);
});

test("navigation aborts transcription and late replies cannot replace another draft", async t => {
  const f = fixture(t);
  f.mic.click(); await setImmediate(); f.mic.click(); await setImmediate();
  f.win.dispatchEvent(new Event("pagehide"));
  assert.equal(f.uploads[0].signal.aborted, true);
  f.settings.principal = "bob"; f.field.value = "Brouillon de Bob";
  f.uploads[0].resolve({ text: "Texte privé" }); await setImmediate();
  assert.equal(f.field.value, "Brouillon de Bob");
  assert.equal(f.overflow.value, "");
});

test("login and permission refusal preserve the draft and never start a transcription", async t => {
  const f = fixture(t);
  f.field.value = "Mon brouillon";
  f.settings.principal = "";
  f.mic.click(); await setImmediate();
  assert.deepEqual(f.counters(), { requested: 0, released: 0, signIns: 1 });
  f.settings.principal = "alice";
  f.device.getUserMedia = async () => { throw new DOMException("denied", "NotAllowedError"); };
  f.mic.click(); await setImmediate();
  assert.match(f.status.textContent, /Autorise l’accès au micro/);
  assert.equal(f.field.value, "Mon brouillon");
  assert.equal(f.dictation.active, false);
  assert.equal(f.uploads.length, 0);
});

test("dictation that exceeds the message limit preserves both the original draft and the transcript", async t => {
  const f = fixture(t);
  f.field.maxLength = 8; f.field.value = "Bon";
  f.field.selectionStart = f.field.selectionEnd = 3;
  f.mic.click(); await setImmediate(); f.mic.click(); await setImmediate();
  f.uploads[0].resolve({ text: "appétit !" }); await setImmediate();
  assert.equal(f.field.value, "Bon");
  assert.equal(f.overflow.hidden, false);
  assert.equal(f.overflow.value, "appétit !");
});
