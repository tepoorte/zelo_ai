import { createHash, randomBytes, randomUUID } from "node:crypto";
import express, { Router, type Request } from "express";
import axios from "axios";
import { getSwissdataCurrentUser } from "./account/swissdata/whatsapp-onboarding.js";
import { conversationOwner } from "./owner.js";
import { env } from "./account/config/env.js";
import type { ChannelAgent, ChannelPrincipal, LoginSession, TranscribeAudio } from "./types.js";
import type { ReadProductPhoto } from "../commerce/product-photo.js";
import { TrialBudgetError } from "../budget/trial-ledger.js";
import { MAX_AUDIO_BYTES, VoiceInputError } from "../voice/transcribe.js";

const COOKIE = "zelo_ai_sid";
const MAX_SESSION_MS = 24 * 60 * 60_000;

async function loginCustomer(username: string, password: string): Promise<LoginSession> {
  if (!env.swissdataBaseUrl || !env.swissdataApiKey) throw new Error("Swissdata not configured");
  const { data } = await axios.post<{token:string;expires?:string}>("/auth/token", { username, password }, {
    baseURL: env.swissdataBaseUrl, params: { apiKey: env.swissdataApiKey }, timeout: 15_000, maxRedirects: 0,
  });
  if (typeof data.token !== "string" || !data.token) throw new Error("Swissdata authentication failed");
  const account = await getSwissdataCurrentUser(data.token);
  return { token: data.token, expires: data.expires, userId: account.id, email: account.email };
}

function sessionId(req: Request): string {
  const cookie = req.headers.cookie?.split(";").map(item => item.trim()).find(item => item.startsWith(COOKIE + "="));
  return req.header("x-zelo-session-id") || cookie?.slice(COOKIE.length + 1) || "";
}

interface WebSession {
  principal: Extract<ChannelPrincipal, { channel: "web" }>;
  email: string;
  expires: number;
}
function publicPrincipal(current: WebSession): string {
  return createHash("sha256").update(current.principal.sessionKey).digest("hex").slice(0, 24);
}

