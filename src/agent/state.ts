import type { CancellationOrder } from "../commerce/order-cancellation.js";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DeliverySlot, ProductPhoto, ProductSummary } from "../commerce/types.js";

import type { Proposal } from "./proposals.js";
import type { TurnFailure } from "./turn-failure.js";

export type DisplayProduct = Pick<
  ProductSummary,
  "productId" | "name" | "size" | "unitPriceCents" | "priceBasis"
>;
export interface TurnReply {
  message: string;
  /** Text still to deliver when the channel already sent an intermediate basket. */
  remainingMessage?: string;
  refreshBasket?: boolean;
  productPhotos?: ProductPhoto[];
}
export interface HistoricalExchange {
  id: string;
  at: string;
  user: string;
  assistant: string;
  shown: DisplayProduct[];
  proposals: Proposal[];
  snapshotComplete: boolean;
}
export interface RecallPage {
  historicalOnly: true;
  turns: HistoricalExchange[];
  nextBeforeId: string | null;
}
export interface CompactionBatch {
  previousDigest: string | null;
  exchanges: { ref: string; user: string; assistant: string }[];
  through: number;
}
export interface Memory {
  /** Fingerprint of the order explicitly offered in the immediately preceding reply. */
  checkoutOfferRef?: string;
  cancellationOffer?: CancellationOrder;
  orderSlotOffer?: OrderSlotOffer;
  digest: string | null;
  hasUncompactedHistory: boolean;
  dialogue: { role: "user" | "assistant"; content: string }[];
  shown: DisplayProduct[];
  proposals: Proposal[];
}
export interface OrderSlotOffer {
  basketRef: string;
  slots: DeliverySlot[];
}
export class TurnError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}
const interrupted =
  "Traitement interrompu. Vérifie le panier avant de demander une nouvelle modification.";
export const uncertainReply = { message: interrupted, refreshBasket: true };
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export const ownerKey = (channel: string, session: string) =>
  digest(JSON.stringify([channel, session]));
export const safeText = (s: string) =>
  s
    .replace(/\b(?:\d[ -]?){13,19}\b/g, "[••••]")
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "[••••]");

const workingTurns = 8;
const compactThreshold = workingTurns * 2;
const recallBudget = 22_000;
const tokens = (s: string) =>
  s
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
export const publicRef = (owner: string, id: string) =>
  digest(JSON.stringify([owner, id]));
const isRef = (s: string) => /^[a-f0-9]{64}$/.test(s);
type ArchiveRow = { [key: string]: unknown };

function snapshot<T>(value: unknown): T[] {
  if (value === null || value === undefined) return [];
  const data: unknown = JSON.parse(String(value));
  if (!Array.isArray(data))
    throw new Error("Archive de conversation illisible.");
  return data;
}

function replyPhotos(row: ArchiveRow): Pick<TurnReply, "productPhotos"> {
  if (!row.product_photos) return {};
  return { productPhotos: snapshot<ProductPhoto>(row.product_photos) };
}

function fullExchange(row: ArchiveRow): HistoricalExchange {
  return {
    id: String(row.recall_ref),
    at: new Date(Number(row.created)).toISOString(),
    user: String(row.user_text),
    assistant: String(row.reply),
    shown: snapshot<DisplayProduct>(row.shown),
    proposals: snapshot<Proposal>(row.proposals),
    snapshotComplete: true,
  };
}

