import assert from "node:assert/strict";
import { test } from "node:test";

const { readChatReply } = await import(new URL("../public/chat-stream.js", import.meta.url).href);
const requestId = "web-cart";
const encoder = new TextEncoder();
const headers = { "Content-Type": "application/x-ndjson; charset=utf-8" };

test("browser displays the complete UTF-8 snapshot before the final frame has arrived", async () => {
  const snapshot = { type: "snapshot", requestId, message: "Panier · étape 1\n• Crème fraîche" };
  const final = { type: "final", requestId, message: "Panier · étape 2\n• Deux crèmes", refreshBasket: true };
  const bytes = encoder.encode(JSON.stringify(snapshot) + "\n" + JSON.stringify(final) + "\n");
  const accent = bytes.indexOf(0xc3); // First byte of « é ».
  assert.ok(accent > 0);
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
  const observed: string[] = [];
  let signalSnapshot!: () => void;
  const displayed = new Promise<void>(resolve => { signalSnapshot = resolve; });
  const reply = readChatReply(new Response(stream, { headers }), requestId, (message: string) => {
    observed.push(message);
    signalSnapshot();
  });
  const endOfSnapshot = bytes.indexOf(0x0a);
  controller.enqueue(bytes.slice(0, accent + 1));
  controller.enqueue(bytes.slice(accent + 1, endOfSnapshot + 4)); // Also starts the next JSON frame.
  await displayed;
  assert.deepEqual(observed, [snapshot.message]);
  controller.enqueue(bytes.slice(endOfSnapshot + 4));
  controller.close();
  assert.deepEqual(await reply, final);
  assert.deepEqual(observed, [snapshot.message]);
  assert.equal(stream.locked, false);
});

test("browser keeps a delivered snapshot and rejects a stream interrupted before the final frame", async () => {
  const snapshot = { type: "snapshot", requestId, message: "Panier vide" };
  const response = new Response(JSON.stringify(snapshot) + '\n{"type":"final"', { headers });
  const observed: string[] = [];
  await assert.rejects(readChatReply(response, requestId, (message: string) => observed.push(message)), /Incomplete chat response/);
  assert.deepEqual(observed, [snapshot.message]);
  assert.equal(response.body!.locked, false);
});

test("the browser's original JSON response completes without an intermediate display", async () => {
  const final = { ok: true, requestId, message: "Voici ton panier.", refreshBasket: false };
  const response = Response.json(final);
  assert.deepEqual(await readChatReply(response, requestId, () => assert.fail("unexpected intermediate display")), final);
});