export function webRoutes(agent: ChannelAgent, login = loginCustomer, transcribe?: TranscribeAudio, readProductPhoto?: ReadProductPhoto) {
  const router = Router();
  const sessions = new Map<string, WebSession>();
  function session(req: Request) {
    const id = sessionId(req);
    const customer = sessions.get(id);
    if (customer && customer.expires <= Date.now()) { sessions.delete(id); return; }
    return customer;
  }
  const cookieOptions = { httpOnly: true, sameSite: "lax" as const, path: "/" };
  function secure(req: Request) { return process.env.NODE_ENV === "production" || req.secure; }
  router.use(express.json({ limit: "32kb" }));
  router.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (req.method === "POST" && req.header("sec-fetch-site") === "cross-site") { res.sendStatus(403); return; }
    next();
  });
  router.post("/login", async (req, res) => {
    const { username, password } = req.body ?? {};
    if (typeof username !== "string" || !username.trim() || username.length > 320 ||
        typeof password !== "string" || !password || password.length > 1024) {
      res.status(400).json({ ok: false, error: "Saisis une adresse électronique et un mot de passe valides." }); return;
    }
    try {
      const credentials = await login(username.trim(), password);
      const upstreamExpiry = credentials.expires ? Date.parse(credentials.expires) : Infinity;
      const expires = Math.min(Date.now() + MAX_SESSION_MS, upstreamExpiry);
      if (!credentials.token || !Number.isFinite(expires) || expires <= Date.now()) throw new Error("Invalid session");
      for (const [id, value] of sessions) if (value.expires <= Date.now()) sessions.delete(id);
      sessions.delete(sessionId(req));
      const id = randomBytes(32).toString("base64url");
      const email = credentials.email || username.trim();
      sessions.set(id, { email, expires,
        principal: { channel: "web", sessionKey: conversationOwner("web", credentials.userId), token: credentials.token } });
      res.cookie(COOKIE, id, { ...cookieOptions, secure: secure(req) });
      res.json({ ok: true, expires: new Date(expires).toISOString(), user: { email } });
    } catch (err) {
      const denied = axios.isAxiosError(err) && err.config?.url === "/auth/token" &&
        err.response?.data?.error === "Invalid username or password";
      res.status(denied ? 401 : 503).json({ ok: false, error: denied ? "Adresse électronique ou mot de passe incorrect." : "Le service de connexion Swissdata est momentanément indisponible. Réessaie dans quelques minutes." });
    }
  });
  router.get("/whoami", (req, res) => {
    const current = session(req);
    res.json({ ok: true, authenticated: Boolean(current), email: current?.email ?? null,
      expires: current ? new Date(current.expires).toISOString() : null,
      principal: current ? publicPrincipal(current) : null });
  });
  router.post("/logout", (req, res) => {
    sessions.delete(sessionId(req));
    res.clearCookie(COOKIE, { ...cookieOptions, secure: secure(req) }); res.json({ ok: true });
  });
  router.use(["/conversation", "/basket", "/chat", "/transcribe"], (req, res, next) => {
    const expected = req.header("x-zelo-principal"), current = session(req);
    if (expected && current && expected !== publicPrincipal(current)) {
      res.status(412).json({ ok: false, error: "Le compte a changé. Actualise la conversation pour continuer." });
      return;
    }
    next();
  });
  router.get("/product-photos/:productId/:photoHash", async (req, res) => {
    if (!session(req)) { res.sendStatus(401); return; }
    if (!readProductPhoto) { res.sendStatus(404); return; }
    try {
      const photo = await readProductPhoto("/ai" + req.path);
      res.set("Cache-Control", "private, max-age=3600").type(photo.mimeType).send(Buffer.from(photo.bytes));
    } catch { res.sendStatus(404); }
  });
  const readRecording = express.raw({ type: () => true, limit: MAX_AUDIO_BYTES, inflate: false });
  router.post("/transcribe", (req, res, next) => {
    if (!session(req)) {
      res.status(401).json({ ok: false, error: "Connecte-toi pour dicter un message." }); return;
    }
    if (!transcribe) {
      res.status(503).json({ ok: false, error: "La dictée est indisponible pour le moment." }); return;
    }
    if (!req.is(["audio/webm", "audio/mp4", "audio/ogg", "audio/wav", "audio/x-wav"])) {
      res.status(415).json({ ok: false, error: "Le format audio de cet enregistrement est incompatible." }); return;
    }
    readRecording(req, res, err => {
      if (err?.type === "entity.too.large") {
        res.status(413).json({ ok: false, error: "L’enregistrement dépasse 16 Mio. Dicte un message plus court." }); return;
      }
      if (err?.type === "encoding.unsupported") {
        res.status(415).json({ ok: false, error: "L’encodage de cet enregistrement est incompatible." }); return;
      }
      next(err);
    });
  }, async (req, res) => {
    const current = session(req);
    if (!current) {
      res.status(401).json({ ok: false, error: "Ta session a expiré. Reconnecte-toi pour dicter un message." }); return;
    }
    try {
      if (!Buffer.isBuffer(req.body) || !req.body.byteLength) {
        res.status(400).json({ ok: false, error: "L’enregistrement est vide." }); return;
      }
      const text = await transcribe!(req.body, req.header("content-type")!);
      if (session(req) !== current) {
        res.status(401).json({ ok: false, error: "Ta session a expiré." }); return;
      }
      res.json({ ok: true, text });
    } catch (err) {
      if (err instanceof VoiceInputError) {
        res.status(err.status).json({ ok: false, error: err.message }); return;
      }
      if (err instanceof TrialBudgetError) {
        res.status(402).json({ ok: false, error: "Le budget OpenAI disponible ne permet pas la dictée." }); return;
      }
      res.status(503).json({ ok: false, error: "La transcription est momentanément indisponible. Tu peux saisir ton message." });
    }
  });
  router.get("/conversation", async (req, res, next) => {
    const current = session(req);
    if (!current) { res.status(401).json({ ok: false, error: "Connecte-toi à ton compte Zélo pour continuer." }); return; }
    const before = req.query.before;
    if (before !== undefined && (typeof before !== "string" || !/^[!-~]{1,256}$/.test(before))) {
      res.status(400).json({ ok: false, error: "La référence de cet échange est invalide." }); return;
    }
    try {
      let page;
      if (agent.listConversationPage) {
        page = await agent.listConversationPage(current.principal, before ?? null);
      } else if (agent.readConversation) {
        page = { messages: before ? [] : await agent.readConversation(current.principal), nextBeforeId: null };
      } else {
        res.status(503).json({ ok: false, error: "La conversation est temporairement indisponible." }); return;
      }
      res.json({ ok: true, messages: page.messages.map(({ role, content, productPhotos }) =>
        ({ role, content, productPhotos: role === "assistant" ? productPhotos : undefined })), nextBeforeId: page.nextBeforeId });
    } catch (err) { next(err); }
  });
  router.get("/basket", async (req, res, next) => {
    const current = session(req);
    if (!current) { res.status(401).json({ ok: false, error: "Connecte-toi à ton compte Zélo pour continuer." }); return; }
    if (!agent.readBasket) { res.status(503).json({ ok: false, error: "Le panier est temporairement indisponible." }); return; }
    try { res.json({ ok: true, basket: await agent.readBasket(current.principal) }); }
    catch (err) { next(err); }
  });
  router.post("/chat", async (req, res, next) => {
    const current = session(req);
    if (!current) { res.status(401).json({ ok: false, error: "Connecte-toi à ton compte Zélo pour continuer." }); return; }
    const text: unknown = req.body?.text;
    const requestId: unknown = req.header("idempotency-key") ?? req.body?.requestId ?? randomUUID();
    if (typeof text !== "string" || !text.trim() || text.length > 5000 ||
        typeof requestId !== "string" || !/^[a-zA-Z0-9._:-]{1,192}$/.test(requestId)) {
      res.status(400).json({ ok: false, error: "Le message ou son identifiant est invalide." }); return;
    }
    try {
      const stream = req.header("accept") === "application/x-ndjson";
      const snapshot = stream ? async (message: string) => {
        if (res.destroyed || !res.writable) throw new Error("Chat disconnected");
        if (!res.headersSent) res.type("application/x-ndjson").set("X-Accel-Buffering", "no");
        await new Promise<void>((resolve, reject) => {
          res.write(JSON.stringify({ type: "snapshot", requestId, message }) + "\n",
            (error) => error ? reject(error) : resolve());
        });
      } : undefined;
      const reply = await agent.runTurn(current.principal, text.trim(), requestId, undefined, snapshot);
      const result = { ok: true, input: text.trim(), requestId, message: reply.message, refreshBasket: reply.refreshBasket,
        productPhotos: reply.productPhotos };
      if (res.headersSent) res.end(JSON.stringify({ type: "final", ...result }) + "\n");
      else res.json(result);
    } catch (error) { next(error); }
  });
  return router;
}
