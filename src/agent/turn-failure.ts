import { APIConnectionError, APIConnectionTimeoutError, APIError } from "openai";
import { InputCountUnavailable } from "../budget/trial-fetch.js";
import { TrialBudgetError } from "../budget/trial-ledger.js";

export type TurnStage = "planning" | "authorization" | "tool" | "persistence";
export class ModelTurnError extends Error {
  constructor(readonly kind: "incomplete_response" | "invalid_response" | "round_limit", readonly requestID?: string | null) {
    super(kind);
  }
}
export interface TurnFailure {
  stage: TurnStage;
  kind: string;
  round: number;
  tool?: string;
  status?: number;
  requestId?: string;
}

/** Keep diagnostic fields bounded. Provider messages and tool arguments may contain customer data. */
export function describeTurnFailure(
  err: unknown, stage: TurnStage, round: number, tool: string | undefined,
): TurnFailure {
  const cause = err instanceof Error ? err.cause : undefined;
  const error = cause instanceof TrialBudgetError ? cause : err;
  const upstream = error instanceof APIError || error instanceof InputCountUnavailable;
  const status = upstream ? error.status : undefined;
  const requestId = upstream || error instanceof ModelTurnError ? error.requestID : undefined;
  let kind = "unexpected_error";
  if (error instanceof InputCountUnavailable) kind = "input_count_unavailable";
  else if (error instanceof TrialBudgetError) kind = "trial_guard";
  else if (error instanceof ModelTurnError) kind = error.kind;
  else if (error instanceof APIConnectionTimeoutError) kind = "provider_timeout";
  else if (error instanceof APIConnectionError) kind = "provider_connection";
  else if (error instanceof APIError) kind = "provider_http";
  return {
    stage, round, kind, tool, status,
    requestId: requestId && /^req_[a-f0-9-]{12,80}$/i.test(requestId) ? requestId : undefined,
  };
}
