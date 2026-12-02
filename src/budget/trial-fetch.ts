import { tariff } from "./pricing.js";
import { z } from "zod";
import { setTimeout as wait } from "node:timers/promises";
import { meterAudio, transcriptionEndpoint } from "./trial-audio.js";
import { TrialBudgetError, type TrialLedger } from "./trial-ledger.js";

const endpoint = tariff.origin + "/v1/responses";
const { model, short, long } = tariff;
const count = z.number().int().nonnegative().safe();
const rates = (input: number) => input > tariff.shortInputLimit ? long : short;
const fields = z.record(z.string(), z.unknown());
// Keep the complete content of reasoning replay, tool schemas and text formats in BOTH
// requests. Restrict inputs to the stateless text and function calls used by Enhanced.
const message = z.looseObject({
  type: z.literal("message").optional(),
  role: z.enum(["assistant", "developer", "system", "user"]),
  content: z.union([z.string(), z.array(z.looseObject({
    type: z.enum(["input_text", "output_text", "refusal"]),
  }))]),
});
const item = z.union([
  message,
  z.looseObject({ type: z.literal("reasoning"), encrypted_content: z.string().min(1) }),
  z.looseObject({ type: z.literal("function_call"), name: z.string(), arguments: z.string() }),
  z.looseObject({ type: z.literal("function_call_output"), output: z.string() }),
]);
const generation = z.strictObject({
  model: z.literal(model),
  input: z.union([z.string(), z.array(item)]),
  instructions: z.string().optional(),
  tools: z.array(z.strictObject({
    type: z.literal("function"), name: z.string(), description: z.string().optional(),
    parameters: fields, strict: z.boolean().optional(),
  })).optional(),
  parallel_tool_calls: z.boolean().optional(),
  reasoning: z.strictObject({ effort: z.enum(["low", "medium", "high", "xhigh", "max"]) }).optional(),
  text: z.strictObject({ format: z.strictObject({
    type: z.literal("json_schema"), name: z.string(), schema: fields, strict: z.boolean().optional(),
    description: z.string().optional(),
  }) }).optional(),
  include: z.array(z.literal("reasoning.encrypted_content")).optional(),
  max_output_tokens: count.min(16).max(128_000),
  store: z.literal(false).optional(),
  stream: z.literal(false).optional(),
  service_tier: z.literal(tariff.tier).optional(),
});
const usage = z.object({
  input_tokens: count, output_tokens: count, total_tokens: count,
  input_tokens_details: z.object({
    cached_tokens: count, cache_write_tokens: count,
    cache_write_tokens_details: z.object({ ttl_12h_tokens: count, ttl_30m_tokens: count }).optional(),
  }).optional(),
});

function charge(data: z.infer<typeof usage>) {
  const { input_tokens: input, output_tokens: output, input_tokens_details: details } = data;
  const rate = rates(input);
  if (data.total_tokens !== input + output) throw new TrialBudgetError("Décompte de jetons incohérent.");
  // If the provider omits the breakdown, bill all observed input locally at its
  // highest possible rate. Missing TTL details only affect the written tokens.
  if (!details) return input * rate.write12h + output * rate.output;
  const { cached_tokens: read, cache_write_tokens: written, cache_write_tokens_details: ttl } = details;
  if (read + written > input || (ttl && ttl.ttl_12h_tokens + ttl.ttl_30m_tokens !== written))
    throw new TrialBudgetError("Décompte du cache incohérent.");
  const writtenCost = ttl
    ? ttl.ttl_12h_tokens * rate.write12h + ttl.ttl_30m_tokens * rate.write30m
    : written * rate.write12h;
  return (input - read - written) * rate.input + read * rate.read + writtenCost + output * rate.output;
}

type Ledger = Pick<TrialLedger, "reserve" | "settle" | "freeze"> & {
  status(): { remainingNanoUsd: number };
};

export class InputCountUnavailable extends TrialBudgetError {
  constructor(readonly status?: number, readonly requestID?: string | null) {
    super("Le coût de cette requête ne peut pas être vérifié.");
  }
}

