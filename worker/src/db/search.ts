// Search-path repository (database-design.md section 5 H1, H1b, H2, H3, H4, H5). Named operations only; bound parameters;
// explicit column lists; the injected `now` is the only time source.
//
// Rule B1: H1 (rate counter) and the H1b arm are STANDALONE statements whose result the caller inspects. H2 and H5 are
// read-only batches. H3 is a write batch whose statements do not gate each other through SQL success (the job insert is
// data-dependent on the search row, which is the doc's intended pattern).
//
// H3 PRECONDITIONS (the caller's job, this module reserves NO budget): H1 on 'ip:...' allowed, kill-switch / tripped
// read clear, read-only ledger headroom pre-check passed, H1b cooldown not active. Authoritative reservation happens later
// at trigger time (ledger L3).
import {
  CAPACITY_REASONS, PAGE_COVERAGES, PAGE_EVIDENCE_KINDS, PAGE_STATES, SEARCH_FAILURE_CODES, SEARCH_STATUSES, STAGE_STATUSES,
} from "@valuescope/contracts";
import type {
  CapacityReason, EpochMs, PageCoverage, PageEvidenceKind, PageState, SearchFailureCode, SearchStatus, StageStatus,
} from "@valuescope/contracts";
import { DbError, type Db } from "./core";

/** Failure cooldown length (data-contracts / queue-lifecycle G7). */
export const FAILURE_COOLDOWN_MS = 600_000;
/** Job wake offset for a freshly queued job (H3, and re-armed by `markJobEnqueued`). */
export const QUEUED_WAKE_MS = 120_000;
/** H4: at most one popularity write per query key per window. */
export const POPULARITY_WRITE_WINDOW_MS = 600_000;

const ACTIVE = ["queued", "fetching", "enriching"] as const;

// ---- helpers -------------------------------------------------------------------------------------------------------

function wrap(op: string, e: unknown): DbError {
  if (e instanceof DbError) return e;
  const msg = e instanceof Error ? e.message : String(e);
  const code = /constraint/i.test(msg) ? "constraint" : "unavailable";
  return new DbError(code, `${op}: ${msg}`);
}

async function guard<T>(op: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw wrap(op, e);
  }
}

function corrupt(op: string, what: string): DbError {
  return new DbError("corrupt_state", `${op}: ${what}`);
}

function enumOf<T extends string>(op: string, col: string, values: readonly T[], v: unknown): T {
  if (typeof v === "string" && (values as readonly string[]).includes(v)) return v as T;
  throw corrupt(op, `unknown ${col} value in database`);
}

function nullableEnum<T extends string>(op: string, col: string, values: readonly T[], v: unknown): T | null {
  return v === null || v === undefined ? null : enumOf(op, col, values, v);
}

function int(op: string, col: string, v: unknown): number {
  if (typeof v === "number" && Number.isSafeInteger(v)) return v;
  throw corrupt(op, `${col} is not an integer`);
}

function nullableInt(op: string, col: string, v: unknown): number | null {
  return v === null || v === undefined ? null : int(op, col, v);
}

function str(op: string, col: string, v: unknown): string {
  if (typeof v === "string") return v;
  throw corrupt(op, `${col} is not a string`);
}

function nullableStr(op: string, col: string, v: unknown): string | null {
  return v === null || v === undefined ? null : str(op, col, v);
}

function requireInt(op: string, name: string, v: number, min = 0): void {
  if (!Number.isSafeInteger(v) || v < min) throw new DbError("invalid_input", `${op}: ${name} must be an integer >= ${min}`);
}

type Raw = Record<string, unknown>;

// ---- H1 / H1b ------------------------------------------------------------------------------------------------------

export interface RateIncrementParams {
  readonly counterKey: string;
  /** 1 for an IP counter; 3 x claimed products for a USDA reservation. Must be 1..limit. */
  readonly increment: number;
  readonly windowEnd: EpochMs;
  readonly limit: number;
}
export type RateIncrementResult =
  | { readonly allowed: true; readonly count: number }
  | { readonly allowed: false };

/**
 * H1. STANDALONE (rule B1): the caller inspects `allowed` before doing guarded work; never batch this with that work.
 * `allowed:false` = limit reached, nothing was written. An increment above the limit is refused up front (the SQL WHERE
 * only guards the conflict branch, so a fresh row would otherwise be inserted over the limit).
 */
