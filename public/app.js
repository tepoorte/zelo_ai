import { setupDictation } from "./dictation.js";
import { readChatReply } from "./chat-stream.js";

const el = id => document.getElementById(id);
const fmt = new Intl.NumberFormat("fr-CH", { style: "currency", currency: "CHF" });
const money = cents => Number.isSafeInteger(cents) ? fmt.format(cents / 100) : "À confirmer";
const pendingKey = principal => "zelo.message.enAttente." + principal;
const state = { principal: null, email: null, busy: false, pending: null, version: 0, cartReq: 0, historyReady: false, historySeq: 0, nextBeforeId: null, loadingEarlier: false, ready: null, shopConfigured: null, voiceConfigured: null, checkout: null };

class ApiError extends Error {
  constructor(status) { super(); this.status = status; }
}

async function api(path, options = {}) {
  const response = await fetch(path, { credentials: "same-origin", cache: "no-store", ...options });
  if (!response.ok) throw new ApiError(response.status);
  return response.json();
}
const post = (path, data, headers = {}) => api(path, {
  method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(data),
});
const show = (key, visible) => { el(key).hidden = !visible; };
const note = (key, value) => { el(key).textContent = value; };
const dictation = setupDictation({
  state: () => state,
  openAccount,
  changed: () => busy(state.busy),
  transcribe: (blob, principal, signal) => api("/ai/transcribe", {
    method: "POST", signal, body: blob,
    headers: { "Content-Type": blob.type, "X-Zelo-Principal": principal },
  }),
});
function busy(value) {
  state.busy = value;
  el("send").disabled = value || !!state.pending || dictation.active;
  el("question").readOnly = !!state.pending || dictation.active;
  el("retry").disabled = value;
  el("composer").setAttribute("aria-busy", String(value));
  dictation.refresh();
}
function preservePending(p) {
  state.pending = p;
  try {
    if (p) sessionStorage.setItem(pendingKey(state.principal), JSON.stringify(p));
    else if (state.principal) sessionStorage.removeItem(pendingKey(state.principal));
  } catch { /* The current tab still holds the exact request ID in memory. */ }
}
function pendingFor(principal) {
  try {
    const saved = JSON.parse(sessionStorage.getItem(pendingKey(principal)) || "null");
    return saved && typeof saved.text === "string" && typeof saved.requestId === "string" ? saved : null;
  } catch { return null; }
}
const photoViewer = el("product-photo-dialog");
function showProductPhoto(photo) {
  const image = el("product-photo-large");
  image.alt = photo.name;
  image.src = photo.imageUrl;
  note("product-photo-title", photo.caption);
  photoViewer.showModal();
}
el("close-product-photo").addEventListener("click", () => photoViewer.close());
photoViewer.addEventListener("close", () => el("product-photo-large").removeAttribute("src"));

