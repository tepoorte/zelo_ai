import { fileURLToPath } from "node:url";
import OpenAI from "openai";
import { transcribeVoice } from "../voice/transcribe.js";
import { TrialBudgetError, TrialLedger } from "./trial-ledger.js";
import { createTrialFetch } from "./trial-fetch.js";
import { realtimeVoiceConnection, renderSpokenReply, SpeechRenderError, type ConnectVoice } from "./trial-speech.js";

// Web, WhatsApp and the evaluation CLI use the same file, regardless of cwd or session.
// The file is provisioned once. Starting the app never creates a new allowance.
export const trialLedgerPath = fileURLToPath(
  new URL("../../.data/openai-trial/budget.sqlite", import.meta.url),
);

export function openTrialClient(
  apiKey: string,
  ledger = new TrialLedger(trialLedgerPath),
  transport?: typeof fetch,
  voiceTransport?: ConnectVoice,
) {
  const client = new OpenAI({
    apiKey,
    baseURL: "https://api.openai.com/v1",
    timeout: 180_000,
    maxRetries: 0,
    fetch: createTrialFetch(ledger, transport),
  });
  const transcribe = (audio: Buffer, mimeType: string) => transcribeVoice(client, audio, mimeType);
  const connectVoice = voiceTransport ?? (transport ? undefined : realtimeVoiceConnection(client));
  async function speakReply(canonical: string): Promise<Buffer> {
    if (!connectVoice) throw new Error("La synthèse vocale est indisponible.");
    for (const mode of ["normal", "concise"] as const) {
      try { return await renderSpokenReply(canonical, ledger, connectVoice, mode); }
      catch (error) {
        // Never log the conversation, account identifiers or raw provider error.
        const reason = error instanceof SpeechRenderError ? error.reason : error instanceof TrialBudgetError ? "budget" : "unavailable";
        console.warn("[whatsapp-voice] synthesis", JSON.stringify({
          mode, reason, ...(error instanceof SpeechRenderError ? { outputTokens: error.outputTokens,
            pcmMilliseconds: error.pcmMilliseconds, elapsedMs: error.elapsedMs } : {}),
        }));
        // Reshape only a known, settled rendition. A lost connection may have an unknown cost.
        if (mode === "concise" || !(error instanceof SpeechRenderError && error.recoverable)) throw error;
      }
    }
    throw new Error("La synthèse vocale est indisponible.");
  }
  return { client, ledger, transcribe, speakReply };
}
