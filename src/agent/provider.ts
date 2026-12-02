import OpenAI from "openai";
import { ModelTurnError } from "./turn-failure.js";
import { readFileSync } from "node:fs";
import type {
  FunctionTool,
  ResponseInputItem,
  ResponseCreateParamsNonStreaming,
} from "openai/resources/responses/responses";
import { compactConversation } from "./compact.js";
import { deliveryWindowSchema } from "./delivery-availability.js";
import { z } from "zod";
import { type Memory } from "./state.js";

export const efforts = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof efforts)[number];
export type ReasoningMode = "auto" | Effort;
export function configuredReasoningMode(value?: string): ReasoningMode {
  if (!value || value === "auto") return "auto";
  const effort = efforts.find(level => level === value);
  if (!effort) throw new Error("OPENAI_REASONING_EFFORT invalide");
  return effort;
}
export const detailedPlanningTool: FunctionTool = {
  type: "function",
  name: "request_detailed_planning",
  description: "Approfondir ce tour avant de prendre une décision complexe. Choisis cet outil pour comparer des contraintes interdépendantes, reconstruire une demande en plusieurs étapes ou résoudre une ambiguïté importante. Réponds ou utilise directement les outils habituels pour les demandes simples.",
  parameters: { type: "object", properties: {}, required: [], additionalProperties: false },
  strict: true,
};
export type ModelItem = ResponseInputItem;
export interface Step {
  replay: ModelItem[];
  calls: { id: string; name: string; args: string }[];
  text: string;
}
export interface Authorization {
  authorized: boolean;
  clarification: string;
  retryWith?: "replace_cart_selection" | null;
  skipCondition?: z.infer<typeof skipConditionSchema> | null;
  occurrenceAuthorization?: { ordinal: number; total: number; customerQuote: string } | null;
  laterStepsRequested?: boolean;
  closingViews?: z.infer<typeof closingViewsSchema> | null;
  orderAuthority?: "direct_request" | "explicit_immediate_order" | "accepts_offer" | "completes_slot_choice" | "none";
  immediateOrder?: z.infer<typeof immediateOrderSchema> | null;
  chosenOfferedSlotId?: string | null;
  requiredDeliveryDate?: string | null;
}
export interface Reasoner {
  readonly adaptive?: boolean;
  compact?(
    previous: string | null,
    exchanges: { ref: string; user: string; assistant: string }[],
  ): Promise<string>;
  next(input: ModelItem[], specs: FunctionTool[], detailed?: boolean): Promise<Step>;
  authorize(input: {
    text: string;
    memory: Memory;
    evidence: unknown[];
    action: string;
    effect: object;
    localDate?: string;
    occurrence?: { ordinal: number; remainingIncludingProposed: number | null };
    independentRemainder?: string;
  }, detailed?: boolean): Promise<Authorization>;
}
const instructions = readFileSync(
  new URL("../../prompts/shopping.fr.md", import.meta.url),
  "utf8",
);
const authorizationInstructions = readFileSync(
  new URL("../../prompts/write-authorization.fr.md", import.meta.url),
  "utf8",
);
const verdictSchema = z.strictObject({
  authorized: z.boolean(),
  clarification: z.string().max(480),
});
export const cartProductActions = new Set([
  "clear_cart", "add_cart_item", "add_cart_selection", "replace_cart_selection", "remove_cart_item", "set_cart_quantity",
]);
const skipConditionSchema = z.strictObject({
  kind: z.enum(["stock_below_minimum", "unit_price_above_maximum", "unit_price_below_minimum"]),
  threshold: z.int().nonnegative(),
  conditionQuote: z.string().min(1).max(5000),
  remainingQuote: z.string().min(1).max(5000),
});
const viewSchema = z.union([
  z.strictObject({ kind: z.enum(["cart"]) }),
  z.strictObject({ kind: z.enum(["delivery"]), window: deliveryWindowSchema }),
]);
export type RequestedView = z.infer<typeof viewSchema>;
const closingViewsSchema = z.strictObject({
  customerQuote: z.string().min(1).max(5000),
  views: z.array(viewSchema).min(2).max(8),
});
const cartVerdictSchema = verdictSchema.extend({
  retryWith: z.enum(["replace_cart_selection"]).nullable(),
  laterStepsRequested: z.boolean(),
  closingViews: closingViewsSchema.nullable(),
  occurrenceAuthorization: z.strictObject({
    ordinal: z.int().positive(),
    total: z.int().min(2),
    customerQuote: z.string().min(1).max(5000),
  }).nullable(),
});
const addVerdictSchema = cartVerdictSchema.extend({ skipCondition: skipConditionSchema.nullable() });
const customerQuote = z.string().min(1).max(1000);
const localTime = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const immediateOrderSchema = z.strictObject({
  orderQuote: customerQuote,
  waiverQuote: customerQuote,
  lines: z.array(z.strictObject({ productId: z.string(), optionIds: z.array(z.string()), quantity: z.int().positive() })).min(1),
  slotId: z.string(),
  earliestStart: localTime.nullable(),
  latestEnd: z.string().regex(/^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/).nullable(),
  slotChoiceQuote: customerQuote.nullable(),
  slotRank: z.enum(["earliest", "latest"]).nullable(),
  requiresGuaranteedPrice: z.boolean(),
  termsAcceptanceQuote: customerQuote.nullable(),
  estimatedTotalAcceptanceQuote: customerQuote.nullable(),
});
const orderVerdictSchema = verdictSchema.extend({
  orderAuthority: z.enum(["direct_request", "explicit_immediate_order", "accepts_offer", "completes_slot_choice", "none"]),
  immediateOrder: immediateOrderSchema.nullable(),
  chosenOfferedSlotId: z.string().max(200).nullable(),
  requiredDeliveryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
});
export class OpenAIReasoner implements Reasoner {
  constructor(
    private client: OpenAI,
    private model: string,
    private mode: ReasoningMode = "auto",
  ) {}
  get adaptive() { return this.mode === "auto"; }

