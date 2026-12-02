import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import express, { type Request, type Response } from "express";
import { ShoppingAgent } from "../src/agent/engine.js";
import { TurnStore } from "../src/agent/state.js";
import { add, answer, call, fixtureShop, scripted, search } from "../tests/agent-fixture.js";

const port = 3043;
const home = "/demo/";
const cookie = "zelo_demo_locale";
const publicDir = fileURLToPath(new URL("../public/", import.meta.url));
const money = (cents: number | null) => cents === null ? "à vérifier" : (cents / 100).toFixed(2) + " CHF";
const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
type DemoShop = ReturnType<typeof fixtureShop>;
function cartText(shop: DemoShop) {
  const cart = shop.snapshot();
  if (!cart.lines.length) return "Ton panier de démonstration est vide.";
  const items = cart.lines.map(line => line.quantity + " × " + line.name.toLowerCase() +
    (line.optionIds.includes("tranche") ? " tranché" : "")).join(", ");
  return "Ton panier contient " + items + ". Total des articles : " + money(cart.totalCents) + ".";
}

// Only this separate launcher chooses scripted steps. Each call still goes through ShoppingAgent.
const stages = [
  { message: "Salut, je suis crevé aujourd’hui.",
    steps: () => [answer("Salut ! Journée difficile ? Je t’écoute si tu as envie d’en parler.")] },
  { message: "Montre-moi deux pains du catalogue.",
    steps: () => [search(), call("show_products", { productIds: ["pain-2", "pain-1"],
      intro: "Voici les deux pains de notre catalogue de démonstration.", continueWithTools: false })] },
  { message: "Le deuxième me plaît. Au fait, comment dit-on « à demain » en italien ?",
    steps: () => [answer("On dit « a domani » !")] },
  { message: "Alors ajoute-m’en deux du deuxième, tranchés.",
    steps: () => [add(null, 2)] },
  { message: "Qu’y a-t-il dans mon panier maintenant ?",
    steps: () => [call("read_cart", {})] },
];
function newVisit() {
  return { shop: fixtureShop(), store: new TurnStore(":memory:"), stage: 0, busy: false,
    formKey: randomUUID(), lastUsed: Date.now() };
}
const sessions = new Map<string, ReturnType<typeof newVisit>>();
type Visit = ReturnType<typeof newVisit>;
setInterval(() => {
  for (const [id, visit] of sessions) {
    if (!visit.busy && Date.now() - visit.lastUsed > 3600000) { visit.store.close(); sessions.delete(id); }
  }
}, 60000).unref();