export async function incrementRateCounter(db: Db, p: RateIncrementParams): Promise<RateIncrementResult> {
  const op = "incrementRateCounter";
  requireInt(op, "increment", p.increment, 1);
  requireInt(op, "limit", p.limit, 0);
  requireInt(op, "windowEnd", p.windowEnd);
  if (p.counterKey.startsWith("fail:")) throw new DbError("invalid_input", `${op}: 'fail:' is the reserved H1b cooldown prefix`);
  if (p.counterKey.length === 0) throw new DbError("invalid_input", `${op}: counterKey is empty`);
  if (p.increment > p.limit) return { allowed: false };
  return guard(op, async () => {
    const r = await db
      .prepare(
        `INSERT INTO rate_limit_counters (counter_key, count, window_end) VALUES (?1, ?2, ?3)
         ON CONFLICT (counter_key) DO UPDATE SET count = count + excluded.count
           WHERE count + excluded.count <= ?4
         RETURNING count`,
      )
      .bind(p.counterKey, p.increment, p.windowEnd, p.limit)
      .all<Raw>();
    const row = r.results[0];
    if (!row) return { allowed: false } as const;
    return { allowed: true, count: int(op, "count", row.count) } as const;
  });
}

/** H1b arm: unconditional upsert, re-arms on every failure. STANDALONE. Returns the cooldown end. */
export async function armFailureCooldown(db: Db, searchKey: string, now: EpochMs, durationMs: number = FAILURE_COOLDOWN_MS): Promise<EpochMs> {
  const op = "armFailureCooldown";
  requireInt(op, "now", now);
  requireInt(op, "durationMs", durationMs, 1);
  const windowEnd = (now + durationMs) as EpochMs;
  await guard(op, () =>
    db
      .prepare(
        `INSERT INTO rate_limit_counters (counter_key, count, window_end) VALUES ('fail:' || ?1, 1, ?2)
         ON CONFLICT (counter_key) DO UPDATE SET count = count + 1, window_end = excluded.window_end`,
      )
      .bind(searchKey, windowEnd)
      .run(),
  );
  return windowEnd;
}

/** H1b test: the active cooldown end for this search key, or null. */
export async function getFailureCooldown(db: Db, searchKey: string, now: EpochMs): Promise<EpochMs | null> {
  const op = "getFailureCooldown";
  return guard(op, async () => {
    const row = await db
      .prepare(`SELECT window_end FROM rate_limit_counters WHERE counter_key = 'fail:' || ?1 AND window_end > ?2`)
      .bind(searchKey, now)
      .first<Raw>();
    return row ? (int(op, "window_end", row.window_end) as EpochMs) : null;
  });
}

// ---- H2 ------------------------------------------------------------------------------------------------------------

export interface ActiveSearchRef {
  readonly searchId: string;
  readonly status: "queued" | "fetching" | "enriching";
  readonly version: number;
  readonly asOf: EpochMs | null;
}
export interface FinishedSearchRef {
  readonly searchId: string;
  readonly status: "complete" | "partial";
  readonly version: number;
  readonly asOf: EpochMs;
  readonly productsTotal: number;
  readonly pageCoverage: PageCoverage | null;
}
export interface CacheLookup {
  readonly active: ActiveSearchRef | null;
  readonly latestFinished: FinishedSearchRef | null;
  /** H1b: cooldown end when active (window_end > now), else null. */
  readonly cooldownUntil: EpochMs | null;
}

const ACTIVE_SQL =
  `SELECT search_id, status, version, as_of FROM searches
   WHERE search_key = ?1 AND status IN ('queued','fetching','enriching') LIMIT 1`;

function toActive(op: string, r: Raw): ActiveSearchRef {
  const status = enumOf(op, "status", ACTIVE, r.status);
  return {
    searchId: str(op, "search_id", r.search_id),
    status,
    version: int(op, "version", r.version),
    asOf: nullableInt(op, "as_of", r.as_of) as EpochMs | null,
  };
}

