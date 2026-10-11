// Per-invocation D1 statement budget (Free plan: 50 D1 queries per invocation; U10 conservative reading: EVERY statement of a
// db.batch counts). The stages wrap the injected Db in a counting wrapper and plan each phase against these constants;
// estimates are worst-case upper bounds derived from the repository SQL (db/ingest.ts chunking), checked by tests that
// count real executions.
import type { Db } from "../db/core";
import type { AmazonProductRecord } from "../internal/records";

/** Never exceeded by one delivery (tests assert the measured maximum). */
export const STATEMENT_HARD_LIMIT = 45;
/**
 * Room kept for the failure path (renewLease 2, evidence 1, reservation 1, hold 1, markProviderTerminal 1, failListing <= 10
 * for 5 pages, failJob 2), so that a failure discovered after the last planned phase still fits under the hard limit.
 */
export const FAILURE_RESERVE = 18;
/** Work ceiling: a phase starts only if `count + estimate <= SOFT_STOP`. */
export const SOFT_STOP = STATEMENT_HARD_LIMIT - FAILURE_RESERVE;
/** Target upper bound for one download part, so a part fits next to the fixed per-delivery reads. */
export const PART_STATEMENT_BUDGET = 25;
/** Worst-case identifiers (gtin rows, url_hash) assumed per record when sizing parts before the download. */
export const ASSUMED_IDENTIFIERS_PER_RECORD = 4;
/** finalizeListing: measured 10 (1 page) / 14 (5 pages: one page upsert per page) (+1 margin). */
export const FINALIZE_STATEMENTS = 15;
/** settle: measured 7 without a trip (evidence, reservation, reconcile 3, autoTrip 2); a trip adds <= 2 (+1 margin). */
export const SETTLE_STATEMENTS = 10;
/** jobs.renewLease: the fenced UPDATE, plus one read when it refuses. */
export const RENEW_STATEMENTS = 2;
/**
 * Trigger stage worst case: snapshot read 1 + prepareTrigger with the lazy shadow pass (measured 18) + recordTriggered with
 * all 4 attempts failing (<= 4 x 4) + recordTriggerFailed (2 reads + hold) (+2 margin). Asserted by a measured test.
 */
export const TRIGGER_WORST_STATEMENTS = 40;
/** recordPartsTotal: UPDATE + read back. */
export const PARTS_TOTAL_STATEMENTS = 2;

// Rows per INSERT statement in db/ingest.ts guardedRowStatements: floor(99 / columns).
const ROWS_PER = { products: Math.floor(99 / 22), panels: Math.floor(99 / 23), identifiers: Math.floor(99 / 4), prices: Math.floor(99 / 11), members: Math.floor(99 / 7), deleteIds: 90 } as const;
/** ingestPart fixed statements: readSnapshot, readSearch, the checkpoint CAS and its read-back on a miss. */
const INGEST_FIXED = 4;

function dataStatements(records: number, panels: number, identifiers: number, proof: boolean): number {
  const c = (n: number, per: number) => Math.ceil(n / per);
  return c(records, ROWS_PER.products) + c(panels, ROWS_PER.panels) + c(identifiers, ROWS_PER.identifiers) + c(records, ROWS_PER.prices) +
    c(records, ROWS_PER.members) + c(records, ROWS_PER.deleteIds) + (proof ? 1 : 0);
}

/** Worst case for a part of `k` records: every record carries a panel and ASSUMED_IDENTIFIERS_PER_RECORD identifiers. */
export function worstPartStatements(k: number): number {
  return INGEST_FIXED + dataStatements(k, k, k * ASSUMED_IDENTIFIERS_PER_RECORD, true);
}

/** Upper bound for ingesting exactly these records (pre-dedupe counts are >= what is written). */
export function partStatements(records: readonly AmazonProductRecord[], proof: boolean): number {
  let panels = 0;
  let ids = 0;
  for (const r of records) {
    if (r.embeddedNutrition !== null) panels++;
    ids += (r.identity?.gtins?.length ?? 0) + (r.identity?.kind === "url" ? 1 : 0);
  }
  return INGEST_FIXED + dataStatements(records.length, panels, ids, proof);
}

/** Largest part size whose worst case fits PART_STATEMENT_BUDGET (20 with the current packing). */
export function defaultPartSize(): number {
  let k = 1;
  while (worstPartStatements(k + 1) <= PART_STATEMENT_BUDGET) k++;
  return k;
}
export const DEFAULT_PART_SIZE = defaultPartSize();

export interface StatementCounter {
  readonly db: Db;
  count(): number;
  /** True when `estimate` more statements still leave the failure reserve under the hard limit. */
  fits(estimate: number): boolean;
  /** True when a phase whose WORST path (failure handling included) is `worst` statements stays under the hard limit. */
  fitsTotal(worst: number): boolean;
}

/** Counts every executed statement, including each member of a batch. Statements are unwrapped before reaching D1. */
export function countingDb(inner: Db): StatementCounter {
  let n = 0;
  const raw = new WeakMap<object, D1PreparedStatement>();
  const wrap = (s: D1PreparedStatement): D1PreparedStatement => {
    const w = {
      bind: (...args: unknown[]) => wrap(s.bind(...args)),
      first: (col?: string) => {
        n++;
        return col === undefined ? s.first() : s.first(col);
      },
      run: () => {
        n++;
        return s.run();
      },
      all: () => {
        n++;
        return s.all();
      },
      raw: (opts?: { columnNames?: boolean }) => {
        n++;
        return s.raw(opts as never);
      },
    };
    raw.set(w, s);
    return w as unknown as D1PreparedStatement;
  };
  const db = {
    prepare: (sql: string) => wrap(inner.prepare(sql)),
    batch: (stmts: D1PreparedStatement[]) => {
      n += stmts.length;
      return inner.batch(stmts.map((s) => raw.get(s) ?? s));
    },
    exec: (q: string) => {
      n++;
      return inner.exec(q);
    },
    withSession: () => {
      throw new Error("sessions are not used by the stages");
    },
    dump: () => inner.dump(),
  } as unknown as Db;
  return { db, count: () => n, fits: (estimate: number) => n + estimate <= SOFT_STOP, fitsTotal: (worst: number) => n + worst <= STATEMENT_HARD_LIMIT };
}
