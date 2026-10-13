// M8 retention pruning (database-design.md section 9). Daily, bounded, idempotent, children-first, DRY-RUN capable.
//
// Implemented families: (a) the search family (search_results, page_fetch_state, search_products, fetch_snapshots, jobs, searches),
// (b) fetch_snapshots older than 30 d of retained searches, (c) rate_limit_counters, (d) recent_queries.
// NOT implemented (policy only): products, nutrition_*, budget_ledger / budget_periods, price_observations.
//
// Safety model:
//  * Selection and deletion share ONE predicate (PRUNABLE). Every DELETE re-states it in SQL against the live rows, so a row
//    that became protected between selection and delete is not removed (the caller-visible race is covered by tests).
//  * The six deletes of one chunk of searches are sent in one db.batch for a single round trip. Batch atomicity is UNVERIFIED
//    (U18), so correctness does NOT depend on it: children are deleted before the parent and the selection predicate never
//    looks at children, so a partial batch leaves the parent selectable and a rerun finishes the job.
//  * Guards are NON-correlated sets (evaluated once per statement, index-served) except the per-candidate "latest finished run"
//    lookup, which is an index seek on idx_searches_key_done.
//  * A failing family is reported in `errors`; this function never throws past the report (except invalid input).
//  * dry_run executes only SELECT/COUNT statements and returns the numbers apply would produce (absent a concurrent change).
import { MAX_IN_CHUNK, chunk, DbError, type Db } from "./core";

const DAY_MS = 86_400_000;

/** Policy constants (database-design.md section 9). */
export const RETENTION = {
  nonLatestFinishedDays: 30,
  failedDays: 14,
  latestFinishedDays: 365,
  fetchSnapshotDays: 30,
  rateLimitDays: 2,
  recentQueriesKeep: 200,
  recentQueriesCompletedDays: 365,
} as const;

/** Per-run statement bounds (upper limits; callers may only lower them). */
export const PRUNE_LIMITS = {
  searches: 40,
  snapshots: 100,
  rateLimitCounters: 1000,
  recentQueries: 500,
} as const;

export interface PruneLimits {
  readonly searches?: number;
  readonly snapshots?: number;
  readonly rateLimitCounters?: number;
  readonly recentQueries?: number;
}

export interface PruneOptions {
  readonly mode: "dry_run" | "apply";
  readonly limits?: PruneLimits;
  /** Test seam: runs after the search selection and before any delete. */
  readonly afterSelect?: () => Promise<void>;
}

export type PruneErrorCode = "constraint" | "unavailable" | "invalid_input" | "corrupt_state" | "unknown";
export type PruneFamily = "searches" | "fetch_snapshots" | "rate_limit_counters" | "recent_queries";

export interface PruneRows {
  readonly search_results: number;
  readonly page_fetch_state: number;
  readonly search_products: number;
  /** Children of selected searches plus standalone old snapshots. */
  readonly fetch_snapshots: number;
  readonly jobs: number;
  readonly searches: number;
  readonly rate_limit_counters: number;
  readonly recent_queries: number;
}

export interface ProtectedSkipped {
  /** Age-eligible finished searches kept because a non-terminal search has them as previous_search_id. */
  readonly previousSearchOfActive: number;
  /** Age-eligible finished searches kept because their job is non-terminal. */
  readonly activeJob: number;
  /** Age-eligible finished searches kept because a snapshot's ledger entry is reserved or uncertain_held. */
  readonly openHold: number;
  /** Informational: searches currently queued/fetching/enriching (never candidates). */
  readonly nonTerminalStatus: number;
}

export interface PruneReport {
  readonly mode: "dry_run" | "apply";
  readonly statements: number;
  readonly searchesSelected: number;
  readonly rows: PruneRows;
  readonly protectedSkipped: ProtectedSkipped;
  /** True when a family hit its per-run LIMIT (more may remain for the next run). */
  readonly hasMore: boolean;
  readonly hasMoreByFamily: Readonly<Record<PruneFamily, boolean>>;
  /** `code` is a DbError code or "unknown": never free text (D1 messages can echo SQL). */
  readonly errors: ReadonlyArray<{ readonly family: PruneFamily | "protected_counts"; readonly code: PruneErrorCode }>;
}

const NON_TERMINAL = "('queued','fetching','enriching')";
const FINISHED = "('complete','partial')";
const ACTIVE_JOB = "('queued','running','waiting')";

