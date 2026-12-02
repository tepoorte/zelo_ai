import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import express from "express";
import { request } from "./http-fixture.js";
import { createChannelRouter, type ChannelPrincipal } from "../src/channels/index.js";
import { WhatsAppReceipts } from "../src/channels/receipts.js";
import { getWhatsAppCustomerSession } from "../src/channels/account/swissdata/whatsapp-customer-session.js";
import { ensureWhatsAppPasswordlessSession, type WhatsAppPasswordlessDeps } from "../src/channels/account/integrations/meta/whatsapp-auth.service.js";
import { buildWhatsAppOtpEmail } from "../src/channels/account/integrations/meta/whatsapp-auth-mailer.service.js";
import { WhatsAppOnboardingService } from "../src/channels/account/integrations/meta/whatsapp-onboarding.service.js";
import { InMemoryWhatsAppOnboardingStateStore } from "../src/channels/account/integrations/meta/store/whatsapp-onboarding.store.js";
import { env } from "../src/channels/account/config/env.js";

test("Web login only reports bad credentials when the password endpoint rejects them", async () => {
  for (const [url, upstreamStatus, upstreamMessage, expectedStatus] of [
    ["/auth/token", 500, "Invalid username or password", 401],
    ["/auth/token", 500, "Server unavailable", 503],
    ["/auth/token", 403, "Invalid API key", 503],
    ["/user/current", 401, "Access denied", 503],
  ] as const) {
    const app = express();
    app.use(createChannelRouter({ runTurn: async () => assert.fail("Login must not call GPT") }, {
      login: async () => { throw Object.assign(new Error("upstream"), {
        isAxiosError: true, config: { url }, response: { status: upstreamStatus, data: { error: upstreamMessage } },
      }); },
    }));
    const response = await request(app, "/ai/login", { username: "fixture@example.test", password: "fixture" });
    assert.equal(response.status, expectedStatus);
    assert.equal(response.headers["set-cookie"], undefined);
    assert.match(JSON.parse(response.body).error, expectedStatus === 401 ? /mot de passe incorrect/ : /Swissdata.*indisponible/);
  }
});

test("Web resolves a private session from its cookie and ignores client-supplied identity and intent", async () => {
  const calls: Array<{principal: ChannelPrincipal; text: string; id: string}> = [];
  const app = express().use(createChannelRouter({
    async runTurn(principal, text, id) { calls.push({principal, text, id}); return { message: "2 articles" }; },
    async readBasket(principal) { return { id: principal.channel }; },
    async readConversation(principal) { return [{role:"assistant",content:principal.sessionKey}]; },
  }, { login: async (name) => ({ token: "server-only-" + name, userId: name.startsWith("b") ? "user-B" : "user-A" }) }));
  assert.equal((await request(app, "/ai/chat", { text: "test", token: "from-client" })).status,401);
  const login = await request(app, "/ai/login", { username: "a@example.test", password: "fixture" });
  assert.equal(login.status,200);
  const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
  assert.doesNotMatch(login.body, /server-only/);
  assert.match(String(login.headers["set-cookie"]),/HttpOnly/);
  const secondLogin = await request(app, "/ai/login", { username: "b@example.test", password: "fixture" });
  const cookieB = String(secondLogin.headers["set-cookie"]).split(";")[0]!;
  await request(app, "/ai/chat", { text: "  combien ? ", requestId: "old", frontendIntentHint: "clear_cart", customerId:"foreign" }, { cookie, "idempotency-key": "req-1" });
  await request(app, "/ai/chat", { text: "prix", requestId:"req-2" }, {cookie: cookieB});
  assert.equal(calls[0]?.text, "combien ?");
  assert.equal(calls[0]?.id, "req-1");
  assert.notEqual(calls[0]?.principal.sessionKey, calls[1]?.principal.sessionKey);
  assert.deepEqual(JSON.parse((await request(app, "/ai/basket", undefined, {cookie})).body),{ok:true,basket:{id:"web"}});
  const publicA = JSON.parse((await request(app, "/ai/whoami", undefined, {cookie})).body).principal;
  const wrongBrowser = {cookie:cookieB, "x-zelo-principal":publicA};
  assert.equal((await request(app,"/ai/chat",{text:"du pain"},wrongBrowser)).status,412);
  assert.equal((await request(app,"/ai/basket",undefined,wrongBrowser)).status,412);
  assert.equal((await request(app,"/ai/conversation",undefined,wrongBrowser)).status,412);
  assert.equal(calls.length,2);
  const restoredA = await request(app, "/ai/conversation", undefined, {cookie});
  assert.equal(JSON.parse(restoredA.body).nextBeforeId,null);
  assert.deepEqual(JSON.parse(restoredA.body).messages, [{role:"assistant",content:calls[0]!.principal.sessionKey}]);
  assert.notEqual(restoredA.body, (await request(app,"/ai/conversation",undefined,{cookie:cookieB})).body);
  await request(app, "/ai/logout", {}, {cookie});
  assert.equal((await request(app, "/ai/chat", { text: "x" }, {cookie})).status,401);
  assert.equal((await request(app, "/ai/whoami", undefined, {cookie: cookieB})).status,200);
  assert.equal((await request(app, "/ai/conversation", undefined, {cookie})).status,401);
  const relogin=await request(app,"/ai/login",{username:"alias-for-a@example.test",password:"fixture"});
  const newCookie=String(relogin.headers["set-cookie"]).split(";")[0]!;
  assert.notEqual(cookie,newCookie);
  assert.equal((await request(app,"/ai/conversation",undefined,{cookie:newCookie})).body,restoredA.body);
});

