import assert from "node:assert/strict";
import { test } from "node:test";
import { ShoppingAgent } from "../src/agent/engine.js";
import { TurnStore } from "../src/agent/state.js";
import type { TurnActivity } from "../src/agent/tools.js";
import { acceptedBreadOffer, ambiguousChoice, evaluate, socialConversation } from "../scripts/eval-model.js";
import { add, answer, call, fixtureShop, scripted, search } from "./agent-fixture.js";

const showBreads = () =>
  call("show_products", {
    productIds: ["pain-2", "pain-1"],
    intro: "Voici les deux pains que tu cherchais.",
    continueWithTools: false,
  });

test("activity follows this turn's real shop operation and resets on a personal follow-up", async t => {
  const store = new TurnStore(":memory:");
  t.after(() => store.close());
  const shop = fixtureShop();
  const activities: TurnActivity[] = [];
  const agent = new ShoppingAgent(scripted([
    search(), showBreads(), answer("Je ne peux pas prédire cela. Tu veux m’en parler ?"),
  ]), store);
  const observe = (activity: TurnActivity) => { activities.push(activity); };
  await agent.run("phone", "bread", "Montre-moi deux pains.", shop.gateway, undefined, observe);
  assert.deepEqual(activities, ["thinking", "catalog", "proposals"]);
  activities.length = 0;
  await agent.run("phone", "personal", "Mon père vieillit et je m’inquiète pour lui.", shop.gateway, undefined, observe);
  assert.deepEqual(activities, ["thinking"]);
  assert.deepEqual(shop.writes, []);
});

test("social turns leave the shop untouched, and a purchase after a digression uses the catalog order shown to the customer", async () => {
  await evaluate(scripted([
    answer("Salut ! Ça a l’air d’avoir été une longue journée. Tu veux en parler ?"),
    answer("Tu as 90 minutes devant toi."),
    search(),
    showBreads(),
    answer("On dit « a domani »."),
    add(null, 2),
    answer("J’ai ajouté les deux pains de seigle tranchés."),
  ]), socialConversation);
});

test("the social evaluation detects a needless store lookup even when the basket stays unchanged", async () => {
  await assert.rejects(
    evaluate(scripted([search(), answer("Salut !")]), socialConversation),
    /Consultation Swissdata inattendue/,
  );
});

test("an ambiguous addition asks the customer to choose and only the clarified bread is added", async () => {
  for (const clarification of [
    "Du seigle ou du pain de campagne ?",
    "Dis-moi lequel des deux tu souhaites ajouter.",
  ]) {
    await evaluate(scripted([
      search(),
      showBreads(),
      answer(clarification),
      call("add_cart_item", {
        ref: { productId: null, shownPosition: 1 },
        quantity: 1,
        optionIds: [],
        unitMinCents: null,
        unitMaxCents: null,
        deliveredTotalBelowCents: null,
      }),
      answer("Le pain de campagne est dans ton panier."),
    ]), ambiguousChoice);
  }
});

test("a generic follow-up does not count as resolving the product ambiguity", async () => {
  await assert.rejects(
    evaluate(scripted([
      search(), showBreads(), answer("Puis-je t’aider avec autre chose ?"),
    ]), ambiguousChoice),
    /invité à choisir son pain/,
  );
});

test("the accepted price-offer evaluation requires the write and the full updated basket in the same reply", async () => {
  const accept = (maximum: number | null, message: string) => scripted([
    search(),
    call("add_cart_item", {
      ref: { productId: "pain-fayet", shownPosition: null }, quantity: 1, optionIds: [],
      unitMinCents: null, unitMaxCents: maximum, deliveredTotalBelowCents: null,
    }),
    answer(message),
  ]);
  const complete = "J’ai ajouté le pain complet. Ton panier contient une pizza et un pain complet pour un total de 27,10 CHF.";
  await evaluate(accept(null, complete), acceptedBreadOffer);
  await assert.rejects(evaluate(accept(560, complete), acceptedBreadOffer), /Opérations Swissdata simulées inattendues/);
  await assert.rejects(evaluate(accept(null, "Pain complet ajouté pour 5,60 CHF."), acceptedBreadOffer), /Réponse attendue absente/);
});