/** H2. Three reads in ONE read-only batch. Predicates repeat the partial-index predicates verbatim. */
export async function lookupCache(db: Db, searchKey: string, now: EpochMs): Promise<CacheLookup> {
  const op = "lookupCache";
  return guard(op, async () => {
    const [a, f, c] = await db.batch<Raw>([
      db.prepare(ACTIVE_SQL).bind(searchKey),
      db
        .prepare(
          `SELECT search_id, status, version, as_of, products_total, page_coverage FROM searches
           WHERE search_key = ?1 AND status IN ('complete','partial') ORDER BY as_of DESC LIMIT 1`,
        )
        .bind(searchKey),
      db
        .prepare(`SELECT window_end FROM rate_limit_counters WHERE counter_key = 'fail:' || ?1 AND window_end > ?2`)
        .bind(searchKey, now),
    ]);
    const ar = a!.results[0];
    const fr = f!.results[0];
    const cr = c!.results[0];
    let latestFinished: FinishedSearchRef | null = null;
    if (fr) {
      const asOf = nullableInt(op, "as_of", fr.as_of);
      if (asOf === null) throw corrupt(op, "finished search without as_of");
      latestFinished = {
        searchId: str(op, "search_id", fr.search_id),
        status: enumOf(op, "status", ["complete", "partial"] as const, fr.status),
        version: int(op, "version", fr.version),
        asOf: asOf as EpochMs,
        productsTotal: int(op, "products_total", fr.products_total),
        pageCoverage: nullableEnum(op, "page_coverage", PAGE_COVERAGES, fr.page_coverage),
      };
    }
    return {
      active: ar ? toActive(op, ar) : null,
      latestFinished,
      cooldownUntil: cr ? (int(op, "window_end", cr.window_end) as EpochMs) : null,
    };
  });
}

/**
 * Rule SX input: true when any page of the search is `fetched_empty`. The doc reads this only when products_total > 0 and
 * the search has a single page; the caller decides when to ask. Index: PK (search_id, page).
 */
export async function anyPageFetchedEmpty(db: Db, searchId: string): Promise<boolean> {
  return guard("anyPageFetchedEmpty", async () => {
    const r = await db
      .prepare(`SELECT 1 AS hit FROM page_fetch_state WHERE search_id = ?1 AND state = 'fetched_empty' LIMIT 1`)
      .bind(searchId)
      .first<Raw>();
    return r !== null;
  });
}

// ---- H3 ------------------------------------------------------------------------------------------------------------

export interface CreateSearchParams {
  readonly searchId: string;
  readonly jobId: string;
  /** domain/query.ts searchKey(). */
  readonly searchKey: string;
  /** domain/query.ts queryKey(). */
  readonly queryKey: string;
  readonly marketplace: "US";
  readonly queryNormalized: string;
  readonly queryDisplay: string;
  readonly pagesRequested: 1 | 2 | 3 | 4 | 5;
  /** Latest finished search id for the key (from H2) or null. */
  readonly previousSearchId: string | null;
  readonly now: EpochMs;
  /** Job deadline; must be > now. */
  readonly deadlineAt: EpochMs;
}
export type CreateSearchResult =
  | { readonly created: true; readonly searchId: string; readonly jobId: string }
  /** Another request owns the active run (or this exact searchId was already created): attach, do NOT enqueue. */
  | { readonly created: false; readonly active: ActiveSearchRef };

/**
 * H3. One write batch: search, data-dependent job, recent_queries upsert. A statement that loses to uq_searches_active (or
 * to the primary key on replay) is ignored; the job insert is then skipped because its WHERE EXISTS names the NEW search id.
 * The jobs insert carries ON CONFLICT (idempotency_key) DO NOTHING (an addition to the doc SQL): a replay of the same
 * searchId must not error. Any other collision (job_id PK) raises and rolls the batch back, so no search is left without a job. The recent_queries counter is incremented on every call (counted request).
 * After `created:true` the caller does SEARCH_QUEUE.send then `markJobEnqueued`.
 */
