// M8 read-only operations snapshot: numbers, booleans and enums only (no ids, no query text), <= 4 D1 statements, never writes.
import { periodKey as periodKeyOf } from "../domain/budget";
import type { SearchProviderId } from "../internal/enums";
import { DbError, type Db } from "./core";
import { l2Summary, readFlags } from "./ledger";

/** A jobs row is overdue when its wake_at is more than this far in the past. */
export const OVERDUE_GRACE_MS = 5 * 60_000;

export type FlagState = boolean | "unknown";

export interface OpsSnapshot {
  readonly searches: {
    readonly queued: number;
    readonly fetching: number;
    readonly enriching: number;
    /** now - requested_at of the oldest non-terminal search; null when there is none. */
    readonly oldestNonTerminalAgeMs: number | null;
  };
  readonly jobsOverdue: number;
  readonly ledger: {
    /** False when the current period row does not exist yet (all counts 0). */
    readonly periodOpen: boolean;
    readonly reservedEntries: number;
    readonly reservedUnits: number;
    readonly uncertainHeldEntries: number;
    readonly uncertainHeldUnits: number;
  };
  readonly flags: {
    readonly scrapingEnabled: FlagState;
    readonly externalTrip: FlagState;
    readonly periodTripped: FlagState;
  };
}

function wrap(e: unknown): DbError {
  if (e instanceof DbError) return e;
  return new DbError("unavailable", `readOpsSnapshot: ${e instanceof Error ? e.message : String(e)}`.slice(0, 300));
}
function num(v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v)) throw new DbError("corrupt_state", "ops snapshot column is not an integer");
  return v;
}
const flag = (v: boolean | null): FlagState => (v === null ? "unknown" : v);

export async function readOpsSnapshot(db: Db, provider: SearchProviderId, now: number): Promise<OpsSnapshot> {
  if (typeof now !== "number" || !Number.isSafeInteger(now) || now <= 0) throw new DbError("invalid_input", "now is not a usable instant");
  const periodKey = periodKeyOf(now);
  try {
    // 1: non-terminal searches by status (partial index uq_searches_active).
    const s = await db
      .prepare(
        `SELECT status, COUNT(*) AS n, MIN(requested_at) AS oldest
         FROM searches WHERE status IN ('queued','fetching','enriching') GROUP BY status`,
      )
      .all<{ status: string; n: number; oldest: number }>();
    // 2: overdue jobs + open ledger entries of the current period, one round trip (idx_jobs_wake; ledger PK prefix).
    const o = await db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM jobs WHERE wake_at IS NOT NULL AND wake_at < ?1 AND status IN ('queued','running','waiting')) AS overdue,
           (SELECT COUNT(*) FROM budget_ledger WHERE provider = ?2 AND period_key = ?3 AND state = 'reserved') AS res_n,
           (SELECT COUNT(*) FROM budget_ledger WHERE provider = ?2 AND period_key = ?3 AND state = 'uncertain_held') AS unc_n,
           (SELECT COALESCE(SUM(units_reserved), 0) FROM budget_ledger WHERE provider = ?2 AND period_key = ?3 AND state = 'reserved') AS res_u,
           (SELECT COALESCE(SUM(units_uncertain), 0) FROM budget_ledger WHERE provider = ?2 AND period_key = ?3 AND state = 'uncertain_held') AS unc_u`,
      )
      .bind(now - OVERDUE_GRACE_MS, provider, periodKey)
      .first<Record<string, number>>();
    // 3 and 4: reuse the ledger summary (period tripped flag) and the runtime flags.
    const summary = await l2Summary(db, provider, periodKey);
    const flags = await readFlags(db);

    const by = new Map(s.results.map((r) => [r.status, r]));
    let oldest: number | null = null;
    for (const r of s.results) oldest = oldest === null ? num(r.oldest) : Math.min(oldest, num(r.oldest));
    const cnt = (k: string): number => num(by.get(k)?.n ?? 0);
    return {
      searches: {
        queued: cnt("queued"),
        fetching: cnt("fetching"),
        enriching: cnt("enriching"),
        oldestNonTerminalAgeMs: oldest === null ? null : Math.max(0, now - oldest),
      },
      jobsOverdue: num(o?.["overdue"] ?? 0),
      ledger: {
        periodOpen: summary !== null,
        reservedEntries: num(o?.["res_n"] ?? 0),
        reservedUnits: num(o?.["res_u"] ?? 0),
        uncertainHeldEntries: num(o?.["unc_n"] ?? 0),
        uncertainHeldUnits: num(o?.["unc_u"] ?? 0),
      },
      flags: {
        scrapingEnabled: flag(flags.scrapingEnabled),
        externalTrip: flag(flags.externalTrip),
        periodTripped: summary === null ? "unknown" : summary.period.tripped,
      },
    };
  } catch (e) {
    throw wrap(e);
  }
}
