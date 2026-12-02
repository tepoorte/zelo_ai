import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { WhatsAppSessionStore } from "../src/channels/account/swissdata/whatsapp-session-store.js";
import { clearWhatsAppCustomerSession, getWhatsAppCustomerSession, setWhatsAppCustomerSession,
  touchWhatsAppCustomerSession } from "../src/channels/account/swissdata/whatsapp-customer-session.js";

const phone = "12025550108", userRef = "wa:" + phone;
const identity = { userRef, phone, userId:"u", customerId:"c", email:"fixture@example.test",
  accessToken:"zw1_" + "a".repeat(64), credentialExpiresAt: Date.now() + 60_000 };

test("restart recovers a scoped capability only with the original encryption key; logout remains effective", t => {
  const dir = mkdtempSync(join(tmpdir(), "zelo-sliding-session-"));
  t.after(() => { clearWhatsAppCustomerSession(userRef); rmSync(dir,{recursive:true,force:true}); });
  const key = randomBytes(32).toString("base64");
  const session = setWhatsAppCustomerSession(identity);
  const first = new WhatsAppSessionStore(dir,key);
  first.write(session);
  first.close();
  assert.ok(!readFileSync(join(dir,"whatsapp-sessions.sqlite")).includes(Buffer.from(identity.accessToken)));
  const otherKey = new WhatsAppSessionStore(dir,randomBytes(32).toString("base64"));
  assert.equal(otherKey.read(userRef),null);
  otherKey.close();
  const second = new WhatsAppSessionStore(dir,key);
  assert.deepEqual(second.read(userRef),session);
  second.delete(userRef);
  second.close();
  const reopened = new WhatsAppSessionStore(dir,key);
  assert.equal(reopened.read(userRef),null);
  reopened.close();
});

test("activity follows the customer's last message, honors revocation and cannot resurrect a concurrent logout", async t => {
  t.after(() => clearWhatsAppCustomerSession(userRef));
  const session = setWhatsAppCustomerSession(identity);
  const sentAt = Date.now(), expiresAt = sentAt + 14*86400_000;
  const receipt = {userId:identity.userId,customerId:identity.customerId,expiresAt};
  const touched = await touchWhatsAppCustomerSession(session,sentAt,async () => receipt);
  assert.equal(touched?.expiresAt, expiresAt);
  assert.equal(await touchWhatsAppCustomerSession(touched!, sentAt, async () => null),null);
  assert.equal(getWhatsAppCustomerSession(userRef),null);
  const newLogin = setWhatsAppCustomerSession(identity);
  assert.equal(await touchWhatsAppCustomerSession(newLogin,sentAt,async () => {
    clearWhatsAppCustomerSession(userRef); return receipt;
  }),null);
  assert.equal(getWhatsAppCustomerSession(userRef),null);
});
