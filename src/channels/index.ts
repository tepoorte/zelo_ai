import path from "node:path";
import express, { Router } from "express";
import { whatsappOnboardingRoutes } from "./account/integrations/meta/whatsapp-onboarding.routes.js";
import { webRoutes } from "./web.js";
import { whatsappRoutes, type WhatsAppOptions } from "./whatsapp.js";
import type { ChannelAgent, LoginSession, TranscribeAudio } from "./types.js";
import type { ReadProductPhoto } from "../commerce/product-photo.js";

export type { ChannelAgent, ChannelPrincipal } from "./types.js";
export interface ChannelOptions {
  login?: (username: string, password: string) => Promise<LoginSession>;
  transcribe?: TranscribeAudio;
  readProductPhoto?: ReadProductPhoto;
  whatsapp?: WhatsAppOptions;
}

export function createChannelRouter(agent: ChannelAgent, options: ChannelOptions = {}) {
  const router = Router();
  router.use("/ai", webRoutes(agent, options.login, options.transcribe, options.readProductPhoto));
  router.use("/integrations/meta/whatsapp", whatsappRoutes(agent, {
    transcribe: options.transcribe, readProductPhoto: options.readProductPhoto, ...options.whatsapp,
  }));
  router.use("/integrations/meta/whatsapp/onboarding", express.json({ limit: "16kb" }), whatsappOnboardingRoutes());
  router.get(["/inscription-whatsapp", "/inscription-whatsapp.html"], (_req, res) => {
    res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY",
      "Content-Security-Policy": "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'" });
    res.sendFile(path.resolve("public/inscription-whatsapp.html"));
  });
  return router;
}
