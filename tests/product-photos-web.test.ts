import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createApp } from "../src/app.js";
import { ownerKey, publicRef, TurnStore } from "../src/agent/state.js";
import { conversationOwner } from "../src/channels/owner.js";
import { request } from "./http-fixture.js";
import { trialLedger } from "./budget-fixture.js";

test("web product photos survive replay, restarts and pagination within the account, outside model recall", async t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "zelo-photo-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const userId = "alice";
  const owner = ownerKey("web", conversationOwner("web", userId));
  const photo = { productId: "prune", name: "Prune", caption: "2. Prune",
    imageUrl: "/ai/product-photos/prune/" + "f".repeat(64) };
  const prompt = "Que proposes-tu ?", message = "1. Pomme\n2. Prune";
  let store = new TurnStore(dir);
  store.begin(owner, "legacy", "Salut");
  store.complete(owner, "legacy", { message: "Bonjour !" });
  store.close();
  const previous = new DatabaseSync(path.join(dir, "agent.sqlite"));
  previous.exec("ALTER TABLE turns DROP COLUMN product_photos");
  previous.close();

  store = new TurnStore(dir);
  store.begin(owner, "with-photos", prompt);
  store.complete(owner, "with-photos", { message, productPhotos: [photo] });
  const exchange = publicRef(owner, "with-photos");
  assert.ok(!JSON.stringify(store.readExchange(owner, exchange)).includes(photo.imageUrl));
  assert.ok(!JSON.stringify(store.memory(owner)).includes(photo.imageUrl));
  assert.ok(!JSON.stringify(store.recall(owner, { query: null, beforeId: null, limit: 6 })).includes(photo.imageUrl));
  for (let i = 0; i < 6; i++) {
    store.begin(owner, "later-" + i, "Merci");
    store.complete(owner, "later-" + i, { message: "Avec plaisir." });
  }
  store.close();

  const server = createApp({ ENHANCED_DATA_DIR: dir, OPENAI_API_KEY: "fixture" }, {
    login: async username => ({ userId: username, token: "fixture" }),
    trialLedger: trialLedger(t),
    openaiFetch: async () => assert.fail("Replaying a turn should use its archived reply and images"),
    swissdataFetch: async () => assert.fail("No catalog lookup is needed to restore presentation"),
  });
  t.after(() => server.close());
  async function login(username: string) {
    const signedIn = await request(server.app, "/ai/login", { username, password: "fixture" });
    assert.equal(signedIn.status, 200);
    return { cookie: String(signedIn.headers["set-cookie"]).split(";")[0]! };
  }
  const alice = await login(userId);
  const replay = await request(server.app, "/ai/chat", { text: prompt, requestId: "with-photos" }, alice);
  assert.equal(replay.status, 200);
  assert.deepEqual(JSON.parse(replay.body).productPhotos, [photo]);
  const latest = JSON.parse((await request(server.app, "/ai/conversation", undefined, alice)).body);
  assert.ok(latest.nextBeforeId);
  const older = JSON.parse((await request(server.app, "/ai/conversation?before=" + latest.nextBeforeId, undefined, alice)).body);
  assert.deepEqual(older.messages, [
    { role: "user", content: "Salut" }, { role: "assistant", content: "Bonjour !" },
    { role: "user", content: prompt }, { role: "assistant", content: message, productPhotos: [photo] },
  ]);
  const bob = await login("bob");
  assert.deepEqual(JSON.parse((await request(server.app, "/ai/conversation", undefined, bob)).body).messages, []);
});