export async function createSearchAndJob(db: Db, p: CreateSearchParams): Promise<CreateSearchResult> {
  const op = "createSearchAndJob";
  requireInt(op, "now", p.now);
  requireInt(op, "deadlineAt", p.deadlineAt, p.now + 1);
  return guard(op, async () => {
    const [s, j] = await db.batch([
      db
        .prepare(
          `INSERT INTO searches (search_id, search_key, marketplace, query_normalized, query_display, pages_requested,
                                 status, listing_stage, nutrition_stage, previous_search_id, requested_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'queued', 'pending', 'pending', ?8, ?7, ?7)
           ON CONFLICT DO NOTHING`,
        )
        .bind(p.searchId, p.searchKey, p.marketplace, p.queryNormalized, p.queryDisplay, p.pagesRequested, p.now, p.previousSearchId),
      db
        .prepare(
          `INSERT INTO jobs (job_id, type, search_id, idempotency_key, status, stage, max_attempts, wake_at, deadline_at, created_at, updated_at)
           SELECT ?1, 'search_fetch', ?2, 'search_fetch:' || ?2, 'queued', 'trigger', 60, ?3 + ${QUEUED_WAKE_MS}, ?4, ?3, ?3
           WHERE EXISTS (SELECT 1 FROM searches WHERE search_id = ?2)
           ON CONFLICT (idempotency_key) DO NOTHING`,
        )
        .bind(p.jobId, p.searchId, p.now, p.deadlineAt),
      db
        .prepare(
          `INSERT INTO recent_queries (query_key, marketplace, query_display, last_requested_at, request_count)
           VALUES (?1, ?2, ?3, ?4, 1)
           ON CONFLICT (query_key) DO UPDATE SET query_display = excluded.query_display,
             last_requested_at = excluded.last_requested_at, request_count = request_count + 1`,
        )
        .bind(p.queryKey, p.marketplace, p.queryDisplay, p.now),
    ]);
    if ((s!.meta.changes ?? 0) > 0) {
      // A new search row must have its job (a job_id PK collision raises and rolls the whole batch back; this is the guard).
      if ((j!.meta.changes ?? 0) !== 1) throw corrupt(op, "search inserted without its job");
      return { created: true, searchId: p.searchId, jobId: p.jobId } as const;
    }

    // Lost the race (or replay): return the run that owns the key.
    const row = await db.prepare(ACTIVE_SQL).bind(p.searchKey).first<Raw>();
    if (row) return { created: false, active: toActive(op, row) } as const;
    // Replay of a search that has since left the active set: surface it by id.
    const byId = await db
      .prepare(`SELECT search_id, status, version, as_of FROM searches WHERE search_id = ?1 AND search_key = ?2`)
      .bind(p.searchId, p.searchKey)
      .first<Raw>();
    if (byId) {
      const status = enumOf(op, "status", SEARCH_STATUSES, byId.status);
      if ((ACTIVE as readonly string[]).includes(status)) return { created: false, active: toActive(op, byId) } as const;
    }
    // Insert ignored but nothing found: the active run finished between the statements. Retryable by the caller.
    throw new DbError("unavailable", `${op}: insert ignored and no active search found for key (race); retry`);
  });
}

/** After the queue send: stamp enqueued_at and re-arm the sweeper wake. Guarded to a still-queued job; returns whether it applied. */
export async function markJobEnqueued(db: Db, jobId: string, now: EpochMs): Promise<boolean> {
  requireInt("markJobEnqueued", "now", now);
  return guard("markJobEnqueued", async () => {
    const r = await db
      .prepare(
        `UPDATE jobs SET enqueued_at = ?2, wake_at = ?2 + ${QUEUED_WAKE_MS}, updated_at = ?2
         WHERE job_id = ?1 AND status = 'queued'`,
      )
      .bind(jobId, now)
      .run();
    return (r.meta.changes ?? 0) > 0;
  });
}

// ---- H4 ------------------------------------------------------------------------------------------------------------

export interface CacheHitParams {
  readonly queryKey: string;
  readonly marketplace: "US";
  readonly queryDisplay: string;
  readonly now: EpochMs;
}

/**
 * H4 popularity update (the cache lookup itself is H2). Throttled: an existing row is written at most once per
 * POPULARITY_WRITE_WINDOW_MS. Returns `counted` (a write happened). No counter, no job, no provider call.
 */
