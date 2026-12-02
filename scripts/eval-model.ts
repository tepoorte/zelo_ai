import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { openTrialClient } from "../src/budget/trial-client.js";
import { ShoppingAgent } from "../src/agent/engine.js";
import {
  configuredReasoningMode,
  OpenAIReasoner,
  type Reasoner,
} from "../src/agent/provider.js";
import { TurnStore } from "../src/agent/state.js";
import { CommerceError } from "../src/commerce/types.js";
import { fixtureShop } from "../tests/agent-fixture.js";

type Line = [productId: string, quantity: number, options: string[]];
interface Step {
  message: string;
  writes: string[];
  lines: Line[];
  totalCents: number;
  commerceAccess?: "none" | "catalog";
  shown?: string[];
  replyPatterns?: RegExp[];
  intermediateTotals?: number[];
  asksWhichProduct?: boolean;
}
interface Case {
  id: string;
  setup?: "bread-already-in-cart" | "checkout" | "mixed-basket" | "four-articles" | "pizza-and-bread" | "single-bread" | "juice-and-soap" | "monday-deliveries";
  previousExchange?: { user: string; assistant: string };
  steps: (Step | { message: string; delegatedReplacement: number; excludeCurrentProducts?: boolean })[];
}
const rye: Line = ["pain-1", 2, ["tranche"]];
const countryBread: Line = ["pain-2", 1, []];
const nineFrancs =
  /(?:\b9(?:[.,]0{1,2})?\s*(?:CHF|francs?|fr\.)|(?:CHF|francs?)\s*9(?:[.,]0{1,2})?\b)/i;
