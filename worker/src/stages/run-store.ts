// Persisted-run reads and the poll/ingest stage writers the M3 repositories do not provide yet (M4 P4). Overseer decision:
// stays here until the M5 consolidation into db/jobs.ts; QA treats this file as part of the fetch_snapshots/jobs writer set.
// WRITES (exhaustive):
//   fetch_snapshots: status 'triggered' -> 'ready' with ready_at / fetched_at / provider_expires_at set once (COALESCE)
//                    [markReady]; status 'triggered' -> 'failed' | 'canceled' as reported by the provider [markProviderTerminal].
//                    Nothing else (never provider_ref, counters, proof or any other status transition).
//   jobs:            stage 'trigger'|'poll' -> 'ingest', stage_attempts = 0 [markReady]; status 'running' -> 'waiting' with
//                    lease_until NULL, next_attempt_at, wake_at = next_attempt_at + 120 s, poll_count (+0/1),
//                    stage_attempts (reset or +1) [reschedule]. Never a terminal status (failJob/finalize own those).
// INVARIANTS:
//   - never leaves a snapshot failed/canceled with a NULL provider_ref: every snapshot write requires provider_ref IS NOT NULL
//     (a ref-less failed row means "proven not accepted" and is written only by jobs.recordTriggerFailed);
//   - provider_ref is never written or overwritten here;
//   - every write is fenced by the job claim (job_id, status 'running', attempts = claimed attempts, lease_until >= now) and
//     by snapshot ownership (snapshot.job_id = job and jobs.snapshot_id = snapshot); a replay changes zero rows.
// Rules: every statement is bound and status-guarded; every write carries the job fence (attempts + running + lease);
// a snapshot is only moved to ready/failed/canceled while it HAS a provider ref (hard gate 11: a ref-less failed/canceled
// snapshot means "proven not accepted" to the trigger fence, so this module can never produce one).
import { DbError, type Clock, type Db } from "../db/core";
import { JOB_STATUSES, SEARCH_PROVIDER_IDS, SNAPSHOT_STATUSES, type JobStage, type JobStatus, type SearchProviderId, type SnapshotStatus } from "../internal/enums";

/** Bright Data keeps a ready snapshot downloadable for 30 days (verified 2026-10-09). */
export const PROVIDER_EXPIRY_MS = 30 * 86_400_000;
/** Sweeper wake margin after next_attempt_at (queue-lifecycle 4.2/4.3). */
export const WAKE_MARGIN_MS = 120_000;

declare const bindingBrand: unique symbol;

/** Proof (issued only by readRunBinding) that the caller's fence owns the job and the job's snapshot has a stored ref. */
export interface RunBinding {
  readonly [bindingBrand]: true;
  readonly jobId: string;
  readonly searchId: string;
  readonly snapshotId: string;
  readonly provider: SearchProviderId;
  readonly providerRef: string;
  readonly snapshotStatus: SnapshotStatus;
  readonly triggeredAt: number | null;
  readonly readyAt: number | null;
  readonly pagesRequested: number;
  readonly recordsIngested: number;
  readonly deliveredUnits: number;
  readonly partsTotal: number | null;
  readonly partsDone: number;
  readonly jobStage: JobStage;
  readonly deadlineAt: number;
  readonly pollCount: number;
  readonly stageAttempts: number;
  readonly attempts: number;
}

export type BindingRefusal = "job_not_owned" | "no_snapshot" | "snapshot_job_mismatch" | "no_provider_ref" | "corrupt_row";
export type BindingResult = { readonly ok: true; readonly binding: RunBinding } | { readonly ok: false; readonly reason: BindingRefusal };

export interface ReservationRow {
  readonly periodKey: string;
  readonly state: string;
  readonly unitsEstimated: number;
}

export interface RescheduleRequest {
  readonly pollIncrement: boolean;
  readonly stageAttempts: "reset" | "increment";
  readonly nextAttemptAt: number;
}

export interface RunStore {
  readRunBinding(jobId: string, fence: { readonly attempts: number }): Promise<BindingResult>;
  /** triggered (with ref) -> ready, ready_at/fetched_at/provider_expires_at set once; job poll -> ingest. Fenced. */
  markReady(b: RunBinding): Promise<boolean>;
  /** triggered (with ref) -> failed/canceled as the provider reported. Never touches a ref-less row. */
  markProviderTerminal(b: RunBinding, status: "failed" | "canceled"): Promise<boolean>;
  /** Job -> waiting with the next attempt; returns the new stage_attempts, or null when the fence no longer owns the job. */
  reschedule(b: RunBinding, req: RescheduleRequest): Promise<number | null>;
  /** Read only: the snapshot row of a job (T1/T2 decisions before any gate or reservation). */
  readSnapshotState(snapshotId: string): Promise<{ readonly jobId: string; readonly status: string; readonly providerRef: string | null } | null>;
  /** The reservation entry of a snapshot (entry id = snapshot id, kind 'reservation'); null when absent or ambiguous. */
  readReservation(provider: SearchProviderId, snapshotId: string): Promise<ReservationRow | null>;
}