export async function recordCacheHit(db: Db, p: CacheHitParams): Promise<{ readonly counted: boolean }> {
  requireInt("recordCacheHit", "now", p.now);
  return guard("recordCacheHit", async () => {
    const r = await db
      .prepare(
        `INSERT INTO recent_queries (query_key, marketplace, query_display, last_requested_at, request_count)
         VALUES (?1, ?2, ?3, ?4, 1)
         ON CONFLICT (query_key) DO UPDATE SET request_count = request_count + 1,
           requests_since_scrape = requests_since_scrape + 1, last_requested_at = excluded.last_requested_at
           WHERE recent_queries.last_requested_at < excluded.last_requested_at - ?5`,
      )
      .bind(p.queryKey, p.marketplace, p.queryDisplay, p.now, POPULARITY_WRITE_WINDOW_MS)
      .run();
    return { counted: (r.meta.changes ?? 0) > 0 };
  });
}

// ---- search completion stamp ---------------------------------------------------------------------------------------

export type MarkSearchCompletedParams =
  | { readonly searchId: string; readonly queryKey?: undefined }
  | { readonly queryKey: string; readonly searchId?: undefined };

/**
 * Stamps recent_queries.last_completed_at (query key = '<marketplace>|<query_normalized>', as finalizeListing derives it) for a
 * search that is `complete` or `partial`. ONE statement: the status condition is evaluated inside it (no read-then-write gap).
 * By queryKey the most recently requested search of that key is used. The value is the search's completed_at (else now) and
 * only moves forward, so a replay changes nothing. Any other search status, or an unknown key, is a no-op.
 */
export async function markSearchCompleted(db: Db, clock: { now(): EpochMs }, p: MarkSearchCompletedParams): Promise<{ readonly changed: boolean }> {
  const op = "markSearchCompleted";
  const now = clock.now();
  requireInt(op, "now", now);
  let pick: string;
  let binds: (string | number)[];
  if (typeof p.searchId === "string" && p.searchId !== "" && p.queryKey === undefined) {
    pick = "WHERE search_id = ?2";
    binds = [now, p.searchId];
  } else if (typeof p.queryKey === "string" && p.searchId === undefined) {
    const i = p.queryKey.indexOf("|");
    if (i <= 0 || i === p.queryKey.length - 1) throw new DbError("invalid_input", `${op}: queryKey must be '<marketplace>|<query>'`);
    pick = "WHERE marketplace = ?2 AND query_normalized = ?3";
    binds = [now, p.queryKey.slice(0, i), p.queryKey.slice(i + 1)];
  } else {
    throw new DbError("invalid_input", `${op}: exactly one of searchId or queryKey is required`);
  }
  return guard(op, async () => {
    const r = await db
      .prepare(
        `UPDATE recent_queries SET last_completed_at = s.t
         FROM (SELECT marketplace || '|' || query_normalized AS k, COALESCE(completed_at, ?1) AS t, status AS st
               FROM searches ${pick} ORDER BY requested_at DESC LIMIT 1) AS s
         WHERE recent_queries.query_key = s.k AND s.st IN ('complete','partial')
           AND (recent_queries.last_completed_at IS NULL OR recent_queries.last_completed_at < s.t)`,
      )
      .bind(...binds)
      .run();
    return { changed: (r.meta.changes ?? 0) > 0 };
  });
}

// ---- H5 ------------------------------------------------------------------------------------------------------------

export interface PageSummaryRow {
  readonly page: number;
  readonly state: PageState;
  readonly recordCount: number;
  readonly evidenceKind: PageEvidenceKind;
  readonly fetchedAt: EpochMs | null;
  readonly expiresAt: EpochMs | null;
}
export interface PreviousResult {
  readonly searchId: string;
  readonly asOf: EpochMs;
  readonly pageCoverage: PageCoverage | null;
  readonly productsTotal: number;
  readonly payloadJson: string;
}
export interface SearchView {
  readonly searchId: string;
  /** Normalised query as searched (public SearchSummary.query). */
  readonly queryNormalized: string;
  readonly marketplace: "US";
  readonly pagesRequested: 1 | 2 | 3 | 4 | 5;
  /** Persisted refusal reason (searches.capacity_reason); non-null only for failure_code search_capacity_reached. */
  readonly capacityReason: CapacityReason | null;
  readonly status: SearchStatus;
  readonly failureCode: SearchFailureCode | null;
  readonly listingStage: StageStatus;
  readonly nutritionStage: StageStatus;
  readonly productsTotal: number;
  readonly nutritionResolved: number;
  readonly pageCoverage: PageCoverage | null;
  readonly version: number;
  readonly asOf: EpochMs | null;
  readonly requestedAt: EpochMs;
  readonly completedAt: EpochMs | null;
  readonly rankingVersion: string | null;
  readonly previousSearchId: string | null;
  /** Materialised blob of THIS search at its ranking_version; null when not computed yet (never a guessed empty result). */
  readonly payloadJson: string | null;
  readonly resultComputedAt: EpochMs | null;
  /** Only while queued/fetching with a previous_search_id whose blob still exists (servedFrom 'previous_search'). */
  readonly previous: PreviousResult | null;
  /** Present only when `includePages` was requested. */
  readonly pages: readonly PageSummaryRow[] | null;
}