  private effortFor(detailed: boolean): Effort {
    if (this.mode !== "auto") return this.mode;
    return detailed ? "high" : "medium";
  }
  compact(
    previous: string | null,
    exchanges: { ref: string; user: string; assistant: string }[],
  ) {
    return compactConversation(
      this.client,
      this.model,
      this.effortFor(false),
      previous,
      exchanges,
    );
  }
  private ask(
    detailed: boolean,
    body: Pick<
      ResponseCreateParamsNonStreaming,
      | "instructions"
      | "input"
      | "tools"
      | "text"
      | "parallel_tool_calls"
      | "include"
    >,
  ) {
    return this.client.responses.create({
      model: this.model,
      reasoning: { effort: this.effortFor(detailed) },
      store: false,
      max_output_tokens: 12000,
      ...body,
    });
  }
  async next(input: ModelItem[], specs: FunctionTool[], detailed = false): Promise<Step> {
    const result = await this.ask(detailed, {
      instructions,
      input,
      ...(specs.length ? { tools: specs, parallel_tool_calls: false } : {}),
      include: ["reasoning.encrypted_content"],
    });
    if (result.status !== "completed")
      throw new ModelTurnError("incomplete_response", result._request_id);
    const replay: ModelItem[] = [],
      calls: Step["calls"] = [];
    for (const item of result.output) {
      if (item.type === "function_call") {
        calls.push({ id: item.call_id, name: item.name, args: item.arguments });
        replay.push(item);
      }
      if (item.type === "reasoning" || item.type === "message")
        replay.push(item);
    }
    return { replay, calls, text: result.output_text.trim() };
  }
  async authorize(
    input: Parameters<Reasoner["authorize"]>[0],
    detailed = false,
  ): Promise<Authorization> {
    const cart = cartProductActions.has(input.action);
    const check = input.action === "add_cart_item" ? addVerdictSchema :
      cart ? cartVerdictSchema : input.action === "place_invoice_order" ? orderVerdictSchema : verdictSchema;
    const { $schema: _, ...schema } = z.toJSONSchema(check);
    const consequential = ["confirm_order_cancellation", "place_invoice_order", "show_checkout_slots", "clear_cart", "add_cart_selection", "replace_cart_selection"].includes(input.action);
    const result = await this.ask(detailed || consequential || (input.occurrence?.ordinal ?? 1) > 1, {
      instructions: authorizationInstructions,
      input: [{ role: "user", content: JSON.stringify(input) }],
      text: {
        format: {
          type: "json_schema",
          name: "write_authorization",
          schema,
          strict: true,
        },
      },
    });
    if (result.status !== "completed")
      throw new ModelTurnError("incomplete_response", result._request_id);
    const verdict = JSON.parse(result.output_text);
    // An older verdict with no classification has the same terminal refusal semantics as null.
    return check.parse(cart ? { ...(input.action === "add_cart_item" ? { skipCondition: null } : {}),
      retryWith: null, occurrenceAuthorization: null, laterStepsRequested: false, closingViews: null, ...verdict } :
      input.action === "place_invoice_order" ? { immediateOrder: null, ...verdict } : verdict);
  }
}
