import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { eligible, search } from "../src/commerce/catalog.js";
import { minimumDeliveryDate, slotsForBasket } from "../src/commerce/delivery.js";
import { parseShopPolicy } from "../src/commerce/policy.js";

const historicalExcludedId = "demo-excluded-product-1";
const historicalCategoryId = "demo-excluded-category-1";
const editable = {
  catalog: { excludedProductIds: ["sku-blocked"], excludedCategoryIds: ["category-blocked"] },
  delivery: { timeZone: "America/Toronto", cutoffLocalTime: "09:30", leadDaysBeforeCutoff: 2, leadDaysAtOrAfterCutoff: 3 },
};
const item = (id: string, category: string) => ({ id, categories: [category], type: "sell", name: "Article " + id });
const prior = item(historicalExcludedId, historicalCategoryId);
const newlyBlocked = item("sku-blocked", "allowed");
const blockedCategory = item("visible-sku", "category-blocked");

test("the bundled policy preserves old exclusions and an explicit replacement controls search and item resolution", () => {
  assert.equal(eligible(prior), false);
  assert.equal(eligible(item("unrelated", historicalCategoryId)), false);
  assert.equal(eligible(item(historicalExcludedId, "allowed")), false);
  assert.equal(eligible(newlyBlocked), true);
  const policy = parseShopPolicy(editable);
  assert.equal(eligible(prior, policy), true);
  assert.equal(eligible(newlyBlocked, policy), false);
  assert.equal(eligible(blockedCategory, policy), false);
  assert.deepEqual(search([newlyBlocked, blockedCategory, prior], "", 6, "CHE", policy).map(p => p.productId), [historicalExcludedId]);
  assert.equal(eligible({...prior,type:"subscription"},policy), false);
});

test("local cutoff, timezone and lead times apply to real slots, including the boundary minute", () => {
  const p = parseShopPolicy(editable);
  const before = new Date("2027-03-14T13:29:59Z"); // Toronto switched to EDT that day.
  const after = new Date("2027-03-14T13:30:00Z");
  assert.equal(minimumDeliveryDate(before,p), "2027-03-16");
  assert.equal(minimumDeliveryDate(after,p), "2027-03-17");
  const candidate = { id:"s", region:"north", deliveryTypeId:"regular", date:"2027-03-16",
    timeStart:480, timeEnd:540, isAvailable:true };
  const basket = {region:"north",deliveryType:"regular"};
  assert.equal(slotsForBasket([candidate],basket,undefined,before,p).length,1);
  assert.equal(slotsForBasket([candidate],basket,undefined,after,p).length,0);
});

test("missing exclusions and invalid business configuration never silently fall back to open catalog access", () => {
  assert.throws(() => parseShopPolicy({...editable, catalog:{excludedProductIds:[]}}));
  assert.throws(() => parseShopPolicy({...editable, catalog:{excludedProductIds:["x","x"],excludedCategoryIds:[]}}));
  for (const invalid of [{cutoffLocalTime:"24:00"}, {leadDaysBeforeCutoff:-1}, {timeZone:"Not/A-Timezone"},
    {leadDaysAtOrAfterCutoff:1}]) {
    assert.throws(() => parseShopPolicy({...editable, delivery:{...editable.delivery,...invalid}}));
  }
  const empty = parseShopPolicy({...editable, catalog:{excludedProductIds:[],excludedCategoryIds:[]}});
  assert.equal(eligible(prior,empty),true);
});

test("server modules use the configured file at startup and reject a malformed override", () => {
  const tmp = mkdtempSync(join(tmpdir(), "zelo-policy-"));
  const configPath = join(tmp, "shop.json");
  const moduleUrl = new URL("../src/commerce/catalog.ts", import.meta.url).href;
  const run = () => spawnSync(process.execPath,
    ["--import", "tsx", "--input-type=module", "-e",
     `import {eligible} from ${JSON.stringify(moduleUrl)}; console.log(eligible(${JSON.stringify(newlyBlocked)}))`],
    {env:{...process.env, ZELO_SHOP_POLICY_FILE:configPath}, encoding:"utf8"});
  try {
    writeFileSync(configPath, JSON.stringify(editable));
    const good=run(); assert.equal(good.status,0,good.stderr); assert.equal(good.stdout.trim(),"false");
    writeFileSync(configPath, "{}");
    const invalid=run(); assert.notEqual(invalid.status,0); assert.match(invalid.stderr,/Configuration de la boutique invalide/);
  } finally { rmSync(tmp,{recursive:true}); }
});
