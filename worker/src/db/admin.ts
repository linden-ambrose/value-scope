// M6 admin writes that have no repository yet (curate a query; cancel a search). Named operations, bound parameters, injected
// clock. Every path is idempotent: a replay changes nothing.
//
// adminCancelSearch is the ONLY place (besides late ingest) that uses the explicitly unfenced failJob(..., null). The ledger is
// NEVER released here: an entry with a snapshot row that is still `reserved` is HELD (L6, same pattern as the DLQ consumer); a
// reservation without a snapshot row is left to the sweeper's orphan rule (L11).
import { MARKETPLACES } from "@valuescope/contracts";
import { readDeliveryEvidence, failSearchForTerminalJob } from "./ingest";
import { DbError, type Clock, type Db } from "./core";
import { failJob } from "./jobs";
import { holdUncertain, sanitizeReason, type LedgerCtx } from "./ledger";
import type { SearchProviderId } from "../internal/enums";

async function guard<T>(op: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof DbError) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    throw new DbError(/constraint|CHECK|UNIQUE|FOREIGN KEY/i.test(msg) ? "constraint" : "unavailable", `${op}: ${msg}`.slice(0, 300));
  }
}
function bad(msg: string): never {
  throw new DbError("invalid_input", msg);
}
function nowOf(clock: Clock): number {
  const n: unknown = clock.now();
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n <= 0) bad("clock returned an unusable instant");
  return n;
}
function text(name: string, v: unknown, max: number): string {
  if (typeof v !== "string" || v.length === 0 || v.length > max || /[\u0000-\u001f]/.test(v)) bad(`${name} is not valid text`);
  return v;
}

export interface MarkQueryCuratedInput {
  readonly queryKey: string;
  readonly marketplace: string;
  readonly queryDisplay: string;
}

/**
 * Upsert recent_queries.curated = 1. A missing row is inserted (last_requested_at = now, request_count 0 (never requested), requests_since_scrape schema default,
 * last_completed_at NULL so it is not listed publicly until a search completes). An existing row changes ONLY `curated`, and
 * only when it was 0: a replay (or an already-curated query) writes nothing and reports `changed: false`.
 */
export async function markQueryCurated(db: Db, clock: Clock, input: MarkQueryCuratedInput): Promise<{ changed: boolean }> {
  const now = nowOf(clock);
  const key = text("queryKey", input?.queryKey, 200);
  const display = text("queryDisplay", input?.queryDisplay, 200);
  const mp = input?.marketplace;
  if (!(MARKETPLACES as readonly string[]).includes(mp)) bad("unknown marketplace");
  if (!key.startsWith(`${mp}|`) || key.length === mp.length + 1) bad("queryKey must be '<marketplace>|<query>'");
  return guard("markQueryCurated", async () => {
    const r = await db
      .prepare(
        `INSERT INTO recent_queries (query_key, marketplace, query_display, last_requested_at, curated, request_count)
         VALUES (?1, ?2, ?3, ?4, 1, 0)
         ON CONFLICT (query_key) DO UPDATE SET curated = 1 WHERE recent_queries.curated = 0`,
      )
      .bind(key, mp, display, now)
      .run();
    return { changed: (r.meta.changes ?? 0) > 0 };
  });
}

export type AdminCancelOutcome = "canceled" | "already_terminal" | "not_found";

const TERMINAL = new Set(["succeeded", "failed", "canceled"]);

/**
 * Admin cancel of a search's job (idempotency key 'search_fetch:<searchId>'). A non-terminal job is failed
 * `canceled_by_admin` (unfenced, explicit admin path), then the still queued/fetching search is failed `canceled`.
 * A terminal job (including a replay) returns `already_terminal` with no writes.
 */
export async function adminCancelSearch(
  db: Db,
  clock: Clock,
  ledgerCtx: LedgerCtx,
  searchId: string,
  providerId: SearchProviderId,
): Promise<{ outcome: AdminCancelOutcome }> {
  const sid = text("searchId", searchId, 200);
  const job = await guard("adminCancel-read", () =>
    db
      .prepare("SELECT job_id, status, snapshot_id FROM jobs WHERE idempotency_key = 'search_fetch:' || ?1")
      .bind(sid)
      .first<{ job_id: string; status: string; snapshot_id: string | null }>(),
  );
  if (job === null) return { outcome: "not_found" };
  if (TERMINAL.has(job.status)) return { outcome: "already_terminal" };

  const r = await failJob(db, clock, job.job_id, "canceled_by_admin", "admin_cancel", null);
  if (!r.changed) return { outcome: r.reason === "not_found" ? "not_found" : "already_terminal" };

  if (typeof job.snapshot_id === "string" && job.snapshot_id.length > 0) await holdIfReserved(db, ledgerCtx, providerId, job.snapshot_id);
  await failSearchForTerminalJob(db, clock, { searchId: sid, jobId: job.job_id, failureCode: "canceled" });
  return { outcome: "canceled" };
}

/** L6 hold of a still-reserved entry, only when the snapshot row exists. Never a release. */
async function holdIfReserved(db: Db, ctx: LedgerCtx, provider: SearchProviderId, snapshotId: string): Promise<boolean> {
  const ev = await readDeliveryEvidence(db, snapshotId);
  if (ev === null) return false; // no snapshot row: L11 owns orphan reservations
  const rs = await guard("adminCancel-entry", async () => {
    const r = await db
      .prepare("SELECT period_key, state FROM budget_ledger WHERE provider = ?1 AND entry_id = ?2 AND kind = 'reservation' LIMIT 2")
      .bind(provider, snapshotId)
      .all<{ period_key: string; state: string }>();
    return r.results;
  });
  const e = rs.length === 1 ? rs[0] : undefined;
  if (e === undefined || e.state !== "reserved") return false;
  const seen = ev.deliveredUnits > 0 ? ev.deliveredUnits : null;
  return holdUncertain({ ...ctx, db }, { provider, periodKey: e.period_key, entryId: snapshotId }, "admin_cancel", seen);
}

/**
 * Admin kill switch: writes ONLY runtime_flags 'scraping_enabled' (value 1/0, updated_at, reason 'admin'). Guarded by
 * `value <> ?`, so a replay with the same value writes nothing and reports `changed: false`. Never touches external_trip,
 * budget_periods or the ledger. A missing flag row is corrupt_state (fail closed).
 */
export async function setScrapingFlag(db: Db, clock: Clock, enabled: boolean): Promise<{ changed: boolean }> {
  if (typeof enabled !== "boolean") bad("enabled must be a boolean");
  const now = nowOf(clock);
  const v = enabled ? 1 : 0;
  return guard("setScrapingFlag", async () => {
    const r = await db
      .prepare("UPDATE runtime_flags SET value = ?1, reason = ?2, updated_at = ?3 WHERE flag = 'scraping_enabled' AND value <> ?1")
      .bind(v, sanitizeReason("admin", 100), now)
      .run();
    if ((r.meta.changes ?? 0) > 0) return { changed: true };
    const row = await db.prepare("SELECT value FROM runtime_flags WHERE flag = 'scraping_enabled'").first<{ value: number }>();
    if (row === null) throw new DbError("corrupt_state", "setScrapingFlag: runtime flag scraping_enabled is missing");
    return { changed: false };
  });
}