const issued = new WeakSet<object>();
export function isRunBinding(v: unknown): v is RunBinding {
  return typeof v === "object" && v !== null && issued.has(v);
}

const FENCE = "job_id = ?1 AND status = 'running' AND attempts = ?2 AND lease_until >= ?3";

function int(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;
}

export function createD1RunStore(db: Db, clock: Clock): RunStore {
  const now = (): number => {
    const t = clock.now();
    if (!Number.isSafeInteger(t) || t < 0) throw new DbError("invalid_input", "clock returned an invalid time");
    return t;
  };
  return {
    async readRunBinding(jobId, fence) {
      const t = now();
      const r = await db
        .prepare(
          `SELECT j.status AS job_status, j.stage AS stage, j.attempts AS attempts, j.lease_until AS lease_until, j.deadline_at AS deadline_at,
                  j.poll_count AS poll_count, j.stage_attempts AS stage_attempts, j.snapshot_id AS job_snapshot_id, j.search_id AS job_search_id,
                  s.snapshot_id AS snapshot_id, s.search_id AS search_id, s.job_id AS snap_job_id, s.provider AS provider,
                  s.provider_ref AS provider_ref, s.status AS status, s.triggered_at AS triggered_at, s.ready_at AS ready_at,
                  s.pages_requested AS pages_requested, s.records_ingested AS records_ingested, s.delivered_units AS delivered_units,
                  s.parts_total AS parts_total, s.parts_done AS parts_done
           FROM jobs j LEFT JOIN fetch_snapshots s ON s.snapshot_id = j.snapshot_id WHERE j.job_id = ?1`,
        )
        .bind(jobId)
        .first<Record<string, unknown>>();
      if (r === null) return { ok: false, reason: "job_not_owned" };
      const leaseUntil = int(r["lease_until"]);
      if (r["job_status"] !== "running" || r["attempts"] !== fence.attempts || leaseUntil === null || leaseUntil < t) return { ok: false, reason: "job_not_owned" };
      if (r["snapshot_id"] === null || r["snapshot_id"] === undefined) return { ok: false, reason: "no_snapshot" };
      if (r["snap_job_id"] !== jobId || r["search_id"] !== r["job_search_id"]) return { ok: false, reason: "snapshot_job_mismatch" };
      const ref = r["provider_ref"];
      if (typeof ref !== "string" || ref.length === 0) return { ok: false, reason: "no_provider_ref" };
      const provider = r["provider"];
      const status = r["status"];
      const stage = r["stage"];
      const nums = ["pages_requested", "records_ingested", "delivered_units", "parts_done", "deadline_at", "poll_count", "stage_attempts", "attempts"].map((k) => int(r[k]));
      if (
        !(SEARCH_PROVIDER_IDS as readonly unknown[]).includes(provider) || !(SNAPSHOT_STATUSES as readonly unknown[]).includes(status) ||
        (stage !== "trigger" && stage !== "poll" && stage !== "ingest" && stage !== "finalize") || nums.some((n) => n === null)
      ) {
        return { ok: false, reason: "corrupt_row" };
      }
      const [pages, ingested, delivered, partsDone, deadlineAt, pollCount, stageAttempts, attempts] = nums as number[];
      const binding = Object.freeze({
        jobId,
        searchId: r["search_id"] as string,
        snapshotId: r["snapshot_id"] as string,
        provider: provider as SearchProviderId,
        providerRef: ref,
        snapshotStatus: status as SnapshotStatus,
        triggeredAt: int(r["triggered_at"]),
        readyAt: int(r["ready_at"]),
        pagesRequested: pages as number,
        recordsIngested: ingested as number,
        deliveredUnits: delivered as number,
        partsTotal: int(r["parts_total"]),
        partsDone: partsDone as number,
        jobStage: stage as JobStage,
        deadlineAt: deadlineAt as number,
        pollCount: pollCount as number,
        stageAttempts: stageAttempts as number,
        attempts: attempts as number,
      }) as unknown as RunBinding;
      issued.add(binding);
      return { ok: true, binding };
    },

    async markReady(b) {
      if (!isRunBinding(b)) throw new DbError("invalid_input", "markReady requires a RunBinding");
      const t = now();
      const out = await db.batch([
        db
          .prepare(
            `UPDATE fetch_snapshots SET status = 'ready', ready_at = COALESCE(ready_at, ?4), fetched_at = COALESCE(fetched_at, ready_at, ?4),
                    provider_expires_at = COALESCE(provider_expires_at, COALESCE(ready_at, ?4) + ${PROVIDER_EXPIRY_MS})
             WHERE snapshot_id = ?5 AND job_id = ?1 AND status = 'triggered' AND provider_ref IS NOT NULL
               AND EXISTS (SELECT 1 FROM jobs WHERE ${FENCE} AND snapshot_id = ?5)`,
          )
          .bind(b.jobId, b.attempts, t, t, b.snapshotId),
        db
          .prepare(
            `UPDATE jobs SET stage = 'ingest', stage_attempts = 0, updated_at = ?3
             WHERE ${FENCE} AND snapshot_id = ?4 AND stage IN ('trigger','poll')
               AND EXISTS (SELECT 1 FROM fetch_snapshots WHERE snapshot_id = ?4 AND status = 'ready')`,
          )
          .bind(b.jobId, b.attempts, t, b.snapshotId),
      ]);
      return out[0]?.meta.changes === 1;
    },

    async markProviderTerminal(b, status) {
      if (!isRunBinding(b)) throw new DbError("invalid_input", "markProviderTerminal requires a RunBinding");
      if (status !== "failed" && status !== "canceled") throw new DbError("invalid_input", "unsupported terminal status");
      const r = await db
        .prepare(
          `UPDATE fetch_snapshots SET status = ?4 WHERE snapshot_id = ?5 AND job_id = ?1 AND status = 'triggered' AND provider_ref IS NOT NULL
             AND EXISTS (SELECT 1 FROM jobs WHERE ${FENCE} AND snapshot_id = ?5)`,
        )
        .bind(b.jobId, b.attempts, now(), status, b.snapshotId)
        .run();
      return r.meta.changes === 1;
    },

    async reschedule(b, req) {
      if (!isRunBinding(b)) throw new DbError("invalid_input", "reschedule requires a RunBinding");
      const next = int(req.nextAttemptAt);
      if (next === null) throw new DbError("invalid_input", "nextAttemptAt must be a non-negative integer");
      const rows = await db
        .prepare(
          `UPDATE jobs SET status = 'waiting', lease_until = NULL, next_attempt_at = ?4, wake_at = ?4 + ${WAKE_MARGIN_MS},
                  poll_count = poll_count + ?5, stage_attempts = CASE WHEN ?6 = 1 THEN stage_attempts + 1 ELSE 0 END, updated_at = ?3
           WHERE ${FENCE}
           RETURNING stage_attempts`,
        )
        .bind(b.jobId, b.attempts, now(), next, req.pollIncrement ? 1 : 0, req.stageAttempts === "increment" ? 1 : 0)
        .all<{ stage_attempts: number }>();
      const first = rows.results[0];
      return first === undefined ? null : first.stage_attempts;
    },

    async readSnapshotState(snapshotId) {
      const r = await db
        .prepare("SELECT job_id, status, provider_ref FROM fetch_snapshots WHERE snapshot_id = ?1")
        .bind(snapshotId)
        .first<{ job_id: string; status: string; provider_ref: string | null }>();
      return r === null ? null : { jobId: r.job_id, status: r.status, providerRef: typeof r.provider_ref === "string" && r.provider_ref.length > 0 ? r.provider_ref : null };
    },

    async readReservation(provider, snapshotId) {
      const r = await db
        .prepare("SELECT period_key, state, units_estimated FROM budget_ledger WHERE provider = ?1 AND entry_id = ?2 AND kind = 'reservation' LIMIT 2")
        .bind(provider, snapshotId)
        .all<{ period_key: string; state: string; units_estimated: number }>();
      if (r.results.length !== 1) return null;
      const e = r.results[0] as { period_key: string; state: string; units_estimated: number };
      return { periodKey: e.period_key, state: e.state, unitsEstimated: e.units_estimated };
    },
  };
}

