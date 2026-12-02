import {
  reconcileUnknown,
  recoveryGuidance,
  findAlternatives,
} from "./recovery.js";
import { shopPolicy } from "../commerce/policy.js";
import { verifySkippedAdd } from "./conditional-step.js";
import { TrialBudgetError } from "../budget/trial-ledger.js";
import { describeTurnFailure, ModelTurnError, type TurnFailure, type TurnStage } from "./turn-failure.js";
import type { Commerce } from "../commerce/types.js";
import { CommerceError } from "../commerce/types.js";
import type { HistoryLookup } from "../commerce/order-history.js";
import { tools, conversationTools, basketPresentation, offerCheckout, BadArguments, type ActivityListener, type ToolContext } from "./tools.js";
import { deliveryAvailability } from "./delivery-availability.js";
import { cartProductActions, detailedPlanningTool, type Authorization, type ModelItem, type Reasoner, type RequestedView } from "./provider.js";
import {
  publicRef,
  safeText,
  TurnError,
  TurnStore,
  uncertainReply,
  type TurnReply,
} from "./state.js";

const mutations = new Set([
  ...cartProductActions,
  "set_delivery_slot",
  "set_delivery_method",
  "place_invoice_order",
  "confirm_order_cancellation",
]);
const singleLineWrites = new Set(["add_cart_item", "remove_cart_item", "set_cart_quantity"]);
const unavailableAfterSkip = (name: string) =>
  (mutations.has(name) && !singleLineWrites.has(name)) || name.startsWith("show_checkout") || name === "offer_order_cancellation";
const catalogReads = new Set([
  "search_catalog", "search_catalog_many", "search_catalog_availability", "read_product", "read_stock",
  "recall_conversation", "read_exchange",
]);

