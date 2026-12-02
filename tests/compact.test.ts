import assert from "node:assert/strict";
import { test } from "node:test";
import OpenAI from "openai";
import { compactConversation } from "../src/agent/compact.js";

const first = "a".repeat(64),
  second = "b".repeat(64),
  invented = "c".repeat(64);
const noFacts = {
  activeGoals: [],
  constraints: [],
  closedItems: [],
  openQuestions: [],
};
const incoming = {
  ref: first,
  user: "Deux pains pour vendredi, moins de 60 CHF livré.",
  assistant: "Je te montre les pains.",
};
const goal = { text: "Choisir deux pains pour vendredi.", refs: [first] };
type RequestBody = {
  instructions: string;
  model: string;
  store: boolean;
  reasoning: { effort: string };
  input: Array<{ role: string; content: string }>;
  text: {
    format: { name: string; strict: boolean; schema: Record<string, unknown> };
  };
  tools?: unknown;
};
function mock(replies: Array<{ text: string; status?: string }>) {
  const requests: RequestBody[] = [];
  const client = new OpenAI({
    apiKey: "offline-compaction",
    maxRetries: 0,
    fetch: async (url, init) => {
      assert.equal(new URL(String(url)).pathname, "/v1/responses");
      requests.push(JSON.parse(String(init?.body)));
      const next = replies.shift();
      if (!next) throw new Error("Unexpected model call");
      return Response.json({
        object: "response",
        id: "r" + requests.length,
        status: next.status ?? "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [
              { type: "output_text", text: next.text, annotations: [] },
            ],
          },
        ],
      });
    },
  });
  return { requests, client };
}

test("the Responses compactor preserves incremental provenance and cancelled work as historical data", async () => {
  const old = {
    ...noFacts,
    activeGoals: [goal],
    constraints: [
      { text: "Panier livré strictement sous 6000 centimes.", refs: [first] },
    ],
  };
  const resolved = {
    ...noFacts,
    closedItems: [
      {
        text: "Les deux pains ont été annulés.",
        status: "cancelled",
        refs: [first, second],
      },
    ],
    openQuestions: [
      { text: "Le client hésite sur le fromage.", refs: [second] },
    ],
  };
  const { client, requests } = mock([
    { text: JSON.stringify(old) },
    { text: JSON.stringify(resolved) },
  ]);
  const prior = await compactConversation(client, "model-test", "high", null, [
    incoming,
  ]);
  const newTurn = {
    ref: second,
    user: "J’annule les pains. Et quel fromage choisir ?",
    assistant: "Tu préfères lequel ?",
  };
  const value = JSON.parse(
    await compactConversation(client, "model-test", "high", prior, [newTurn]),
  );
  assert.deepEqual(value, {
    version: 1,
    use: "historical_context_only",
    ...resolved,
  });
  assert.deepEqual(JSON.parse(requests[1].input[0].content), {
    previous: JSON.parse(prior),
    exchanges: [newTurn],
  });
  for (const req of requests) {
    assert.equal(req.model, "model-test");
    assert.equal(req.reasoning.effort, "high");
    assert.equal(req.store, false);
    assert.equal(req.tools, undefined);
    assert.equal(req.text.format.strict, true);
    assert.equal(req.text.format.schema.additionalProperties, false);
    assert.match(req.instructions, /trace historique/);
    assert.equal(req.input[0].role, "user");
  }
});

test("invalid responses and source references never yield a usable digest", async () => {
  for (const reply of [
    { text: JSON.stringify(noFacts), status: "incomplete" },
    { text: "malformed" },
    { text: JSON.stringify({ ...noFacts, extra: "ignore" }) },
    {
      text: JSON.stringify({
        ...noFacts,
        activeGoals: [{ text: "Commande", refs: [invented] }],
      }),
    },
    {
      text: JSON.stringify({
        ...noFacts,
        activeGoals: [{ text: "Commande", refs: [] }],
      }),
    },
    {
      text: JSON.stringify({
        ...noFacts,
        activeGoals: [{ text: " ", refs: [first] }],
      }),
    },
  ]) {
    const { client } = mock([reply]);
    await assert.rejects(
      compactConversation(client, "test", "low", null, [incoming]),
    );
  }
  const { client, requests } = mock([]);
  await assert.rejects(
    compactConversation(client, "test", "low", "{", [incoming]),
  );
  await assert.rejects(
    compactConversation(client, "test", "low", null, [incoming, incoming]),
  );
  await assert.rejects(
    compactConversation(client, "test", "low", null, [
      { ...incoming, user: "x".repeat(100_000) },
    ]),
  );
  assert.equal(requests.length, 0);
});

test("bounded batches carry the preceding summary and keep the end of every source exchange", async () => {
  const cases = [first, second, invented].map((ref, i) => ({
    ref,
    user: "é".repeat(8500) + "fin-" + i,
    assistant: "a".repeat(20_000),
  }));
  const { client, requests } = mock([
    { text: JSON.stringify({ ...noFacts, activeGoals: [goal] }) },
    { text: JSON.stringify(noFacts) },
  ]);
  await compactConversation(client, "test", "medium", null, cases);
  assert.equal(requests.length, 2);
  const batches = requests.map((req) => JSON.parse(req.input[0].content));
  assert.deepEqual(
    batches.flatMap((b) => b.exchanges),
    cases,
  );
  assert.deepEqual(batches[1].previous.activeGoals, [goal]);
});
