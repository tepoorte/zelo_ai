import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import OpenAI from "openai";
import { ShoppingAgent } from "../src/agent/engine.js";
import { OpenAIReasoner } from "../src/agent/provider.js";
import { TurnStore, TurnError, uncertainReply } from "../src/agent/state.js";
import { CommerceError } from "../src/commerce/types.js";
import { tools } from "../src/agent/tools.js";
import {
  fixtureShop,
  call,
  answer,
  search,
  add,
  scripted,
} from "./agent-fixture.js";

test("a displayed ordinal survives restart, is isolated by owner, and a repeated web message changes the basket once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "zelo-agent-"));
  let store = new TurnStore(dir);
  try {
    const f = fixtureShop();
    let agent = new ShoppingAgent(
      scripted([
        search(),
        call("show_products", {
          productIds: ["pain-2", "pain-1"],
          intro: "Voici les deux pains.",
          continueWithTools: false,
        }),
      ]),
      store,
    );
    const first = await agent.run(
      "alice",
      "one",
      "Montre-moi deux pains.",
      f.gateway,
    );
    assert.match(first.message, /1\. Pain de campagne/);
    store.close();
    store = new TurnStore(dir);
    assert.equal(store.memory("bob").shown.length, 0);
    assert.equal(store.memory("alice").shown[1].productId, "pain-1");
    agent = new ShoppingAgent(
      scripted([
        add(null, 2),
        answer("Deux pains de seigle tranchés ont été ajoutés."),
      ]),
      store,
    );
    const request = () =>
      agent.run(
        "alice",
        "two",
        "Ajoute deux du deuxième, tranchés.",
        f.gateway,
      );
    const [r1, r2] = await Promise.all([request(), request()]);
    assert.deepEqual(r1, r2);
    assert.deepEqual(f.writes, ["add:pain-1:2:tranche"]);
    await assert.rejects(
      agent.run("alice", "two", "Vide mon panier.", f.gateway),
      (e) => e instanceof TurnError && e.status === 409,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an independent refusal on a price-only request prevents writes even if the planner emits an add", async () => {
  const f = fixtureShop(),
    store = new TurnStore(":memory:");
  try {
    const model = scripted([search(), add("pain-1")], {
      authorized: false,
      clarification: "Tu demandais seulement le prix. Ton panier est inchangé.",
    });
    const r = await new ShoppingAgent(model, store).run(
      "a",
      "price",
      "Combien coûteraient deux pains ? Ne les ajoute pas.",
      f.gateway,
    );
    assert.match(r.message, /seulement le prix/);
    assert.deepEqual(f.writes, []);
  } finally {
    store.close();
  }
});

test("uncertain writes stop the chain and redelivery cannot send the write again", async () => {
  const f = fixtureShop(),
    store = new TurnStore(":memory:");
  let attempts = 0;
  f.gateway.addItem = async () => {
    attempts++;
    throw new CommerceError("effect_unknown", "unconfirmed");
  };
  try {
    const agent = new ShoppingAgent(
      scripted([search(), add("pain-1"), call("clear_cart", {})]),
      store,
    );
    const first = await agent.run("a", "msg", "Ajoute deux pains.", f.gateway);
    const second = await agent.run("a", "msg", "Ajoute deux pains.", f.gateway);
    assert.deepEqual(first, second);
    assert.match(first.message, /panier/i);
    assert.equal(attempts, 1);
    assert.deepEqual(f.writes, []);
  } finally {
    store.close();
  }
});

test("unfinished write journal after a crash is reconciled on restart, while unsent reads may run again", () => {
  const dir = mkdtempSync(join(tmpdir(), "zelo-crash-"));
  let store = new TurnStore(dir);
  try {
    store.begin("a", "lost", "commande");
    store.beforeWrite("a", "lost");
    store.begin("a", "read", "prix");
    store.close();
    store = new TurnStore(dir);
    assert.deepEqual(store.begin("a", "lost", "commande"), uncertainReply);
    assert.equal(store.begin("a", "read", "prix"), undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the actual OpenAI SDK calls Responses with strict tools, transports encrypted reasoning and authorizes writes via structured output without a network", async () => {
  const bodies: Record<string, any>[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    assert.match(String(input), /\/v1\/responses$/);
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    const action = body.text?.format?.name === "write_authorization";
    const message = action
      ? '{"authorized":true,"clarification":""}'
      : "Voici le prix.";
    return Response.json({
      id: "resp_test",
      object: "response",
      status: "completed",
      output:
        bodies.length === 1
          ? [
              {
                type: "reasoning",
                id: "rs_test",
                summary: [],
                encrypted_content: "test-cipher",
              },
              {
                type: "function_call",
                id: "fc_test",
                call_id: "call1",
                name: "read_cart",
                arguments: "{}",
              },
            ]
          : [
              {
                type: "message",
                id: "msg_test",
                role: "assistant",
                status: "completed",
                content: [
                  { type: "output_text", text: message, annotations: [] },
                ],
              },
            ],
    });
  };
  const provider = new OpenAIReasoner(
    new OpenAI({ apiKey: "offline-fixture", fetch: fetcher, maxRetries: 0 }),
    "gpt-6.2-sol",
    "max",
  );
  const first = await provider.next(
    [{ role: "user", content: "Quel est mon panier ?" }],
    tools.map((t) => t.spec),
  );
  assert.equal(first.calls[0].name, "read_cart");
  const second = await provider.next(
    [
      ...first.replay,
      {
        type: "function_call_output",
        call_id: "call1",
        output: '{"lines":[]}',
      },
    ],
    [],
  );
  assert.equal(second.text, "Voici le prix.");
  assert.equal(bodies[1].input[0].encrypted_content, "test-cipher");
  const result = await provider.authorize({
    text: "Ajoute-le.",
    action: "add_cart_item",
    effect: { quantity: 1 },
    memory: {
      dialogue: [],
      shown: [],
      proposals: [],
      digest: null,
      hasUncompactedHistory: false,
    },
    evidence: [],
  });
  assert.equal(result.authorized, true);
  assert.equal(bodies[0].parallel_tool_calls, false);
  assert.equal(bodies[0].reasoning.effort, "max");
  for (const b of bodies) assert.equal(b.store, false);
  for (const spec of bodies[0].tools) {
    assert.equal(spec.strict, true);
    assert.equal(spec.parameters.additionalProperties, false);
    assert.deepEqual(
      spec.parameters.required ?? [],
      Object.keys(spec.parameters.properties),
    );
  }
});

test("a failed price condition cannot be dropped on a second call", async () => {
  const f = fixtureShop(),
    store = new TurnStore(":memory:");
  const conditional = call("add_cart_item", {
    ref: { productId: "pain-1", shownPosition: null },
    quantity: 1,
    optionIds: [],
    unitMinCents: null,
    unitMaxCents: null,
    deliveredTotalBelowCents: 6000,
  });
  try {
    const agent = new ShoppingAgent(
      scripted([
        search(),
        conditional,
        answer("Le montant livré reste à vérifier."),
      ]),
      store,
    );
    await agent.run("a", "budget", "Seulement sous 60 CHF livré", f.gateway);
    assert.deepEqual(f.writes, []);
  } finally {
    store.close();
  }
});

test("after changing topics the planner can reopen the exact original proposal, get a fresh quote and act on today's instruction", async () => {
  const store = new TurnStore(":memory:"),
    f = fixtureShop();
  try {
    store.begin(
      "alice",
      "proposal",
      "Quels pains avais-tu pour notre pique-nique ?",
    );
    store.complete(
      "alice",
      "proposal",
      { message: "Voici les pains pour le pique-nique." },
      f.products,
    );
    for (let i = 0; i < 25; i++) {
      store.begin("alice", "other-" + i, "Parlons d’autre chose " + i);
      store.complete("alice", "other-" + i, { message: "Bien sûr." });
    }
    const ref = store.recall("alice", {
      query: "pique-nique",
      beforeId: null,
      limit: 1,
    }).turns[0].id;
    let summarized = false;
    const model = scripted([
      call("recall_conversation", {
        query: "pique-nique",
        beforeId: null,
        limit: 3,
      }),
      call("read_exchange", { ref }),
      search(),
      call("quote_item", {
        ref: { productId: "pain-2", shownPosition: null },
        quantity: 2,
        optionIds: ["tranche"],
      }),
      add("pain-2"),
      answer("Les deux pains de campagne tranchés sont dans ton panier."),
    ]);
    const agent = new ShoppingAgent(
      {
        ...model,
        async compact(_previous, exchanges) {
          summarized = true;
          assert.ok(exchanges.length);
          return JSON.stringify({ topic: "pique-nique", source: ref });
        },
      },
      store,
    );
    await agent.run(
      "alice",
      "resume",
      "Revenons au pique-nique. Ajoute deux du deuxième pain, tranchés.",
      f.gateway,
    );
    assert.equal(summarized, true);
    assert.deepEqual(f.writes, ["add:pain-2:2:tranche"]);
    assert.ok(store.readExchange("alice", ref));
    assert.equal(store.readExchange("bob", ref), null);
  } finally {
    store.close();
  }
});

test("the same turn can show choices, resolve the displayed order and continue with an authorized action", async () => {
  const store = new TurnStore(":memory:"),
    f = fixtureShop();
  try {
    const model = scripted([
      search(),
      call("show_products", {
        productIds: ["pain-2", "pain-1"],
        intro: "Les voici.",
        continueWithTools: true,
      }),
      add(null, 1),
      answer("C’est ajouté."),
    ]);
    const reply = await new ShoppingAgent(model, store).run(
      "a",
      "one",
      "Montre les deux pains et ajoute deux du premier, tranchés.",
      f.gateway,
    );
    assert.match(reply.message, /1\. Pain de campagne/);
    assert.match(reply.message, /C’est ajouté/);
    assert.deepEqual(f.writes, ["add:pain-2:2:tranche"]);
    assert.equal(store.memory("a").shown[0].productId, "pain-2");
  } finally {
    store.close();
  }
});

test("a temporary compaction outage leaves exact history available and permits the current conversation", async () => {
  const store = new TurnStore(":memory:"),
    f = fixtureShop();
  try {
    for (let i = 1; i <= 20; i++) {
      store.begin("a", String(i), "Tour " + i);
      store.complete("a", String(i), { message: "Message " + i });
    }
    const watermark = store.pendingCompaction("a")!.through;
    const model = scripted([answer("Bonjour !")]);
    model.compact = async () => {
      throw new Error("fixture outage");
    };
    await new ShoppingAgent(model, store).run(
      "a",
      "current",
      "Bonjour",
      f.gateway,
    );
    assert.equal(store.memory("a").digest, null);
    assert.equal(store.pendingCompaction("a")?.through, watermark);
    assert.ok(
      store.recall("a", { query: "Message", beforeId: null, limit: 1 }).turns
        .length,
    );
  } finally {
    store.close();
  }
});

test("a disappeared product can be replaced in the conversation with a live suggestion, never by an unapproved cart modification", async () => {
  const f = fixtureShop(),
    store = new TurnStore(":memory:");
  let attempted = 0,
    searches = 0;
  f.gateway.addItem = async () => {
    attempted++;
    throw new CommerceError("product_unavailable", "Produit indisponible.");
  };
  f.gateway.searchCatalog = async () =>
    ++searches === 1 ? f.products : [f.products[1]];
  const display = call("show_products", {
    intro:
      "Ce pain n’est plus proposé. Voici une autre référence du catalogue.",
    productIds: ["pain-2"],
    continueWithTools: false,
  });
  try {
    const model = scripted([search(), add("pain-1"), display]);
    const reply = await new ShoppingAgent(model, store).run(
      "a",
      "unavailable",
      "Ajoute deux pains de seigle tranchés.",
      f.gateway,
    );
    assert.ok(searches >= 2);
    assert.equal(attempted, 1);
    assert.deepEqual(f.writes, []);
    assert.match(reply.message, /Pain de campagne/);
    assert.equal(store.memory("a").shown[0].productId, "pain-2");
  } finally {
    store.close();
  }
});

test("a pre-write option rejection can be repaired once on the same product after rechecking the store and authorization", async () => {
  const f = fixtureShop(),
    store = new TurnStore(":memory:");
  let tries = 0;
  const realAdd = f.gateway.addItem;
  f.gateway.addItem = async (...args) => {
    if (++tries === 1)
      throw new CommerceError(
        "invalid_options",
        "Ancienne référence de variante.",
      );
    return realAdd(...args);
  };
  try {
    let checks = 0;
    const model = scripted([
      search(),
      add("pain-1"),
      search(),
      add("pain-1"),
      answer("Deux pains tranchés ajoutés."),
    ]);
    model.authorize = async () => {
      checks++;
      return { authorized: true, clarification: "" };
    };
    await new ShoppingAgent(model, store).run(
      "a",
      "repair",
      "Ajoute deux pains tranchés.",
      f.gateway,
    );
    assert.equal(checks, 2);
    assert.deepEqual(f.writes, ["add:pain-1:2:tranche"]);
  } finally {
    store.close();
  }
});