// ---------------------------------------------------------------- admin recovery binding (late ingest, read only)

declare const recoveryBrand: unique symbol;

/**
 * Proof (issued only by readRecoveryBinding) for the admin late-ingest download: the job is TERMINAL (no live run can be
 * polling/ingesting it), the snapshot belongs to the job (both directions), a provider ref is stored, and either
 *   - the provider reported it ready (ready_at set; status still `ready`, or `failed` by failListing after ready) and
 *     `now < provider_expires_at`, or
 *   - it is still `triggered` (never reported ready; an F1 hold or a poll-deadline failure; failListing leaves it untouched):
 *     the expiry is unknown, so the CONSERVATIVE bound triggered_at + PROVIDER_EXPIRY_MS is used (the real expiry is
 *     ready_at + 30 days >= triggered_at + 30 days); no triggered_at => refused (no_expiry). Such a binding must be polled
 *     once (gate.pollForRecovery) before any download.
 * Distinct from RunBinding: the run-path wrappers (pollGuarded/fetchPartGuarded) and writers never accept it.
 */
export interface RecoveryBinding {
  readonly [recoveryBrand]: true;
  readonly jobId: string;
  readonly jobStatus: JobStatus;
  readonly searchId: string;
  readonly snapshotId: string;
  readonly provider: SearchProviderId;
  readonly providerRef: string;
  readonly snapshotStatus: SnapshotStatus;
  readonly providerExpiresAt: number;
  readonly recordsIngested: number;
  readonly deliveredUnits: number;
}