const OPEN_STATES = "('reserved','uncertain_held')";
/** Ids of snapshots with an open ledger hold. Uncorrelated: one pass over budget_ledger per statement (entry_id = snapshot_id for
 *  reservations; snapshot_id is also checked so boundary_shadow entries are covered). */
const HELD_SNAPSHOT_IDS = `SELECT hl.snapshot_id FROM budget_ledger hl WHERE hl.state IN ${OPEN_STATES} AND hl.snapshot_id IS NOT NULL
   UNION ALL SELECT hl.entry_id FROM budget_ledger hl WHERE hl.state IN ${OPEN_STATES}`;
const HELD_SEARCH_IDS = `SELECT hf.search_id FROM fetch_snapshots hf WHERE hf.snapshot_id IN (${HELD_SNAPSHOT_IDS})`;
/** Searches that are the previous list of a non-terminal refresh (partial index uq_searches_active). */
const PREVIOUS_OF_ACTIVE = `SELECT np.previous_search_id FROM searches np WHERE np.status IN ${NON_TERMINAL} AND np.previous_search_id IS NOT NULL`;
/** Searches with a non-terminal job (non-terminal jobs always have wake_at: idx_jobs_wake). */
const ACTIVE_JOB_SEARCH_IDS = `SELECT aj.search_id FROM jobs aj WHERE aj.wake_at IS NOT NULL AND aj.status IN ${ACTIVE_JOB}`;

/** ?1 = now - 30 d, ?2 = now - 14 d, ?3 = now - 365 d. Alias `s` is a searches row. */
const NOT_PROTECTED = (s: string): string => `
  ${s}.search_id NOT IN (${PREVIOUS_OF_ACTIVE})
  AND ${s}.search_id NOT IN (${ACTIVE_JOB_SEARCH_IDS})
  AND ${s}.search_id NOT IN (${HELD_SEARCH_IDS})`;

const NOT_LATEST = (s: string): string =>
  `EXISTS (SELECT 1 FROM searches nw WHERE nw.search_key = ${s}.search_key AND nw.status IN ${FINISHED} AND nw.as_of > ${s}.as_of)`;

const AGE_ELIGIBLE = (s: string): string => `
  (${s}.status IN ${FINISHED} AND ${NOT_LATEST(s)} AND COALESCE(${s}.completed_at, ${s}.updated_at) < ?1)
  OR (${s}.status = 'failed' AND COALESCE(${s}.completed_at, ${s}.updated_at) < ?2)
  OR (${s}.status IN ${FINISHED} AND NOT ${NOT_LATEST(s)} AND COALESCE(${s}.completed_at, ${s}.updated_at) < ?3)`;

const PRUNABLE = (s: string): string => `(${AGE_ELIGIBLE(s)}) AND ${NOT_PROTECTED(s)}`;

const SEARCH_CHILD_TABLES = ["search_results", "page_fetch_state", "search_products", "fetch_snapshots", "jobs"] as const;

function errCode(e: unknown): PruneErrorCode {
  return e instanceof DbError ? e.code : "unknown";
}

function limitOf(requested: number | undefined, max: number, name: string): number {
  if (requested === undefined) return max;
  if (!Number.isInteger(requested) || requested < 1) throw new DbError("invalid_input", `limit ${name} must be a positive integer`);
  return Math.min(requested, max);
}

function placeholders(from: number, n: number): string {
  return Array.from({ length: n }, (_, i) => `?${from + i}`).join(",");
}

/**
 * Retention prune. Default callers must pass mode "dry_run"; "apply" is gated by the daily sweep (PRUNE_APPLY).
 * `now` is the injected clock instant (epoch ms).
 */
