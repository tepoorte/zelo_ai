import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { APIError } from "openai";
import { ShoppingAgent } from "../src/agent/engine.js";
import type { Reasoner } from "../src/agent/provider.js";
import { TurnStore } from "../src/agent/state.js";
import { answer, call, fixtureShop, scripted, search } from "./agent-fixture.js";

test("a planner failure persists its request, redacted cause and reply, and a new retry sees the request", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "zelo-turn-failure-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new TurnStore(dir);
  t.after(() => store.close());
  const shop = fixtureShop();
  const request = "Vide tout le panier puis ajoute quatre articles de ton choix.";
  const privateDetail = "private-diagnostic-detail";
  const log = t.mock.method(console, "warn", () => {});
  const failure = APIError.generate(429, { error: { message: privateDetail } }, undefined,
    new Headers({ "x-request-id": "req_abcdef0123456789" }));
  let rounds = 0;
  const agent = new ShoppingAgent({
    authorize: async () => assert.fail("no writes were requested"),
    next: async (input) => {
      rounds++;
      if (rounds === 1) return search();
      if (rounds === 2) throw failure;
      assert.ok(input.some(m => "role" in m && m.role === "user" && m.content === request));
      return answer("Je reprends ta demande.");
    },
  }, store);
  const first = await agent.run("owner", "first", request, shop.gateway);
  assert.match(first.message, /aucune modification/i);
  assert.ok(!first.message.includes(privateDetail));
  assert.deepEqual(await agent.run("owner", "first", request, shop.gateway), first);
  assert.equal(rounds, 2);
  assert.deepEqual(shop.writes, []);
  const db = new DatabaseSync(join(dir, "agent.sqlite"), { readOnly: true });
  try {
    const row = db.prepare("SELECT failure FROM turns WHERE owner=? AND id=?").get("owner", "first");
    assert.deepEqual(JSON.parse(String(row?.failure)), { stage: "planning", round: 2, kind: "provider_http",
      tool: "search_catalog", status: 429, requestId: "req_abcdef0123456789" });
  } finally {
    db.close();
  }
  const logs = JSON.stringify(log.mock.calls.map(c => c.arguments));
  for (const sensitive of [privateDetail, request]) assert.ok(!logs.includes(sensitive));
  await agent.run("owner", "second", "Réessaie.", shop.gateway);
  assert.equal(rounds, 3);
});

test("a model failure after a confirmed clear keeps its receipt and never replays the commerce write", async (t) => {
  t.mock.method(console, "warn", () => {});
  const store = new TurnStore(":memory:");
  t.after(() => store.close());
  const shop = fixtureShop();
  await shop.gateway.addItem("pain-1", 1, []);
  const agent = new ShoppingAgent(scripted([call("clear_cart", {})]), store);
  const send = () => agent.run("owner", "reset", "Vide le panier et ajoute quatre articles de ton choix.", shop.gateway);
  const response = await send();
  assert.match(response.message, /panier est vide/);
  assert.match(response.message, /suite de ta demande/);
  assert.doesNotMatch(response.message, /aucune modification/);
  assert.equal(response.refreshBasket, true);
  assert.deepEqual(await send(), response);
  assert.equal(shop.writes.filter(w => w === "clear").length, 1);
});

test("auto deepens after three read rounds and resets to fast reasoning on the next turn", async (t) => {
  const store = new TurnStore(":memory:");
  t.after(() => store.close());
  const shop = fixtureShop();
  const levels: boolean[] = [];
  const reasons: Reasoner = {
    adaptive: true,
    authorize: async () => assert.fail("read only"),
    next: async (_, __, detailed = false) => {
      levels.push(detailed);
      return levels.length <= 3 ? search() : answer("Voici.");
    },
  };
  const agent = new ShoppingAgent(reasons, store);
  await agent.run("owner", "complex", "Trouve plusieurs possibilités.", shop.gateway);
  await agent.run("owner", "simple", "Salut !", shop.gateway);
  assert.deepEqual(levels, [false, false, false, true, false]);
});

const replacement = (productIds: string[]) => call("replace_cart_selection", {
  lines: productIds.map(productId => ({ ref: { productId, shownPosition: null }, quantity: 1, optionIds: [] })),
  constraints: { atomic: false, deliveredCeilingCents: null, goodsCeilingCents: null },
  excludeCurrentProducts: true,
});

test("a denied isolated clear gets one independently authorized replacement without asking the customer to repeat", async (t) => {
  const shop = fixtureShop();
  const choices = ["pomme", "poire", "carotte", "poireau"];
  for (const name of choices) shop.products.push({ ...shop.products[0]!, productId: name, name });
  await shop.gateway.addItem("pain-2", 1, []);
  const actions: string[] = [];
  const steps = [call("clear_cart", {}), search(), replacement(choices), answer("Voici ton nouveau panier.")];
  const reasoner: Reasoner = {
    next: async (input, tools, detailed) => {
      if (actions.length === 1) {
        assert.equal(detailed, true);
        assert.ok(JSON.stringify(input).includes("replacement_plan_required"));
        assert.ok(tools.some(t => t.name === "replace_cart_selection"));
        for (const forbidden of ["clear_cart", "add_cart_item", "add_cart_selection", "place_invoice_order"])
          assert.ok(!tools.some(t => t.name === forbidden));
      }
      return steps.shift()!;
    },
    authorize: async ({ action, evidence }) => {
      actions.push(action);
      if (action === "clear_cart")
        return { authorized: false, retryWith: "replace_cart_selection", clarification: "Il reste à choisir les quatre produits." };
      assert.equal(action, "replace_cart_selection");
      assert.ok(JSON.stringify(evidence).includes("replacement_plan_required"));
      return { authorized: true, clarification: "" };
    },
  };
  const store = new TurnStore(":memory:");
  t.after(() => store.close());
  const agent = new ShoppingAgent(reasoner, store);
  const result = await agent.run("owner", "one", "Remplace tout par quatre autres articles de ton choix.", shop.gateway);
  assert.match(result.message, /nouveau panier/);
  assert.deepEqual(actions, ["clear_cart", "replace_cart_selection"]);
  assert.deepEqual(shop.writes, ["add:pain-2:1:", "clear", ...choices.map(id => "add:" + id + ":1:")]);
});

test("a genuine refusal stops immediately; a changed proposal gets at most one new authorization", async (t) => {
  for (const caseName of ["clarification", "same", "twice"] as const) {
    const store = new TurnStore(":memory:");
    t.after(() => store.close());
    const shop = fixtureShop();
    const model = scripted([search(), replacement(["pain-1"]), replacement([caseName === "same" ? "pain-1" : "pain-2"])]);
    let checks = 0;
    model.authorize = async () => {
      checks++;
      return { authorized: false, retryWith: caseName === "clarification" ? null : "replace_cart_selection", clarification: "Précise ta sélection." };
    };
    const result = await new ShoppingAgent(model, store).run("owner", caseName, "Remplace mon panier.", shop.gateway);
    assert.equal(result.message, "Précise ta sélection.");
    assert.equal(checks, caseName === "twice" ? 2 : 1);
    assert.deepEqual(shop.writes, []);
  }
});
