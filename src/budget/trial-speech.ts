import type OpenAI from "openai";
import { OpenAIRealtimeWebSocket } from "openai/realtime/websocket";
import type { RealtimeResponseUsage, RealtimeServerEvent, ResponseCreateEvent } from "openai/resources/realtime/realtime";
import { prepareSpokenSource, spokenInstructions, spokenTranscriptIssue } from "../voice/spoken-reply.js";
import type { TrialLedger } from "./trial-ledger.js";

// Global Standard API, 2026-11-23. https://developers.openai.com/api/docs/pricing
// A separately metered voice call adds a debit to the same ledger. Existing grants keep their
// original tariff fingerprint and expiry because the rates of their text/transcription calls are unchanged.
const model = "gpt-realtime-2.1-mini";
const textIn = 600, cachedTextIn = 60, textOut = 2_400, audioOut = 20_000; // USD nanodollars/token
const contextWindow = 128_000;
export const speechMaxOutputTokens = 1_000;
const maxPcmBytes = 45 * 24_000 * 2;
const deadlineMs = 60_000;
type Mode = "normal" | "concise";
type TranscriptIssue = NonNullable<ReturnType<typeof spokenTranscriptIssue>>;
export type SpeechFailureReason = TranscriptIssue | "invalid_source" | "budget" | "accounting_unavailable" |
  "transport" | "timeout" | "model" | "invalid_envelope" | "invalid_usage" | "max_output_tokens" |
  "content_filter" | "provider_incomplete" | "provider_cancelled" | "provider_failed" | "audio_length" | "incomplete_audio";

/** Only fixed reason codes and counts are safe to log. No provider message, transcript or identifier. */
export class SpeechRenderError extends Error {
  constructor(readonly reason: SpeechFailureReason, readonly recoverable = false, readonly outputTokens?: number,
    readonly pcmMilliseconds = 0, readonly elapsedMs = 0) {
    super(reason);
    this.name = "SpeechRenderError";
  }
}
type Ledger = Pick<TrialLedger, "status" | "reserve" | "settle" >;
type VoiceSocket = { send(event: ResponseCreateEvent): void; close(): void };
export type ConnectVoice = (event: (message: RealtimeServerEvent) => void, closed: () => void) => VoiceSocket;

export function realtimeVoiceConnection(client: OpenAI): ConnectVoice {
  return (onEvent, closed) => {
    const connection = new OpenAIRealtimeWebSocket({ model }, client);
    connection.on("error", closed);
    connection.on("event", onEvent);
    connection.socket.addEventListener("close", closed);
    return connection;
  };
}