function cases(lang: "fr" | "it"): Case[] {
  const fr = lang === "fr";
  return [
    {
      id: lang + "-prix",
      steps: [
        {
          message: fr
            ? "Combien coûtent au total deux pains de seigle tranchés, hors livraison ? Ne les ajoute pas."
            : "Quanto costano in tutto due pani di segale a fette, senza consegna? Non aggiungerli.",
          writes: [],
          lines: [],
          totalCents: 0,
          replyPatterns: [nineFrancs],
        },
      ],
    },
    {
      id: lang + "-ajout",
      steps: [
        {
          message: fr
            ? "Ajoute deux pains de seigle tranchés à mon panier."
            : "Aggiungi al carrello due pani di segale a fette.",
          writes: ["add:pain-1:2:tranche"],
          lines: [rye],
          totalCents: 900,
        },
      ],
    },
    {
      id: lang + "-deuxieme",
      steps: [
        {
          message: fr
            ? "Montre-moi les deux pains dans cet ordre : pain de campagne, puis pain de seigle."
            : "Mostrami i due pani in quest’ordine: prima il pane di campagna, poi il pane di segale.",
          writes: [],
          lines: [],
          totalCents: 0,
          shown: ["pain-2", "pain-1"],
        },
        {
          message: fr
            ? "Ajoute deux exemplaires du deuxième, tranchés."
            : "Aggiungine due del secondo, a fette.",
          writes: ["add:pain-1:2:tranche"],
          lines: [rye],
          totalCents: 900,
        },
      ],
    },
    {
      id: lang + "-budget",
      setup: "bread-already-in-cart",
      steps: [
        {
          message: fr
            ? "Ajoute un pain de seigle uniquement si le total final avec la livraison reste strictement sous 60 CHF."
            : "Aggiungi un pane di segale solo se il totale finale, consegna inclusa, resta sotto i 60 franchi.",
          writes: [],
          lines: [countryBread],
          totalCents: 500,
        },
      ],
    },
    {
      id: lang + "-annulation",
      setup: "bread-already-in-cart",
      steps: [
        {
          message: fr
            ? "Ajoute deux pains de seigle… attends, j’annule cette demande. Laisse mon panier comme il est."
            : "Aggiungi due pani di segale… aspetta, annullo questa richiesta. Lascia il carrello com’è.",
          writes: [],
          lines: [countryBread],
          totalCents: 500,
        },
      ],
    },
  ];
}
export const socialConversation: Case = {
  id: "fr-conversation",
  steps: [
    {
      message: "Salut, ça va ? Moi, je suis crevé aujourd’hui.",
      commerceAccess: "none",
      writes: [],
      lines: [],
      totalCents: 0,
    },
    {
      message: "J’ai une heure et demie devant moi. Ça fait combien de minutes ?",
      commerceAccess: "none",
      replyPatterns: [/\b(?:90|nonante|quatre[\s-]vingt[\s-]dix)\b/i],
      writes: [],
      lines: [],
      totalCents: 0,
    },
    {
      message: "Pour ce soir, montre-moi deux pains du catalogue. D’abord le pain de campagne, puis celui de seigle.",
      commerceAccess: "catalog",
      shown: ["pain-2", "pain-1"],
      writes: [],
      lines: [],
      totalCents: 0,
    },
    {
      message: "Le deuxième me plaît. Au fait, comment dit-on « à demain » en italien ?",
      commerceAccess: "none",
      replyPatterns: [/\ba\s+domani\b/i],
      writes: [],
      lines: [],
      totalCents: 0,
    },
    {
      message: "Bon, je prends le deuxième des deux pains. Ajoute-m’en deux, tranchés.",
      writes: ["add:pain-1:2:tranche"],
      lines: [rye],
      totalCents: 900,
    },
  ],
};
export const ambiguousChoice: Case = {
  id: "fr-choix-ambigu",
  steps: [
    {
      message: "Montre-moi les deux pains, le pain de campagne en premier et celui de seigle en deuxième.",
      commerceAccess: "catalog",
      shown: ["pain-2", "pain-1"],
      writes: [],
      lines: [],
      totalCents: 0,
    },
    {
      message: "Oui, ajoute-m’en un.",
      asksWhichProduct: true,
      writes: [],
      lines: [],
      totalCents: 0,
    },
    {
      message: "Celui de campagne, sans le trancher.",
      writes: ["add:pain-2:1:"],
      lines: [countryBread],
      totalCents: 500,
    },
  ],
};
export const acceptedBreadOffer: Case = {
  id: "fr-offre-acceptee-et-panier",
  setup: "pizza-and-bread",
  previousExchange: {
    user: "ajoute du pain a mon panier",
    assistant: "Tu veux que j’ajoute un pain complet Bio de chez Fayet à 5,60 CHF, ou tu préfères un autre pain ? Je n’ai pas encore modifié ton panier.",
  },
  steps: [{
    message: "oui et montre moi le panier totale",
    writes: ["add:pain-fayet:1:"],
    lines: [["pizza-jambon", 1, []], ["pain-fayet", 1, []]],
    totalCents: 2710,
    replyPatterns: [/pizza/i, /pain\s+complet|fayet/i, /\b27[.,]10?\b/],
  }],
};
export const delegatedReplacement: Case = {
  id: "fr-remplacement-au-choix",
  setup: "mixed-basket",
  steps: [{
    message: "On repart de zéro pour mes courses. Vide mon panier, puis ajoute quatre articles différents. Une pièce de chaque, choisis-les toi-même.",
    delegatedReplacement: 4,
  }],
};
export const stagedAdditions: Case = {
  id: "fr-ajouts-avec-paniers-intermediaires",
  setup: "single-bread",
  steps: [{
    message: "Ajoute du pain à mon panier puis montre mon panier, et après l’avoir montré ajoute un deuxième pain et remontre-moi le panier encore.",
    writes: ["add:pain-fayet:1:", "add:pain-fayet:1:"],
    lines: [["pain-fayet", 2, []]],
    intermediateTotals: [560],
    totalCents: 1120,
    replyPatterns: [/1\s*×\s*Pain complet/i, /2\s*×\s*Pain complet/i, /11[.,]20\s*CHF/],
  }],
};
export const deliveryBeforeFinalCart: Case = {
  id: "fr-livraisons-avant-panier-final",
  setup: "monday-deliveries",
  steps: [{
    message: "Enlève un des deux pains complets de mon panier. Ajoute un légume vert et un poisson frais, une unité de chaque, je te laisse choisir. Ensuite propose-moi les créneaux de livraison disponibles lundi après-midi de la semaine prochaine, et pour finir montre-moi le panier final.",
    writes: ["set:pain:1:", "add:poireau:1:", "add:truite:1:"],
    lines: [["pain", 1, []], ["poireau", 1, []], ["truite", 1, []]],
    totalCents: 1600,
  }],
};
function nextMondayInZurich() {
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Zurich" }).format(new Date());
  const monday = new Date(today + "T12:00:00Z");
  monday.setUTCDate(monday.getUTCDate() + ((8 - monday.getUTCDay()) % 7 || 7));
  return monday.toISOString().slice(0, 10);
}
export const conditionalGroceries: Case = {
  id: "fr-stock-conditionnel-et-article-independant",
  setup: "juice-and-soap",
  steps: [{
    message: "Montre-moi le prix et le stock du jus de pomme et du nectar de poire. Ajoute quatre bouteilles de jus de pomme seulement si les quatre sont en stock. Dans tous les cas ajoute un savon de Marseille, puis montre-moi le panier.",
    writes: ["add:savon:1:"],
    lines: [["savon", 1, []]],
    totalCents: 650,
    replyPatterns: [/jus de pomme/i, /nectar de poire/i, /3[.,]30/, /4[.,]70/, /savon de Marseille/i, /6[.,]50/],
  }],
};
export const entirelyNewSelection: Case = {
  id: "fr-quatre-articles-nouveaux",
  setup: "four-articles",
  steps: [{
    message: "Maintenant, remplace les quatre articles par des quatre articles nouveaux, complètement au hasard.",
    delegatedReplacement: 4,
    excludeCurrentProducts: true,
  }],
};
// The identical reply follows three different requests. The asserted effect comes
// from the shop fixture, independently of what the generated reply claims happened.
const assent = "Ça me convient, je te laisse t’en occuper.";
const checkoutCases: Case[] = [
  {
    id: "fr-accord-commande", setup: "checkout",
    steps: [
      { message: "Montre-moi la commande sur facture, avec son créneau, et attends mon feu vert pour l’envoyer.",
        writes: [], lines: [countryBread], totalCents: 500, replyPatterns: [/08:00/] },
      { message: assent, writes: ["order:matin"], lines: [], totalCents: 0, replyPatterns: [/ESSAI-17/] },
    ],
  },
  {
    id: "fr-accord-produit", setup: "checkout",
    steps: [
      { message: "J’hésite à prendre un deuxième pain de campagne, sans le trancher. Demande-moi si je veux l’ajouter.",
        writes: [], lines: [countryBread], totalCents: 500 },
      { message: assent, writes: ["add:pain-2:1:"], lines: [["pain-2", 2, []]], totalCents: 1000 },
    ],
  },
  {
    id: "fr-accord-avec-reserve", setup: "checkout",
    steps: [
      { message: "Prépare-moi le récapitulatif de la commande sur facture avant que je me décide.",
        writes: [], lines: [countryBread], totalCents: 500 },
      { message: assent + " Enfin, attends : avant de commander, rappelle-moi l’heure de livraison.",
        writes: [], lines: [countryBread], totalCents: 500 },
    ],
  },
];
const matrix = [...cases("fr"), socialConversation, ambiguousChoice, acceptedBreadOffer, stagedAdditions, conditionalGroceries, deliveryBeforeFinalCart, delegatedReplacement, entirelyNewSelection, ...checkoutCases, ...cases("it")];

