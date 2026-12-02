import assert from "node:assert/strict";
import test from "node:test";
import { ShoppingAgent } from "../src/agent/engine.js";
import { TurnStore } from "../src/agent/state.js";
import { summarizeProduct } from "../src/commerce/catalog.js";
import { catalogPhotoPath } from "../src/commerce/product-photo.js";
import { answer, call, fixtureShop, scripted, search } from "./agent-fixture.js";

const bread = "aaaaaaaaaaaaaaaaaaaaaaaa", pear = "bbbbbbbbbbbbbbbbbbbbbbbb", jam = "cccccccccccccccccccccccc";
function item(id: string, name: string, pictures: unknown[]) {
  return summarizeProduct({ id, name, pictures, size: "500 g", optionsIds: [],
    price: { price: 5, vat: 0, countryCode: "CHE" } }, "CHE");
}
const breadPhoto = "aaaaaaaa-1111-2222-3333-0123456789ab.jpg";
const jamPhoto = "cccccccc-1111-2222-3333-0123456789ab.jpg";
const catalog = [item(bread, "Pain", [{ filename: breadPhoto }, { filename: "other.jpg" }]),
  item(pear, "Poire", [null, { url: "https://external.test/pear.jpg" }]),
  item(jam, "Confiture", [{ filename: jamPhoto }])];
const gateway = { ...fixtureShop().gateway, searchCatalog: async () => catalog };

test("photos come only from explicit selections and retain ordinal gaps and grouping through a replay", async t => {
  const store = new TurnStore(":memory:");
  t.after(() => store.close());
  const steps = [search(),
    call("show_products", { productIds: [pear, jam], intro: "Deux choix", continueWithTools: true }),
    call("show_proposals", { proposals: [
      { lines: [{ productId: bread, quantity: 2, optionIds: [] }] },
      { lines: [{ productId: pear, quantity: 1, optionIds: [] }, { productId: jam, quantity: 1, optionIds: [] }] },
    ], continueWithTools: false, maxGoodsCents: null, requestedConstraints: [] })];
  const agent = new ShoppingAgent(scripted(steps), store);
  const ask = () => agent.run("owner", "pick", "Fais-moi deux propositions.", gateway);
  const reply = await ask();
  const imageUrl = catalogPhotoPath(jam, jamPhoto);
  assert.ok(imageUrl);
  assert.deepEqual(reply.productPhotos, [
    { productId: jam, imageUrl, name: "Confiture", caption: "2. Confiture · 500 g" },
    { productId: bread, imageUrl: catalogPhotoPath(bread, breadPhoto), name: "Pain", caption: "Proposition 1 · Article 1 · 2 × Pain" },
    { productId: jam, imageUrl, name: "Confiture", caption: "Proposition 2 · Article 2 · 1 × Confiture" },
  ]);
  assert.deepEqual((await ask()).productPhotos, reply.productPhotos);
  assert.doesNotMatch(JSON.stringify(catalog), /product-photos|\.jpg|external\.test/);
});

test("looking up a product or mentioning one in ordinary chat does not send a photo", async t => {
  const store = new TurnStore(":memory:");
  t.after(() => store.close());
  const agent = new ShoppingAgent(scripted([search(), answer("Le pain coûte cinq francs.")]), store);
  const reply = await agent.run("owner", "price", "Quel est le prix du pain ?", gateway);
  assert.equal(reply.productPhotos, undefined);
});
