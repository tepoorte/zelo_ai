import { tariff } from "./pricing.js";
import { MAX_PCM_BYTES, PCM_BYTES_PER_SECOND, wavHeader } from "../voice/pcm.js";
import { TRANSCRIPTION_MODEL } from "../voice/transcribe.js";
import { TrialBudgetError, type TrialLedger } from "./trial-ledger.js";

export const transcriptionEndpoint = tariff.origin + "/v1/audio/transcriptions";
// https://developers.openai.com/api/docs/models/gpt-transcribe — $0.0045 per minute.
// Keep each started minute locally, including if provider usage is absent or a request times out.
const minuteNanoUsd = tariff.transcription.perStartedMinute;
const rejected = () => new TrialBudgetError("Le coût de cette transcription ne peut pas être vérifié.");

export async function meterAudio(
  request: Request,
  ledger: Pick<TrialLedger, "reserve" | "settle" | "freeze">,
  transport: typeof fetch,
) {
  const auth = request.headers.get("authorization");
  if (!auth) throw rejected();
  const form = await request.formData().catch(() => { throw rejected(); });
  if ([...form.keys()].length !== 3 || form.get("model") !== TRANSCRIPTION_MODEL ||
      form.get("response_format") !== "json") throw rejected();
  const file = form.get("file");
  if (!(file instanceof File) || file.type !== "audio/wav" || file.name !== "voice.wav") throw rejected();
  const pcmBytes = file.size - 44;
  if (pcmBytes <= 0 || pcmBytes % 2 || pcmBytes > MAX_PCM_BYTES) throw rejected();
  const header = Buffer.from(await file.slice(0, 44).arrayBuffer());
  if (!wavHeader(pcmBytes).equals(header)) throw rejected();

  const minutes = Math.ceil(pcmBytes / (60 * PCM_BYTES_PER_SECOND));
  const maximum = minutes * minuteNanoUsd;
  request.signal.throwIfAborted();
  const reservation = ledger.reserve(maximum);
  const response = await transport(transcriptionEndpoint, {
    method: "POST", headers: { authorization: auth, accept: "application/json" },
    body: form, signal: request.signal, redirect: "error",
  });
  if (!response.ok) return response;
  const result = await response.clone().json().catch(() => { throw rejected(); });
  if (!result || typeof result.text !== "string") throw rejected();
  if (result.usage !== undefined) {
    const usage = result.usage;
    if (usage?.type !== "duration" || !Number.isFinite(usage.seconds) ||
        usage.seconds < 0 || usage.seconds > minutes * 60) {
      ledger.freeze();
      throw new TrialBudgetError("La facturation audio dépasse le périmètre prévu. Essai interrompu.");
    }
    ledger.settle(reservation, maximum);
  }
  return response;
}
