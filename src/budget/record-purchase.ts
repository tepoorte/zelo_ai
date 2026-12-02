import { tariff, tariffFingerprint } from "./pricing.js";
import { trialLedgerPath } from "./trial-client.js";
import { TrialLedger } from "./trial-ledger.js";

// Administrative entry point in the production image. It never uses the OpenAI
// API, creates a database or purchases a credit.
function run() {
  const [command, id, amount, expiry, reviewed, ...extra] = process.argv.slice(2);
  if (command === "--tariff" && !id) {
    console.log(JSON.stringify({ tariff, fingerprint: tariffFingerprint }, null, 2));
    return;
  }
  if (command !== "--record" || !id || !amount || !expiry || !reviewed || extra.length)
    throw new Error("Uso: --tariff oppure --record RIFERIMENTO USD_NETTI SCADENZA_UTC TARIFFA_VERIFICATA");
  const ledger = new TrialLedger(trialLedgerPath);
  try {
    const created = ledger.creditPurchase(id, amount, expiry, reviewed);
    console.log(created ? "Credito registrato." : "Credito già registrato. Nessun nuovo importo.");
    console.log("Budget disponibile (USD):", (ledger.status().remainingNanoUsd / 1e9).toFixed(9));
  } finally {
    ledger.close();
  }
}
try { run(); }
catch (e) {
  console.error(e instanceof Error ? e.message : "Impossibile registrare il credito.");
  process.exitCode = 1;
}
