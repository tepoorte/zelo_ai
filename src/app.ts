import express, { type ErrorRequestHandler } from "express";
import { resolve } from "node:path";
import { openTrialClient } from "./budget/trial-client.js";
import type { TrialLedger } from "./budget/trial-ledger.js";
import { ShoppingAgent } from "./agent/engine.js";
import { configuredReasoningMode, OpenAIReasoner } from "./agent/provider.js";
import { ownerKey, TurnError, TurnStore } from "./agent/state.js";
import {
  createChannelRouter,
  type ChannelPrincipal,
  type ChannelOptions,
} from "./channels/index.js";
import {
  SwissdataCommerce,
  CommerceError,
  type CommercePrincipal,
  type SwissdataConfig,
} from "./commerce/index.js";
import { createOrderHistory } from "./commerce/order-history.js";

function identity(p: ChannelPrincipal): CommercePrincipal {
  if (!p.token) throw new TurnError(401, "Reconnecte ton compte pour accéder à ton panier.");
  return { kind: "customer", accessToken: p.token, channel: p.channel,
    customerId: p.channel === "whatsapp" ? p.customerId : undefined };
}
interface AppDependencies {
  openaiFetch?: typeof fetch;
  trialLedger?: TrialLedger;
  swissdataFetch?: typeof fetch;
  login?: ChannelOptions["login"];
  whatsapp?: ChannelOptions["whatsapp"];
}

export function createApp(
  config: NodeJS.ProcessEnv = process.env,
  dependencies: AppDependencies = {},
) {
  const app = express();
  app.disable("x-powered-by");
  const shop: SwissdataConfig = {
    baseUrl: config.SWISSDATA_BASE_URL ?? "",
    apiKey: config.SWISSDATA_API_KEY ?? "",
    shopId: config.SWISSDATA_SHOP_ID ?? "",
    guardedInvoice: config.SWISSDATA_REVIEWED_INVOICE === "true",
    country: config.SWISSDATA_COUNTRY || "CHE",
    storefrontBasketUrl: config.STOREFRONT_BASKET_URL,
  };
  const effort = configuredReasoningMode(config.OPENAI_REASONING_EFFORT);
  const openaiConfigured = Boolean(config.OPENAI_API_KEY?.trim());
  let swissdataConfigured = false;
  try {
    new SwissdataCommerce(shop, { kind: "guest" });
    swissdataConfigured = true;
  } catch {
    /* The configuration status remains available on /ready before provisioning. */
  }
  const rawCheckout = shop.storefrontBasketUrl;
  const checkout =
    rawCheckout && URL.canParse(rawCheckout) ? new URL(rawCheckout) : undefined;
  const checkoutUrl =
    checkout?.protocol === "https:" &&
    !checkout.username &&
    !checkout.password &&
    !checkout.search &&
    !checkout.hash &&
    checkout.pathname.replace(/\/$/, "").endsWith("/checkout")
      ? checkout.href
      : null;
  let trial: ReturnType<typeof openTrialClient> | undefined;
  if (openaiConfigured) {
    try {
      trial = openTrialClient(config.OPENAI_API_KEY!, dependencies.trialLedger, dependencies.openaiFetch);
    } catch {
      console.error("Registre du budget indisponible. Les appels OpenAI sont bloqués.");
    }
  }
  const model = trial
    ? new OpenAIReasoner(trial.client, config.OPENAI_MODEL || "gpt-6.2-sol", effort)
    : undefined;
  const store = new TurnStore(config.ENHANCED_DATA_DIR || ".data");
  const agent = new ShoppingAgent(model, store);
  const service = "zelo-ai-enhanced";
  app.use((_req, res, next) => {
    res.set({
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
    next();
  });
  app.get("/health", (_req, res) => res.json({ ok: true, service }));
  app.get("/ready", (_req, res) => {
    const trialAvailable = Boolean(trial && trial.ledger.status().remainingNanoUsd > 0);
    const ok = trialAvailable && swissdataConfigured;
    res
      .set("Cache-Control", "no-store")
      .status(ok ? 200 : 503)
      .json({
        ok,
        service,
        reasoningMode: effort,
        openaiConfigured,
        voiceConfigured: trialAvailable,
        trialAvailable,
        swissdataConfigured,
        checkoutUrl,
      });
  });
  const gateway = (p: ChannelPrincipal) => {
    if (!swissdataConfigured)
      throw new TurnError(
        503,
        "La boutique Swissdata n’est pas encore configurée.",
      );
    return new SwissdataCommerce(
      shop,
      identity(p),
      dependencies.swissdataFetch,
    );
  };
  app.use(
    createChannelRouter(
      {
        runTurn: async (p, text, id, onActivity, onIntermediate) =>
          agent.run(
            ownerKey(p.channel, p.sessionKey),
            id,
            text,
            swissdataConfigured ? gateway(p) : undefined,
            swissdataConfigured
              ? createOrderHistory(shop, identity(p), dependencies.swissdataFetch)
              : undefined,
            onActivity,
            onIntermediate,
          ),
        readBasket: async (p) => gateway(p).getCart(),
        listConversationPage: async (p, beforeId) => {
          const owner = ownerKey(p.channel, p.sessionKey);
          const page = store.recall(owner, { query: null, beforeId, limit: 6 });
          const messages = page.turns
            .slice()
            .reverse()
            .flatMap((turn) => {
              const full = store.readExchange(owner, turn.id, true);
              return full
                ? [
                    { role: "user" as const, content: full.user },
                    { role: "assistant" as const, content: full.assistant, productPhotos: full.productPhotos },
                  ]
                : [];
            });
          return { messages, nextBeforeId: page.nextBeforeId };
        },
        readConversation: async (p) =>
          store.memory(ownerKey(p.channel, p.sessionKey)).dialogue,
      },
      {
        login: dependencies.login,
        readProductPhoto: swissdataConfigured ? imageUrl =>
          new SwissdataCommerce(shop, { kind: "guest" }, dependencies.swissdataFetch).readProductPhoto(imageUrl) : undefined,
        transcribe: trial?.transcribe,
        whatsapp: { speakReply: trial?.speakReply, ...dependencies.whatsapp },
      },
    ),
  );
  app.use(express.static(resolve("public")));
  const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
    if (err instanceof TurnError) {
      res.status(err.status).json({ ok: false, error: err.message });
      return;
    }
    const status =
      err instanceof CommerceError
        ? err.code === "authentication_required"
          ? 401
          : 502
        : err?.status === 400
          ? 400
          : err?.status === 413
            ? 413
            : 503;
    res
      .status(status)
      .json({
        ok: false,
        error:
          "La demande n’a pas pu être traitée. Vérifie ton compte ou réessaie.",
      });
  };
  app.use(errorHandler);
  return { app, close: () => { store.close(); trial?.ledger.close(); } };
}
