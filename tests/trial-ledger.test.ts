import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  initializeTrialLedger, TrialBudgetError, TrialLedger,
  TRIAL_CAP_NANO_USD, TRIAL_EXPIRES_AT,
} from "../src/budget/trial-ledger.js";

const dollar = 1_000_000_000;
const beforeExpiry = Date.parse("2026-11-22T10:00:00Z");

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "zelo-trial-ledger-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "trial.sqlite");
}

test("admission requires an initialized ledger and provisioning cannot reset an existing file", t => {
  const path = fixture(t);
  assert.throws(() => new TrialLedger(path));
  writeFileSync(path, "");
  assert.throws(() => initializeTrialLedger(path));
});

test("outstanding charges survive restart and reinitialization and only verified final cost frees headroom", t => {
  const path = fixture(t);
  initializeTrialLedger(path);
  let ledger = new TrialLedger(path, () => beforeExpiry);
  const first = ledger.reserve(3 * dollar);
  ledger.close();
  initializeTrialLedger(path);
  ledger = new TrialLedger(path, () => beforeExpiry);
  try {
    const second = ledger.reserve(dollar);
    assert.throws(() => ledger.reserve(1), TrialBudgetError);
    assert.throws(() => ledger.settle("unknown", 0), TrialBudgetError);
    assert.throws(() => ledger.settle(first, -1), TrialBudgetError);
    assert.equal(ledger.status().committedNanoUsd, TRIAL_CAP_NANO_USD);
    ledger.settle(first, 2 * dollar);
    ledger.settle(first, 2 * dollar);
    assert.equal(ledger.status().remainingNanoUsd, dollar);
    ledger.settle(second, 0);
    ledger.reserve(2 * dollar);
    assert.throws(() => ledger.reserve(1), TrialBudgetError);
  } finally { ledger.close(); }
});

test("a reported cost above the reservation stops subsequent calls and cannot be reset by restarting", t => {
  const path = fixture(t);
  initializeTrialLedger(path);
  let ledger = new TrialLedger(path, () => beforeExpiry);
  const id = ledger.reserve(250);
  assert.throws(() => ledger.settle(id, 251), TrialBudgetError);
  ledger.close();
  ledger = new TrialLedger(path, () => beforeExpiry);
  try {
    assert.equal(ledger.status().remainingNanoUsd, 0);
    assert.throws(() => ledger.reserve(1), TrialBudgetError);
  } finally { ledger.close(); }
});

test("cannot extend the grant, start an unpriced call, or start a call too close to expiry", t => {
  const path = fixture(t);
  let now = beforeExpiry;
  assert.throws(() => initializeTrialLedger(path, "2026-11-24T00:00:00Z"), TrialBudgetError);
  const early = "2026-11-23T09:00:00Z";
  initializeTrialLedger(path, early);
  assert.throws(() => initializeTrialLedger(path, TRIAL_EXPIRES_AT), TrialBudgetError);
  const ledger = new TrialLedger(path, () => now);
  try {
    for (const invalid of [0, -1, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1])
      assert.throws(() => ledger.reserve(invalid), TrialBudgetError);
    const started = ledger.reserve(12);
    now = Date.parse(early) - 60_000;
    assert.throws(() => ledger.reserve(1), TrialBudgetError);
    now = Date.parse(early) + 1;
    ledger.settle(started, 7);
    assert.equal(ledger.status().committedNanoUsd, 7);
    assert.throws(() => ledger.reserve(1), TrialBudgetError);
  } finally { ledger.close(); }
});

test("an unpriced provider change freezes new independent callers immediately", t => {
  const path = fixture(t);
  initializeTrialLedger(path);
  const first = new TrialLedger(path, () => beforeExpiry);
  const second = new TrialLedger(path, () => beforeExpiry);
  try {
    const pending = first.reserve(45);
    first.freeze();
    first.settle(pending, 42);
    assert.throws(() => second.reserve(1), TrialBudgetError);
    assert.equal(second.status().committedNanoUsd, 42);
  } finally { first.close(); second.close(); }
});

test("separate processes compete for one persistent lifetime balance", async t => {
  const path = fixture(t);
  initializeTrialLedger(path);
  const source = new URL("../src/budget/trial-ledger.ts", import.meta.url).href;
  const worker = `
    import { TrialBudgetError, TrialLedger } from ${JSON.stringify(source)};
    const ledger = new TrialLedger(process.argv[1], () => ${beforeExpiry});
    try { ledger.reserve(${3 * dollar}); }
    catch (err) { if (!(err instanceof TrialBudgetError)) throw err; process.exitCode = 2; }
    finally { ledger.close(); }
  `;
  const start = () => new Promise<number | null>((resolve, reject) => {
    const proc = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", worker, path],
      { stdio: ["ignore", "ignore", "inherit"] });
    proc.once("error", reject);
    proc.once("exit", resolve);
  });
  const outcomes = await Promise.all([start(), start(), start()]);
  assert.deepEqual(outcomes.sort(), [0, 2, 2]);
  const ledger = new TrialLedger(path, () => beforeExpiry);
  try {
    assert.equal(ledger.status().remainingNanoUsd, dollar);
  } finally { ledger.close(); }
});