test("conversation pages validate cursors and stay within the authenticated principal", async () => {
  const received: Array<[string, string|null]> = [];
  const app=express().use(createChannelRouter({
    runTurn:async()=>({message:"OK"}),
    listConversationPage:async(principal, before)=>{
      assert.equal(principal.channel, "web");
      const user = principal.token;
      received.push([user, before]);
      if (before && before !== user + ".older") return {messages:[],nextBeforeId:null};
      return {
        messages:[{role:"user",content:user+(before?"-first":"-last")}],
        nextBeforeId:before ? null : user+".older",
      };
    }
  },{login:async(userId)=>({userId,token:userId})}));
  const signIn=async(username:string)=>{
    const result=await request(app,"/ai/login",{username,password:"fixture"});
    return String(result.headers["set-cookie"]).split(";")[0]!;
  };
  const a=await signIn("A"), b=await signIn("B");
  const page="/ai/conversation";
  const principalA=JSON.parse((await request(app,"/ai/whoami",undefined,{cookie:a})).body).principal;
  const authA={cookie:a,"x-zelo-principal":principalA};
  assert.equal((await request(app,page+"?before=A.older")).status,401);
  const first=JSON.parse((await request(app,page,undefined,authA)).body);
  assert.equal(first.nextBeforeId,"A.older");
  assert.equal(first.messages[0].content,"A-last");
  const older=JSON.parse((await request(app,page+"?before="+encodeURIComponent(first.nextBeforeId),undefined,authA)).body);
  assert.equal(older.messages[0].content,"A-first");
  assert.equal(older.nextBeforeId,null);
  const freshB = await request(app,page+"?before=A.older",undefined,{cookie:b});
  assert.deepEqual(JSON.parse(freshB.body),{ok:true,messages:[],nextBeforeId:null});
  const start=received.length;
  assert.equal((await request(app,page+"?before=A.older",undefined,{cookie:b,"x-zelo-principal":principalA})).status,412);
  for(const query of ["?before=","?before=a&before=b","?before%5Bcursor%5D=a","?before=a%0Ab","?before="+ "x".repeat(257)]) {
    assert.equal((await request(app,page+query,undefined,authA)).status,400);
  }
  assert.equal(received.length,start);
});

