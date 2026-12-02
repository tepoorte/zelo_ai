import assert from "node:assert/strict";
import test from "node:test";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import { ShoppingAgent } from "../src/agent/engine.js";
import { TurnStore } from "../src/agent/state.js";
import { OrderCancellation, type CancellationOrder } from "../src/commerce/order-cancellation.js";
import { CommerceError } from "../src/commerce/types.js";
import { answer, call, fixtureShop, scripted } from "./agent-fixture.js";

const record: CancellationOrder = {orderId: "1".repeat(24), orderNumber: 800001, status: "ordered",
  placedAt: "2027-02-04 10:00", deliveryAt: "2027-02-08 07:00", totalCents: 1275, currency: "CHF",
  revision: "f".repeat(64), hasPayments: false};
const search = () => call("find_orders_for_cancellation", {orderNumber: 800001, deliveryDate: null});
const offer = () => call("offer_order_cancellation", {orderNumber: 800001});
const confirm = () => call("confirm_order_cancellation", {});

test("natural-language cancellation uses a separate, owner-bound confirmation even for a direct request", async () => {
  const store = new TurnStore(":memory:");
  const {gateway} = fixtureShop();
  let writes = 0;
  gateway.cancellation = {
    lookup: async () => ({orders:[record],truncated:false}),
    confirm: async target => {assert.deepEqual(target,record); writes++; return {...target,status:"canceled"};},
  };
  try {
    const request = new ShoppingAgent(scripted([search(),offer()]),store);
    assert.match((await request.run("alice","first","Annule la commande 800001",gateway)).message,/800001.*08.02.2027.*12,75 CHF/);
    assert.equal(writes,0);
    assert.deepEqual(store.memory("alice").cancellationOffer,record);
    const wrongOwner = new ShoppingAgent(scripted([confirm(),answer("Quelle commande ?")]),store);
    await wrongOwner.run("bob","second","Oui, vas-y",gateway);
    assert.equal(writes,0);
    const yes = new ShoppingAgent(scripted([confirm()],{authorized:true,clarification:""}),store);
    const reply = await yes.run("alice","second","C’est bien celle-là, je confirme l’annulation.",gateway);
    assert.match(reply.message,/800001 a bien été annulée/);
    assert.equal((await yes.run("alice","second","C’est bien celle-là, je confirme l’annulation.",gateway)).message,reply.message);
    assert.equal(writes,1);
    assert.equal(store.memory("alice").cancellationOffer,undefined);
  } finally {store.close();}
});

test("refusal, subject change and expired invitations cannot reuse an order confirmation", async () => {
  const store = new TurnStore(":memory:");
  const {gateway} = fixtureShop();
  gateway.cancellation={lookup:async()=>({orders:[record],truncated:false}),confirm:async()=>assert.fail("unexpected cancellation")};
  try {
    await new ShoppingAgent(scripted([search(),offer()]),store).run("a","1","Annuler celle de lundi",gateway);
    const no = new ShoppingAgent(scripted([confirm()], {authorized:false,clarification:"Je garde ta commande."}),store);
    assert.match((await no.run("a","2","Attends, garde-la finalement",gateway)).message,/garde/);
    assert.equal(store.memory("a").cancellationOffer,undefined);
    await new ShoppingAgent(scripted([confirm(),answer("Laquelle ?")]),store).run("a","3","Oui",gateway);
  } finally {store.close();}
});

test("uncertain cancellation observes that exact order without repeating the mutation or inspecting the basket", async () => {
  const store = new TurnStore(":memory:");
  const {gateway} = fixtureShop(); let reads = 0; let writes = 0;
  gateway.getCart=async()=>assert.fail("unrelated basket read");
  gateway.cancellation={
    lookup:async q=>{assert.equal(q.orderNumber,800001); reads++; return {orders:[{...record,status:writes?"canceled":"ordered"}],truncated:false};},
    confirm:async()=>{writes++; throw new CommerceError("effect_unknown","timeout");}
  };
  try {
    await new ShoppingAgent(scripted([search(),offer()]),store).run("a","1","Je voudrais annuler la dernière",gateway);
    const r = await new ShoppingAgent(scripted([confirm()],{authorized:true,clarification:""}),store).run("a","2","Exact",gateway);
    assert.match(r.message,/800001 a bien été annulée/);
    assert.equal(reads,2); assert.equal(writes,1);
  } finally {store.close();}
});

test("adapter uses only exact customer routes and verifies outcome, correlation and authorization headers", async () => {
  const base = new URL("https://fixture.invalid/api/");
  const token = "zw1_"+"b".repeat(64); const requests: string[]=[];
  const api = new OrderCancellation(base, "shop/abc", "test", {kind:"customer",channel:"whatsapp",customerId:"c",accessToken:token},
    async (target,init) => {
      const url=new URL(String(target)); requests.push(url.pathname);
      assert.equal(new Headers(init?.headers).get("authorization"),null);
      assert.equal(new Headers(init?.headers).get("x-zelo-customer-session"),token);
      if (init?.method==="GET") {
        assert.equal(url.searchParams.get("deliveryDate"),"2027-02-08");
        assert.equal(url.searchParams.get("orderNumber"),"800001");
        return Response.json({orders:[record],truncated:false});
      }
      assert.deepEqual(JSON.parse(String(init?.body)),{revision:record.revision});
      return Response.json({...record,status:"canceled",orderNumber:99});
    });
  assert.deepEqual((await api.lookup({orderNumber:800001,deliveryDate:"2027-02-08"})).orders,[record]);
  await assert.rejects(api.confirm(record),{code:"effect_unknown"});
  assert.deepEqual(requests,["/api/shop/abc/order/cancellation-options","/api/shop/abc/order/"+record.orderId+"/confirmed-cancellation"]);
  const guest=new OrderCancellation(base,"shop/abc","test",{kind:"guest"},async()=>assert.fail());
  await assert.rejects(guest.lookup({orderNumber:800001,deliveryDate:null}),{code:"authentication_required"});
});

test("restart after a submitted cancellation preserves the public order number and never replays the write", () => {
  const dir = mkdtempSync(join(tmpdir(),"zelo-cancel-"));
  try {
    const before = new TurnStore(dir);
    before.begin("alice","confirm","Oui");
    before.beforeWrite("alice","confirm",800001);
    before.close();
    const after = new TurnStore(dir);
    try {
      const replay = after.begin("alice","confirm","Oui");
      assert.match(replay!.message,/annulation de ta commande n° 800001/);
      assert.equal(after.memory("alice").cancellationOffer,undefined);
    } finally {after.close();}
  } finally {rmSync(dir,{recursive:true,force:true});}
});