export type RecoveryRefusal =
  | "not_found" | "snapshot_job_mismatch" | "job_not_terminal" | "no_provider_ref" | "snapshot_not_ready" | "no_expiry" | "expired" | "corrupt_row";
export type RecoveryBindingResult = { readonly ok: true; readonly binding: RecoveryBinding } | { readonly ok: false; readonly reason: RecoveryRefusal };

const recoveryIssued = new WeakSet<object>();
export function isRecoveryBinding(v: unknown): v is RecoveryBinding {
  return typeof v === "object" && v !== null && recoveryIssued.has(v);
}

/** One read statement. Never writes. */
export async function readRecoveryBinding(db: Db, clock: Clock, jobId: string, snapshotId: string): Promise<RecoveryBindingResult> {
  const t = clock.now();
  if (!Number.isSafeInteger(t) || t < 0) throw new DbError("invalid_input", "clock returned an invalid time");
  const r = await db
    .prepare(
      `SELECT s.snapshot_id AS snapshot_id, s.search_id AS search_id, s.job_id AS snap_job_id, s.provider AS provider,
              s.provider_ref AS provider_ref, s.status AS status, s.ready_at AS ready_at, s.provider_expires_at AS provider_expires_at,
              s.triggered_at AS triggered_at,
              s.records_ingested AS records_ingested, s.delivered_units AS delivered_units,
              j.job_id AS job_id, j.status AS job_status, j.snapshot_id AS job_snapshot_id, j.search_id AS job_search_id
       FROM fetch_snapshots s LEFT JOIN jobs j ON j.job_id = ?1 WHERE s.snapshot_id = ?2`,
    )
    .bind(jobId, snapshotId)
    .first<Record<string, unknown>>();
  if (r === null || r["job_id"] === null || r["job_id"] === undefined) return { ok: false, reason: "not_found" };
  if (r["snap_job_id"] !== jobId || r["job_snapshot_id"] !== snapshotId || r["search_id"] !== r["job_search_id"]) return { ok: false, reason: "snapshot_job_mismatch" };
  const jobStatus = r["job_status"];
  if (!(JOB_STATUSES as readonly unknown[]).includes(jobStatus)) return { ok: false, reason: "corrupt_row" };
  if (jobStatus !== "failed" && jobStatus !== "canceled" && jobStatus !== "succeeded") return { ok: false, reason: "job_not_terminal" };
  const ref = r["provider_ref"];
  if (typeof ref !== "string" || ref.length === 0) return { ok: false, reason: "no_provider_ref" };
  const provider = r["provider"];
  const status = r["status"];
  const ingested = int(r["records_ingested"]);
  const delivered = int(r["delivered_units"]);
  if (!(SEARCH_PROVIDER_IDS as readonly unknown[]).includes(provider) || !(SNAPSHOT_STATUSES as readonly unknown[]).includes(status) || ingested === null || delivered === null) {
    return { ok: false, reason: "corrupt_row" };
  }
  const readyAt = int(r["ready_at"]);
  const triggeredOnly = status === "triggered" && readyAt === null;
  if (!triggeredOnly && (readyAt === null || (status !== "ready" && status !== "failed"))) return { ok: false, reason: "snapshot_not_ready" };
  const triggeredAt = int(r["triggered_at"]);
  const expires = triggeredOnly ? (triggeredAt === null ? null : triggeredAt + PROVIDER_EXPIRY_MS) : int(r["provider_expires_at"]);
  if (expires === null) return { ok: false, reason: "no_expiry" };
  if (!(t < expires)) return { ok: false, reason: "expired" };
  const binding = Object.freeze({
    jobId,
    jobStatus: jobStatus as JobStatus,
    searchId: r["search_id"] as string,
    snapshotId,
    provider: provider as SearchProviderId,
    providerRef: ref,
    snapshotStatus: status as SnapshotStatus,
    providerExpiresAt: expires,
    recordsIngested: ingested,
    deliveredUnits: delivered,
  }) as unknown as RecoveryBinding;
  recoveryIssued.add(binding);
  return { ok: true, binding };
}
