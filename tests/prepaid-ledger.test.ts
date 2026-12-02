import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { tariffFingerprint } from "../src/budget/pricing.js";
import { initializeTrialLedger, TRIAL_EXPIRES_AT, TrialBudgetError, TrialLedger } from "../src/budget/trial-ledger.js";

const usd = 1e9;
const grantExpiry = "2027-11-23T12:00:00Z";
const beforePromoExpiry = Date.parse(TRIAL_EXPIRES_AT) - 3_600_000;
const afterPromoExpiry = Date.parse(TRIAL_EXPIRES_AT) + 1;

function tempLedger(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "zelo-purchased-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "budget.sqlite");
  initializeTrialLedger(path);
  return path;
}

test("upgrade preserves existing reservations and does not fund production without an explicit purchase", t => {
  const path = tempLedger(t);
  const old = new DatabaseSync(path);
  old.exec("INSERT INTO reservations VALUES('legacy-final',2000000000,1000000000),('legacy-inflight',1000000000,NULL)");
  old.close();
  let ledger = new TrialLedger(path, () => afterPromoExpiry);
  assert.equal(ledger.status().committedNanoUsd, 2 * usd);
  assert.equal(ledger.status().remainingNanoUsd, 0);
  assert.throws(() => ledger.reserve(1), TrialBudgetError);
  assert.throws(() => ledger.creditPurchase("invoice:grant-a", "9.12", grantExpiry, "unverified"));
  assert.equal(ledger.creditPurchase("invoice:grant-a", "9.12", grantExpiry, tariffFingerprint), true);
  assert.equal(ledger.creditPurchase("invoice:GRANT-A", "9.12", grantExpiry, tariffFingerprint), false);
  assert.throws(() => ledger.creditPurchase("grant:alias-for-same-payment", "9.12", grantExpiry, tariffFingerprint));
  assert.throws(() => ledger.creditPurchase("invoice:grant-a", "9.13", grantExpiry, tariffFingerprint));
  assert.throws(() => ledger.creditPurchase("invoice:grant-a", "9.12", "2029-04-03T01:00:00Z", tariffFingerprint));
  assert.equal(ledger.status().remainingNanoUsd, 9_120_000_000);
  ledger.close();
  ledger = new TrialLedger(path, () => afterPromoExpiry);
  try {
    ledger.settle("legacy-inflight", 10);
    assert.equal(ledger.status().remainingNanoUsd, 9_120_000_000);
    const hold = ledger.reserve(9_120_000_000);
    assert.throws(() => ledger.reserve(1));
    ledger.settle(hold, 9 * usd);
    assert.equal(ledger.status().remainingNanoUsd, 120_000_000);
  } finally { ledger.close(); }
});

test("an unresolved request reserves each funding source and a late settlement returns only unexpired credit", t => {
  let now = beforePromoExpiry;
  const path = tempLedger(t);
  const ledger = new TrialLedger(path, () => now);
  const other = new TrialLedger(path, () => now);
  try {
    const first = ledger.reserve(3 * usd);
    ledger.creditPurchase("invoice:grant-one", "10.00", grantExpiry, tariffFingerprint);
    const split = other.reserve(3 * usd); // 1 USD promo + 2 USD prepaid
    now = afterPromoExpiry;
    assert.equal(other.status().remainingNanoUsd, 8 * usd);
    assert.throws(() => ledger.reserve(8 * usd + 1));
    ledger.settle(first, usd); // Unused promo expires.
    assert.equal(ledger.status().remainingNanoUsd, 8 * usd);
    other.settle(split, 1_400_000_000);
    assert.equal(ledger.status().remainingNanoUsd, 9_600_000_000);
    const all = ledger.reserve(9_600_000_000);
    assert.throws(() => other.reserve(1));
    ledger.settle(all, 5 * usd);
    assert.equal(other.status().remainingNanoUsd, 4_600_000_000);
    ledger.freeze();
    assert.equal(other.status().remainingNanoUsd, 0);
    other.creditPurchase("invoice:another-grant", "1.00", grantExpiry, tariffFingerprint);
    assert.throws(() => other.reserve(1));
  } finally { other.close(); ledger.close(); }
});

test("verified paid credit uses the real grant expiry and can resume under a newly attested tariff without replenishment", t => {
  const path = tempLedger(t);
  let now = afterPromoExpiry;
  const ledger = new TrialLedger(path, () => now);
  try {
    ledger.creditPurchase("invoice:fixture-expiring-credit", "10.00", grantExpiry, tariffFingerprint);
    const used = ledger.reserve(2 * usd);
    ledger.settle(used, usd);
    const db = new DatabaseSync(path);
    db.exec("UPDATE prepaid_grants SET tariff='previous tariff'");
    db.close();
    assert.equal(ledger.status().remainingNanoUsd, 0);
    assert.throws(() => ledger.reserve(1));
    ledger.creditPurchase("invoice:fixture-expiring-credit", "10", grantExpiry, tariffFingerprint);
    now = Date.parse("2027-10-01T00:00:00Z");
    assert.equal(ledger.status().remainingNanoUsd, 9 * usd);
    now = Date.parse(grantExpiry) - 60_000;
    assert.equal(ledger.status().remainingNanoUsd, 0);
    assert.throws(() => ledger.reserve(1));
  } finally { ledger.close(); }
});

test("individually expiring purchases share a reservation without resurrecting expired credit", t => {
  const path = tempLedger(t);
  let now = afterPromoExpiry;
  const ledger = new TrialLedger(path, () => now);
  try {
    const early = "2027-04-01T00:00:00Z";
    ledger.creditPurchase("invoice:g-early", "2", early, tariffFingerprint);
    ledger.creditPurchase("invoice:g-later", "3", grantExpiry, tariffFingerprint);
    const pending = ledger.reserve(4 * usd);
    now = Date.parse(early);
    assert.equal(ledger.status().remainingNanoUsd, usd);
    ledger.settle(pending, usd);
    assert.equal(ledger.status().remainingNanoUsd, 3 * usd);
  } finally { ledger.close(); }
});