test("Meta enforces signature and receiver, retries delivery without repeating the agent across restarts", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "zelo-meta-"));
  const stateKey = randomBytes(32);
  const secret = "test-app-secret";
  let agentCalls = 0, sent = 0;
  const buildApp = () => express().use(createChannelRouter({
    async runTurn(_p,text,id) { ++agentCalls; assert.equal(text,"du pain"); assert.equal(id,"wamid.fixture"); return {message:"Reçu"}; },
  }, {whatsapp:{
    appSecret: secret, verifyToken: "test-verify", phoneNumberId:"shop-number",
    identify: async () => ({principal:{channel:"whatsapp",sessionKey:"verified-session",userId:"u",customerId:"customer",adminToken:"test"}}),
    receipts: new WhatsAppReceipts(dir,stateKey),
    send: async () => { if (++sent === 1) throw new Error("simulated transport error"); return {}; },
  }}));
  const inbound = (number: string) => ({object:"whatsapp_business_account",entry:[{changes:[{field:"messages",value:{metadata:{phone_number_id:number},messages:[{from:"12025550101",id:"wamid.fixture",type:"text",timestamp:String(Math.floor(Date.now()/1000)),text:{body:"du pain"}}]}}]}]});
  const endpoint = "/integrations/meta/whatsapp/webhook";
  const signature = (x:object) => ({"x-hub-signature-256":"sha256="+createHmac("sha256",secret).update(JSON.stringify(x)).digest("hex")});
  try {
    const app = buildApp(), good = inbound("shop-number"), other = inbound("other");
    assert.equal((await request(app,endpoint+"?hub.mode=subscribe&hub.verify_token=test-verify&hub.challenge=123")).body,"123");
    assert.equal((await request(app,endpoint,good)).status,401);
    assert.equal((await request(app,endpoint,other,signature(other))).status,200);
    const stale = inbound("shop-number");
    stale.entry[0]!.changes[0]!.value.messages[0]!.timestamp = String(Math.floor(Date.now()/1000) - 8 * 24 * 3600);
    assert.equal((await request(app,endpoint,stale,signature(stale))).status,200);
    assert.equal(agentCalls,0);
    assert.equal((await request(app,endpoint,good,signature(good))).status,503);
    const restarted = buildApp();
    assert.equal((await request(restarted,endpoint,good,signature(good))).status,200);
    const again = await Promise.all([request(restarted,endpoint,good,signature(good)),request(restarted,endpoint,good,signature(good))]);
    assert.ok(again.every(result=>result.status===200));
    assert.equal(agentCalls,1); assert.equal(sent,2);
  } finally { await rm(dir,{recursive:true}); }
});

test("an interrupted operation is reported for reconciliation instead of being repeated", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(),"zelo-receipt-"));
  try {
    const key = randomBytes(32);
    await assert.rejects(new WhatsAppReceipts(dir,key).deliver("id",async()=>{throw new Error("interrupted");},async()=>{}));
    let notice="";
    await new WhatsAppReceipts(dir,key).deliver("id",async()=>assert.fail("must not replay"),async text=>{notice=text;});
    assert.match(notice,/vérifier le résultat/);
  } finally {await rm(dir,{recursive:true});}
});

test("WhatsApp delivers an intermediate basket before the next action and retries only the unsent final text", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "zelo-meta-sequence-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const events: string[] = [];
  let rejectFinal = true;
  const app = express().use(createChannelRouter({
    async runTurn(_p, _text, _id, _activity, intermediate) {
      events.push("first write");
      await intermediate!("Panier 1");
      events.push("second write");
      return { message: "Panier 1\nPanier 2", remainingMessage: "Panier 2" };
    },
  }, { whatsapp: {
    appSecret: "fixture", phoneNumberId: "shop", receipts: new WhatsAppReceipts(dir, randomBytes(32)),
    identify: async () => ({ principal: { channel: "whatsapp", sessionKey: "session", userId: "id", customerId: "client" } }),
    send: async ({ body }) => {
      if (body === "Panier 2" && rejectFinal) { rejectFinal = false; throw new Error("network unavailable"); }
      events.push(body);
      return {};
    },
  } }));
  const payload = { object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: {
    metadata: { phone_number_id: "shop" }, messages: [{ from: "12025550101", id: "wamid.staged", type: "text",
      timestamp: String(Math.floor(Date.now() / 1000)), text: { body: "Ma demande" } }],
  } }] }] };
  const headers = { "x-hub-signature-256": "sha256=" + createHmac("sha256", "fixture").update(JSON.stringify(payload)).digest("hex") };
  const post = () => request(app, "/integrations/meta/whatsapp/webhook", payload, headers);
  assert.equal((await post()).status, 503);
  assert.equal((await post()).status, 200);
  assert.equal((await post()).status, 200);
  assert.deepEqual(events, ["first write", "Panier 1", "second write", "Panier 2"]);
});

