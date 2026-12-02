import assert from "node:assert/strict";
import { test } from "node:test";
import OpenAI from "openai";
import { createTrialFetch } from "../src/budget/trial-fetch.js";
import { TrialBudgetError } from "../src/budget/trial-ledger.js";

const endpoint = "https://api.openai.com/v1/responses";
const payload = {
  model: "gpt-6.2-sol", input: [{ role: "user", content: "Bonjour" }],
  instructions: "Réponds en français", reasoning: { effort: "max" },
  include: ["reasoning.encrypted_content"], max_output_tokens: 120,
  tools: [{ type: "function", name: "catalog", strict: true, parameters: { type: "object" } }],
  parallel_tool_calls: false, store: false,
};
const metering = {
  input_tokens: 1000, output_tokens: 20, total_tokens: 1020,
  input_tokens_details: { cached_tokens: 500, cache_write_tokens: 400,
    cache_write_tokens_details: { ttl_30m_tokens: 300, ttl_12h_tokens: 100 } },
};
const reply = {
  id: "resp_fixture", object: "response", model: "gpt-6.2-sol", service_tier: "default",
  status: "completed", usage: metering, output: [],
};
const countReply = (n: number) => Response.json({ object: "response.input_tokens", input_tokens: n });
function runFixture(
  generation: () => Response = () => Response.json(reply),
  preflight: () => Response = () => countReply(1000),
  refuse = false,
  remaining = 4_000_000_000,
) {
  const events: string[] = [], amounts: number[] = [];
  const requests: { url: string; body: Record<string, unknown>; init: RequestInit }[] = [];
  const ledger = {
    status() { return { remainingNanoUsd: remaining }; },
    reserve(amount: number) {
      events.push("reserve"); amounts.push(amount);
      if (refuse) throw new TrialBudgetError("Plafond atteint.");
      return "reservation";
    },
    settle(id: string, cost: number) {
      events.push("settle"); amounts.push(cost); assert.equal(id, "reservation");
    },
    freeze() { events.push("freeze"); },
  };
  const transport = createTrialFetch(ledger, async (path, init = {}) => {
    const url = String(path);
    requests.push({ url, body: JSON.parse(String(init.body)), init });
    if (url === endpoint + "/input_tokens") { events.push("count"); return preflight(); }
    assert.equal(url, endpoint);
    events.push("inference");
    return generation();
  });
  const send = (body: object = payload, url = endpoint) => transport(url, {
    method: "POST", body: JSON.stringify(body), headers: {
      authorization: "Bearer offline-fixture", "openai-project": "alternate",
    },
  });
  return { transport, send, events, amounts, requests };
}

test("counts the full model input then reserves the worst input/cache and requested output before inference", async () => {
  const fixture = runFixture();
  assert.deepEqual(await (await fixture.send()).json(), reply);
  assert.deepEqual(fixture.events, ["count", "reserve", "inference", "settle"]);
  assert.deepEqual(fixture.amounts, [6_200_000, 1_700_000]);
  const [count, gen] = fixture.requests;
  for (const field of ["model", "instructions", "reasoning", "input", "tools", "parallel_tool_calls"])
    assert.deepEqual(count.body[field], gen.body[field]);
  for (const field of ["max_output_tokens", "store", "service_tier", "include", "stream"])
    assert.ok(!(field in count.body));
  assert.equal(gen.body.service_tier, "default");
  assert.equal(gen.body.store, false);
  assert.equal(gen.body.stream, false);
  for (const request of [count, gen]) {
    assert.equal(request.init.redirect, "error");
    assert.equal(new Headers(request.init.headers).has("openai-project"), false);
  }
});

test("transport fits the installed Responses SDK with stateless reasoning replay and function results", async () => {
  const fixture = runFixture();
  const sdk = new OpenAI({ apiKey: "offline-fixture", fetch: fixture.transport, maxRetries: 0 });
  const replay = [
    { type: "reasoning" as const, id: "rs_example", summary: [], encrypted_content: "opaque fixture" },
    { type: "function_call" as const, name: "catalog", arguments: "{}", call_id: "catalog-1" },
    { type: "function_call_output" as const, call_id: "catalog-1", output: "[]" },
  ];
  await sdk.responses.create({
    model: "gpt-6.2-sol", input: replay, max_output_tokens: 120,
    text: { format: { type: "json_schema", name: "answer", strict: true, schema: { type: "object" } } },
  });
  assert.deepEqual(fixture.requests[0].body.input, replay);
  assert.deepEqual(fixture.requests[0].body.text, fixture.requests[1].body.text);
});

