export const MAX_AUDIO_BYTES = 16 * 1024 * 1024;
export const MAX_AUDIO_SECONDS = 300;
export const SAMPLE_RATE = 16_000;
export const PCM_BYTES_PER_SECOND = SAMPLE_RATE * 2;
export const MAX_PCM_BYTES = MAX_AUDIO_SECONDS * PCM_BYTES_PER_SECOND;

/** Only mono, 16-bit little-endian PCM is ever submitted to the paid endpoint. */
export function wavHeader(pcmBytes: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcmBytes, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(SAMPLE_RATE, 24);
  header.writeUInt32LE(PCM_BYTES_PER_SECOND, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcmBytes, 40);
  return header;
}