function productGallery(photos) {
  const list = document.createElement("ul");
  list.className = "product-gallery";
  list.setAttribute("aria-label", "Photos des produits proposés");
  for (const photo of photos) {
    if (!photo || typeof photo.caption !== "string" || !photo.caption.trim() ||
        typeof photo.name !== "string" || typeof photo.productId !== "string" || typeof photo.imageUrl !== "string") continue;
    const path = /^\/ai\/product-photos\/([A-Za-z0-9_-]{1,100})\/[a-f0-9]{64}$/.exec(photo.imageUrl);
    if (path?.[1] !== photo.productId) continue;
    const item = document.createElement("li");
    const button = document.createElement("button");
    const image = document.createElement("img");
    const caption = document.createElement("span");
    button.type = "button";
    button.setAttribute("aria-haspopup", "dialog");
    button.setAttribute("aria-label", "Agrandir la photo · " + photo.caption);
    button.addEventListener("click", () => showProductPhoto(photo));
    image.alt = "";
    image.loading = "lazy";
    image.decoding = "async";
    image.addEventListener("error", () => item.remove(), { once: true });
    image.src = photo.imageUrl;
    caption.textContent = photo.caption;
    button.append(image, caption);
    item.append(button);
    list.append(item);
  }
  return list;
}
function messageNode(role, value, productPhotos) {
  const item = document.createElement("article");
  item.className = "message " + (role === "user" ? "user" : "assistant");
  const author = document.createElement("strong"), body = document.createElement("p");
  author.textContent = role === "user" ? "Toi" : "Zélo";
  body.textContent = value;
  item.append(author, body);
  if (role === "assistant" && Array.isArray(productPhotos) && productPhotos.length) item.append(productGallery(productPhotos));
  return item;
}
function message(role, value, productPhotos) {
  el("messages").append(messageNode(role, value, productPhotos));
  show("welcome", false); show("ideas", false); show("chat-heading", true);
}
function updateHistoryButton() {
  show("history-controls", !!state.nextBeforeId);
  el("previous-history").disabled = state.loadingEarlier;
  el("previous-history").setAttribute("aria-busy", String(state.loadingEarlier));
}
function resetConversation() {
  if (photoViewer.open) photoViewer.close();
  state.nextBeforeId = null; state.loadingEarlier = false;
  note("history-status", ""); updateHistoryButton();
  el("messages").replaceChildren();
  show("welcome", true); show("ideas", true); show("chat-heading", false);
  show("retry-panel", false); note("turn-status", "");
}
function checkoutVisible() {
  show("checkout", !!state.principal && !!state.checkout);
  if (state.checkout) el("checkout").href = state.checkout;
  else el("checkout").removeAttribute("href");
}
function updateIdentity(identity) {
  const principal = identity?.authenticated ? identity.principal : null;
  if (principal !== state.principal) {
    dictation.reset();
    const previous = state.principal;
    state.version++; state.cartReq++;
    state.principal = principal;
    state.email = principal ? identity.email : null;
    state.historyReady = false;
    state.pending = principal ? pendingFor(principal) : null;
    el("question").value = state.pending?.text || (previous ? "" : el("question").value);
    el("cart-lines").replaceChildren(); show("cart-values", false);
    resetConversation();
    busy(false);
    if (state.pending) {
      note("turn-status", "Une réponse reste à récupérer. Le même message sera vérifié.");
      show("retry-panel", true);
    }
  }
  note("account-label", principal ? "Mon compte" : "Connexion");
  show("login-form", !principal); show("session-info", !!principal); note("email-display", state.email || "");
  show("cart-login", !principal); show("refresh-cart", !!principal); checkoutVisible();
  if (!principal) { note("cart-state", "Connecte-toi pour retrouver tes articles et ta livraison."); show("cart-state", true); }
}
async function whoami() {
  const current = await api("/ai/whoami");
  updateIdentity(current);
  return current;
}
async function history() {
  if (!state.principal) return;
  const version = state.version, sequence = ++state.historySeq;
  state.loadingEarlier = false; updateHistoryButton();
  try {
    const data = await api("/ai/conversation", { headers: { "X-Zelo-Principal": state.principal } });
    if (version !== state.version || sequence !== state.historySeq || !Array.isArray(data.messages)) return;
    resetConversation();
    for (const turn of data.messages) {
      if ((turn.role === "assistant" || turn.role === "user") && typeof turn.content === "string") message(turn.role, turn.content, turn.productPhotos);
    }
    state.nextBeforeId = typeof data.nextBeforeId === "string" && data.nextBeforeId ? data.nextBeforeId : null;
    state.historyReady = true; updateHistoryButton();
    if (state.pending) {
      show("retry-panel", true);
      note("turn-status", "Une réponse reste à récupérer.");
    }
  } catch (err) {
    if (version !== state.version) return;
    if (err.status === 401 || err.status === 412) expire();
    else if (!state.pending) note("turn-status", "L’historique est momentanément indisponible.");
  }
}
async function previousHistory() {
  const before = state.nextBeforeId;
  if (!state.principal || !before || state.loadingEarlier) return;
  const version = state.version, sequence = state.historySeq;
  state.loadingEarlier = true; updateHistoryButton();
  note("history-status", "Chargement…");
  try {
    const page = await api("/ai/conversation?before=" + encodeURIComponent(before), {
      headers: { "X-Zelo-Principal": state.principal },
    });
    if (version !== state.version || sequence !== state.historySeq || before !== state.nextBeforeId) return;
    if (!Array.isArray(page.messages)) throw new Error();
    const fragment = document.createDocumentFragment();
    for (const turn of page.messages) {
      if ((turn.role === "assistant" || turn.role === "user") && typeof turn.content === "string") {
        fragment.append(messageNode(turn.role, turn.content, turn.productPhotos));
      }
    }
    const first = fragment.firstElementChild;
    el("messages").prepend(fragment);
    state.nextBeforeId = typeof page.nextBeforeId === "string" && page.nextBeforeId !== before && page.nextBeforeId
      ? page.nextBeforeId : null;
    note("history-status", "");
    if (first) { first.tabIndex = -1; first.focus({ preventScroll: true }); }
  } catch (err) {
    if (version !== state.version || sequence !== state.historySeq) return;
    if (err.status === 401 || err.status === 412) expire();
    else note("history-status", "Impossible de charger les échanges précédents. Réessaie.");
  } finally {
    if (version === state.version && sequence === state.historySeq) {
      state.loadingEarlier = false; updateHistoryButton();
    }
  }
}
el("previous-history").addEventListener("click", previousHistory);

