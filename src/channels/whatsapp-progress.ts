import type { TurnActivity } from "./types.js";

export type WhatsAppActivity = TurnActivity | "voice" | "spoken_reply";

const messages: Record<WhatsAppActivity, string> = {
  voice: "Je prépare la transcription de ton message vocal…",
  spoken_reply: "🎙️ Je prépare ma réponse vocale…",
  thinking: "Je prends un moment pour te répondre.",
  planning: "Je prends le temps d’examiner ta question.",
  catalog: "Je consulte le catalogue pour ta demande…",
  stock: "Je vérifie les disponibilités…",
  price: "Je vérifie les prix…",
  proposals: "Je prépare les propositions qui correspondent à ta demande…",
  basket: "Je vérifie ton panier…",
  delivery: "Je vérifie les possibilités de livraison…",
  order: "Je vérifie ta commande…",
  history: "Je reprends le contexte de notre conversation…",
  past_orders: "Je consulte tes commandes précédentes…",
};

export function trackWhatsAppActivity(send: (text: string, signal: AbortSignal) => Promise<unknown>) {
  const due = Date.now() + 15_000;
  let latest: WhatsAppActivity;
  let timer: NodeJS.Timeout | undefined;
  let pending: Promise<unknown> | undefined;
  let closed = false;

  async function notify(signal: AbortSignal) {
    try { await send(messages[latest], signal); }
    catch { /* The final reply is still delivered when the progress update fails. */ }
  }

  return {
    update(activity: WhatsAppActivity) {
      if (closed) return;
      latest = activity;
      // The first verified activity arms one timer. Later events only change its text.
      if (!timer) {
        timer = setTimeout(() => {
          const signal = AbortSignal.timeout(2000);
          const timedOut = new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
          pending = Promise.race([notify(signal), timedOut]);
        }, Math.max(0, due - Date.now()));
        timer.unref();
      }
    },
    async close() {
      closed = true;
      clearTimeout(timer);
      // If Graph is already accepting the update, finish that bounded request before sending the reply.
      await pending;
    },
  };
}