// Only the free, pre-reservation input count can be repeated here. Once a generation
// is submitted its charge may be unknown even when the client sees a network error.
async function countInput(send: () => Promise<Response>, signal: AbortSignal): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    let response: Response;
    try {
      response = await send();
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof TypeError)) throw error;
      if (attempt) throw new InputCountUnavailable();
      await wait(200, undefined, { signal });
      continue;
    }
    if (response.ok) return response;
    const failure = new InputCountUnavailable(response.status, response.headers.get("x-request-id"));
    const hint = response.headers.get("retry-after");
    const delay = hint === null ? 200 : /^\d+(?:\.\d+)?$/.test(hint)
      ? 1000 * Number(hint) : Math.max(0, Date.parse(hint) - Date.now());
    await response.body?.cancel().catch(() => {});
    if (attempt || ![408, 429, 502, 503, 504].includes(response.status) ||
        !Number.isFinite(delay) || delay > 1500) throw failure;
    await wait(delay, undefined, { signal });
  }
}

async function readJson(source: Request | Response): Promise<unknown> {
  try { return await source.json(); }
  catch { throw new TrialBudgetError("Le contenu nécessaire au contrôle du coût est illisible."); }
}

/** Meter the SDK's non-streaming Responses and Transcriptions requests. Network errors after
 * submission keep their maximum reservation, including aborts and unreadable replies. */
export function createTrialFetch(ledger: Ledger, transport: typeof fetch = globalThis.fetch): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    if (request.url === transcriptionEndpoint && request.method === "POST")
      return meterAudio(request, ledger, transport);
    if (request.url !== endpoint || request.method !== "POST")
      throw new TrialBudgetError("Cette opération OpenAI n’est pas couverte par le budget.");
    const parsed = generation.safeParse(await readJson(request));
    if (!parsed.success) throw new TrialBudgetError("Le coût de cette requête OpenAI ne peut pas être vérifié.");
    const { include, max_output_tokens: maxOutput, store, stream, service_tier, ...countable } = parsed.data;
    // A zero balance also represents a frozen or expired trial. Check again via
    // the atomic reservation after the free count for cross-process concurrency.
    if (ledger.status().remainingNanoUsd < maxOutput * short.output)
      throw new TrialBudgetError("Le budget disponible ne couvre pas cet appel.");
    const headers = new Headers({ "Content-Type": "application/json", Accept: "application/json" });
    const auth = request.headers.get("authorization");
    if (!auth) throw new TrialBudgetError("La clé OpenAI est indisponible.");
    headers.set("authorization", auth);
    const send = (url: string, body: object) => transport(url, {
      method: "POST", headers, body: JSON.stringify(body), signal: request.signal, redirect: "error",
    });
    // This endpoint is free and counts the complete provider-side input, including
    // schema and formatting tokens. https://help.openai.com/en/articles/4936856
    const preflight = await countInput(() => send(endpoint + "/input_tokens", countable), request.signal);
    const total = z.object({ object: z.literal("response.input_tokens"), input_tokens: count.max(922_000) })
      .safeParse(await readJson(preflight));
    if (!total.success) throw new TrialBudgetError("Le décompte préalable des jetons est invalide.");
    const estimatedInput = total.data.input_tokens;
    const rate = rates(estimatedInput);
    request.signal.throwIfAborted();
    const reservation = ledger.reserve(estimatedInput * rate.write12h + maxOutput * rate.output);
    const response = await send(endpoint, {
      ...countable, include, max_output_tokens: maxOutput, service_tier: tariff.tier, store: false, stream: false,
    });
    if (!response.ok) return response;
    const result = z.object({
      object: z.literal("response"), model: z.string(), service_tier: z.string(),
      status: z.enum(["completed", "incomplete"]), usage,
    }).safeParse(await readJson(response.clone()));
    if (!result.success)
      throw new TrialBudgetError("Coût final indisponible. Le montant maximal reste réservé.");
    const observed = result.data;
    if (observed.model !== model || observed.service_tier !== tariff.tier ||
        observed.usage.input_tokens > estimatedInput || observed.usage.output_tokens > maxOutput) {
      ledger.freeze();
      throw new TrialBudgetError("La facturation observée dépasse le périmètre prévu. Essai interrompu.");
    }
    ledger.settle(reservation, charge(observed.usage));
    return response;
  };
}
