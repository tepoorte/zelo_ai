import { tariff } from "../budget/pricing.js";
import { spawn } from "node:child_process";
import type OpenAI from "openai";
import { TrialBudgetError } from "../budget/trial-ledger.js";
import { MAX_AUDIO_BYTES, MAX_PCM_BYTES, SAMPLE_RATE, wavHeader } from "./pcm.js";

export { MAX_AUDIO_BYTES, MAX_AUDIO_SECONDS } from "./pcm.js";
export const TRANSCRIPTION_MODEL = tariff.transcription.model;

export class VoiceInputError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
const unreadable = () => new VoiceInputError(422, "Cet enregistrement est illisible. Essaie un nouveau message vocal.");
const silent = () => new VoiceInputError(422, "Aucune parole n’a été reconnue. Tu peux réessayer ou écrire ton message.");
const formats: Record<string, string | undefined> = {
  "audio/ogg": "ogg", "application/ogg": "ogg", "audio/opus": "ogg",
  "audio/webm": "matroska", "video/webm": "matroska",
  "audio/mp4": "mov", "video/mp4": "mov", "audio/m4a": "mov", "audio/x-m4a": "mov",
  "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav",
  "audio/mpeg": "mp3", "audio/aac": "aac", "audio/amr": "amr",
};
let activeTranscriptions = 0;

/** Count decoded samples, including in MediaRecorder streams that omit a duration.
 * A regular M4A can put its index at the very end. FFmpeg's private cache makes
 * stdin seekable in that case. Neither input path admits external files or URLs. */
function normalize(input: Buffer, format: string): Promise<File> {
  return new Promise((resolve, reject) => {
    const seekable = format === "mov";
    const process = spawn("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-xerror",
      "-max_alloc", "67108864", "-threads", "1", "-protocol_whitelist", seekable ? "cache,pipe" : "pipe",
      ...(seekable ? ["-read_ahead_limit", "-1", "-enable_drefs", "0"] : []),
      "-f", format, "-i", seekable ? "cache:pipe:0" : "pipe:0", "-map", "0:a:0", "-vn", "-sn", "-dn",
      "-ac", "1", "-ar", String(SAMPLE_RATE), "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1",
    ], { stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let failure: VoiceInputError | undefined;
    const stop = (err: VoiceInputError) => {
      if (failure) return;
      failure = err;
      process.kill("SIGKILL");
    };
    const timer = setTimeout(() => stop(unreadable()), 20_000);
    process.on("error", () => {
      clearTimeout(timer);
      reject(new VoiceInputError(503, "La lecture des messages vocaux est momentanément indisponible."));
    });
    // Early rejection by the demuxer can close stdin while the input is being written.
    process.stdin.on("error", () => stop(unreadable()));
    process.stdout.on("error", () => stop(unreadable()));
    process.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > MAX_PCM_BYTES) {
        stop(new VoiceInputError(413, "Le message vocal dépasse cinq minutes. Envoie un extrait plus court."));
      } else if (!failure) {
        chunks.push(chunk);
      }
    });
    process.once("close", (code) => {
      clearTimeout(timer);
      if (failure) return reject(failure);
      if (code !== 0 || !bytes || bytes % 2) return reject(unreadable());
      if (!chunks.some(chunk => chunk.some(byte => byte !== 0))) return reject(silent());
      const wav = Buffer.concat([wavHeader(bytes), ...chunks], bytes + 44);
      resolve(new File([new Uint8Array(wav)], "voice.wav", { type: "audio/wav" }));
    });
    process.stdin.end(input);
  });
}

export async function transcribeVoice(client: OpenAI, audio: Buffer, mimeType: string): Promise<string> {
  if (!audio.length) throw unreadable();
  if (audio.length > MAX_AUDIO_BYTES) throw new VoiceInputError(413, "Le message vocal dépasse 16 Mio.");
  const mediaType = mimeType.split(";")[0].trim().toLowerCase();
  const format = Object.hasOwn(formats, mediaType) ? formats[mediaType] : undefined;
  if (!format) throw new VoiceInputError(415, "Ce format audio n’est pas pris en charge.");
  if (activeTranscriptions >= 3) throw new VoiceInputError(429, "La transcription est occupée. Réessaie dans un instant.");
  activeTranscriptions++;
  try {
    const file = await normalize(audio, format);
    const result = await client.audio.transcriptions.create({
      model: TRANSCRIPTION_MODEL, file, response_format: "json",
    });
    const text = result.text?.trim();
    if (!text) throw silent();
    if (text.length > 5000) throw new VoiceInputError(422, "Le texte dicté est trop long. Envoie-le en plusieurs messages.");
    return text;
  } catch (error) {
    // Errors raised by the trial fetch are wrapped in an APIConnectionError by the SDK.
    for (let cause: unknown = error; cause instanceof Error; cause = cause.cause) {
      if (cause instanceof TrialBudgetError || cause instanceof VoiceInputError) throw cause;
    }
    throw new VoiceInputError(503, "La transcription est momentanément indisponible. Tu peux écrire ton message.");
  } finally {
    activeTranscriptions--;
  }
}
