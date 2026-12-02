import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { test } from "node:test";
import { env } from "../src/channels/account/config/env.js";
import { ensureWhatsAppPasswordlessSession, type WhatsAppPasswordlessDeps } from "../src/channels/account/integrations/meta/whatsapp-auth.service.js";
import { getWhatsAppCustomerSession } from "../src/channels/account/swissdata/whatsapp-customer-session.js";
import { exchangeVerifiedWhatsAppOtp, renewWhatsAppActivity, revokeWhatsAppShopToken } from "../src/channels/account/swissdata/whatsapp-otp-exchange.js";

const identity = { customerId: "c".repeat(24), userId: "d".repeat(24), phone: "12025550104", email: "Example@EXAMPLE.test" };
const token = "zw1_" + "f".repeat(64);

test("the OTP exchange signs a single verified shop identity and requires a matching, unexpired scoped credential", async t => {
  const previous = { whatsappOtpExchangeKey: env.whatsappOtpExchangeKey, swissdataShopId: env.swissdataShopId,
    swissdataBaseUrl: env.swissdataBaseUrl, swissdataApiKey: env.swissdataApiKey };
  t.after(() => { Object.assign(env, previous); });
  const key = Buffer.alloc(32, 42);
  Object.assign(env, { swissdataShopId: "b".repeat(24), swissdataApiKey: "public-fixture",
    swissdataBaseUrl: "https://swissdata.example.test/api", whatsappOtpExchangeKey: key.toString("base64") });
  const now = Date.now(), expires = new Date(now + 600_000).toISOString();
  const success = { token, customerId: identity.customerId, userId: identity.userId, expires };
  const renewal = await renewWhatsAppActivity(token,now,async (url,init) => {
    assert.equal(new URL(String(url)).pathname, "/api/shop/" + env.swissdataShopId + "/whatsapp/customer-session/activity");
    assert.equal(init?.method, "POST");
    assert.deepEqual(JSON.parse(String(init.body)), {sentAt:now});
    const proofPayload = ["zelo-whatsapp-activity-v1",env.swissdataShopId,createHash("sha256").update(token).digest("hex"),now];
    const headers = new Headers(init.headers);
    assert.equal(headers.get("X-Zelo-Customer-Session"), token);
    assert.equal(headers.get("X-Zelo-Otp-Proof"),createHmac("sha256",key).update(JSON.stringify(proofPayload)).digest("hex"));
    return Response.json({customerId:identity.customerId,userId:identity.userId,expires});
  });
  assert.deepEqual(renewal,{customerId:identity.customerId,userId:identity.userId,expiresAt:Date.parse(expires)});
  const result = await exchangeVerifiedWhatsAppOtp(identity, async (url, init) => {
    assert.equal(String(url), "https://swissdata.example.test/api/shop/" + env.swissdataShopId + "/whatsapp/customer-session?apiKey=public-fixture");
    assert.equal(init?.method, "POST");
    assert.equal(init.redirect, "error");
    const payload = JSON.parse(String(init.body));
    assert.deepEqual(Object.keys(payload).sort(), ["customerId", "email", "issuedAt", "nonce", "phone", "userId"]);
    assert.match(payload.nonce, /^[a-f0-9]{32}$/);
    assert.ok(payload.issuedAt >= now && payload.issuedAt <= Date.now());
    const canonical = ["zelo-whatsapp-otp-v1", env.swissdataShopId, identity.customerId, identity.userId,
      identity.phone, identity.email.toLowerCase(), payload.issuedAt, payload.nonce];
    assert.equal(payload.email, identity.email.toLowerCase());
    const headers = new Headers(init.headers);
    assert.equal(headers.get("X-Zelo-Otp-Proof"), createHmac("sha256", key).update(JSON.stringify(canonical)).digest("hex"));
    assert.equal(headers.has("authorization"), false);
    return Response.json(success);
  });
  assert.deepEqual(result, { token, expiresAt: Date.parse(expires) });
  for (const incorrect of [{ userId: identity.customerId }, { customerId: "" }, { expires: "not a date" },
    { expires: new Date(now - 10_000).toISOString() }, { token: "ordinary-shop-token" }]) {
    await assert.rejects(exchangeVerifiedWhatsAppOtp(identity, async () => Response.json({ ...success, ...incorrect })));
  }
  await revokeWhatsAppShopToken(token, async (_url, init) => {
    assert.equal(init?.method, "DELETE");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("X-Zelo-Customer-Session"), token);
    assert.equal(headers.has("authorization"), false);
    return new Response(null, { status: 204 });
  });
  env.whatsappOtpExchangeKey = "invalid";
  await assert.rejects(exchangeVerifiedWhatsAppOtp(identity, async () => assert.fail("invalid config must stop before network")));
});

test("an in-flight OTP is single-use; logout invalidates a later exchange result", async () => {
  const userRef = "wa:" + identity.phone;
  let code = "", exchanges = 0, revoked = "";
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  const deps: WhatsAppPasswordlessDeps = {
    lookupCustomer: async () => ({ ok: true, identity }), sendOtpEmail: async (input) => { code = input.code; return { ok: true }; },
    issueOnboardingOffer: () => assert.fail("known identity"),
    exchange: async () => { exchanges++; entered(); await wait; return { token, expiresAt: Date.now() + 60_000 }; },
    revoke: async received => { revoked = received; },
  };
  const submit = (text: string) => ensureWhatsAppPasswordlessSession({ phone: identity.phone, userRef, text }, deps);
  await submit("bonjour");
  const verifying = submit(code);
  await started;
  await submit(code);
  assert.equal(exchanges, 1);
  await submit("logout");
  release();
  await verifying;
  assert.equal(getWhatsAppCustomerSession(userRef), null);
  assert.equal(revoked, token);
});

test("wrong code, changed binding and failed exchange never start a customer session", async () => {
  const phone = "12025550105", userRef = "wa:" + phone;
  let code = "", email = identity.email, exchanges = 0;
  const deps: WhatsAppPasswordlessDeps = {
    lookupCustomer: async () => ({ ok: true, identity: { ...identity, email } }),
    sendOtpEmail: async (input) => { code = input.code; return { ok: true }; },
    exchange: async () => { exchanges++; throw new Error("exchange unavailable"); },
    revoke: async () => {}, issueOnboardingOffer: () => assert.fail("known identity"),
  };
  const submit = (text: string) => ensureWhatsAppPasswordlessSession({ phone, userRef, text }, deps);
  await submit("bonjour");
  await submit(code === "000000" ? "000001" : "000000");
  assert.equal(exchanges, 0);
  email = "changed@example.test";
  await submit(code);
  assert.equal(exchanges, 0);
  await submit("bonjour");
  const consumed = code;
  await submit(consumed);
  await submit(consumed);
  assert.equal(exchanges, 1);
  assert.equal(getWhatsAppCustomerSession(userRef), null);
  await submit("logout");
});