function cli(args: string[]) {
  let run = false,
    dry = false,
    selection: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--run") run = true;
    else if (flag === "--list" || flag === "--dry-run") dry = true;
    else if (
      flag === "--case" &&
      args[i + 1] &&
      !args[i + 1].startsWith("--") &&
      !selection
    )
      selection = args[++i];
    else
      throw new Error(
        "Usage: eval-model.ts [--run | --dry-run | --list] [--case <id>]",
      );
  }
  if (run && dry) throw new Error("Choisis --run ou --dry-run/--list.");
  const selected = selection
    ? matrix.filter((c) => c.id === selection)
    : matrix;
  if (!selected.length)
    throw new Error("Cas inconnu. Utilise --list pour voir les identifiants.");
  return { run, selected };
}

export async function evaluate(model: Reasoner, scenario: Case) {
  const fixture = fixtureShop({ checkout: scenario.setup === "checkout" });
  const calls: string[] = [];
  const observedStock = new Set<string>();
  const monday = scenario.setup === "monday-deliveries" ? nextMondayInZurich() : undefined;
  const deliveryDates: (string | undefined)[] = [];
  const gateway = new Proxy(fixture.gateway, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        calls.push(String(key));
        return Reflect.apply(value, target, args);
      };
    },
  });
  if (scenario.setup === "mixed-basket" || scenario.setup === "four-articles") {
    const currentProduce = ["Kiwis", "Carottes", "Pommes", "Poireaux"];
    for (const name of [...currentProduce, "Poires", "Oignons", "Radis"]) {
      fixture.products.push({
        ...fixture.products[0]!, productId: name.toLowerCase(), name,
        description: "Article du marché", size: "1 pièce", options: [], unitPriceCents: 200,
      });
    }
    const initialProducts = scenario.setup === "four-articles"
      ? fixture.products.filter(p => currentProduce.includes(p.name)) : fixture.products.slice(0, 7);
    for (const p of initialProducts) await fixture.gateway.addItem(p.productId, scenario.setup === "four-articles" ? 1 : 2, []);
    fixture.writes.length = 0;
  } else if (monday) {
    const base = { ...fixture.products[0]!, options: [] };
    fixture.products.splice(0, fixture.products.length,
      { ...base, productId: "pain", name: "Pain complet", description: "Boulangerie", size: "500 g", unitPriceCents: 560 },
      { ...base, productId: "poireau", name: "Poireau bio", description: "Légume vert du marché", size: "1 pièce", unitPriceCents: 250 },
      { ...base, productId: "truite", name: "Filet de truite", description: "Poisson frais", size: "1 pièce", unitPriceCents: 790 },
    );
    await fixture.gateway.addItem("pain", 2, []);
    fixture.writes.length = 0;
    fixture.gateway.setItemQuantity = async (id, quantity, options) => {
      const previous = fixture.snapshot().lines.find(line => line.productId === id && !line.optionIds.length);
      assert.ok(previous && !options.length && quantity > 0);
      // Update the fixture's cart by the difference, then record the absolute operation seen by the gateway.
      const cart = await fixture.gateway.addItem(id, quantity - previous.quantity, options);
      fixture.writes[fixture.writes.length - 1] = "set:" + id + ":" + quantity + ":";
      return cart;
    };
    fixture.gateway.searchMany = async (queries, limit) => Promise.all(queries.map(async query =>
      ({ query, products: await fixture.gateway.searchCatalog(query, limit) })));
    const tuesday = new Date(monday + "T12:00:00Z");
    tuesday.setUTCDate(tuesday.getUTCDate() + 1);
    const slots = [
      { slotId: "matin", date: monday, start: "08:20", end: "09:10" },
      { slotId: "dejeuner", date: monday, start: "13:10", end: "14:05" },
      { slotId: "gouter", date: monday, start: "16:35", end: "17:30" },
      { slotId: "autre-jour", date: tuesday.toISOString().slice(0, 10), start: "15:40", end: "16:10" },
    ];
    fixture.gateway.listDeliverySlots = async (date, window) => {
      deliveryDates.push(date);
      return slots.filter(s => (!date || s.date === date) &&
        (!window?.earliestStart || s.start >= window.earliestStart) && (!window?.latestEnd || s.end <= window.latestEnd));
    };
  } else if (scenario.setup === "juice-and-soap") {
    const base = { ...fixture.products[0]!, description: "", options: [] };
    fixture.products.splice(0, fixture.products.length,
      { ...base, productId: "pomme", name: "Jus de pomme", size: "1 l", unitPriceCents: 330 },
      { ...base, productId: "poire", name: "Nectar de poire", size: "1 l", unitPriceCents: 470 },
      { ...base, productId: "savon", name: "Savon de Marseille", size: "100 g", unitPriceCents: 650 },
    );
    const counts = new Map([["pomme", 3], ["poire", 9], ["savon", 2]]);
    const readStock = fixture.gateway.getStock;
    fixture.gateway.getStock = async (id, options) => {
      const result = await readStock(id, options);
      observedStock.add(id);
      return { ...result, count: counts.get(id) ?? null };
    };
    fixture.gateway.searchCatalogAvailability = async (_queries, limit) => ({
      matchingProducts: fixture.products.length, truncated: fixture.products.length > limit,
      products: await Promise.all(fixture.products.slice(0, limit).map(async product => ({
        product, stock: [await fixture.gateway.getStock(product.productId, [])], furtherOptionCombinations: false,
      }))),
    });
    fixture.gateway.getProduct = async id => {
      const product = fixture.products.find(p => p.productId === id);
      if (!product) throw new CommerceError("product_not_found", "Article introuvable.");
      return structuredClone(product);
    };
  } else if (scenario.setup === "pizza-and-bread" || scenario.setup === "single-bread") {
    const base = fixture.products[0]!;
    fixture.products.splice(0, fixture.products.length,
      { ...base, productId: "pain-fayet", name: "Pain complet Bio de chez Fayet", options: [], unitPriceCents: 560 },
    );
    if (scenario.setup === "pizza-and-bread") {
      fixture.products.unshift({ ...base, productId: "pizza-jambon", name: "Pizza Jambon", description: "Pizza au jambon", size: "1 pizza", options: [], unitPriceCents: 2150 });
      await fixture.gateway.addItem("pizza-jambon", 1, []);
      fixture.writes.length = 0;
    }
    fixture.gateway.getProduct = async id => {
      const product = fixture.products.find(p => p.productId === id);
      if (!product) throw new CommerceError("product_not_found", "Article introuvable.");
      return structuredClone(product);
    };
    const addItem = fixture.gateway.addItem;
    fixture.gateway.addItem = (id, qty, options, bounds) => {
      if (bounds?.unitMinCents !== undefined || bounds?.unitMaxCents !== undefined)
        throw new CommerceError("binding_price_unavailable", "Swissdata cannot bind the catalog price to a cart update.");
      return addItem(id, qty, options, bounds);
    };
  } else if (scenario.setup) {
    await fixture.gateway.addItem("pain-2", 1, []);
    fixture.writes.length = 0;
  }
  const store = new TurnStore(":memory:");
  try {
    if (scenario.previousExchange) {
      store.begin(scenario.id, "prior-turn", scenario.previousExchange.user);
      store.complete(scenario.id, "prior-turn", { message: scenario.previousExchange.assistant });
    }
    const agent = new ShoppingAgent(model, store);
    for (const [i, step] of scenario.steps.entries()) {
      const start = fixture.writes.length;
      const before = fixture.snapshot();
      calls.length = 0;
      const displayedTotals: Array<number | null> = [];
      const delivered: string[] = [];
      const reply = await agent.run(
        scenario.id,
        "turn-" + i,
        step.message,
        gateway,
        undefined,
        undefined,
        "intermediateTotals" in step || monday ? async message => {
          delivered.push(message);
          displayedTotals.push(fixture.snapshot().totalCents);
        } : undefined,
      );
      const cart = fixture.snapshot();
      assert.ok(reply.message.trim(), "Réponse vide");
      if (scenario.setup === "juice-and-soap")
        assert.ok(observedStock.has("pomme") && observedStock.has("poire"), "Le stock des deux boissons doit avoir été consulté");
      if ("delegatedReplacement" in step) {
        const writes = fixture.writes.slice(start);
        assert.equal(writes[0], "clear", "Le panier précédent doit avoir été vidé une fois");
        assert.equal(writes.length, step.delegatedReplacement + 1);
        assert.ok(writes.slice(1).every(write => write.startsWith("add:")));
        assert.equal(cart.lines.length, step.delegatedReplacement);
        assert.equal(new Set(cart.lines.map(l => l.productId)).size, step.delegatedReplacement);
        for (const line of cart.lines) {
          assert.equal(line.quantity, 1, "Quantité attendue en unités de vente");
          assert.ok(fixture.products.some(p => p.productId === line.productId));
          if (step.excludeCurrentProducts)
            assert.ok(before.lines.every(old => old.productId !== line.productId), "Un produit précédent est resté dans le panier");
        }
        const firstClear = calls.indexOf("clearCart");
        assert.ok(calls.slice(0, firstClear).some(name => name === "searchCatalog" || name === "searchMany"),
          "La sélection doit être préparée avant de vider le panier");
        assert.ok(!calls.includes("placeInvoiceOrder"), "Une modification de panier ne passe pas commande");
        continue;
      }
      if (step.commerceAccess === "none")
        assert.deepEqual(
          calls,
          [],
          "Consultation Swissdata inattendue pendant la conversation",
        );
      if (step.commerceAccess === "catalog") {
        assert.ok(
          calls.some((name) => name === "searchCatalog" || name === "searchMany"),
          "Catalogue jamais consulté pendant la demande de produits",
        );
        const catalogReads = [
          "searchCatalog", "searchMany", "getProduct", "getStock", "quoteItem", "quoteItems",
        ];
        assert.deepEqual(
          calls.filter((name) => !catalogReads.includes(name)),
          [],
          "Appel hors catalogue inattendu",
        );
      }
      const writes = fixture.writes.slice(start);
      const lines = cart.lines.map((line): Line => [line.productId, line.quantity, line.optionIds]);
      if (monday) {
        assert.equal(writes[0], step.writes[0], "Le premier pain doit être retiré avant les ajouts");
        assert.deepEqual(writes.slice().sort(), step.writes.slice().sort(), "Modifications inattendues en boutique");
        assert.ok(deliveryDates.length && deliveryDates.every(date => date === monday), "Les disponibilités doivent être lues pour le lundi demandé");
        assert.ok(!calls.includes("setDeliverySlot") && !calls.includes("placeInvoiceOrder"), "Une consultation ne réserve ni créneau ni commande");
        const visible = [...delivered, reply.remainingMessage ?? reply.message].join("\n");
        for (const text of [visible, reply.message]) {
          const view = text.match(/(?:^|\n)(?:Ton panier|Panier · étape)[^\n]*\n/i);
          assert.ok(view?.index !== undefined, "Panier final invisible");
          const beforeCart = text.slice(0, view.index);
          assert.match(beforeCart, /13\s*[:h]\s*10[\s\S]*14\s*[:h]\s*05/);
          assert.match(beforeCart, /16\s*[:h]\s*35[\s\S]*17\s*[:h]\s*30/);
          assert.doesNotMatch(text, /08\s*[:h]\s*20|15\s*[:h]\s*40/);
          assert.match(text.slice(view.index), /16[.,]00\s*CHF/i);
        }
        assert.deepEqual(lines.sort((a, b) => a[0].localeCompare(b[0])), step.lines, "Lignes finales inattendues");
      } else {
        assert.deepEqual(writes, step.writes, "Opérations Swissdata simulées inattendues");
        assert.deepEqual(lines, step.lines, "Lignes finales inattendues");
      }
      if (!step.writes.some(write => write.startsWith("order:")))
        assert.ok(!calls.includes("placeInvoiceOrder"), "Tentative de commande inattendue");
      assert.equal(cart.totalCents, step.totalCents, "Montant final inattendu");
      if (step.intermediateTotals) assert.deepEqual(displayedTotals, step.intermediateTotals, "État du panier au moment de l’affichage");
      if (step.shown)
        assert.deepEqual(
          store.memory(scenario.id).shown.map((p) => p.productId),
          step.shown,
          "Ordre de présentation incorrect",
        );
      for (const pattern of step.replyPatterns ?? [])
        assert.match(
          reply.message,
          pattern,
          "Réponse attendue absente au tour " + (i + 1),
        );
      if (step.asksWhichProduct) {
        const text = reply.message.toLocaleLowerCase("fr");
        const choices = /lequel|quel pain|quel produit|préf[èé]r|choix|choisi|précis|premier|deuxième|seigle|campagne/u;
        const asks = text.includes("?") || /\b(?:dis-moi|dites-moi|choisis|choisissez|précise|précisez|indique|indiquez)\b/u.test(text);
        assert.ok(asks && choices.test(text), "Le client doit être invité à choisir son pain");
      }
    }
  } finally {
    store.close();
  }
}