async function readiness() {
  try {
    // A 503 response still carries useful configuration flags.
    const res = await fetch("/ready", { credentials: "same-origin", cache: "no-store" });
    const data = await res.json();
    state.ready = data.openaiConfigured === true && data.trialAvailable !== false;
    state.voiceConfigured = data.voiceConfigured === true;
    dictation.refresh();
    state.shopConfigured = data.swissdataConfigured === true;
    const url = data.checkoutUrl ? new URL(data.checkoutUrl) : null;
    state.checkout = url && url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash &&
      url.pathname.replace(/\/$/, "").endsWith("/checkout") ? url.href : null;
    checkoutVisible();
    if (data.openaiConfigured === false) note("service", "La conversation sera disponible dès que l’accès à OpenAI sera configuré.");
    else if (data.trialAvailable === false) note("service", "Le budget OpenAI est épuisé, expiré ou momentanément indisponible.");
    else if (data.swissdataConfigured === false) note("service", "Tu peux discuter avec Zélo. Le catalogue et le panier sont momentanément indisponibles.");
    else if (!res.ok) note("service", "L’assistant est momentanément indisponible.");
    else { show("service", false); return; }
  } catch { state.ready = null; note("service", "La disponibilité du service n’a pas pu être vérifiée."); }
  show("service", true);
}
function expire() {
  updateIdentity(null);
  el("question").value = "";
  note("turn-status", "Ta session a expiré. Reconnecte-toi puis vérifie le panier avant une nouvelle modification.");
}
async function basket() {
  if (!state.principal) return;
  if (state.shopConfigured === false) {
    note("cart-state", "Le panier est momentanément indisponible.");
    show("cart-state", true); show("cart-values", false);
    return;
  }
  const n = ++state.cartReq, version = state.version;
  el("refresh-cart").disabled = true;
  try {
    const result = await api("/ai/basket", { headers: { "X-Zelo-Principal": state.principal } });
    if (version !== state.version || n !== state.cartReq) return;
    const cart = result.basket;
    if (!cart || !Array.isArray(cart.lines) || cart.currency !== "CHF") throw new Error();
    el("cart-lines").replaceChildren();
    for (const line of cart.lines) {
      const li = document.createElement("li"), left = document.createElement("div"), qty = document.createElement("small"), amount = document.createElement("span");
      left.textContent = line.name || "Article " + line.productId;
      qty.textContent = "Quantité : " + line.quantity + (line.optionIds?.length ? " · avec option" : "");
      amount.textContent = Number.isSafeInteger(line.unitPriceCents) && Number.isSafeInteger(line.unitPriceCents * line.quantity) ?
        money(line.unitPriceCents * line.quantity) : "À confirmer";
      left.append(qty); li.append(left, amount); el("cart-lines").append(li);
    }
    note("cart-state", cart.lines.length ? "" : "Ton panier est vide."); show("cart-state", !cart.lines.length);
    note("cart-total", money(cart.totalCents));
    el("cart-detail").replaceChildren();
    const payment = { invoice: "Facture", "credit-card": "Carte", twint: "TWINT", other: "Autre" }[cart.paymentMethod];
    for (const [title, value] of [["Livraison", cart.estimatedDeliveryDate], ["Paiement", payment]]) {
      if (!value) continue;
      const term = document.createElement("dt"), detail = document.createElement("dd");
      term.textContent = title; detail.textContent = value; el("cart-detail").append(term, detail);
    }
    show("cart-values", true);
  } catch (err) {
    if (version !== state.version || n !== state.cartReq) return;
    if (err.status === 401 || err.status === 412) { expire(); return; }
    show("cart-values", false); show("cart-state", true); note("cart-state", "Impossible de vérifier le panier pour le moment.");
  } finally { if (version === state.version && n === state.cartReq) el("refresh-cart").disabled = false; }
}
function openAccount() {
  if (dictation.active) dictation.reset();
  note("auth-status", "");
  if (!el("account-dialog").open) el("account-dialog").showModal();
  (state.principal ? el("close-dialog") : el("email")).focus();
}
el("account").addEventListener("click", openAccount);
el("cart-login").addEventListener("click", openAccount);
el("close-dialog").addEventListener("click", () => el("account-dialog").close());
el("account-dialog").addEventListener("close", () => { el("password").value = ""; });
el("refresh-cart").addEventListener("click", basket);
el("login-form").addEventListener("submit", async event => {
  event.preventDefault();
  el("login-submit").disabled = true; note("auth-status", "Connexion en cours…");
  try {
    await post("/ai/login", { username: el("email").value.trim(), password: el("password").value });
    await whoami();
    if (!state.principal) throw new Error();
    el("account-dialog").close();
    await Promise.all([history(), basket()]);
    el("question").focus();
  } catch (err) {
    const loginErrors = {
      400: "Vérifie l’adresse e-mail et le mot de passe saisis.",
      401: "Adresse e-mail ou mot de passe incorrect.",
      503: "Le service de connexion Swissdata est momentanément indisponible. Réessaie dans quelques minutes.",
    };
    note("auth-status", loginErrors[err.status] || "Impossible de terminer la connexion à Zélo. Actualise la page et réessaie.");
  } finally { el("password").value = ""; el("login-submit").disabled = false; }
});
el("logout").addEventListener("click", async () => {
  el("logout").disabled = true;
  try {
    await post("/ai/logout", {});
    preservePending(null); el("question").value = ""; updateIdentity(null);
    el("account-dialog").close(); el("email").value = "";
  } catch { note("auth-status", "La déconnexion a échoué. Réessaie."); }
  finally { el("logout").disabled = false; }
});
for (const idea of document.querySelectorAll("[data-prompt]")) {
  idea.addEventListener("click", () => { if (!state.pending && !dictation.active) { el("question").value = idea.dataset.prompt; el("question").focus(); } });
}
async function deliver(p, retry) {
  const version = state.version;
  const previews = [];
  busy(true); show("retry-panel", false);
  note("turn-status", retry ? "Récupération de la réponse…" : "Zélo prépare sa réponse…");
  try {
    const response = await fetch("/ai/chat", { method: "POST", credentials: "same-origin", cache: "no-store",
      headers: { "Content-Type": "application/json", Accept: "application/x-ndjson",
        "Idempotency-Key": p.requestId, "X-Zelo-Principal": state.principal }, body: JSON.stringify(p) });
    if (!response.ok) throw new ApiError(response.status);
    const reply = await readChatReply(response, p.requestId, text => {
      if (version !== state.version) return;
      const item = messageNode("assistant", text);
      el("messages").append(item);
      previews.push(item);
    });
    if (version !== state.version) return;
    if (typeof reply.message !== "string" || reply.requestId !== p.requestId) throw new Error();
    for (const item of previews) item.remove();
    preservePending(null); el("question").value = ""; note("turn-status", "");
    if (retry || !state.historyReady) {
      // A previous attempt may already appear in server history. Rebuild from the authoritative history.
      state.historyReady = false; await history();
      if (version !== state.version) return;
      const last = el("messages").lastElementChild;
      if (!state.historyReady || !last?.classList.contains("assistant") || last.querySelector("p")?.textContent !== reply.message) {
        message("user", p.text); message("assistant", reply.message, reply.productPhotos);
      }
    } else message("assistant", reply.message, reply.productPhotos);
    if (reply.refreshBasket !== false) await basket();
    if (version === state.version) el("question").focus();
  } catch (err) {
    if (version !== state.version) return;
    if (err.status === 401 || err.status === 412) { expire(); return; }
    if (err.status === 400) {
      preservePending(null); note("turn-status", "Le message n’a pas pu être accepté. Vérifie son contenu.");
      await history();
      return;
    }
    note("turn-status", "La réponse n’a pas été confirmée. Récupère-la pour vérifier le résultat.");
    show("retry-panel", true);
    await basket();
  } finally { if (version === state.version) busy(false); }
}
el("composer").addEventListener("submit", event => {
  event.preventDefault();
  const text = el("question").value.trim();
  if (!text || state.busy || state.pending || dictation.active) return;
  if (!state.principal) { openAccount(); return; }
  if (state.ready === false) {
    readiness(); note("turn-status", "Le service doit être disponible avant l’envoi."); return;
  }
  const bytes = new Uint32Array(4);
  crypto.getRandomValues(bytes);
  const requestId = Array.from(bytes, n => n.toString(16).padStart(8, "0")).join("");
  const p = { text, requestId };
  dictation.reset();
  state.historySeq++; state.loadingEarlier = false; note("history-status", ""); updateHistoryButton();
  preservePending(p); message("user", text); deliver(p, false);
});
el("retry").addEventListener("click", () => { if (state.principal && state.pending && !state.busy) deliver(state.pending, true); });
el("question").addEventListener("keydown", event => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault(); el("composer").requestSubmit();
  }
});

async function start() {
  try { await Promise.all([readiness(), whoami()]); await Promise.all([history(), basket()]); }
  catch { note("turn-status", "La session n’a pas pu être vérifiée. Actualise la page pour réessayer."); }
}
start();
