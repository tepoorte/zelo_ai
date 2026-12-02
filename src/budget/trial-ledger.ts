import { tariffFingerprint } from "./pricing.js";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, lstatSync, openSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export const TRIAL_CAP_NANO_USD = 4_000_000_000;
// Historical demo grant. Live deployments explicitly provision their own prepaid budget.
export const TRIAL_EXPIRES_AT = "2026-11-23T23:00:00.000Z";
const lastExpiry = Date.parse(TRIAL_EXPIRES_AT);
// The Responses client times out after three minutes. Stop admitting calls
// before the grant expires, even if the user still has money in the ledger.
const closingMarginMs = 5 * 60 * 1000;
const trialId = "atlas-demo-trial";

const promo = "promo";

export class TrialBudgetError extends Error {}

function checkedExpiry(value: number) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > lastExpiry)
    throw new TrialBudgetError("La date de fin de l’essai est invalide.");
  return value;
}

function openExisting(path: string) {
  if (!lstatSync(path).isFile())
    throw new TrialBudgetError("Le registre du budget est indisponible.");
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON;");
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

/** Called explicitly during provisioning only. Existing files are never reset. */
export function initializeTrialLedger(path: string, expiresAt = TRIAL_EXPIRES_AT): void {
  const expiry = checkedExpiry(Date.parse(expiresAt));
  const canonicalExpiry = new Date(expiry).toISOString();
  if (canonicalExpiry !== expiresAt && canonicalExpiry.replace(".000Z", "Z") !== expiresAt)
    throw new TrialBudgetError("Utilise une date UTC au format ISO.");
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const ledger = new TrialLedger(path);
    try {
      if (ledger.status().expiresAt !== canonicalExpiry)
        throw new TrialBudgetError("Le registre existant possède une autre échéance.");
    } finally {
      ledger.close();
    }
    return;
  }
  const db = openExisting(path);
  try {
    db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE trial (
        id TEXT PRIMARY KEY,
        expires_ms INTEGER NOT NULL,
        frozen INTEGER NOT NULL DEFAULT 0 CHECK(frozen IN (0, 1))
      ) STRICT;
      CREATE TABLE reservations (
        id TEXT PRIMARY KEY,
        maximum INTEGER NOT NULL CHECK(maximum > 0),
        settled INTEGER CHECK(settled BETWEEN 0 AND maximum)
      ) STRICT;
    `);
    db.prepare("INSERT INTO trial(id, expires_ms) VALUES(?, ?)").run(trialId, expiry);
    db.exec("COMMIT");
  } finally {
    db.close();
  }
}

export class TrialLedger {
  private readonly db: DatabaseSync;

  constructor(path: string, private readonly now: () => number = Date.now) {
    this.db = openExisting(path);
    try {
      // Verify that this is an existing trial before upgrading the schema. Empty
      // tables provide no allowance. Old reservations remain assigned to the promo.
      if (!this.db.prepare("SELECT id FROM trial WHERE id=?").get(trialId))
        throw new TrialBudgetError("Registre du budget introuvable.");
      this.write(() => this.db.exec(`
        CREATE TABLE IF NOT EXISTS prepaid_grants (
          receipt TEXT PRIMARY KEY, source TEXT NOT NULL, amount INTEGER NOT NULL CHECK(amount > 0),
          expires_ms INTEGER NOT NULL, tariff TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS funding_shares (
          reservation_id TEXT NOT NULL, fund TEXT NOT NULL,
          starting INTEGER NOT NULL CHECK(starting >= 0), amount INTEGER NOT NULL CHECK(amount > 0),
          PRIMARY KEY (reservation_id, fund)
        ) STRICT;
      `));
      this.status();
    } catch (err) {
      this.close();
      throw err;
    }
  }

  private balances() {
    // A receipt can fund only its own reservations. If a reservation spans two
    // grants, final cost consumes the earlier portion first. Unsettled requests
    // retain every share, including after restart or expiry.
    const rows = this.db.prepare(`
      WITH debits(fund, debit) AS (
        SELECT 'promo', COALESCE(SUM(COALESCE(r.settled,r.maximum)),0)
          FROM reservations r WHERE NOT EXISTS (
            SELECT 1 FROM funding_shares f WHERE f.reservation_id=r.id
          )
        UNION ALL
        SELECT s.fund, SUM(MIN(s.amount, MAX(0, COALESCE(r.settled,r.maximum) - s.starting)))
          FROM funding_shares s JOIN reservations r ON r.id=s.reservation_id GROUP BY s.fund
      ), funds(fund, cap, expiry, rated) AS (
        SELECT 'promo', ?, expires_ms, 1 FROM trial WHERE id=?
        UNION ALL SELECT receipt, amount, expires_ms, (tariff=?) FROM prepaid_grants
      )
      SELECT f.fund, f.cap, f.expiry, f.rated, COALESCE(SUM(d.debit),0) AS debit,
             (SELECT frozen FROM trial WHERE id=?) AS frozen
        FROM funds f LEFT JOIN debits d ON f.fund=d.fund GROUP BY f.fund
        ORDER BY (f.fund != 'promo'), f.expiry, f.fund
    `).all(TRIAL_CAP_NANO_USD, trialId, tariffFingerprint, trialId);
    if (!rows.length || rows[0].fund !== promo) throw new TrialBudgetError("Registre du budget invalide.");
    const now = this.now();
    return rows.map(row => {
      const fund = String(row.fund), cap = Number(row.cap), debit = Number(row.debit);
      const expiry = fund === promo ? checkedExpiry(Number(row.expiry)) : Number(row.expiry);
      if (![0, 1].includes(Number(row.frozen)) || !Number.isSafeInteger(cap) || cap <= 0 ||
          !Number.isSafeInteger(debit) || debit < 0 || debit > cap || !Number.isSafeInteger(expiry))
        throw new TrialBudgetError("Le solde du budget est invalide.");
      const open = row.frozen === 0 && row.rated === 1 && Number.isSafeInteger(now) && now < expiry - closingMarginMs;
      return { fund, cap, debit, expiry, available: open ? cap - debit : 0 };
    });
  }

  status() {
    const balances = this.balances();
    const capNanoUsd = balances.reduce((sum, f) => sum + f.cap, 0);
    if (!Number.isSafeInteger(capNanoUsd)) throw new TrialBudgetError("Budget hors limites.");
    return {
      capNanoUsd,
      committedNanoUsd: balances.reduce((sum, f) => sum + f.debit, 0),
      remainingNanoUsd: balances.reduce((sum, f) => sum + f.available, 0),
      // Kept for the original provisioning check and existing callers.
      expiresAt: new Date(balances[0].expiry).toISOString(),
    };
  }

  /** Explicit provisioning only. The reference is the provider’s invoice number (or credit grant ID for a
   * grant-based ledger); only its source and hash are stored. USD must be the net credited amount. */
  creditPurchase(reference: string, netUsd: string, grantExpiresAt: string, reviewedTariff: string): boolean {
    if (reviewedTariff !== tariffFingerprint) throw new TrialBudgetError("Le tarif doit être vérifié pour cette version.");
    const providerReference = /^(invoice|grant):([A-Za-z0-9][A-Za-z0-9_./-]{0,159})$/.exec(reference.trim());
    if (!providerReference ||
        !/^(?:0|[1-9]\d{0,5})(?:\.\d{1,2})?$/.test(netUsd))
      throw new TrialBudgetError("Identifiant de crédit ou montant USD invalide.");
    const [dollars, cents = ""] = netUsd.split(".");
    const amount = (Number(dollars) * 100 + Number(cents.padEnd(2, "0"))) * 10_000_000;
    const expiry = Date.parse(grantExpiresAt);
    if (amount <= 0 || !Number.isSafeInteger(expiry) ||
        ![new Date(expiry).toISOString(), new Date(expiry).toISOString().replace(".000Z", "Z")].includes(grantExpiresAt))
      throw new TrialBudgetError("Montant ou échéance UTC invalide.");
    const [, source, identifier] = providerReference;
    const canonical = source === "invoice" ? identifier.toUpperCase() : identifier;
    const receipt = createHash("sha256").update(source + ":" + canonical).digest("hex");
    return this.write(() => {
      const existing = this.db.prepare("SELECT amount, expires_ms, tariff FROM prepaid_grants WHERE receipt=?").get(receipt);
      if (existing) {
        if (existing.amount !== amount || existing.expires_ms !== expiry)
          throw new TrialBudgetError("Ce crédit existe déjà avec d’autres conditions.");
        // An explicit re-attestation can resume unused funds on a newly reviewed
        // tariff. It never alters the amount, expiry, holds or globally frozen state.
        if (existing.tariff !== reviewedTariff)
          this.db.prepare("UPDATE prepaid_grants SET tariff=? WHERE receipt=?").run(reviewedTariff, receipt);
        return false;
      }
      // One stable source per installation prevents recording the same purchase
      // first under the invoice number and later under the grant ID.
      if (this.db.prepare("SELECT 1 FROM prepaid_grants WHERE source!=? LIMIT 1").get(source))
        throw new TrialBudgetError("Utilise le même type de référence que pour les crédits précédents.");
      const status = this.status();
      if (expiry <= this.now() || !Number.isSafeInteger(status.capNanoUsd + amount))
        throw new TrialBudgetError("Le crédit ne peut pas être affecté à ce registre.");
      this.db.prepare("INSERT INTO prepaid_grants(receipt,source,amount,expires_ms,tariff) VALUES(?,?,?,?,?)")
        .run(receipt, source, amount, expiry, reviewedTariff);
      return true;
    });
  }

  private write<T>(operation: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.db.exec("COMMIT");
      return result;
    } catch (err) {
      try { this.db.exec("ROLLBACK"); } catch { /* SQLite may have rolled back on error. */ }
      throw err;
    }
  }

  /** A successful return means the whole worst-case charge is already durable. */
  reserve(maxNanoUsd: number): string {
    if (!Number.isSafeInteger(maxNanoUsd) || maxNanoUsd <= 0)
      throw new TrialBudgetError("Le coût maximal de la requête est inconnu.");
    return this.write(() => {
      const funds = this.balances();
      const id = randomUUID();
      this.db.prepare("INSERT INTO reservations(id, maximum) VALUES(?, ?)").run(id, maxNanoUsd);
      let reserved = 0;
      for (const fund of funds) {
        const share = Math.min(maxNanoUsd - reserved, fund.available);
        if (share === 0) continue;
        if (fund.fund !== promo || share !== maxNanoUsd)
          this.db.prepare("INSERT INTO funding_shares(reservation_id,fund,starting,amount) VALUES(?,?,?,?)")
            .run(id, fund.fund, reserved, share);
        reserved += share;
        if (reserved === maxNanoUsd) break;
      }
      if (reserved !== maxNanoUsd)
        throw new TrialBudgetError("Le budget disponible ne couvre pas cet appel.");
      return id;
    });
  }

  /** Provider results outside the priced contract invalidate further reservations. */
  freeze(): void {
    this.db.prepare("UPDATE trial SET frozen=1 WHERE id=?").run(trialId);
  }

  /** Call only for verified final provider usage belonging to this reservation. */
  settle(id: string, actualNanoUsd: number): void {
    if (!Number.isSafeInteger(actualNanoUsd) || actualNanoUsd < 0)
      throw new TrialBudgetError("Le coût final de la requête est invalide.");
    const consistent = this.write(() => {
      const row = this.db.prepare("SELECT maximum, settled FROM reservations WHERE id=?").get(id);
      if (!row) throw new TrialBudgetError("Réservation de budget inconnue.");
      if (actualNanoUsd > Number(row.maximum) || (row.settled !== null && row.settled !== actualNanoUsd)) {
        this.freeze();
        return false;
      }
      this.db.prepare("UPDATE reservations SET settled=? WHERE id=?").run(actualNanoUsd, id);
      return true;
    });
    if (!consistent)
      throw new TrialBudgetError("Coût incohérent. Les appels OpenAI sont bloqués.");
  }

  close(): void {
    this.db.close();
  }
}