test("the web chat streams intermediate baskets and returns the complete message for history", async () => {
  const app = express().use(createChannelRouter({
    async runTurn(_p, _text, _id, _activity, intermediate) {
      await intermediate!("1 × Pain");
      return { message: "1 × Pain\n2 × Pain", remainingMessage: "2 × Pain" };
    },
  }, { login: async () => ({ userId: "buyer", token: "test" }) }));
  const login = await request(app, "/ai/login", { username: "user", password: "fixture" });
  const cookie = String(login.headers["set-cookie"]).split(";")[0]!;
  const reply = await request(app, "/ai/chat", { text: "ma demande", requestId: "r" },
    { cookie, accept: "application/x-ndjson" });
  assert.match(String(reply.headers["content-type"]), /application\/x-ndjson/);
  const events = reply.body.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(events.map(event => [event.type, event.requestId, event.message]), [
    ["snapshot", "r", "1 × Pain"], ["final", "r", "1 × Pain\n2 × Pain"],
  ]);
});

test("WhatsApp verification email puts the same six digits first in every preview", () => {
  const { subject, text, html } = buildWhatsAppOtpEmail({ code: "012345", ttlMinutes: 12 });
  assert.match(subject, /^012345\b.*Zélo.*WhatsApp/);
  const firstLine = text.split("\n")[0]!;
  assert.match(firstLine, /^012345\b.*vérification.*12 minutes/);
  assert.ok(html.replace(/<[^>]+>/g, "").trimStart().startsWith(firstLine));
  assert.ok(html.slice(html.indexOf("<table")).includes(">012345<"));
  assert.throws(() => buildWhatsAppOtpEmail({ code: "012345\n", ttlMinutes: 12 }));
});

