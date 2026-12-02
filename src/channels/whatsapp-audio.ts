import { createHash } from "node:crypto";
import { MAX_AUDIO_BYTES, VoiceInputError } from "../voice/transcribe.js";

export interface MetaAudio {
  id?: unknown;
  mime_type?: unknown;
  sha256?: unknown;
  voice?: unknown;
}

const invalidRecording = "Je n’ai pas pu lire ce vocal. Renvoie-le ou écris ton message.";
const tooLarge = "Ce vocal dépasse la taille autorisée. Envoie une note plus courte.";
const mediaHosts = new Set(["lookaside.fbsbx.com", "graph.facebook.com"]);

function isOggOpus(mime: unknown): boolean {
  return typeof mime === "string" && /^audio\/ogg(?:\s*;\s*codecs\s*=\s*(?:"opus"|opus))?$/i.test(mime.trim());
}

function digestHex(hash: unknown): string | undefined {
  if (typeof hash !== "string") return;
  if (/^[a-f0-9]{64}$/i.test(hash)) return hash.toLowerCase();
  if (/^[A-Za-z0-9+/]{43}=$/.test(hash)) return Buffer.from(hash, "base64").toString("hex");
}

async function readBounded(response: Response, limit: number): Promise<Buffer> {
  const size = Number(response.headers.get("content-length"));
  if (!response.ok || !response.body || size > limit) {
    await response.body?.cancel();
    throw new VoiceInputError(size > limit ? 413 : 502, size > limit ? tooLarge : invalidRecording);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return Buffer.concat(chunks, total);
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new VoiceInputError(413, tooLarge);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

/** Look up the media ID under the receiving phone number. The webhook URL is never a fetch target. */
export async function downloadVoiceNote(
  audio: MetaAudio,
  phoneNumberId: string,
  version: string,
  token: string,
  fetchMedia: typeof fetch,
): Promise<Buffer> {
  if (audio.voice === false || !isOggOpus(audio.mime_type)) {
    throw new VoiceInputError(415, "Utilise le micro intégré à WhatsApp pour m’envoyer une note vocale.");
  }
  if (typeof audio.id !== "string" || !/^\d{1,32}$/.test(audio.id) || !/^v\d+\.\d+$/.test(version) || !token)
    throw new VoiceInputError(503, invalidRecording);
  const webhookHash = digestHex(audio.sha256);
  if (audio.sha256 !== undefined && !webhookHash) throw new VoiceInputError(422, invalidRecording);

  const lookup = new URL("https://graph.facebook.com/" + version + "/" + audio.id);
  lookup.searchParams.set("phone_number_id", phoneNumberId);
  const init: RequestInit = {
    headers: { Authorization: "Bearer " + token }, redirect: "error", signal: AbortSignal.timeout(25_000),
  };
  const metadata = JSON.parse((await readBounded(await fetchMedia(lookup, init), 32 * 1024)).toString("utf8"));
  if (metadata?.id !== audio.id || !isOggOpus(metadata.mime_type) || typeof metadata.url !== "string")
    throw new VoiceInputError(422, invalidRecording);
  const fileSize = Number(metadata.file_size);
  if (!Number.isSafeInteger(fileSize) || fileSize <= 0) throw new VoiceInputError(422, invalidRecording);
  if (fileSize > MAX_AUDIO_BYTES) throw new VoiceInputError(413, tooLarge);
  const metaHash = digestHex(metadata.sha256);
  if (!metaHash || (webhookHash && metaHash !== webhookHash)) throw new VoiceInputError(422, invalidRecording);
  const media = new URL(metadata.url);
  if (media.protocol !== "https:" || media.username || media.password || media.port || !mediaHosts.has(media.hostname))
    throw new VoiceInputError(502, invalidRecording);

  const download = await fetchMedia(media, init);
  const mime = download.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (mime && mime !== "application/octet-stream" && mime !== "audio/ogg" && mime !== "application/ogg") {
    await download.body?.cancel();
    throw new VoiceInputError(415, invalidRecording);
  }
  const data = await readBounded(download, fileSize);
  if (data.length !== fileSize || createHash("sha256").update(data).digest("hex") !== metaHash)
    throw new VoiceInputError(422, invalidRecording);
  // Decoding and duration limits are enforced by the shared transcription service.
  return data;
}