export async function pruneRetention(db: Db, now: number, opts: PruneOptions): Promise<PruneReport> {
  if (typeof now !== "number" || !Number.isSafeInteger(now) || now <= 0) throw new DbError("invalid_input", "now is not a usable instant");
  if (opts?.mode !== "dry_run" && opts?.mode !== "apply") throw new DbError("invalid_input", "mode must be dry_run or apply");
  const apply = opts.mode === "apply";
  const lim = {
    searches: limitOf(opts.limits?.searches, PRUNE_LIMITS.searches, "searches"),
    snapshots: limitOf(opts.limits?.snapshots, PRUNE_LIMITS.snapshots, "snapshots"),
    rate: limitOf(opts.limits?.rateLimitCounters, PRUNE_LIMITS.rateLimitCounters, "rateLimitCounters"),
    recent: limitOf(opts.limits?.recentQueries, PRUNE_LIMITS.recentQueries, "recentQueries"),
  };
  const c30 = now - RETENTION.nonLatestFinishedDays * DAY_MS;
  const c14 = now - RETENTION.failedDays * DAY_MS;
  const c365 = now - RETENTION.latestFinishedDays * DAY_MS;
  const cSnap = now - RETENTION.fetchSnapshotDays * DAY_MS;

  let statements = 0;
  const errors: Array<{ family: PruneFamily | "protected_counts"; code: PruneErrorCode }> = [];
  const rows = {
    search_results: 0, page_fetch_state: 0, search_products: 0, fetch_snapshots: 0, jobs: 0, searches: 0, rate_limit_counters: 0, recent_queries: 0,
  };
  const more: Record<PruneFamily, boolean> = { searches: false, fetch_snapshots: false, rate_limit_counters: false, recent_queries: false };
  let protectedSkipped: ProtectedSkipped = { previousSearchOfActive: 0, activeJob: 0, openHold: 0, nonTerminalStatus: 0 };
  let selected: string[] = [];

  // ---- (a) search family
  try {
    statements++;
    const sel = await db
      .prepare(
        `SELECT s.search_id AS search_id FROM searches s WHERE ${PRUNABLE("s")}
         ORDER BY COALESCE(s.completed_at, s.updated_at), s.search_id LIMIT ?4`,
      )
      .bind(c30, c14, c365, lim.searches + 1)
      .all<{ search_id: string }>();
    const ids = sel.results.map((r) => r.search_id);
    more.searches = ids.length > lim.searches;
    selected = ids.slice(0, lim.searches);
  } catch (e) {
    errors.push({ family: "searches", code: errCode(e) });
  }

  try {
    statements++;
    const r = await db
      .prepare(
        `SELECT
           COALESCE(SUM(CASE WHEN s.search_id IN (${PREVIOUS_OF_ACTIVE}) THEN 1 ELSE 0 END), 0) AS prev,
           COALESCE(SUM(CASE WHEN s.search_id IN (${ACTIVE_JOB_SEARCH_IDS}) THEN 1 ELSE 0 END), 0) AS job,
           COALESCE(SUM(CASE WHEN s.search_id IN (${HELD_SEARCH_IDS}) THEN 1 ELSE 0 END), 0) AS hold,
           (SELECT COUNT(*) FROM searches a WHERE a.status IN ${NON_TERMINAL}) AS active
         FROM searches s WHERE ${AGE_ELIGIBLE("s")}`,
      )
      .bind(c30, c14, c365)
      .first<{ prev: number; job: number; hold: number; active: number }>();
    protectedSkipped = {
      previousSearchOfActive: r?.prev ?? 0,
      activeJob: r?.job ?? 0,
      openHold: r?.hold ?? 0,
      nonTerminalStatus: r?.active ?? 0,
    };
  } catch (e) {
    errors.push({ family: "protected_counts", code: errCode(e) });
  }

  let searchFamilyOk = selected.length > 0 && !errors.some((x) => x.family === "searches");
  if (searchFamilyOk && opts.afterSelect !== undefined) await opts.afterSelect();

  if (searchFamilyOk) {
    try {
      for (const ids of chunk(selected, MAX_IN_CHUNK)) {
        const idList = placeholders(4, ids.length);
        const guard = (): string =>
          `search_id IN (SELECT s.search_id FROM searches s WHERE s.search_id IN (${idList}) AND ${PRUNABLE("s")})`;
        const binds = [c30, c14, c365, ...ids];
        const sqls = [...SEARCH_CHILD_TABLES, "searches"] as const;
        if (!apply) {
          // COUNT statements mirroring the deletes (same predicate, same ids).
          for (const t of sqls) {
            statements++;
            const r = await db
              .prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE search_id IN (${idList}) AND ${guard()}`)
              .bind(...binds)
              .first<{ n: number }>();
            rows[t] += r?.n ?? 0;
          }
        } else {
          const stmts = sqls.map((t) =>
            db.prepare(`DELETE FROM ${t} WHERE search_id IN (${idList}) AND ${guard()}`).bind(...binds),
          );
          statements += stmts.length;
          const res = await db.batch(stmts);
          sqls.forEach((t, i) => {
            rows[t] += res[i]?.meta.changes ?? 0;
          });
        }
      }
    } catch (e) {
      searchFamilyOk = false;
      errors.push({ family: "searches", code: errCode(e) });
    }
  }

  // ---- (b) standalone old snapshots of searches that are NOT in this run's selection
  try {
    const exclude = selected;
    const exList = exclude.length === 0 ? "''" : placeholders(3, exclude.length);
    const candidate = `
      SELECT f.snapshot_id FROM fetch_snapshots f
      WHERE f.fetched_at IS NOT NULL AND f.fetched_at < ?1
        AND f.search_id NOT IN (${exList})
        AND f.snapshot_id NOT IN (${HELD_SNAPSHOT_IDS})
        AND f.search_id NOT IN (SELECT ns.search_id FROM searches ns WHERE ns.status IN ${NON_TERMINAL})
        AND f.search_id NOT IN (${ACTIVE_JOB_SEARCH_IDS})`;
    const binds = [cSnap, lim.snapshots, ...exclude];
    // ?1 cutoff, ?2 limit, ?3.. excluded ids.
    statements++;
    if (!apply) {
      const r = await db
        .prepare(`SELECT COUNT(*) AS n FROM (${candidate} ORDER BY f.fetched_at, f.snapshot_id LIMIT ?2)`)
        .bind(...binds)
        .first<{ n: number }>();
      const n = r?.n ?? 0;
      rows.fetch_snapshots += n;
      more.fetch_snapshots = n >= lim.snapshots;
    } else {
      // Guards are re-evaluated by the outer statement as well (the subselect is the SQL, not a cached id list).
      const r = await db
        .prepare(`DELETE FROM fetch_snapshots WHERE snapshot_id IN (${candidate} ORDER BY f.fetched_at, f.snapshot_id LIMIT ?2)`)
        .bind(...binds)
        .run();
      const n = r.meta.changes ?? 0;
      rows.fetch_snapshots += n;
      more.fetch_snapshots = n >= lim.snapshots;
    }
  } catch (e) {
    errors.push({ family: "fetch_snapshots", code: errCode(e) });
  }

  // ---- (c) rate_limit_counters
  try {
    const cutoff = now - RETENTION.rateLimitDays * DAY_MS;
    const sub = `SELECT counter_key FROM rate_limit_counters WHERE window_end < ?1 ORDER BY window_end, counter_key LIMIT ?2`;
    statements++;
    let n: number;
    if (!apply) {
      n = (await db.prepare(`SELECT COUNT(*) AS n FROM (${sub})`).bind(cutoff, lim.rate).first<{ n: number }>())?.n ?? 0;
    } else {
      n = (await db.prepare(`DELETE FROM rate_limit_counters WHERE counter_key IN (${sub}) AND window_end < ?1`).bind(cutoff, lim.rate).run()).meta.changes ?? 0;
    }
    rows.rate_limit_counters += n;
    more.rate_limit_counters = n >= lim.rate;
  } catch (e) {
    errors.push({ family: "rate_limit_counters", code: errCode(e) });
  }

  // ---- (d) recent_queries: newest 200 kept, plus curated and recently completed rows
  try {
    const completedCut = now - RETENTION.recentQueriesCompletedDays * DAY_MS;
    const sub = `
      SELECT q.query_key FROM recent_queries q
      WHERE q.curated = 0
        AND NOT (q.last_completed_at IS NOT NULL AND q.last_completed_at >= ?1)
        AND q.query_key NOT IN (SELECT k.query_key FROM recent_queries k ORDER BY k.last_requested_at DESC, k.query_key LIMIT ?2)
      ORDER BY q.last_requested_at, q.query_key LIMIT ?3`;
    statements++;
    let n: number;
    if (!apply) {
      n = (await db.prepare(`SELECT COUNT(*) AS n FROM (${sub})`).bind(completedCut, RETENTION.recentQueriesKeep, lim.recent).first<{ n: number }>())?.n ?? 0;
    } else {
      n =
        (
          await db
            .prepare(`DELETE FROM recent_queries WHERE query_key IN (${sub})`)
            .bind(completedCut, RETENTION.recentQueriesKeep, lim.recent)
            .run()
        ).meta.changes ?? 0;
    }
    rows.recent_queries += n;
    more.recent_queries = n >= lim.recent;
  } catch (e) {
    errors.push({ family: "recent_queries", code: errCode(e) });
  }

  return {
    mode: opts.mode,
    statements,
    searchesSelected: selected.length,
    rows,
    protectedSkipped,
    hasMore: Object.values(more).some(Boolean),
    hasMoreByFamily: more,
    errors,
  };
}