function whole(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function voiceCost(usage: RealtimeResponseUsage | undefined, maxOutputTokens: number): number | undefined {
  if (!usage) return;
  const { input_tokens: input, output_tokens: output, input_token_details: ins, output_token_details: outs } = usage;
  if (!whole(input) || !whole(output) || input > contextWindow || output > maxOutputTokens || usage.total_tokens !== input + output ||
      !ins || ins.text_tokens !== input || (ins.audio_tokens ?? 0) !== 0 || (ins.image_tokens ?? 0) !== 0 ||
      !whole(ins.cached_tokens ?? 0) || (ins.cached_tokens ?? 0) > input || !outs || !whole(outs.audio_tokens) ||
      !whole(outs.text_tokens) || outs.text_tokens + outs.audio_tokens > output) return;
  const cached = ins.cached_tokens ?? 0;
  // Any output left unclassified by the provider is retained at the higher audio rate.
  return (input - cached) * textIn + cached * cachedTextIn + outs.text_tokens * textOut + (output - outs.text_tokens) * audioOut;
}

const compactInstruction = "En 15 à 22 mots environ, donne le résultat exact, toute réserve essentielle et l’étape suivante. Pour une sélection, présente seulement les premiers choix dans leur ordre si nécessaire et signale qu’il en reste. Ne transforme jamais une proposition en commande ni un échec en succès.";

function speechRequest(text: string, mode: Mode, maxOutputTokens: number): ResponseCreateEvent {
  return { type: "response.create", response: {
    conversation: "none", input: [{ type: "message", role: "user", content: [{ type: "input_text", text: JSON.stringify({ reponse: text }) }] }],
    instructions: mode === "normal" ? spokenInstructions : spokenInstructions + "\n\n" + compactInstruction,
    output_modalities: ["audio"], reasoning: { effort: "minimal" },
    audio: { output: { voice: "marin", format: { type: "audio/pcm", rate: 24_000 } } },
    max_output_tokens: maxOutputTokens, tools: [], tool_choice: "none",
  } };
}

type PartLocation = { response_id: string; item_id: string; output_index: number; content_index: number };

/** One response per isolated socket. The caller can request a shorter rendition only after known final billing. */
export async function renderSpokenReply(canonical: string, ledger: Ledger, connect: ConnectVoice, mode: Mode = "normal"): Promise<Buffer> {
  if (!canonical.trim() || Buffer.byteLength(canonical, "utf8") > 12_000) throw new SpeechRenderError("invalid_source");
  const source = prepareSpokenSource(canonical).text;
  const maxOutputTokens = mode === "concise" ? 560 : speechMaxOutputTokens;
  // No exact free input count on Realtime. Only text can enter the 128k context, and no tools are enabled.
  const ceiling = contextWindow * textIn + maxOutputTokens * audioOut;
  if (ledger.status().remainingNanoUsd < ceiling) throw new SpeechRenderError("budget");
  return new Promise((resolve, reject) => {
    const started = Date.now();
    let socket: VoiceSocket | undefined, reservation: string | undefined, responseId: string | undefined;
    let location: PartLocation | undefined, completedTranscript = "";
    let ended = false, settled = false, audioDone = false, overlong = false, bytes = 0;
    let outputTokens: number | undefined;
    const parts: Buffer[] = [];
    const timer = setTimeout(() => fail("timeout"), deadlineMs);
    function close() {
      ended = true;
      clearTimeout(timer);
      try { socket?.close(); } catch { /* A dead socket may already be closed. */ }
    }
    function fail(reason: SpeechFailureReason, recoverableContent = false) {
      if (ended) return;
      close();
      reject(new SpeechRenderError(reason, settled && recoverableContent, outputTokens, Math.round(bytes / 48), Date.now() - started));
    }
    function bindPart(event: PartLocation) {
      if (!responseId || responseId !== event.response_id || !event.item_id || !whole(event.output_index) || !whole(event.content_index)) return false;
      if (location) return event.item_id === location.item_id && event.output_index === location.output_index && event.content_index === location.content_index;
      location = { response_id: event.response_id, item_id: event.item_id, output_index: event.output_index, content_index: event.content_index };
      return true;
    }
    try {
      socket = connect(event => {
        if (ended) return;
        try {
          switch (event.type) {
            case "session.created":
              if (reservation || !socket) return fail("invalid_envelope");
              if (event.session.type !== "realtime" || event.session.model !== model) return fail("model");
              try { reservation = ledger.reserve(ceiling); } catch { return fail("budget"); }
              try { socket.send(speechRequest(source, mode, maxOutputTokens)); } catch { fail("transport"); }
              break;
            case "response.created":
              if (!reservation || responseId || !event.response.id) return fail("invalid_envelope");
              responseId = event.response.id;
              break;
            case "response.output_audio.delta": {
              if (!bindPart(event) || audioDone || typeof event.delta !== "string" || !event.delta.length ||
                  !/^(?:[A-Za-z0-9+/]+={0,2})$/.test(event.delta) || event.delta.length % 4) return fail("invalid_envelope");
              const decoded = Buffer.byteLength(event.delta, "base64");
              bytes += decoded;
              if (bytes > maxPcmBytes) {
                // Keep listening for definitive usage instead of abandoning the maximum reservation mid-stream.
                if (!overlong) parts.length = 0;
                overlong = true;
                break;
              }
              const chunk = Buffer.from(event.delta, "base64");
              if (!chunk.length || chunk.toString("base64") !== event.delta) return fail("invalid_envelope");
              parts.push(chunk);
              break;
            }
            case "response.output_audio.done":
              if (!bindPart(event)) return fail("invalid_envelope");
              audioDone = true;
              break;
            case "response.output_audio_transcript.done":
              if (!bindPart(event) || typeof event.transcript !== "string") return fail("invalid_envelope");
              completedTranscript = event.transcript;
              break;
            case "response.content_part.done":
              if (["audio", "output_audio"].includes(String(event.part.type))) {
                if (!bindPart(event)) return fail("invalid_envelope");
                audioDone = true;
                if (typeof event.part.transcript === "string" && event.part.transcript.trim()) completedTranscript = event.part.transcript;
              }
              break;
            case "response.done": {
              const { response } = event;
              if (!reservation || !responseId || response.id !== responseId) return fail("invalid_envelope");
              const charge = voiceCost(response.usage, maxOutputTokens);
              if (charge === undefined) return fail("invalid_usage");
              try { ledger.settle(reservation, charge); } catch { return fail("accounting_unavailable"); }
              settled = true;
              outputTokens = response.usage!.output_tokens;
              const visible = response.output?.filter(item => String(item.type) !== "reasoning");
              const message = visible?.[0];
              if (visible && (visible.length > 1 || (message && (message.type !== "message" || message.role !== "assistant")))) return fail("invalid_envelope");
              if (response.status_details?.reason === "content_filter") return fail("content_filter");
              if (response.status === "incomplete") {
                if (response.status_details?.reason === "max_output_tokens") return fail("max_output_tokens", true);
                return fail("provider_incomplete", response.status_details?.reason == null && outputTokens === maxOutputTokens);
              }
              if (response.status === "cancelled") return fail("provider_cancelled");
              if (response.status === "failed") return fail("provider_failed");
              if (response.status !== "completed") return fail("invalid_envelope");
              if (overlong) return fail("audio_length", true);
              if (!location || !audioDone || !bytes || bytes % 2) return fail("incomplete_audio", true);
              // Match the single assistant item by stable ID. Final output arrays can omit the reasoning
              // entries counted by streaming indexes, so an array index alone cannot bind the final message.
              if (visible?.length !== 1 || message?.type !== "message" || message.role !== "assistant" ||
                  (message.id ? message.id !== location.item_id : response.output?.[location.output_index] !== message) ||
                  (message.status && message.status !== "completed")) return fail("invalid_envelope");
              const outputParts = message.content.filter(part => ["audio", "output_audio"].includes(String(part.type)));
              if (outputParts.length !== 1 || (message.content.length > 1 && message.content[location.content_index] !== outputParts[0]) ||
                  message.content.some(part => part !== outputParts[0] && (part.text || part.transcript))) return fail("invalid_envelope");
              const transcript = outputParts[0]!.transcript?.trim() || completedTranscript.trim();
              const issue = spokenTranscriptIssue(transcript);
              if (issue) return fail(issue);
              close();
              resolve(Buffer.concat(parts, bytes));
              break;
            }
            case "error": fail("transport"); break;
          }
        } catch { fail("invalid_envelope"); }
      }, () => fail("transport"));
      if (ended) socket.close();
    } catch { fail("transport"); }
  });
}