function excerpt(value: string, max: number): string {
  const text = value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").trim();
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

function preview(row: ArchiveRow, budget: number): HistoricalExchange {
  const full = fullExchange(row);
  const result: HistoricalExchange = {
    ...full,
    user: excerpt(full.user, 240),
    assistant: excerpt(full.assistant, 360),
    shown: [],
    proposals: [],
  };
  let bytes = Buffer.byteLength(JSON.stringify(result));
  // Keep original positions. A proposal is either complete or omitted from the preview.
  function takePrefix<T>(items: T[]): T[] {
    const resultItems: T[] = [];
    for (const item of items) {
      const size = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (bytes + size > budget) {
        result.snapshotComplete = false;
        break;
      }
      bytes += size;
      resultItems.push(item);
    }
    return resultItems;
  }
  result.proposals = takePrefix(full.proposals);
  result.shown = takePrefix(full.shown);
  return result;
}

// Keep a single token for the owner in FTS, with an independent owner check on the raw turn.
function searchExpression(owner: string, terms: string[]): string {
  const quoted = (term: string) => '"' + term.replaceAll('"', '""') + '"';
  const scope = "scope : " + quoted(Buffer.from(owner).toString("hex"));
  return [
    scope,
    ...terms.map(
      (term) => "body : " + quoted(term) + (term.length >= 4 ? "*" : ""),
    ),
  ].join(" AND ");
}

function initializeSearch(db: DatabaseSync): boolean {
  db.exec(`CREATE TABLE IF NOT EXISTS recall_index_state (id INTEGER PRIMARY KEY, dirty INTEGER NOT NULL);
    INSERT OR IGNORE INTO recall_index_state(id,dirty) VALUES(1,1)`);
  const builtIn = db
    .prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS available")
    .get();
  if (!builtIn?.available) {
    // An installation may temporarily reopen the file with a SQLite build without FTS.
    // Mark the index stale so the next capable build will include these exchanges.
    db.exec("UPDATE recall_index_state SET dirty=1 WHERE id=1");
    return false;
  }
  const corpus = (prefix: string) =>
    [
      prefix + "user_text",
      prefix + "reply",
      "COALESCE(" + prefix + "shown,'')",
      "COALESCE(" + prefix + "proposals,'')",
    ].join(" || ' ' || ");
  db.exec("BEGIN IMMEDIATE");
  try {
    const exists = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='turn_search'",
      )
      .get();
    db.exec(`CREATE VIEW IF NOT EXISTS turn_search_source AS
      SELECT archive_seq AS turn_key, lower(hex(owner)) AS scope, ${corpus("")} AS body FROM turns WHERE reply IS NOT NULL;
      CREATE VIRTUAL TABLE IF NOT EXISTS turn_search USING fts5(scope,body,content='turn_search_source',
        content_rowid='turn_key',tokenize='unicode61 remove_diacritics 2',prefix='4')`);
    if (
      !exists ||
      db.prepare("SELECT dirty FROM recall_index_state WHERE id=1").get()?.dirty
    ) {
      db.exec(`INSERT INTO turn_search(turn_search) VALUES('rebuild');
        UPDATE recall_index_state SET dirty=0 WHERE id=1`);
    }
    // TEMP triggers are active only on this capable writer. The raw exchange and index
    // update share SQLite's transaction, including recovery of an interrupted mutation.
    const insertNew = `INSERT INTO turn_search(rowid,scope,body) VALUES(NEW.archive_seq,lower(hex(NEW.owner)),${corpus("NEW.")});`;
    const removeOld = `INSERT INTO turn_search(turn_search,rowid,scope,body)
      VALUES('delete',OLD.archive_seq,lower(hex(OLD.owner)),${corpus("OLD.")});`;
    db.exec(`CREATE TEMP TRIGGER recall_insert AFTER INSERT ON main.turns WHEN NEW.reply IS NOT NULL BEGIN ${insertNew} END;
      CREATE TEMP TRIGGER recall_update_old BEFORE UPDATE OF reply,shown,proposals ON main.turns WHEN OLD.reply IS NOT NULL BEGIN ${removeOld} END;
      CREATE TEMP TRIGGER recall_update_new AFTER UPDATE OF reply,shown,proposals ON main.turns WHEN NEW.reply IS NOT NULL BEGIN ${insertNew} END;
      CREATE TEMP TRIGGER recall_delete BEFORE DELETE ON main.turns WHEN OLD.reply IS NOT NULL BEGIN ${removeOld} END;`);
    db.exec("COMMIT");
    return true;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// One SQLite owner per mounted data directory. Each container uses its own volume.
export class TurnStore {
  private db: DatabaseSync;
  private readonly indexedSearch: boolean;
  constructor(dir: string) {
    if (dir !== ":memory:") mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(
      dir === ":memory:" ? dir : join(dir, "agent.sqlite"),
    );
    this.db.function("zelo_archive_ref", { deterministic: true }, (owner, id) =>
      publicRef(String(owner), String(id)),
    );
    this.db.function(
      "zelo_archive_matches",
      { deterministic: true },
      (text, terms) => {
        const words = tokens(String(text));
        return String(terms)
          .split(" ")
          .every((term) =>
            words.some((word) =>
              term.length < 4 ? word === term : word.startsWith(term),
            ),
          )
          ? 1
          : 0;
      },
    );
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS turns (owner TEXT NOT NULL, id TEXT NOT NULL, input_hash TEXT NOT NULL,
        user_text TEXT NOT NULL, reply TEXT, shown TEXT, proposals TEXT, changed INTEGER NOT NULL DEFAULT 0,
        created INTEGER NOT NULL, recall_ref TEXT, archive_seq INTEGER, checkout_offer_ref TEXT, order_slot_offer TEXT, PRIMARY KEY(owner,id));
      CREATE TABLE IF NOT EXISTS compactions (owner TEXT PRIMARY KEY, through INTEGER NOT NULL, digest TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS turns_history ON turns(owner,created);`);
    if (
      !this.db
        .prepare("PRAGMA table_info(turns)")
        .all()
        .some((row) => row.name === "proposals")
    )
      this.db.exec("ALTER TABLE turns ADD COLUMN proposals TEXT");
    if (
      !this.db
        .prepare("PRAGMA table_info(turns)")
        .all()
        .some((row) => row.name === "recall_ref")
    )
      this.db.exec("ALTER TABLE turns ADD COLUMN recall_ref TEXT");
    if (
      !this.db
        .prepare("PRAGMA table_info(turns)")
        .all()
        .some((row) => row.name === "archive_seq")
    )
      this.db.exec("ALTER TABLE turns ADD COLUMN archive_seq INTEGER");
    if (
      !this.db.prepare("PRAGMA table_info(turns)").all()
        .some((row) => row.name === "checkout_offer_ref")
    )
      this.db.exec("ALTER TABLE turns ADD COLUMN checkout_offer_ref TEXT");
    if (
      !this.db.prepare("PRAGMA table_info(turns)").all()
        .some((row) => row.name === "order_slot_offer")
    )
      this.db.exec("ALTER TABLE turns ADD COLUMN order_slot_offer TEXT");
    if (!this.db.prepare("PRAGMA table_info(turns)").all().some((column) => column.name === "failure"))
      this.db.exec("ALTER TABLE turns ADD COLUMN failure TEXT");
    if (!this.db.prepare("PRAGMA table_info(turns)").all().some((column) => column.name === "cancellation_attempt"))
      this.db.exec("ALTER TABLE turns ADD COLUMN cancellation_attempt INTEGER");
    if (!this.db.prepare("PRAGMA table_info(turns)").all().some((column) => column.name === "cancellation_offer"))
      this.db.exec("ALTER TABLE turns ADD COLUMN cancellation_offer TEXT");
    if (!this.db.prepare("PRAGMA table_info(turns)").all().some((column) => column.name === "product_photos"))
      this.db.exec("ALTER TABLE turns ADD COLUMN product_photos TEXT");
    this.db.exec(`UPDATE turns SET archive_seq=rowid WHERE archive_seq IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS turns_sequence ON turns(archive_seq);
      CREATE INDEX IF NOT EXISTS turns_owner_sequence ON turns(owner,archive_seq);
      CREATE INDEX IF NOT EXISTS turns_open_sequence ON turns(owner,archive_seq) WHERE reply IS NULL;
      UPDATE turns SET recall_ref=zelo_archive_ref(owner,id) WHERE recall_ref IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS turns_owner_ref ON turns(owner,recall_ref)`);
    this.indexedSearch = initializeSearch(this.db);
    // A previous process may have crashed between Swissdata committing a change and returning its result.
    this.db
      .prepare(`UPDATE turns SET reply=CASE WHEN cancellation_attempt IS NOT NULL
         THEN 'Je n’ai pas pu confirmer l’annulation de ta commande n° ' || cancellation_attempt || '. Je peux revérifier son état.'
         ELSE ? END WHERE reply IS NULL AND changed=1`)
      .run(interrupted);
    this.db.exec("DELETE FROM turns WHERE reply IS NULL AND changed=0");
  }
  begin(owner: string, id: string, text: string): TurnReply | undefined {
    const old = this.db
      .prepare("SELECT input_hash,reply,changed,product_photos FROM turns WHERE owner=? AND id=?")
      .get(owner, id);
    const hash = digest(text);
    if (old) {
      if (old.input_hash !== hash)
        throw new TurnError(
          409,
          "Request ID already used with different content",
        );
      if (old.reply === null) throw new TurnError(409, "Request in progress");
      return { message: String(old.reply), refreshBasket: old.changed === 1, ...replyPhotos(old) };
    }
    this.db
      .prepare(
        `INSERT INTO turns (owner,id,input_hash,user_text,created,recall_ref,archive_seq)
      VALUES (?,?,?,?,?,?,(SELECT COALESCE(MAX(archive_seq),0)+1 FROM turns))`,
      )
      .run(owner, id, hash, safeText(text), Date.now(), publicRef(owner, id));
  }
  memory(owner: string): Memory {
    const checkpoint = this.db
      .prepare("SELECT digest,through FROM compactions WHERE owner=?")
      .get(owner);
    const pending = this.db
      .prepare(
        `SELECT user_text,reply,checkout_offer_ref,order_slot_offer,cancellation_offer FROM turns
      WHERE owner=? AND archive_seq>? AND reply IS NOT NULL ORDER BY archive_seq DESC LIMIT ?`,
      )
      .all(owner, Number(checkpoint?.through ?? 0), compactThreshold);
    // Between batches, preserve all unsummarized turns. If summarization is unavailable,
    // bound the prompt and leave the rest accessible through recall and exact reads.
    const rows = pending.slice(0, compactThreshold - 1).reverse();
    const display = this.db
      .prepare(
        "SELECT shown, proposals FROM turns WHERE owner=? AND shown IS NOT NULL AND created>? ORDER BY archive_seq DESC LIMIT 1",
      )
      .get(owner, Date.now() - 24 * 3600000);
    return {
      ...(pending[0]?.checkout_offer_ref
        ? { checkoutOfferRef: String(pending[0].checkout_offer_ref) }
        : {}),
      ...(pending[0]?.cancellation_offer
        ? { cancellationOffer: JSON.parse(String(pending[0].cancellation_offer)) as CancellationOrder } : {}),
      ...(pending[0]?.order_slot_offer
        ? { orderSlotOffer: JSON.parse(String(pending[0].order_slot_offer)) as OrderSlotOffer }
        : {}),
      digest: checkpoint ? String(checkpoint.digest) : null,
      hasUncompactedHistory: pending.length > rows.length,
      dialogue: rows.flatMap((row) => [
        { role: "user" as const, content: String(row.user_text) },
        { role: "assistant" as const, content: String(row.reply) },
      ]),
      shown: display ? JSON.parse(String(display.shown)) : [],
      proposals: display?.proposals
        ? JSON.parse(String(display.proposals))
        : [],
    };
  }
  /** Archival data only. A historical message never authorizes a new mutation. */
  recall(
    owner: string,
    options: { query: string | null; beforeId: string | null; limit: number },
  ): RecallPage {
    const { query, beforeId, limit } = options;
    const empty: RecallPage = {
      historicalOnly: true,
      turns: [],
      nextBeforeId: null,
    };
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 6 ||
      (query !== null && (typeof query !== "string" || query.length > 160))
    ) {
      throw new TurnError(400, "Paramètres de recherche invalides.");
    }
    const criteria = query === null ? [] : [...new Set(tokens(query))];
    if (query !== null && !criteria.length) return empty;
    let before = Number.MAX_SAFE_INTEGER;
    if (beforeId !== null) {
      if (!isRef(beforeId)) return empty;
      const cursor = this.db
        .prepare(
          "SELECT archive_seq AS pos FROM turns WHERE owner=? AND recall_ref=? AND reply IS NOT NULL",
        )
        .get(owner, beforeId);
      if (!cursor) return empty;
      before = Number(cursor.pos);
    }
    const fields =
      "t.recall_ref,t.created,t.user_text,t.reply,t.shown,t.proposals";
    let rows: ArchiveRow[];
    if (criteria.length && this.indexedSearch) {
      // FTS checks the owner token and each quoted term, in index order. The authoritative
      // table enforces owner scope again when projecting the original exchange.
      rows = this.db
        .prepare(
          `SELECT ${fields} FROM turn_search JOIN turns t ON t.archive_seq=turn_search.rowid
        WHERE turn_search MATCH ? AND turn_search.rowid<? AND t.owner=? AND t.reply IS NOT NULL
        ORDER BY turn_search.rowid DESC LIMIT ?`,
        )
        .all(searchExpression(owner, criteria), before, owner, limit + 1);
    } else {
      const filter = criteria.length
        ? "AND zelo_archive_matches(t.user_text||' '||t.reply||' '||COALESCE(t.shown,'')||' '||COALESCE(t.proposals,''),?)=1"
        : "";
      const parameters = criteria.length ? [criteria.join(" ")] : [];
      rows = this.db
        .prepare(
          `SELECT ${fields} FROM turns t
        WHERE t.owner=? AND t.reply IS NOT NULL AND t.archive_seq<? ${filter} ORDER BY t.archive_seq DESC LIMIT ?`,
        )
        .all(owner, before, ...parameters, limit + 1);
    }
    const page = rows.slice(0, limit);
    const budget = Math.floor(recallBudget / Math.max(1, page.length));
    const turns = page.map((row) => preview(row, budget));
    return {
      historicalOnly: true,
      turns,
      nextBeforeId: rows.length > limit ? turns[turns.length - 1].id : null,
    };
  }
  readExchange(owner: string, ref: string, includePhotos = false): (HistoricalExchange & Pick<TurnReply, "productPhotos">) | null {
    if (!isRef(ref)) return null;
    const record = this.db
      .prepare(
        `SELECT recall_ref,created,user_text,reply,shown,proposals,product_photos
      FROM turns WHERE owner=? AND recall_ref=? AND reply IS NOT NULL`,
      )
      .get(owner, ref);
    if (!record) return null;
    return { ...fullExchange(record), ...(includePhotos ? replyPhotos(record) : {}) };
  }
  pendingCompaction(owner: string): CompactionBatch | null {
    const previous = this.db
      .prepare("SELECT through,digest FROM compactions WHERE owner=?")
      .get(owner);
    // An unfinished earlier turn is a barrier: a later commit cannot skip its eventual reply.
    const eligible = this.db
      .prepare(
        `SELECT archive_seq AS pos,recall_ref,user_text,reply FROM turns
      WHERE owner=? AND reply IS NOT NULL AND archive_seq>? AND archive_seq < COALESCE(
        (SELECT MIN(archive_seq) FROM turns WHERE owner=? AND reply IS NULL), 9223372036854775807)
      ORDER BY archive_seq LIMIT ?`,
      )
      .all(owner, Number(previous?.through ?? 0), owner, compactThreshold);
    if (eligible.length < compactThreshold) return null;
    const batch = eligible.slice(0, workingTurns);
    return {
      previousDigest: previous ? String(previous.digest) : null,
      through: Number(batch[batch.length - 1].pos),
      exchanges: batch.map((row) => ({
        ref: String(row.recall_ref),
        user: String(row.user_text),
        assistant: String(row.reply),
      })),
    };
  }
  saveCompaction(owner: string, through: number, digest: string): boolean {
    if (
      !Number.isSafeInteger(through) ||
      through <= 0 ||
      typeof digest !== "string" ||
      !digest.trim() ||
      Buffer.byteLength(digest) > 64_000
    )
      return false;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const expected = this.pendingCompaction(owner);
      if (!expected || expected.through !== through) {
        this.db.exec("ROLLBACK");
        return false;
      }
      this.db
        .prepare(
          `INSERT INTO compactions(owner,through,digest) VALUES (?,?,?)
        ON CONFLICT(owner) DO UPDATE SET through=excluded.through,digest=excluded.digest`,
        )
        .run(owner, through, digest);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  beforeWrite(owner: string, id: string, cancellationNumber?: number) {
    this.db
      .prepare("UPDATE turns SET changed=1,cancellation_attempt=? WHERE owner=? AND id=?")
      .run(cancellationNumber ?? null, owner, id);
  }
  complete(
    owner: string,
    id: string,
    reply: TurnReply,
    shown?: DisplayProduct[],
    proposals?: Proposal[],
    checkoutOfferRef?: string,
    orderSlotOffer?: OrderSlotOffer,
    failure?: TurnFailure,
    cancellationOffer?: CancellationOrder,
  ) {
    this.db
      .prepare(
        "UPDATE turns SET reply=?,shown=?,proposals=?,checkout_offer_ref=?,order_slot_offer=?,failure=?,product_photos=?,cancellation_offer=? WHERE owner=? AND id=?",
      )
      .run(
        safeText(reply.message),
        shown ? JSON.stringify(shown) : null,
        proposals ? JSON.stringify(proposals) : null,
        checkoutOfferRef ?? null,
        orderSlotOffer ? JSON.stringify(orderSlotOffer) : null,
        failure ? JSON.stringify(failure) : null,
        reply.productPhotos?.length ? JSON.stringify(reply.productPhotos) : null,
        cancellationOffer ? JSON.stringify(cancellationOffer) : null,
        owner,
        id,
      );
  }
  retryRead(owner: string, id: string) {
    this.db
      .prepare(
        "DELETE FROM turns WHERE owner=? AND id=? AND reply IS NULL AND changed=0",
      )
      .run(owner, id);
  }
  close() {
    this.db.close();
  }
}
