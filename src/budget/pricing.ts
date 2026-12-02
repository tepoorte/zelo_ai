import { createHash } from "node:crypto";

// Global Standard API tariffs, checked 2026-11-23 against the official pricing
// page and the gpt-6.2-sol and gpt-transcribe model pages. Integer nanodollars.
export const tariff = {
  origin: "https://api.openai.com",
  tier: "default",
  model: "gpt-6.2-sol",
  shortInputLimit: 272_000,
  short: { input: 2_000, read: 100, write30m: 2_500, write12h: 5_000, output: 10_000 },
  long: { input: 4_000, read: 200, write30m: 5_000, write12h: 10_000, output: 15_000 },
  transcription: { model: "gpt-transcribe", perStartedMinute: 4_500_000 },
} as const;

// Includes the models and rates actually used by both request guards.
export const tariffFingerprint = createHash("sha256").update(JSON.stringify(tariff)).digest("hex");