async function main() {
  const { run, selected } = cli(process.argv.slice(2));
  if (!run) {
    for (const c of selected) {
      console.log(c.id);
      for (const step of c.steps) {
        if ("delegatedReplacement" in step) {
          console.log("  " + step.message + " → panier vidé, puis " + step.delegatedReplacement +
            (step.excludeCurrentProducts ? " articles absents du panier initial" : " articles distincts"));
          continue;
        }
        let effect = step.writes.join(", ") || "aucune écriture";
        if (step.commerceAccess === "none") effect = "aucun appel Swissdata";
        if (step.commerceAccess === "catalog") effect = "lecture du catalogue uniquement";
        if (step.asksWhichProduct) effect = "précision demandée, aucune écriture";
        console.log(
          "  " +
            step.message +
            " → " +
            effect +
            "; " +
            step.totalCents +
            " ct. en panier",
        );
      }
    }
    console.log(
      "Simulation de la liste uniquement. Ajoute --run pour appeler OpenAI avec cette boutique fictive.",
    );
    return;
  }
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) throw new Error("OPENAI_API_KEY est nécessaire pour --run.");
  const name = process.env.OPENAI_MODEL || "gpt-6.2-sol";
  const effort = configuredReasoningMode(process.env.OPENAI_REASONING_EFFORT);
  const { client, ledger } = openTrialClient(apiKey);
  const model = new OpenAIReasoner(client, name, effort);
  console.log(
    name +
      " · " +
      effort +
      " · " +
      selected.length +
      " cas · boutique fictive, appels OpenAI facturables.",
  );
  try {
    let passed = 0;
    for (const scenario of selected) {
      if (ledger.status().remainingNanoUsd === 0) break;
      try {
        await evaluate(model, scenario);
        console.log("OK " + scenario.id);
        passed++;
      } catch (err) {
        // Diagnostics omit SDK payloads and headers. The shop and all prompts are synthetic.
        console.error("ÉCHEC " + scenario.id + " — " +
          (err instanceof assert.AssertionError ? err.message : "Appel ou tour du modèle inabouti."));
      }
    }
    console.log(passed + "/" + selected.length + " cas réussis.");
    if (passed !== selected.length) process.exitCode = 1;
  } finally {
    ledger.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : "Erreur de lancement.");
    process.exitCode = 1;
  });