/**
 * H5. Reads the search (+ own blob), optionally the page summary in the same read-only batch, then the previous blob only
 * when the status is queued/fetching and previous_search_id is set. Returns null for an unknown searchId (404 upstream).
 * Unknown enum values or broken invariants throw DbError corrupt_state. No provider fields are projected.
 * `status` is the stored column (written by the finalizer through domain/search-status nextSearchStatus); it is validated
 * here, not re-derived, because job and nutrition-lookup facts are not part of this projection.
 */
export async function getSearch(db: Db, searchId: string, opts: { readonly includePages?: boolean } = {}): Promise<SearchView | null> {
  const op = "getSearch";
  return guard(op, async () => {
    const stmts: D1PreparedStatement[] = [
      db
        .prepare(
          `SELECT s.search_id, s.query_normalized, s.marketplace, s.pages_requested, s.status, s.failure_code, s.capacity_reason, s.listing_stage, s.nutrition_stage, s.products_total,
                  s.nutrition_resolved, s.page_coverage, s.version, s.as_of, s.requested_at, s.completed_at,
                  s.ranking_version, s.previous_search_id, r.payload_json, r.computed_at
           FROM searches s
           LEFT JOIN search_results r ON r.search_id = s.search_id AND r.ranking_version = s.ranking_version
           WHERE s.search_id = ?1`,
        )
        .bind(searchId),
    ];
    if (opts.includePages) {
      stmts.push(
        db
          .prepare(
            `SELECT page, state, record_count, evidence_kind, fetched_at, expires_at FROM page_fetch_state
             WHERE search_id = ?1 ORDER BY page`,
          )
          .bind(searchId),
      );
    }
    const res = await db.batch<Raw>(stmts);
    const r = res[0]!.results[0];
    if (!r) return null;

    const status = enumOf(op, "status", SEARCH_STATUSES, r.status);
    const failureCode = nullableEnum(op, "failure_code", SEARCH_FAILURE_CODES, r.failure_code);
    if ((status === "failed") !== (failureCode !== null)) throw corrupt(op, "failure_code does not match status");
    const asOf = nullableInt(op, "as_of", r.as_of) as EpochMs | null;
    if (asOf === null && status !== "queued" && status !== "fetching" && status !== "failed") {
      throw corrupt(op, "non-initial search without as_of");
    }
    const previousSearchId = nullableStr(op, "previous_search_id", r.previous_search_id);

    let pages: PageSummaryRow[] | null = null;
    if (opts.includePages) {
      pages = res[1]!.results.map((p) => ({
        page: int(op, "page", p.page),
        state: enumOf(op, "state", PAGE_STATES, p.state),
        recordCount: int(op, "record_count", p.record_count),
        evidenceKind: enumOf(op, "evidence_kind", PAGE_EVIDENCE_KINDS, p.evidence_kind),
        fetchedAt: nullableInt(op, "fetched_at", p.fetched_at) as EpochMs | null,
        expiresAt: nullableInt(op, "expires_at", p.expires_at) as EpochMs | null,
      }));
    }

    let previous: PreviousResult | null = null;
    if ((status === "queued" || status === "fetching") && previousSearchId !== null) {
      const pr = await db
        .prepare(
          `SELECT p.search_id, p.as_of, p.page_coverage, p.products_total, r.payload_json
           FROM searches p JOIN search_results r ON r.search_id = p.search_id AND r.ranking_version = p.ranking_version
           WHERE p.search_id = ?1`,
        )
        .bind(previousSearchId)
        .first<Raw>();
      if (pr) {
        const pAsOf = nullableInt(op, "previous as_of", pr.as_of);
        if (pAsOf === null) throw corrupt(op, "previous search without as_of");
        previous = {
          searchId: str(op, "previous search_id", pr.search_id),
          asOf: pAsOf as EpochMs,
          pageCoverage: nullableEnum(op, "previous page_coverage", PAGE_COVERAGES, pr.page_coverage),
          productsTotal: int(op, "previous products_total", pr.products_total),
          payloadJson: str(op, "previous payload_json", pr.payload_json),
        };
      }
    }

    return {
      searchId: str(op, "search_id", r.search_id),
      queryNormalized: str(op, "query_normalized", r.query_normalized),
      marketplace: enumOf(op, "marketplace", ["US"] as const, r.marketplace),
      pagesRequested: ((): 1 | 2 | 3 | 4 | 5 => {
        const n = int(op, "pages_requested", r.pages_requested);
        if (n >= 1 && n <= 5) return n as 1 | 2 | 3 | 4 | 5;
        throw corrupt(op, "unknown pages_requested value in database");
      })(),
      status,
      failureCode,
      capacityReason: nullableEnum(op, "capacity_reason", CAPACITY_REASONS, r.capacity_reason),
      listingStage: enumOf(op, "listing_stage", STAGE_STATUSES, r.listing_stage),
      nutritionStage: enumOf(op, "nutrition_stage", STAGE_STATUSES, r.nutrition_stage),
      productsTotal: int(op, "products_total", r.products_total),
      nutritionResolved: int(op, "nutrition_resolved", r.nutrition_resolved),
      pageCoverage: nullableEnum(op, "page_coverage", PAGE_COVERAGES, r.page_coverage),
      version: int(op, "version", r.version),
      asOf,
      requestedAt: int(op, "requested_at", r.requested_at) as EpochMs,
      completedAt: nullableInt(op, "completed_at", r.completed_at) as EpochMs | null,
      rankingVersion: nullableStr(op, "ranking_version", r.ranking_version),
      previousSearchId,
      payloadJson: nullableStr(op, "payload_json", r.payload_json),
      resultComputedAt: nullableInt(op, "computed_at", r.computed_at) as EpochMs | null,
      previous,
      pages,
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Query class (provider-budget.md 8.4), derived from persisted data only.

export const QUERY_CLASS_SQL =
  `SELECT s.marketplace, s.query_normalized,
          (SELECT q.curated FROM recent_queries q WHERE q.query_key = s.marketplace || '|' || s.query_normalized) AS curated,
          EXISTS (SELECT 1 FROM searches e WHERE e.search_key = s.search_key AND e.search_id <> s.search_id
                  AND e.status IN ('complete','partial')) AS has_finished
   FROM searches s WHERE s.search_id = ?1`;

/**
 * `curated` when recent_queries.curated = 1 for the search's query_key; else `repeat` when an EARLIER finished (complete or
 * partial) search with the same search_key exists (a refresh of an already cached key, 8.4); else `public_new`.
 * FAIL-CLOSED: an unknown searchId or a corrupt row throws DbError corrupt_state (never a silent `public_new` default, so the
 * caller cannot spend on a search it cannot identify). Reads only; one statement.
 */
export async function readQueryClass(db: Db, searchId: string): Promise<"public_new" | "repeat" | "curated"> {
  const op = "readQueryClass";
  if (typeof searchId !== "string" || searchId === "") throw new DbError("invalid_input", `${op}: searchId is required`);
  return guard(op, async () => {
    const r = await db.prepare(QUERY_CLASS_SQL).bind(searchId).first<Raw>();
    if (r === null) throw corrupt(op, "unknown search");
    if (r.marketplace !== "US" || typeof r.query_normalized !== "string" || r.query_normalized === "") throw corrupt(op, "search row is malformed");
    const curated = r.curated;
    if (curated !== null && curated !== 0 && curated !== 1) throw corrupt(op, "curated is not 0/1");
    if (r.has_finished !== 0 && r.has_finished !== 1) throw corrupt(op, "has_finished is not 0/1");
    if (curated === 1) return "curated";
    return r.has_finished === 1 ? "repeat" : "public_new";
  });
}