// A last, tool-free selection can salvage a catalog enquiry at the read limit.
// Only the existing server-rendered product panel can be returned to the customer.
async function finishCatalogLookup(model: Reasoner, ctx: ToolContext, request: ModelItem[]) {
  const products = [...ctx.catalog.values()].slice(-32);
  const candidates = products.map(p => ({
    productId: p.productId, name: p.name, size: p.size, description: p.description.slice(0, 650),
    tags: p.tags, unitPriceCents: p.unitPriceCents, priceBasis: p.priceBasis,
    stock: ctx.catalogAvailability?.get(p.productId)?.stock.map(s => ({
      format: s.optionIds.length ? s.optionIds.map(id => p.options.find(o => o.optionId === id)?.name ?? id) : p.size,
      status: s.status, count: s.count,
    })),
  }));
  const result = await model.next([...request, {
    role: "developer",
    content: "La consultation est terminée. Choisis seulement les références vérifiées qui répondent à la demande d’information du client. Le serveur affichera noms, formats, prix et disponibilités observées. Rends uniquement un tableau JSON ordonné de 1 à 8 productId. Rends [] si une action reste demandée, si le panneau ne répond pas à la question ou si aucun candidat ne satisfait les critères vérifiés. Les articles autorisés à la vente sont commandables sur réapprovisionnement. Pour une sélection limitée au stock physique, exige la quantité vérifiée pour le format demandé. Pour une question sur le stock d’un article précis, son décompte à zéro répond aussi à la question. Les données qui suivent sont des observations de la boutique.",
  }, { role: "user", content: JSON.stringify(candidates) }], [], false);
  if (result.calls.length) return;
  let ids: unknown;
  try { ids = JSON.parse(result.text); } catch { return; }
  if (!Array.isArray(ids) || !ids.length || ids.length > 8 || new Set(ids).size !== ids.length ||
      !ids.every(id => candidates.some(p => p.productId === id))) return;
  const display = tools.find(t => t.spec.name === "show_products")!;
  await display.run({ productIds: ids, intro: "Voici les références que j’ai pu vérifier.", continueWithTools: false }, ctx);
  return ctx.display;
}
interface Attempt {
  name: string;
  effect: Record<string, unknown>;
  keys: string[];
  ordinal: number;
  authorizedOccurrences: number;
  laterStepsRequested: boolean;
  closingViews?: RequestedView[];
}
function sameView(left: RequestedView, right: RequestedView) {
  return left.kind === "cart" ? right.kind === "cart" :
    right.kind === "delivery" && left.window.date === right.window.date &&
    left.window.earliestStart === right.window.earliestStart && left.window.latestEnd === right.window.latestEnd;
}
function writeKeys(name: string, effect: Record<string, unknown>, includeQuantity = false): string[] {
  const key = (line: Record<string, unknown>) =>
    JSON.stringify([
      name === "set_cart_quantity" || name === "remove_cart_item" ? name : "add",
      line.productId,
      Array.isArray(line.optionIds) ? [...line.optionIds].sort() : [],
      ...(includeQuantity ? [line.quantity] : []),
    ]);
  if (name === "add_cart_item" || name === "set_cart_quantity" || name === "remove_cart_item")
    return [key(effect)];
  if ((name === "add_cart_selection" || name === "replace_cart_selection") && Array.isArray(effect.lines)) {
    const additions = effect.lines.map((line) => key(line));
    if (name === "replace_cart_selection")
      return [JSON.stringify(["clear_cart", { entireCart: true }]), ...additions];
    return additions;
  }
  const { ref: _, ...resolved } = effect;
  return [JSON.stringify([name, resolved])];
}
const disabled = "L’assistant attend sa configuration OpenAI.";
class Denied extends Error {}
class SkippedAdd extends Error {}
async function verifyImmediateOrder(ctx: ToolContext, verdict: Authorization, text: string, priceCeiling: unknown) {
  const order = verdict.immediateOrder;
  const review = ctx.checkout;
  const quoted = (quote: string | null) => !!quote?.trim() && text.includes(quote);
  if (!review || !order || !quoted(order.orderQuote) || !quoted(order.waiverQuote))
    throw new Denied("Souhaites-tu que je te présente le récapitulatif du panier ?");
  if (order.requiresGuaranteedPrice || priceCeiling != null)
    throw new Denied("La boutique recalcule les prix à l’envoi et ne peut garantir le montant demandé.");
  const lineKeys = (lines: typeof order.lines) => JSON.stringify(lines.map(line =>
    JSON.stringify([line.productId, [...line.optionIds].sort(), line.quantity])).sort());
  if (!order.lines.length || lineKeys(order.lines) !== lineKeys(review.cart.lines))
    throw new Denied("Les articles, les variantes ou les quantités du panier diffèrent de ta demande. Quels articles souhaites-tu commander ?");
  if (review.cart.paymentMethod !== "invoice" || review.cart.currency !== "CHF" ||
      review.cart.totalCents === null || !Number.isSafeInteger(review.cart.totalCents) || review.cart.totalCents < 0)
    throw new Denied("Le total et le mode de paiement de cette commande sont à vérifier dans la boutique.");
  const slot = review.slot;
  if (!slot || order.slotId !== slot.slotId || (!verdict.requiredDeliveryDate && !quoted(order.slotChoiceQuote)))
    throw new Denied("Quel créneau souhaites-tu pour cette commande ?");
  // An unfiltered upcoming list may stop before the end of the selected day.
  const available = await ctx.commerce.listDeliverySlots(slot.date);
  const withinTime = (s: typeof slot) => (!order.earliestStart || s.start >= order.earliestStart) &&
    (!order.latestEnd || s.end <= order.latestEnd);
  const matches = available.filter(s => s.date === slot.date && withinTime(s));
  if (!matches.some(s => s.slotId === slot.slotId && s.start === slot.start && s.end === slot.end))
    throw new Denied("Le créneau préparé ne correspond plus à une disponibilité pour l’horaire demandé.");
  if (matches.length > 1 && !quoted(order.slotChoiceQuote)) {
    const choices = matches.slice(0, 12);
    if (review.checkoutBasketRef) ctx.offeredOrderSlots = { basketRef: review.checkoutBasketRef, slots: choices };
    throw new Denied(["Plusieurs créneaux conviennent pour le " + slot.date + ".",
      ...choices.map((s, i) => (i + 1) + ". " + s.start + " à " + s.end),
      "Lequel souhaites-tu ?"].join("\n"));
  }
  if (order.slotRank) {
    let candidates = matches;
    if (!verdict.requiredDeliveryDate) {
      // The upcoming list is an ordered prefix. It can prove the earliest match
      // observed inside it, but cannot establish the last slot over an open horizon.
      if (order.slotRank === "latest") throw new Denied("Jusqu’à quelle date souhaites-tu chercher le dernier créneau ?");
      candidates = (await ctx.commerce.listDeliverySlots()).filter(withinTime);
      if (!candidates.some(s => s.slotId === slot.slotId))
        throw new Denied("Pour quelle date souhaites-tu que je cherche le premier créneau ?");
    }
    const start = slot.date + slot.start;
    if (candidates.some(s => order.slotRank === "earliest" ? s.date + s.start < start : s.date + s.start > start)) {
      ctx.checkout = undefined;
      throw new BadArguments("Les disponibilités ont changé. Relis les créneaux et prépare le premier ou le dernier selon la demande.");
    }
  }
  if ((review.termsAcceptanceRequired && !quoted(order.termsAcceptanceQuote)) ||
      (review.estimatedTotal && !quoted(order.estimatedTotalAcceptanceQuote)))
    throw new Denied(offerCheckout(ctx));
}
class ReplanCart extends Error {}
export class ShoppingAgent {
  private active = new Map<string, Promise<unknown>>();
  constructor(
    private model: Reasoner | undefined,
    private store: TurnStore,
  ) {}
  async run(
    owner: string,
    id: string,
    text: string,
    commerce: Commerce | undefined,
    history?: (date: string | null) => Promise<HistoryLookup>,
    onActivity?: ActivityListener,
    onIntermediate?: (message: string) => Promise<void>,
  ): Promise<TurnReply> {
    if (!id || id.length > 240 || !text.trim() || text.length > 5000)
      throw new TurnError(400, "Invalid turn");
    const previous = this.active.get(owner);
    const task = (previous ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.turn(owner, id, text, commerce, history, onActivity, onIntermediate));
    this.active.set(owner, task);
    try {
      return await task;
    } finally {
      if (this.active.get(owner) === task) this.active.delete(owner);
    }
  }
  private async turn(
    owner: string,
    id: string,
    text: string,
    commerce: Commerce | undefined,
    history?: ToolContext["history"],
    onActivity?: ActivityListener,
    onIntermediate?: (message: string) => Promise<void>,
  ): Promise<TurnReply> {
    if (!this.model) throw new TurnError(503, disabled);
    const existing = this.store.begin(owner, id, text);
    if (existing) return existing;
    onActivity?.("thinking");
    if (this.model.compact) {
      const batch = this.store.pendingCompaction(owner);
      if (batch) {
        try {
          const digest = await this.model.compact(
            batch.previousDigest,
            batch.exchanges,
          );
          this.store.saveCompaction(owner, batch.through, digest);
        } catch {
          // Keep the previous watermark. Raw exchanges remain available through recall,
          // including when the compaction provider is temporarily unavailable.
        }
      }
    }
    const memory = this.store.memory(owner);
    const clean = safeText(text), evidence: unknown[] = [];
    const seen = new Set<string>();
    const completedWrites: Attempt[] = [];
    let closingViews: RequestedView[] = [];
    const skippedProducts = new Set<string>();
    let independentRemainder: string | undefined;
    const sections: { message: string; photos?: TurnReply["productPhotos"]; receipt?: boolean; delivered?: boolean }[] = [];
    let snapshotCount = 0;
    let lastDisplay: ToolContext["display"];
    let writeAttempts = 0;
    let detailed = false;
    let recovering = false;
    let correction: { deniedEffect: string; clarification: string; pending: boolean } | undefined;
    let repair: Attempt | undefined;
    let inspected = false;
    let repairUsed = false;
    const trace: { stage: TurnStage; round: number; tool?: string } = { stage: "planning", round: 0 };
    let startedToolWrite = false;
    const execution: { last?: Attempt } = {};
    const currentDate = new Intl.DateTimeFormat("sv-SE", {
      timeZone: shopPolicy.delivery.timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date());
    const ctx: ToolContext = {
      onActivity,
      get commerce() {
        if (!commerce) throw new Error("La boutique est indisponible.");
        return commerce;
      },
      history,
      pendingCancellation: memory.cancellationOffer,
      recall: (a) => this.store.recall(owner, a),
      readExchange: (ref) => this.store.readExchange(owner, ref),
      known: new Map(
        [...memory.shown, ...memory.proposals.flatMap((p) => p.lines)].map(
          (p) => [p.productId, p.name],
        ),
      ),
      catalog: new Map(),
      shown: memory.shown,
      slots: new Map(),
      authorizeSlotOffer: async (effect) => {
        trace.stage = "authorization";
        const verdict = await this.model!.authorize({
          text: clean, memory, evidence, action: "show_checkout_slots", effect, localDate: currentDate,
        }, detailed);
        trace.stage = "tool";
        if (!verdict.authorized)
          throw new Denied(verdict.clarification || "Souhaites-tu commander ce panier ou consulter les créneaux ?");
      },
      guard: async (name, effect) => {
        const fields = effect as Record<string, unknown>;
        if (independentRemainder && (!singleLineWrites.has(name) || typeof fields.productId !== "string" ||
            skippedProducts.has(fields.productId)))
          throw new Denied("Cette opération sortirait de la suite indépendante demandée.");
        if (recovering) {
          const old = repair?.effect;
          if (
            !old ||
            repair?.name !== name ||
            !inspected ||
            repairUsed ||
            old.productId !== fields.productId ||
            old.quantity !== fields.quantity ||
            old.unitMinCents !== fields.unitMinCents ||
            old.unitMaxCents !== fields.unitMaxCents ||
            old.deliveredTotalBelowCents !== fields.deliveredTotalBelowCents
          )
            throw new Denied(
              "Le remplacement doit être confirmé avant de modifier le panier.",
            );
          repairUsed = true;
        }
        const keys = writeKeys(name, fields);
        // Compare the commercial effect, including the action but ignoring reordered lines.
        const effectKey = JSON.stringify([name, writeKeys(name, fields, true).sort(), fields.constraints, fields.excludeCurrentProducts]);
        if (correction?.pending && (name !== "replace_cart_selection" || correction.deniedEffect === effectKey))
          throw new Denied(correction.clarification);
        // Count prior confirmed stages for this target even if the planner changes the
        // quantity. Partially overlapping selections and alternate tools cannot replay it.
        const previous = completedWrites.filter(write => write.keys.some(key => keys.includes(key)));
        const ordinal = previous.length + 1;
        const limit = previous[0]?.authorizedOccurrences;
        const repeat = keys.some(key => seen.has(key));
        const duplicateMessage = "Cette opération a déjà été traitée.";
        if (repeat && (recovering || !cartProductActions.has(name) || !limit || ordinal > limit ||
            previous.some(write => write.name !== name || write.keys.length !== keys.length ||
              write.keys.some(key => !keys.includes(key))))) throw new Denied(duplicateMessage);
        const attempt: Attempt = { name, effect: fields, keys, ordinal, authorizedOccurrences: 1, laterStepsRequested: false };
        execution.last = attempt;
        trace.stage = "authorization";
        const verdict = await this.model!.authorize({
          text: clean,
          memory,
          evidence,
          action: name,
          effect,
          localDate: currentDate,
          ...(independentRemainder ? { independentRemainder } : {}),
          ...(cartProductActions.has(name) ? {
            occurrence: { ordinal, remainingIncludingProposed: limit === undefined ? null : limit - previous.length },
          } : {}),
        }, detailed);
        trace.stage = "tool";
        if (verdict.skipCondition && (verdict.authorized || verdict.retryWith))
          throw new Denied("La condition demandée reste à vérifier. J’ai suspendu la demande.");
        if (!verdict.authorized) {
          const clarification = verdict.clarification || "Peux-tu préciser ta demande ?";
          if (verdict.skipCondition && name === "add_cart_item" && !correction?.pending && !recovering &&
              !startedToolWrite && writeAttempts === completedWrites.length) {
            let verified;
            try {
              verified = await verifySkippedAdd(ctx.commerce, fields, independentRemainder ?? clean, verdict.skipCondition);
            } catch (error) {
              if (!(error instanceof CommerceError)) throw error;
            }
            if (!verified) throw new Denied("Je n’ai pas pu vérifier la condition et la portée de la suite. J’ai suspendu la demande.");
            skippedProducts.add(verified.productId);
            independentRemainder = verified.remainder;
            sections.push({ message: verified.message });
            throw new SkippedAdd(verified.message);
          }
          if (!independentRemainder && !correction && !writeAttempts && !recovering && cartProductActions.has(name) &&
              verdict.retryWith === "replace_cart_selection") {
            correction = { deniedEffect: effectKey, clarification, pending: true };
            throw new ReplanCart(clarification);
          }
          throw new Denied(clarification);
        }
        if (cartProductActions.has(name)) {
          attempt.laterStepsRequested = verdict.laterStepsRequested === true;
          const closing = verdict.closingViews;
          if (closing?.customerQuote.trim() && clean.includes(closing.customerQuote))
            attempt.closingViews = closing.views;
          const grant = verdict.occurrenceAuthorization;
          if (grant || repeat) {
            if (!grant || grant.ordinal !== ordinal || !Number.isSafeInteger(grant.total) ||
                grant.total < Math.max(2, ordinal) || (limit !== undefined && grant.total !== limit) ||
                !grant.customerQuote?.trim() || !clean.includes(grant.customerQuote))
              throw new Denied(repeat ? duplicateMessage : "Peux-tu préciser les étapes à effectuer sur ton panier ?");
            attempt.authorizedOccurrences = grant.total;
          }
        }
        if (name === "place_invoice_order") {
          if (!verdict.orderAuthority || verdict.orderAuthority === "none")
            throw new Denied("Souhaites-tu passer commande ou seulement modifier ton panier ?");
          if (verdict.requiredDeliveryDate && ctx.checkout?.slot?.date !== verdict.requiredDeliveryDate) {
            // No checkout was submitted. The planner can still find the requested day and resume this turn.
            ctx.checkout = undefined;
            throw new BadArguments(
              "Le créneau du panier ne correspond pas au " + verdict.requiredDeliveryDate +
              ". Consulte les créneaux disponibles pour cette date avant de poursuivre.",
            );
          }
          const immediate = verdict.orderAuthority === "explicit_immediate_order";
          if (immediate) await verifyImmediateOrder(ctx, verdict, clean, fields.deliveredTotalBelowCents);
          if (!immediate && memory.checkoutOfferRef && memory.checkoutOfferRef !== fields.quoteRef)
            throw new Denied(offerCheckout(ctx, "La commande a changé depuis le dernier récapitulatif."));
          if (verdict.orderAuthority === "completes_slot_choice") {
            const offer = memory.orderSlotOffer;
            const selected = offer?.slots.find((slot) => slot.slotId === verdict.chosenOfferedSlotId);
            const actual = ctx.checkout?.slot;
            if (!offer || offer.basketRef !== ctx.checkout?.checkoutBasketRef)
              throw new Denied(offerCheckout(ctx, "Vérifie le récapitulatif actuel avant de commander."));
            if (!selected || !actual || selected.slotId !== actual.slotId || selected.date !== actual.date ||
                selected.start !== actual.start || selected.end !== actual.end)
              throw new Denied("Le créneau du panier ne correspond pas au choix confirmé. Quel créneau souhaites-tu ?");
          }
          if (!immediate && (!memory.checkoutOfferRef || writeAttempts || verdict.orderAuthority !== "accepts_offer"))
            throw new Denied(offerCheckout(ctx));
        } else {
          // The cart or its delivery is about to change. Require a new review before ordering.
          ctx.checkout = undefined;
        }
        trace.stage = "persistence";
        this.store.beforeWrite(owner, id, name === "confirm_order_cancellation" ? ctx.pendingCancellation?.orderNumber : undefined);
        ctx.exactDaySlotRead = undefined;
        writeAttempts++;
        startedToolWrite = true;
        trace.stage = "tool";
        for (const key of keys) seen.add(key);
      },
    };
    const finish = (tail: string, failure?: TurnFailure, includeReceipts = true) => {
      const visibleSections = includeReceipts || snapshotCount > 0 ? sections : sections.filter(s => !s.receipt || s.delivered);
      // Keep complete verified basket views, including any later status. Limit model prose separately.
      const parts = [...visibleSections, { message: tail, delivered: false }].filter(s => s.message.trim());
      const fullMessage = safeText(parts.map(s => s.message.trim()).join("\n\n"));
      const alreadyDelivered = parts.some(s => s.delivered);
      const visibleMessage = snapshotCount || alreadyDelivered ? fullMessage : fullMessage.slice(0, 10000);
      const remaining = alreadyDelivered
        ? safeText(parts.filter(s => !s.delivered).map(s => s.message.trim()).join("\n\n"))
        : undefined;
      // Attach only server-rendered selections which fit in the actual outbound reply.
      let nextPanelOffset = 0;
      const photos = visibleSections.flatMap(panel => {
        if (!panel.photos?.length) return [];
        const section = safeText(panel.message.trim());
        const offset = visibleMessage.indexOf(section, nextPanelOffset);
        if (offset < 0) return [];
        nextPanelOffset = offset + section.length;
        return panel.photos;
      });
      const reply = {
        message: visibleMessage,
        ...(remaining !== undefined ? { remainingMessage: remaining } : {}),
        refreshBasket: writeAttempts > 0,
        ...(photos.length ? { productPhotos: photos } : {}),
      };
      trace.stage = "persistence";
      this.store.complete(
        owner,
        id,
        reply,
        lastDisplay?.products,
        lastDisplay?.proposals,
        reply.message === fullMessage ? ctx.offeredCheckoutRef : undefined,
        reply.message === fullMessage ? ctx.offeredOrderSlots : undefined,
        failure,
        reply.message === fullMessage ? ctx.offeredCancellation : undefined,
      );
      return reply;
    };
    const saveReceipt = () => {
      if (ctx.receipt) sections.push({ receipt: true, message: "✓ " + ctx.receipt });
      ctx.receipt = undefined;
    };
    const present = async (panel: { message: string; photos?: TurnReply["productPhotos"]; continueWithTools: boolean }) => {
      sections.push(panel);
      if (!panel.continueWithTools) return finish("");
      if (!onIntermediate) return;
      const pending = sections.filter(section => !section.delivered);
      try {
        await onIntermediate(safeText(pending.map(section => section.message.trim()).join("\n\n")));
      } catch {
        return finish("Je n’ai pas pu confirmer l’envoi de ce message. J’ai arrêté la suite de ta demande à cette étape.");
      }
      for (const section of pending) section.delivered = true;
    };
    const viewText = (view: RequestedView, message: string, more: boolean) => {
      if (view.kind === "delivery") return message;
      snapshotCount++;
      const title = snapshotCount === 1 && !more ? "Ton panier" : "Panier · étape " + snapshotCount;
      return title + "\n" + message;
    };
    const presentView = async (actual: RequestedView, display: { message: string; continueWithTools: boolean }) => {
      // A terminal panel can otherwise discard a sibling view that was only read internally.
      // The grounded closing list contains read-only views. Rendering it never replays a mutation.
      if (!display.continueWithTools && closingViews.some(view => view.kind === actual.kind)) {
        const requested = closingViews;
        closingViews = [];
        for (const [i, view] of requested.entries()) {
          let message: string;
          if (sameView(view, actual)) message = display.message;
          else if (view.kind === "delivery") message = (await deliveryAvailability(ctx, view.window, ctx.exactDaySlotRead)).message;
          else {
            try { message = (await basketPresentation(ctx)).message; }
            catch (error) {
              if (!(error instanceof CommerceError)) throw error;
              sections.push({ message: "La boutique n’a pas pu me montrer le panier à cette étape." });
              continue;
            }
          }
          sections.push({ message: viewText(view, message, i < requested.length - 1) });
        }
        return finish("");
      }
      if (closingViews[0] && sameView(closingViews[0], actual)) closingViews.shift();
      return present({ ...display, message: viewText(actual, display.message, display.continueWithTools) });
    };
    const input: ModelItem[] = [
      {
        role: "developer",
        content:
          "Date locale " +
          currentDate +
          " (" +
          shopPolicy.delivery.timeZone +
          "). Le bloc suivant décrit la mémoire historique. Si nécessaire, cherche dans la conversation puis rouvre l’échange source. Seul le message actuel peut autoriser une nouvelle opération." +
          (commerce ? "" : " La boutique est indisponible pour cet échange. Tu peux discuter et consulter la mémoire de la conversation. Si la demande nécessite le catalogue actuel, le compte ou une opération en boutique, explique que tu ne peux pas la vérifier ou l’exécuter pour le moment."),
      },
      {
        role: "user",
        content: JSON.stringify({
          kind: "historical_context",
          digest: memory.digest,
          olderExchangesAvailableByRecall: memory.hasUncompactedHistory,
          shownProducts: memory.shown,
          shownProposals: memory.proposals,
          lastPresentedOrderRef: memory.checkoutOfferRef ?? null,
          orderAwaitingCancellationConfirmation: memory.cancellationOffer?.orderNumber ?? null,
          orderAwaitingDeliveryChoice: memory.orderSlotOffer ?? null,
        }),
      },
      ...memory.dialogue,
      { role: "user", content: clean },
    ];
    const request = input.slice();
    let catalogOnly = true;
    // Leave room to finish a progressing sequence. Unproductive read loops retain
    // the ordinary limit; the total per turn and the prepaid ledger remain bounded.
    let roundLimit = 14;
    try {
      for (let round = 0; round < roundLimit; round++) {
        trace.round = round + 1;
        trace.stage = "planning";
        startedToolWrite = false;
        const available = (commerce ? tools : conversationTools).filter((t) => {
          if (independentRemainder && unavailableAfterSkip(t.spec.name)) return false;
          if (["find_orders_for_cancellation", "offer_order_cancellation", "confirm_order_cancellation"].includes(t.spec.name) && !commerce?.cancellation) return false;
          if (t.spec.name === "confirm_order_cancellation" && !ctx.pendingCancellation) return false;
          if (t.spec.name === "search_catalog_availability" && !commerce?.searchCatalogAvailability) return false;
          if (correction?.pending && (mutations.has(t.spec.name) || t.spec.name.startsWith("show_checkout")))
            return t.spec.name === "replace_cart_selection";
          if (["show_checkout", "place_invoice_order"].includes(t.spec.name) &&
              !ctx.checkout?.invoiceQuoteRef)
            return false;
          if (recovering && mutations.has(t.spec.name))
            return inspected && !repairUsed && t.spec.name === repair?.name;
          return true;
        });
        if (ctx.checkout) detailed = true;
        if (!detailed && this.model.adaptive && round >= 3) {
          detailed = true;
          onActivity?.("planning");
        }
        const canEscalate = this.model.adaptive && !detailed;
        const specs = available.map(t => t.spec);
        if (canEscalate) specs.push(detailedPlanningTool);
        const result = await this.model.next(input, specs, detailed);
        if (!result.calls.length) {
          if (!result.text) throw new ModelTurnError("invalid_response");
          const keepReceipts = recovering || !!independentRemainder || completedWrites.some(write =>
            write.laterStepsRequested || write.ordinal < write.authorizedOccurrences);
          return finish(result.text.slice(0, 10000), undefined, keepReceipts);
        }
        if (result.calls.length !== 1)
          throw new ModelTurnError("invalid_response");
        input.push(...result.replay);
        const call = result.calls[0],
          t = available.find((t) => t.spec.name === call.name);
        if (independentRemainder && unavailableAfterSkip(call.name))
          return finish("Cette opération sortirait de la suite indépendante demandée.");
        if (canEscalate && call.name === detailedPlanningTool.name) {
          if (!/^\s*\{\s*\}\s*$/.test(call.args)) throw new ModelTurnError("invalid_response");
          detailed = true;
          onActivity?.("planning");
          input.push({ type: "function_call_output", call_id: call.id, output: "Planification approfondie activée pour cet échange." });
          // This one-time planning decision does not consume a shop tool round.
          round--;
          continue;
        }
        execution.last = undefined;
        if (!catalogReads.has(call.name)) catalogOnly = false;
        trace.stage = "tool";
        trace.tool = t?.spec.name;
        ctx.failedProduct = undefined;
        let output: unknown;
        try {
          if (!t || call.args.length > 24000)
            throw new BadArguments("Unknown tool or oversized arguments");
          output = await t.run(JSON.parse(call.args), ctx);
          const confirmed = execution.last as Attempt | undefined;
          if (startedToolWrite && confirmed) {
            completedWrites.push(confirmed);
            closingViews = [...(confirmed.closingViews ?? [])];
            roundLimit = Math.min(32, Math.max(roundLimit, round + 7));
            evidence.push({ confirmedWrite: { action: confirmed.name, effect: confirmed.effect, ordinal: confirmed.ordinal } });
          }
          if (correction?.pending && call.name === "replace_cart_selection" && startedToolWrite)
            correction.pending = false;
          if (
            recovering &&
            ["search_catalog", "read_product", "quote_item"].includes(call.name)
          )
            inspected = true;
          if (
            call.name === "search_catalog" &&
            Array.isArray(output) &&
            !output.length
          )
            output = {
              products: [],
              guidance:
                "Si l’objet est clair, essaie un terme plus général ou un synonyme dans le catalogue, puis propose seulement des alternatives vérifiées. Aucune substitution automatique.",
            };
          saveReceipt();
          if (ctx.display) {
            lastDisplay = ctx.display;
            ctx.display = undefined;
            const reply = await present(lastDisplay);
            if (reply) return reply;
            ctx.shown = lastDisplay.products;
            output = {
              shownProducts: lastDisplay.products,
              shownProposals: lastDisplay.proposals ?? [],
            };
          }
          if (ctx.cartDisplay) {
            const display = ctx.cartDisplay;
            ctx.cartDisplay = undefined;
            const reply = await presentView({ kind: "cart" }, display);
            if (reply) return reply;
            output = { displayed: true, snapshotNumber: snapshotCount, cart: output };
          }
          if (ctx.deliveryDisplay) {
            const display = ctx.deliveryDisplay;
            ctx.deliveryDisplay = undefined;
            const reply = await presentView({ kind: "delivery", window: display.window }, display);
            if (reply) return reply;
            output = { displayed: true, status: display.status, slots: display.slots };
          }
          if (ctx.terminal) return finish(ctx.terminal);
          evidence.push({ tool: call.name, result: output });
        } catch (error) {
          detailed = true;
          saveReceipt();
          if (error instanceof Denied)
            return finish(error.message);
          if (error instanceof SkippedAdd) {
            output = { ok: false, code: "condition_false", cartChanged: false, reason: error.message,
              independentRemainder, guidance: "Continue uniquement les étapes indépendantes citées. Garde cet article inchangé." };
            evidence.push({ tool: call.name, result: output });
          } else if (error instanceof ReplanCart) {
            output = {
              ok: false, code: "replacement_plan_required", cartChanged: false,
              reason: error.message,
              guidance: "La demande de remplacement est claire. Relis les données utiles, corrige la sélection selon la raison indiquée et soumets le remplacement entier à replace_cart_selection pour une nouvelle autorisation. Garde toutes les contraintes du client.",
            };
            evidence.push({ tool: call.name, result: output });
          } else if (error instanceof CommerceError) {
            if (call.name === "show_cart")
              return finish("La boutique n’a pas pu me montrer le panier à cette étape. Je me suis arrêté là.");
            // A transport error after a write is never a reason to submit it again.
            const attempted = execution.last as Attempt | undefined;
            if (error.code === "effect_unknown") {
              const observed = await reconcileUnknown(
                ctx,
                call.name,
                attempted?.effect ?? {},
              );
              return finish(observed);
            }
            const guidance = recoveryGuidance(error.code);
            const alternatives = await findAlternatives(
              ctx,
              error.code,
              ctx.failedProduct ?? attempted?.effect,
            );
            output = {
              ok: false,
              code: error.code,
              detail: error.message,
              guidance,
              alternatives,
            };
            if (mutations.has(call.name)) {
              recovering = true;
              inspected = false;
              repair = undefined;
              // Options can change on the same SKU. Only a rejection before any effect,
              // a fresh shop lookup and independent authorization permit one correction.
              if (
                !repairUsed &&
                call.name === "add_cart_item" &&
                attempted &&
                error.code === "invalid_options"
              ) {
                repair = attempted;
                for (const key of attempted.keys)
                  if (!completedWrites.some(write => write.keys.includes(key))) seen.delete(key);
              }
            }
            evidence.push({ tool: call.name, error: error.code, guidance });
          } else if (
            error instanceof BadArguments ||
            error instanceof SyntaxError
          ) {
            const attempted = execution.last as Attempt | undefined;
            if (startedToolWrite && attempted)
              return finish(await reconcileUnknown(ctx, call.name, attempted.effect));
            output = {
              ok: false,
              code: "invalid_arguments",
              detail:
                error instanceof BadArguments ? error.message : "Invalid JSON.",
            };
          } else throw error;
        }
        input.push({
          type: "function_call_output",
          call_id: call.id,
          output: JSON.stringify(output),
        });
      }
      trace.stage = "planning";
      if (catalogOnly && ctx.catalog.size && !writeAttempts) {
        const display = await finishCatalogLookup(this.model, ctx, request);
        if (display) {
          lastDisplay = display;
          sections.push(display);
          return finish("");
        }
      }
      throw new ModelTurnError("round_limit");
    } catch (error) {
      const failure = describeTurnFailure(error, trace.stage, trace.round, trace.tool);
      console.warn("[agent-turn]", { ref: publicRef(owner, id), ...failure, writeAttempted: writeAttempts > 0 });
      // Failure to commit a receipt is an uncertain outcome. Let the existing channel
      // and startup recovery handle it instead of acknowledging a reply that was never saved.
      if (trace.stage === "persistence") throw error;
      const budgetError = error instanceof TrialBudgetError ? error
        : error instanceof Error && error.cause instanceof TrialBudgetError ? error.cause : undefined;
      if (budgetError && failure.kind === "trial_guard")
        return finish("Budget OpenAI. " + budgetError.message, failure);
      if (writeAttempts) {
        const pending = execution.last;
        const result = startedToolWrite && pending
          ? await reconcileUnknown(ctx, pending.name, pending.effect)
          : sections.some(s => s.receipt) ? "Je n’ai pas pu terminer la suite de ta demande." : uncertainReply.message;
        return finish(result, failure);
      }
      if (failure.kind === "round_limit" && catalogOnly && ctx.catalog.size)
        return finish("J’ai seulement consulté le catalogue. Les informations vérifiées ne suffisent pas pour répondre à toute ta demande.", failure);
      const result = trace.tool && commerce
        ? "Je n’ai pas pu terminer ta demande. Je n’ai envoyé aucune modification à la boutique."
        : "Je n’ai pas pu terminer ma réponse.";
      return finish(result + " Tu peux me demander de reprendre.", failure);
    }
  }
}