function sessionId(req: Request): string | undefined {
  return req.headers.cookie?.split(";").map(part => part.trim()).find(part => part.startsWith(cookie + "="))?.slice(cookie.length + 1);
}
function fresh(res: Response) {
  const id = randomUUID();
  const visit = newVisit();
  sessions.set(id, visit);
  res.cookie(cookie, id, { path: home, httpOnly: true, sameSite: "strict" });
  return visit;
}
function form(action: string, visit: Visit, caption: string, style: string) {
  return '<form method="post" action="' + home + action + '"><input type="hidden" name="key" value="' +
    visit.formKey + '"><button class="' + style + '" type="submit">' + escape(caption) + '</button></form>';
}
function page(visit: Visit) {
  const messages = visit.store.memory("demo").dialogue;
  const cart = visit.shop.snapshot();
  const next = stages[visit.stage];
  const dialogue = messages.map((msg, index) =>
    '<article ' + (index === messages.length - 2 ? 'id="dernier" ' : '') + 'class="message ' + msg.role + '"><strong>' +
    (msg.role === "user" ? "Toi" : "Zélo") + '</strong><p>' + escape(msg.content) + '</p></article>').join("");
  const lines = cart.lines.map(line => '<li><div>' + escape(line.name) +
    (line.optionIds.includes("tranche") ? '<small>Tranché</small>' : '') + '</div><span>' +
    line.quantity + ' × ' + money(line.unitPriceCents) + '</span></li>').join("");
  return `<!doctype html><html lang="fr-CH"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>Zélo · Démo guidée hors ligne</title><link rel="icon" href="/demo/favicon-32x32.png"><link rel="stylesheet" href="/demo/app.css"></head>
    <body><header class="masthead"><div class="shell bar"><div class="brand"><img src="/demo/logo-zelo.svg" width="79" height="35" alt="Zélo"><span>Démo guidée · hors ligne</span></div>
    ${visit.stage ? form("reset", visit, "Recommencer", "account") : ""}</div></header>
    <main class="shell layout"><section class="conversation" aria-label="Conversation de démonstration">
    ${!messages.length ? '<div class="welcome"><div class="welcome-copy"><h1>Du bonjour au panier</h1><p>Envoie les messages proposés. Les réponses sont préparées et le panier se met à jour dans une boutique fictive.</p></div><img class="welcome-photo" src="/demo/welcome.jpg" alt="" width="1600" height="1067"></div>' : '<div id="chat-heading"><h1>Ta conversation avec Zélo</h1></div>'}
    <div id="messages">${dialogue}</div>
    ${next ? '<section class="ideas" aria-label="Message suivant"><h2>Message suivant</h2>' +
      form("step", visit, next.message, "primary") + '</section>' : '<p class="muted">Démonstration terminée. Tu peux recommencer avec un panier vide.</p>'}
    </section><aside class="sidebar"><section class="basket"><div class="panel-title"><h2>Panier de démonstration</h2></div>
    ${cart.lines.length ? '<ul id="cart-lines">' + lines + '</ul>' : '<p id="cart-state" class="muted">Ton panier est vide.</p>'}
    <div class="total"><span>Total des articles</span><strong>${money(cart.totalCents)}</strong></div></section></aside></main></body></html>`;
}

const app = express();
app.disable("x-powered-by");
app.use((req, res, next) => {
  if (!["127.0.0.1:" + port, "localhost:" + port].includes(req.get("host") ?? "")) { res.sendStatus(403); return; }
  res.set({ "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; img-src 'self'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'", "X-Content-Type-Options": "nosniff" });
  next();
});
app.get("/", (_req, res) => res.redirect(home));
for (const [url, file] of Object.entries({ "app.css": "app.css", "logo-zelo.svg": "assets/logo-zelo.svg",
  "welcome.jpg": "assets/welcome.jpg", "favicon-32x32.png": "assets/favicon-32x32.png" })) {
  app.get(home + url, (_req, res) => res.sendFile(file, { root: publicDir }));
}
app.get(home, (req, res) => {
  const visit = sessions.get(sessionId(req) ?? "") ?? fresh(res);
  visit.lastUsed = Date.now();
  res.type("html").send(page(visit));
});
app.use(express.urlencoded({ extended: false, limit: "1kb" }));
app.post([home + "step", home + "reset"], async (req, res, next) => {
  const id = sessionId(req);
  const visit = id && sessions.get(id);
  if (!visit || visit.busy || req.body?.key !== visit.formKey) { res.redirect(303, home); return; }
  if (req.path === home + "reset") {
    visit.store.close(); sessions.delete(id); fresh(res); res.redirect(303, home); return;
  }
  const stage = stages[visit.stage];
  if (!stage) { res.redirect(303, home); return; }
  visit.busy = true;
  try {
    const steps = stage.steps();
    const model = scripted(steps);
    const agent = new ShoppingAgent({
      authorize: model.authorize,
      next: (input, tools) => steps.length ? model.next(input, tools) : Promise.resolve(answer(cartText(visit.shop))),
    }, visit.store);
    await agent.run("demo", "step-" + visit.stage, stage.message, visit.shop.gateway);
    visit.stage++;
    visit.formKey = randomUUID();
    visit.lastUsed = Date.now();
    res.redirect(303, home + "#dernier");
  } catch (error) { next(error); } finally { visit.busy = false; }
});
app.listen(port, "127.0.0.1", () => console.log("Démo guidée locale : http://127.0.0.1:" + port + home));
