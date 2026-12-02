import { spawn } from "node:child_process";
import { MAX_AUDIO_SECONDS } from "./pcm.js";

const rate = 24_000;
const maxPcmBytes = rate * 2 * MAX_AUDIO_SECONDS;
// Meta shows a play button immediately for voice notes up to 512 KB.
const maxOggBytes = 512_000;

/** Encode the speech endpoint's signed 16-bit, mono, 24 kHz little-endian PCM. */
export async function encodeVoiceNote(pcm: Uint8Array, signal: AbortSignal): Promise<Buffer> {
  if (!pcm.byteLength || pcm.byteLength % 2 || pcm.byteLength > maxPcmBytes || !pcm.some(byte => byte !== 0))
    throw new Error("Invalid voice reply audio");
  signal.throwIfAborted();
  const seconds = pcm.byteLength / (rate * 2);
  // Leave space for Ogg pages and packet framing even at the maximum duration.
  const bitrate = Math.min(24_000, Math.floor(450_000 * 8 / seconds));
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", [
      "-hide_banner", "-loglevel", "error", "-nostdin", "-xerror", "-protocol_whitelist", "pipe",
      "-f", "s16le", "-ar", String(rate), "-ac", "1", "-i", "pipe:0", "-map", "0:a:0",
      "-map_metadata", "-1", "-threads", "1", "-c:a", "libopus", "-application", "voip",
      "-b:a", String(bitrate), "-vbr", "off", "-f", "ogg", "pipe:1",
    ], { stdio: ["pipe", "pipe", "ignore"], signal, killSignal: "SIGKILL" });
    const chunks: Buffer[] = [];
    let size = 0;
    function fail() {
      child.kill("SIGKILL");
      reject(new Error("Could not encode voice reply"));
    }
    child.once("error", fail);
    child.stdin.once("error", fail);
    child.stdout.once("error", fail);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > maxOggBytes) fail();
      else chunks.push(chunk);
    });
    child.once("close", code => {
      if (code !== 0 || !size || size > maxOggBytes) return fail();
      resolve(Buffer.concat(chunks, size));
    });
    child.stdin.end(pcm);
  });
}