test("refuses unpriced endpoints, tools, input modalities, mutable context and unsupported options before any network call", async () => {
  const fixture = runFixture();
  for (const fields of [
    { model: "gpt-next" }, { previous_response_id: "resp_shared" }, { stream: true },
    { service_tier: "priority" }, { tools: [{ type: "web_search" }] },
    { input: [{ role: "user", content: [{ type: "input_image", image_url: "https://example.com/a.png" }] }] },
    { max_output_tokens: null }, { max_output_tokens: 128_001 }, { background: true },
  ]) await assert.rejects(fixture.send({ ...payload, ...fields }), TrialBudgetError);
  await assert.rejects(fixture.send(payload, "https://api.openai.com/v1/files"), TrialBudgetError);
  await assert.rejects(fixture.send(payload, "https://example.org/v1/responses"), TrialBudgetError);
  assert.deepEqual(fixture.events, []);
});

test("failed count and refused reservation never reach inference", async () => {
  const empty = runFixture(undefined, undefined, false, 0);
  await assert.rejects(empty.send(), TrialBudgetError);
  assert.deepEqual(empty.events, []);
  const unavailable = runFixture(undefined, () => new Response(null, { status: 503 }));
  await assert.rejects(unavailable.send(), TrialBudgetError);
  assert.deepEqual(unavailable.events, ["count", "count"]);
  const oversized = runFixture(undefined, () => countReply(922_001));
  await assert.rejects(oversized.send(), TrialBudgetError);
  assert.deepEqual(oversized.events, ["count"]);
  const insufficient = runFixture(undefined, undefined, true);
  await assert.rejects(insufficient.send(), TrialBudgetError);
  assert.deepEqual(insufficient.events, ["count", "reserve"]);
});

test("only the free count retries a short transient refusal; generation and reservation still run once", async () => {
  let counted = false;
  const once = runFixture(undefined, () => {
    if (counted) return countReply(1000);
    counted = true;
    return new Response(null, { status: 429, headers: { "retry-after": "0" } });
  });
  assert.equal((await once.send()).status, 200);
  assert.deepEqual(once.events, ["count", "count", "reserve", "inference", "settle"]);
  for (const res of [
    new Response(null, { status: 401 }),
    new Response(null, { status: 429, headers: { "retry-after": "30" } }),
  ]) {
    const failed = runFixture(undefined, () => res);
    await assert.rejects(failed.send(), TrialBudgetError);
    assert.deepEqual(failed.events, ["count"]);
  }
});

test("the long-context rate applies to the entire reservation, and missing cache details use the maximum input price", async () => {
  const n = 272_001;
  const fixture = runFixture(() => Response.json({
    ...reply, usage: { input_tokens: n, output_tokens: 20, total_tokens: n + 20 },
  }), () => countReply(n));
  await fixture.send();
  assert.deepEqual(fixture.amounts, [n * 10_000 + 120 * 15_000, n * 10_000 + 20 * 15_000]);
});

test("interrupted responses, HTTP errors, and missing usage never refund the reservation", async () => {
  const failed = runFixture(() => { throw new Error("connection lost"); });
  await assert.rejects(failed.send());
  const missing = runFixture(() => Response.json({ ...reply, usage: null }));
  await assert.rejects(missing.send(), TrialBudgetError);
  const rateLimited = runFixture(() => new Response(null, { status: 429 }));
  assert.equal((await rateLimited.send()).status, 429);
  for (const fixture of [failed, missing, rateLimited])
    assert.deepEqual(fixture.events, ["count", "reserve", "inference"]);
});

test("unexpected model, service tier or token bound freezes the ledger", async () => {
  for (const changed of [
    { model: "unpriced" }, { service_tier: "priority" },
    { usage: { ...metering, input_tokens: 1001, total_tokens: 1021 } },
    { usage: { ...metering, output_tokens: 121, total_tokens: 1121 } },
  ]) {
    const fixture = runFixture(() => Response.json({ ...reply, ...changed }));
    await assert.rejects(fixture.send(), TrialBudgetError);
    assert.deepEqual(fixture.events, ["count", "reserve", "inference", "freeze"]);
  }
});
