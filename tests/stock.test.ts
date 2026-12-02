import assert from "node:assert/strict";
import test from "node:test";
import { SwissdataCommerce, type CommercePrincipal } from "../src/commerce/index.js";

const config = { baseUrl:"https://shop.example/api", apiKey:"test", shopId:"shop", country:"CHE" };
const web: CommercePrincipal = { kind:"customer",accessToken:"test-user" };
const rye = { id:"rye",name:"Seigle",type:"sell",optionsIds:["slice","toast"],
  availableOptions:[{id:"slice",name:"Tranché"},{id:"toast",name:"Toasté"}],availableRegions:["centre"] };
const basket = {id:"basket",customerId:"me",status:"basket",currency:"CHF",country:"ch",region:"centre",products:[]};

function shop(principal: CommercePrincipal, stock: unknown, region: string|null = "centre", status = 200,
  profile: { id: string; region: string | null } = { id: "me", region: null }, existingBasket = true) {
  const calls:{url:URL;method:string;authorization:string|null}[]=[];
  const fetcher:typeof fetch=async(input, init)=>{
    const url = new URL(String(input));
    calls.push({url,method:init?.method??"GET",authorization:new Headers(init?.headers).get("authorization")});
    if (url.pathname.endsWith("/product")) return Response.json([rye]);
    if (url.pathname.endsWith("/country")) return Response.json([{id:"ch",countryCode:"CHE",currency:"CHF"}]);
    if (url.pathname.endsWith("/order")) {
      const baskets = existingBasket ? [{ ...basket, region }] : [];
      if (principal.kind === "whatsapp") baskets.unshift({ ...basket, customerId: "other", region: "private" });
      return Response.json(baskets);
    }
    if (url.pathname.endsWith("/customer/current") || url.pathname.endsWith("/customer/me")) return Response.json(profile);
    if (url.pathname.endsWith("/region")) return Response.json([{ id: "centre", name: "Centre" }]);
    if (url.pathname.endsWith("/count")) return Response.json(stock,{status});
    throw new Error("Unrecognized request");
  };
  return {service:new SwissdataCommerce(config,principal,fetcher),calls};
}

test("stock uses basket region and exact catalog options; only inventory count leaves the gateway",async()=>{
  const {service,calls}=shop(web,{count:0,warehouse:"private"});
  const view=await service.getStock("rye",["toast","slice"]);
  assert.deepEqual(view,{productId:"rye",name:"Seigle",optionIds:["slice","toast"],status:"counted",count:0,basis:"storefront_inventory"});
  const last=calls.at(-1)!;
  assert.equal(last.url.pathname,"/api/shop/shop/item/centre/rye/count");
  assert.equal(last.url.searchParams.get("optionsIds"),"slice,toast");
  assert.equal(last.authorization,"Bearer test-user");
  assert.ok(calls.every(c=>c.method==="GET"));
});

test("profile region enables read-only inventory before the first basket on web and WhatsApp", async () => {
  const otp: CommercePrincipal = { kind: "whatsapp", customerId: "me", adminToken: "admin-fixture" };
  for (const principal of [web, otp]) {
    const { service, calls } = shop(principal, { count: 4 }, null, 200, { id: "me", region: "centre" }, false);
    assert.equal((await service.getStock("rye", [])).count, 4);
    const admin = principal.kind === "whatsapp";
    const profilePath = admin ? "/api/shop/admin/shop/customer/me" : "/api/shop/shop/customer/current";
    assert.equal(calls.find(c => c.url.pathname === profilePath)?.authorization,
      admin ? "Bearer admin-fixture" : "Bearer test-user");
    assert.equal(calls.at(-1)?.url.pathname, "/api/shop/shop/item/centre/rye/count");
    assert.equal(calls.at(-1)?.authorization, admin ? null : "Bearer test-user");
    assert.ok(calls.every(c => c.method === "GET" && !c.url.pathname.endsWith("/current-basket")));
  }
});

test("WhatsApp rejects another customer's profile instead of counting inventory for its region", async () => {
  const { service, calls } = shop({ kind: "whatsapp", customerId: "me", adminToken: "admin-fixture" },
    { count: 4 }, null, 200, { id: "other", region: "centre" }, false);
  await assert.rejects(service.getStock("rye", []));
  assert.ok(calls.some(c => c.url.pathname === "/api/shop/admin/shop/customer/me"));
  assert.ok(calls.every(c => c.method === "GET" && !c.url.pathname.endsWith("/count") && !c.url.pathname.endsWith("/current-basket")));
});

test("a stale region on the profile cannot be used to query inventory", async () => {
  const { service, calls } = shop(web, { count: 4 }, null, 200, { id: "me", region: "stale" }, false);
  assert.equal((await service.getStock("rye", [])).status, "region_required");
  assert.ok(calls.every(c => c.method === "GET" && !c.url.pathname.endsWith("/count") && !c.url.pathname.endsWith("/current-basket")));
});

test("unknown stock is distinguishable from zero, unlinked region cannot infer another customer's stock",async()=>{
  for (const stock of [{count:-1},{count:1.2},{},{count:"0"}]) {
    const view=await shop(web,stock).service.getStock("rye",[]);
    assert.equal(view.status,"unavailable");
    assert.equal(view.count,null);
  }
  assert.equal((await shop(web,{},undefined,503).service.getStock("rye",[])).status,"unavailable");
  const unknown=shop({kind:"guest"},{count:9});
  assert.equal((await unknown.service.getStock("rye",[])).status,"region_required");
  assert.ok(unknown.calls.every(c=>c.url.pathname.endsWith("/product")));
  for(const [region,status] of [[null,"region_required"],["elsewhere","counted"]] as const) {
    const {service,calls}=shop(web,{count:9},region);
    assert.equal((await service.getStock("rye",[])).status,status);
    assert.equal(calls.some(c=>c.url.pathname.endsWith("/count")), region !== null);
  }
});

test("verified WhatsApp reads its region without forwarding admin credentials to the public count route",async()=>{
  const {service,calls}=shop({kind:"whatsapp",customerId:"me",adminToken:"admin-fixture"},{count:4});
  assert.equal((await service.getStock("rye",[])).count,4);
  assert.ok(calls.find(c=>c.url.pathname.includes("/admin/"))?.url.searchParams.get("customerId")==="me");
  const last=calls.at(-1)!;
  assert.equal(last.authorization,null);
  assert.equal(last.url.searchParams.has("optionsIds"),false);
  assert.match(last.url.pathname,/item\/centre\/rye\/count$/);
  const bad=shop(web,{count:3});
  await assert.rejects(bad.service.getStock("rye",["invented"]));
  assert.equal(bad.calls.length,1);
});
