import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { initializeTrialLedger, TrialLedger } from "../src/budget/trial-ledger.js";

export function trialLedger(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "zelo-test-app-budget-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "budget.sqlite");
  initializeTrialLedger(path);
  return new TrialLedger(path, () => Date.parse("2026-11-22T12:00:00Z"));
}

// Keep the real SDK, counting middleware and persistent ledger in the request path.
// Only the two HTTP responses from OpenAI are simulated.
const usage = {
  input_tokens: 100,
  input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
  output_tokens: 20,
  total_tokens: 120,
};
export const costPerResponseNanoUsd = 400_000;
export function meteredResponses(generate: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, "https://api.openai.com");
    if (url.pathname === "/v1/responses/input_tokens")
      return Response.json({ object: "response.input_tokens", input_tokens: usage.input_tokens });
    assert.equal(url.pathname, "/v1/responses");
    assert.equal(JSON.parse(String(init?.body)).service_tier, "default");
    const generated = await generate(input, init);
    return Response.json({
      ...await generated.json(), model: "gpt-6.2-sol", service_tier: "default", usage,
    });
  };
}