test("one verified email code starts shopping in WhatsApp without issuing another link", async () => {
  const phone = "12025550102", userRef = "wa:" + phone;
  let code = "", agentTurns = 0;
  const token = "zw1_" + "a".repeat(64), expiresAt = Date.now() + 3_600_000;
  let revoked = "";
  const deps: WhatsAppPasswordlessDeps = {
    lookupCustomer: async () => ({ ok: true, identity: { userId: "u", customerId: "c", email: "test@example.test" } }),
    sendOtpEmail: async (input) => { code = input.code; return { ok: true }; },
    exchange: async (identity) => {
      assert.deepEqual(identity, { userId: "u", customerId: "c", phone, email: "test@example.test" });
      return { token, expiresAt };
    },
    revoke: async (value) => { revoked = value; },
    issueOnboardingOffer: () => assert.fail("Existing customer must not need a registration link"),
  };
  const dir = await mkdtemp(path.join(os.tmpdir(), "zelo-verified-chat-"));
  try {
    const secret = "fixture-secret";
    const replies: string[] = [];
    const app = express().use(createChannelRouter({
      async runTurn(principal, text) {
        assert.equal(principal.channel, "whatsapp");
        assert.equal(principal.customerId, "c");
        assert.equal(principal.userId, "u");
        assert.equal(principal.token, token);
        assert.equal(principal.adminToken, undefined);
        assert.equal(text, "Ajoute du riz");
        agentTurns++;
        return { message: "Je m’en occupe." };
      },
    }, { whatsapp: {
      appSecret: secret, phoneNumberId: "fixture",
      authenticate: (input) => ensureWhatsAppPasswordlessSession(input, deps),
      renewSession: async () => ({ userId: "u", customerId: "c", expiresAt }),
      receipts: new WhatsAppReceipts(dir, randomBytes(32)),
      send: async ({ body }) => { replies.push(body); return {}; },
    } }));
    let index = 0;
    const submit = async (body: string) => {
      const payload = { object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages",
        value: { metadata: { phone_number_id: "fixture" }, messages: [{
          from: phone, id: "wamid.otp-" + ++index, type: "text", timestamp: String(Math.floor(Date.now() / 1000)), text: { body },
        }] } }] }] };
      const signature = createHmac("sha256", secret).update(JSON.stringify(payload)).digest("hex");
      const result = await request(app, "/integrations/meta/whatsapp/webhook", payload, { "x-hub-signature-256": "sha256=" + signature });
      assert.equal(result.status, 200);
      return replies.at(-1) ?? "";
    };
    await submit("Bonjour");
    assert.equal(getWhatsAppCustomerSession(userRef), null);
    assert.match(code, /^\d{6}$/);
    const welcome = await submit(code);
    assert.match(welcome, /Ton compte Zélo est connecté/);
    assert.doesNotMatch(welcome, /https?:|lien|page sécurisée/);
    const verified = getWhatsAppCustomerSession(userRef);
    assert.equal(verified?.customerId, "c");
    assert.equal(verified.expiresAt, expiresAt);
    assert.equal(await submit("Ajoute du riz"), "Je m’en occupe.");
    for (const command of ["connexion sécurisée", "nouveau lien", "login"]) {
      assert.match(await submit(command), /déjà connecté/);
    }
    assert.equal(agentTurns, 1);
    await submit("logout");
    assert.equal(getWhatsAppCustomerSession(userRef), null);
    assert.equal(revoked, token);
    await submit("bonjour");
    await submit(code);
    assert.equal(getWhatsAppCustomerSession(userRef)?.sessionKey, verified.sessionKey);
  } finally {
    await ensureWhatsAppPasswordlessSession({ userRef, phone, text: "logout" }, deps);
    await rm(dir, { recursive: true });
  }
});

test("secure account link converts password authentication into a scoped credential for the verified phone", async () => {
  const phone="12025550103", userRef="wa:"+phone, email="customer@example.test";
  const customer={id:"c", userId:"u", mobile:"+"+phone,firstname:"",lastname:"",email,addresses:[],metadata:[]}, user={id:"u",email,mobile:"+"+phone};
  const old=env.whatsappOnboardingUrl;
  env.whatsappOnboardingUrl="https://assistant.example.test/inscription-whatsapp";
  try {
    const service=new WhatsAppOnboardingService({
      stateStore:new InMemoryWhatsAppOnboardingStateStore(),
      lookupCustomer:async()=>({ok:true,identity:{userId:"u",customerId:"c",email}}),
      authenticateAccount:async()=> "customer-scoped-bearer",
      exchangeVerifiedIdentity:async identity=>{
        assert.deepEqual(identity,{phone,email,userId:"u",customerId:"c"});
        return {token:"zw1_"+"b".repeat(64),expiresAt:Date.now()+3600_000};
      },
      currentUser:async token=>{assert.equal(token,"customer-scoped-bearer");return user;},
      ensureCustomer:async()=>customer, sendText:async()=>({}),
    });
    const offer=service.issueOffer({userRef,phone});
    assert.equal(offer.kind,"issued");
    const token=new URLSearchParams(new URL(offer.url).hash.slice(1)).get("token")!;
    assert.equal((await service.status(token)).mode,"existing_account");
    const result=await service.connect({token,password:"test-fixture"});
    assert.equal(result.stage,"completed");
    assert.equal(getWhatsAppCustomerSession(userRef)?.accessToken,"zw1_"+"b".repeat(64));
    assert.doesNotMatch(JSON.stringify(result),/customer-scoped-bearer/);
    await assert.rejects(service.connect({token,password:"test-fixture"}));
  } finally { env.whatsappOnboardingUrl=old; }
});
