import test from "node:test";
import assert from "node:assert/strict";
import { buildProposals } from "../src/agent/proposals.js";
import type { ProductSummary } from "../src/commerce/types.js";

const bread: ProductSummary = {
  productId: "rye", name: "Pain de seigle", description: "", size: "500 g", unitPriceCents: 320, priceBasis: "piece",
  referenceWeight: null, referenceWeightUnit: null,
  options: [{optionId: "cut", name: "Tranché", extraCents: 10, groupId: null}]
};
const oil = {...bread, productId: "oil", name: "Huile", unitPriceCents: 700, options: []};
const catalog = new Map([["rye", bread], ["oil", oil]]);
const line = { productId: "rye", quantity: 2, optionIds: ["cut"] };

test("scoped proposals include exact options, sum cent amounts, compare in French and mark unverified requests", () => {
  const {proposals,message} = buildProposals(catalog, [{lines:[line, {productId:"oil", quantity:1, optionIds:[]}]},
    {lines:[{...line, optionIds:[]}]}], 1360, ["Sans viande"]);
  assert.deepEqual(proposals.map(p => p.goodsTotalCents), [1360,640]);
  assert.equal(proposals[0].lines[0].unitPriceCents,330);
  assert.deepEqual(proposals[0].lines[0].optionNames,["Tranché"]);
  assert.match(message,/2 × Pain de seigle \(Tranché\) — 6,60 CHF/);
  assert.match(message,/proposition 2 coûte 7,20 CHF de moins/);
  assert.match(message,/hors livraison/);
  assert.match(message,/Critères demandés à vérifier sur les fiches produit : « Sans viande »/);
});

test("absolute cap is inclusive and unknown, weight-based and excessive amounts cannot satisfy it", () => {
  assert.equal(buildProposals(catalog,[{lines:[line]}],660,[]).proposals[0].goodsTotalCents,660);
  assert.throws(() => buildProposals(catalog,[{lines:[line]}],659,[]),/dépasse/);
  for (const product of [{...bread, priceBasis:"reference_weight" as const}, {...bread, unitPriceCents:null},
    {...bread, options:[{...bread.options[0],extraCents:null}]}]) {
    const items = new Map([["rye",product]]);
    const output = buildProposals(items,[{lines:[line]}],null,[]);
    assert.equal(output.proposals[0].goodsTotalCents,null);
    assert.match(output.message,/prix final à confirmer/);
    assert.throws(() => buildProposals(items,[{lines:[line]}],800,[]),/total des produits doit être connu/);
  }
});

test("invented references, duplicated options and ungrounded line definitions are rejected", () => {
  for (const lines of [[{...line,productId:"unknown"}],[{...line,optionIds:["bio"]}],[{...line,quantity:0}],
    [{...line,optionIds:["cut","cut"]}],[line,line]]) {
    assert.throws(() => buildProposals(catalog,[{lines}],null,[]));
  }
  // Different options on the same product are distinct sale lines.
  const result = buildProposals(catalog,[{lines:[line,{...line,optionIds:[]}]}],null,["Sans\nviande"]);
  assert.equal(result.proposals[0].goodsTotalCents,1300);
  assert.deepEqual(result.proposals[0].requestedConstraints,["Sans viande"]);
});
