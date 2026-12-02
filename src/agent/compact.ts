import { readFileSync } from "node:fs";
import type OpenAI from "openai";
import { z } from "zod";
import type { Effort } from "./provider.js";

type Exchange = { ref: string; user: string; assistant: string };

const instructions = readFileSync(
  new URL("../../prompts/compact.fr.md", import.meta.url),
  "utf8",
);
const source = z.string().regex(/^[0-9a-f]{64}$/);
const fact = z.strictObject({
  text: z.string().min(1).max(260),
  refs: z.array(source).min(1).max(4),
});
const contents = z.strictObject({
  activeGoals: z.array(fact).max(12),
  constraints: z.array(fact).max(16),
  closedItems: z
    .array(
      fact.extend({ status: z.enum(["resolved", "cancelled", "superseded"]) }),
    )
    .max(12),
  openQuestions: z.array(fact).max(8),
});
type Contents = z.infer<typeof contents>;

const format = z.strictObject({
  version: z.literal(1),
  use: z.literal("historical_context_only"),
  ...contents.shape,
});
const envelope = (facts: Contents) =>
  format.parse({ version: 1, use: "historical_context_only", ...facts });
const empty = () =>
  envelope({
    activeGoals: [],
    constraints: [],
    closedItems: [],
    openQuestions: [],
  });
const groups = (s: Contents) => [
  ...s.activeGoals,
  ...s.constraints,
  ...s.closedItems,
  ...s.openQuestions,
];
const { $schema: _dialect, ...jsonSchema } = z.toJSONSchema(contents);
const maxDigestBytes = 12_000;
const maxRequestBytes = 96_000;
const inputSize = (s: string) => Buffer.byteLength(s, "utf8");

function parsePrevious(raw: string | null) {
  if (raw === null) return null;
  if (inputSize(raw) > maxDigestBytes)
    throw new Error("Résumé antérieur trop long.");
  try {
    return format.parse(JSON.parse(raw));
  } catch {
    throw new Error("Format du résumé antérieur invalide.");
  }
}

/** The caller advances its durable watermark only after this function succeeds. */
export async function compactConversation(
  client: OpenAI,
  model: string,
  effort: Effort,
  previous: string | null,
  exchanges: Array<Exchange>,
): Promise<string> {
  let digest = parsePrevious(previous);
  const newRefs = new Set<string>();
  // Keep complete exchanges so a correction late in a message cannot disappear.
  // The application's 5k input + 10k reply fit as one pair even with multi-byte text.
  for (const exchange of exchanges) {
    if (
      !source.safeParse(exchange?.ref).success ||
      typeof exchange.user !== "string" ||
      typeof exchange.assistant !== "string" ||
      newRefs.has(exchange.ref)
    ) {
      throw new Error("Échange ou référence de source invalide.");
    }
    if (
      inputSize(JSON.stringify(exchange)) + maxDigestBytes + 64 >
      maxRequestBytes
    ) {
      throw new Error(
        "Un échange dépasse la limite de condensation et doit rester accessible dans l’historique.",
      );
    }
    newRefs.add(exchange.ref);
  }
  for (let cursor = 0; cursor < exchanges.length;) {
    const batch: Exchange[] = [];
    let bytes = inputSize(JSON.stringify(digest)) + 64;
    while (cursor < exchanges.length) {
      const entry = exchanges[cursor];
      const added = inputSize(JSON.stringify(entry)) + 1;
      if (bytes + added > maxRequestBytes && batch.length) break;
      batch.push(entry);
      bytes += added;
      cursor++;
    }
    const allowed = new Set([
      ...(digest ? groups(digest).flatMap((f) => f.refs) : []),
      ...batch.map((e) => e.ref),
    ]);
    const result = await client.responses.create({
      model,
      reasoning: { effort },
      store: false,
      max_output_tokens: 12_000,
      instructions,
      input: [
        {
          role: "user",
          content: JSON.stringify({ previous: digest, exchanges: batch }),
        },
      ],
      text: {
        format: {
          type: "json_schema",
          name: "shopping_history_digest",
          strict: true,
          schema: jsonSchema,
        },
      },
    });
    if (
      result.status !== "completed" ||
      !result.output_text ||
      inputSize(result.output_text) > maxDigestBytes
    ) {
      throw new Error("Résumé incomplet ou trop long.");
    }
    let next: Contents;
    try {
      next = contents.parse(JSON.parse(result.output_text));
    } catch {
      throw new Error("Le résumé du modèle est invalide.");
    }
    for (const entry of groups(next)) {
      if (
        !entry.text.trim() ||
        new Set(entry.refs).size !== entry.refs.length ||
        entry.refs.some((ref) => !allowed.has(ref))
      ) {
        throw new Error(
          "Le résumé contient une affirmation vide ou une référence non vérifiable.",
        );
      }
    }
    digest = envelope(next);
    if (inputSize(JSON.stringify(digest)) > maxDigestBytes)
      throw new Error("Le résumé dépasse sa limite de stockage.");
  }
  return JSON.stringify(digest ?? empty());
}
