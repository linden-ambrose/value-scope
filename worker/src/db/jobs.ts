// Job repository (database-design.md H6 claim, H7 trigger, H15 sweeper selects; queue-lifecycle.md sections 3-4;
// provider-budget.md sections 5.3 (rule B1) and 5.4). Named operations only; bound parameters; injected clock.
//
// This module NEVER calls a provider. The provider-call function (M4/M5) must demand a `ReservedTrigger`, which only
// `prepareTrigger` can issue, and only after (1) the switch checks passed, (2) the ledger reservation SUCCEEDED as its own
// call (rule B1) and (3) the `requested` snapshot row was committed by this call (so a concurrent duplicate cannot also get one).
import type { CapacityReason, EpochMs } from "@valuescope/contracts";
import { DbError, type Clock, type Db } from "./core";
import { holdUncertain, readFlags, releaseReserved, reserve, summary, type LedgerCtx } from "./ledger";
import { DEFAULT_BUDGET_CONFIG, periodBounds, periodKey } from "../domain/budget";
import { JOB_FAILURE_CODES, JOB_STAGES, JOB_STATUSES, SEARCH_PROVIDER_IDS, type JobFailureCode, type JobStage, type JobStatus, type QueryClass, type SearchProviderId } from "../internal/enums";

/** Lease length of a claim (queue-lifecycle.md section 3: 60 s). */
export const DEFAULT_LEASE_MS = 60_000;
/** H6: early/duplicate deliveries within this tolerance still claim. */
export const EARLY_TOLERANCE_MS = 2_000;
/** H15 hard bound on every sweeper select. */
export const SWEEP_LIMIT = 20;
/** H15: push-forward applied to wake_at by a re-send. */
export const RESEND_PUSH_MS = 120_000;
/** queue-lifecycle.md T6c: trigger tries per job (one 429 retry); a third prepare is refused. */
export const MAX_TRIGGER_ATTEMPTS = 2;
/** H15: re-sends allowed before the job is failed. */
export const MAX_RESENDS = 5;

// ---------------------------------------------------------------- plumbing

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
function posInt(name: string, v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) bad(`${name} must be a positive integer`);
  return v;
}
function nonNegInt(name: string, v: unknown): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) bad(`${name} must be a non-negative integer`);
  return v;
}
function id(name: string, v: unknown): string {
  if (typeof v !== "string" || v.length === 0 || v.length > 200 || /[\u0000-\u001f]/.test(v)) bad(`${name} is not a valid id`);
  return v;
}

function corrupt(op: string, what: string): DbError {
  return new DbError("corrupt_state", `${op}: ${what}`);
}
function rInt(op: string, r: Record<string, unknown>, k: string): number {
  const v = r[k];
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return v;
  throw corrupt(op, `column ${k} is not a non-negative integer`);
}
function rNullInt(op: string, r: Record<string, unknown>, k: string): number | null {
  return r[k] === null || r[k] === undefined ? null : rInt(op, r, k);
}
function rStr(op: string, r: Record<string, unknown>, k: string): string {
  const v = r[k];
  if (typeof v === "string" && v.length > 0) return v;
  throw corrupt(op, `column ${k} is not a non-empty string`);
}
function rEnum<T extends string>(op: string, r: Record<string, unknown>, k: string, values: readonly T[]): T {
  const v = r[k];
  if (typeof v === "string" && (values as readonly string[]).includes(v)) return v as T;
  throw corrupt(op, `column ${k} holds an unknown value`);
}

// ---------------------------------------------------------------- H6: claim

export const H6_SQL = `UPDATE jobs
SET status = 'running', lease_until = ?2 + ?3, wake_at = ?2 + ?3, attempts = attempts + 1, updated_at = ?2
WHERE job_id = ?1
  AND (status IN ('queued','waiting') OR (status = 'running' AND lease_until < ?2))
  AND (next_attempt_at IS NULL OR next_attempt_at <= ?2 + ${EARLY_TOLERANCE_MS})
  AND deadline_at > ?2 AND attempts < max_attempts
RETURNING job_id, search_id, stage, snapshot_id, poll_count, trigger_attempts, deadline_at, attempts, lease_until`;

export interface ClaimedJob {
  readonly jobId: string;
  readonly searchId: string;
  readonly stage: JobStage;
  readonly snapshotId: string | null;
  readonly pollCount: number;
  readonly triggerAttempts: number;
  readonly deadlineAt: EpochMs;
  readonly attempts: number;
  readonly leaseUntil: EpochMs;
}

/**
 * H6 compare-and-set lease. Returns null (ack, no work) when another consumer holds the lease, the delivery is early,
 * the job is terminal, past its deadline or out of attempts. The handler is chosen from the returned `stage`.
 * A row that decodes as corrupt after the CAS throws `corrupt_state`; the lease it took simply expires (fail closed).
 */
export async function claimJob(db: Db, clock: Clock, jobId: string, leaseMs: number = DEFAULT_LEASE_MS): Promise<ClaimedJob | null> {
  const now = nowOf(clock);
  const rows = await guard("H6", async () => {
    const r = await db.prepare(H6_SQL).bind(id("jobId", jobId), now, posInt("leaseMs", leaseMs)).all<Record<string, unknown>>();
    if (r.success !== true) throw new Error("statement reported failure");
    return r.results;
  });
  if (rows.length === 0) return null;
  const r = rows[0] as Record<string, unknown>;
  const sid = r["snapshot_id"];
  if (sid !== null && sid !== undefined && (typeof sid !== "string" || sid.length === 0)) throw corrupt("H6", "snapshot_id is not text");
  return {
    jobId: rStr("H6", r, "job_id"),
    searchId: rStr("H6", r, "search_id"),
    stage: rEnum("H6", r, "stage", JOB_STAGES),
    snapshotId: typeof sid === "string" ? sid : null,
    pollCount: rInt("H6", r, "poll_count"),
    triggerAttempts: rInt("H6", r, "trigger_attempts"),
    deadlineAt: rInt("H6", r, "deadline_at") as EpochMs,
    attempts: rInt("H6", r, "attempts"),
    leaseUntil: rInt("H6", r, "lease_until") as EpochMs,
  };
}

/**
 * Claim fence: the `attempts` value the caller observed (H6 `ClaimedJob.attempts`, or `SweepJob.attempts` for a sweeper).
 * A statement carrying it changes 0 rows once a newer claim (attempts + 1) exists, so a stale consumer or a stale sweep
 * can never extend, fail or re-send a job a newer claim holds. `null` = explicitly unfenced (admin / operator action).
 */
export interface JobFence {
  readonly attempts: number;
}

export type JobWriteResult =
  | { readonly changed: true }
  | { readonly changed: false; readonly reason: "stale_claim" | "already_terminal" | "not_found" | "not_running" };

function fenceAttempts(fence: JobFence | null): number | null {
  if (fence === null) return null;
  return nonNegInt("fence.attempts", fence.attempts);
}

async function whyUnchanged(db: Db, jobId: string, attempts: number | null): Promise<JobWriteResult> {
  const j = await guard("job-why", () => db.prepare("SELECT status, attempts FROM jobs WHERE job_id = ?1").bind(jobId).first<{ status: string; attempts: number }>());
  if (j === null) return { changed: false, reason: "not_found" };
  if (j.status === "succeeded" || j.status === "failed" || j.status === "canceled") return { changed: false, reason: "already_terminal" };
  if (attempts !== null && j.attempts !== attempts) return { changed: false, reason: "stale_claim" };
  return { changed: false, reason: "not_running" };
}

/**
 * Lease renewal for a long step (queue-lifecycle.md P1). Only the claim that holds the running, unexpired lease can extend
 * it: `attempts` must equal the claim's value, so a stale consumer (attempts N) cannot extend the lease of claim N+1.
 */
export async function renewLease(db: Db, clock: Clock, jobId: string, fence: JobFence, leaseMs: number = DEFAULT_LEASE_MS): Promise<JobWriteResult> {
  const now = nowOf(clock);
  const attempts = nonNegInt("fence.attempts", fence?.attempts);
  const jid = id("jobId", jobId);
  const changed = await guard("renewLease", async () => {
    const r = await db
      .prepare(
        "UPDATE jobs SET lease_until = ?2 + ?3, wake_at = ?2 + ?3, updated_at = ?2 WHERE job_id = ?1 AND status = 'running' AND attempts = ?4 AND lease_until >= ?2",
      )
      .bind(jid, now, posInt("leaseMs", leaseMs), attempts)
      .run();
    return r.meta.changes === 1;
  });
  return changed ? { changed: true } : whyUnchanged(db, jid, attempts);
}

/**
 * Guarded failure of a non-terminal job (never overwrites a terminal job). With a fence, only the claim whose `attempts`
 * matches may fail it (a stale consumer or sweep cannot fail a newer claim's job); `null` is the explicit admin path.
 */
export async function failJob(db: Db, clock: Clock, jobId: string, code: JobFailureCode, message: string, fence: JobFence | null): Promise<JobWriteResult> {
  const now = nowOf(clock);
  if (!(JOB_FAILURE_CODES as readonly string[]).includes(code)) bad("unknown job failure code");
  if (typeof message !== "string") bad("message must be text");
  const attempts = fenceAttempts(fence);
  const msg = message.replace(/[\u0000-\u001f]/g, " ").slice(0, 300);
  const jid = id("jobId", jobId);
  const changed = await guard("failJob", async () => {
    const r = await db
      .prepare(
        `UPDATE jobs SET status = 'failed', last_error_code = ?2, last_error_message = ?3, last_error_at = ?4,
                         wake_at = NULL, lease_until = NULL, finished_at = ?4, updated_at = ?4
         WHERE job_id = ?1 AND status IN ('queued','waiting','running') AND (?5 IS NULL OR attempts = ?5)`,
      )
      .bind(jid, code, msg, now, attempts)
      .run();
    return r.meta.changes === 1;
  });
  return changed ? { changed: true } : whyUnchanged(db, jid, attempts);
}

export interface JobState {
  readonly jobId: string;
  readonly searchId: string;
  readonly status: JobStatus;
  readonly stage: JobStage;
  readonly attempts: number;
  readonly resendCount: number;
  readonly triggerAttempts: number;
  readonly snapshotId: string | null;
  readonly leaseUntil: number | null;
  readonly wakeAt: number | null;
  readonly deadlineAt: number;
}

export async function readJob(db: Db, jobId: string): Promise<JobState | null> {
  const r = await guard("readJob", () =>
    db
      .prepare(
        `SELECT job_id, search_id, status, stage, attempts, resend_count, trigger_attempts, snapshot_id, lease_until, wake_at, deadline_at
         FROM jobs WHERE job_id = ?1`,
      )
      .bind(id("jobId", jobId))
      .first<Record<string, unknown>>(),
  );
  if (r === null) return null;
  const sid = r["snapshot_id"];
  return {
    jobId: rStr("readJob", r, "job_id"),
    searchId: rStr("readJob", r, "search_id"),
    status: rEnum("readJob", r, "status", JOB_STATUSES),
    stage: rEnum("readJob", r, "stage", JOB_STAGES),
    attempts: rInt("readJob", r, "attempts"),
    resendCount: rInt("readJob", r, "resend_count"),
    triggerAttempts: rInt("readJob", r, "trigger_attempts"),
    snapshotId: typeof sid === "string" ? sid : null,
    leaseUntil: rNullInt("readJob", r, "lease_until"),
    wakeAt: rNullInt("readJob", r, "wake_at"),
    deadlineAt: rInt("readJob", r, "deadline_at"),
  };
}

// ---------------------------------------------------------------- H15: sweeper selects and atomic re-send

export interface SweepJob {
  readonly jobId: string;
  readonly searchId: string;
  readonly stage: JobStage;
  readonly status: JobStatus;
  readonly snapshotId: string | null;
  readonly wakeAt: number;
  readonly leaseUntil: number | null;
  readonly deadlineAt: number;
  /** The claim counter observed by the select: pass it as the fence of armResend / failResendExhausted / failJob. */
  readonly attempts: number;
}

const SWEEP_COLS = "job_id, search_id, stage, status, snapshot_id, wake_at, lease_until, deadline_at, attempts";

/** All three selects range-scan the partial index idx_jobs_wake (the predicate `wake_at IS NOT NULL` is repeated). */
export const H15_DUE_SQL = `SELECT ${SWEEP_COLS} FROM jobs WHERE wake_at IS NOT NULL AND wake_at <= ?1 ORDER BY wake_at LIMIT ?2`;
export const H15_EXPIRED_LEASE_SQL = `SELECT ${SWEEP_COLS} FROM jobs WHERE wake_at IS NOT NULL AND wake_at <= ?1 AND status = 'running' AND lease_until < ?1 ORDER BY wake_at LIMIT ?2`;
export const H15_PAST_DEADLINE_SQL = `SELECT ${SWEEP_COLS} FROM jobs WHERE wake_at IS NOT NULL AND wake_at <= ?1 AND deadline_at < ?1 ORDER BY wake_at LIMIT ?2`;

async function sweepSelect(db: Db, clock: Clock, op: string, sql: string, limit: number): Promise<SweepJob[]> {
  const now = nowOf(clock);
  const lim = Math.min(posInt("limit", limit), SWEEP_LIMIT);
  const rows = await guard(op, async () => {
    const r = await db.prepare(sql).bind(now, lim).all<Record<string, unknown>>();
    if (r.success !== true) throw new Error("statement reported failure");
    return r.results;
  });
  return rows.map((r) => {
    const sid = r["snapshot_id"];
    return {
      jobId: rStr(op, r, "job_id"),
      searchId: rStr(op, r, "search_id"),
      stage: rEnum(op, r, "stage", JOB_STAGES),
      status: rEnum(op, r, "status", JOB_STATUSES),
      snapshotId: typeof sid === "string" ? sid : null,
      wakeAt: rInt(op, r, "wake_at"),
      leaseUntil: rNullInt(op, r, "lease_until"),
      deadlineAt: rInt(op, r, "deadline_at"),
      attempts: rInt(op, r, "attempts"),
    };
  });
}

/** H15 select 1: jobs whose wake_at is due (queued/waiting/running), at most 20. */
export function selectDueJobs(db: Db, clock: Clock, limit: number = SWEEP_LIMIT): Promise<SweepJob[]> {
  return sweepSelect(db, clock, "H15-due", H15_DUE_SQL, limit);
}
/** Running jobs whose lease expired (wake_at = lease_until while running), at most 20. */
export function selectExpiredLeases(db: Db, clock: Clock, limit: number = SWEEP_LIMIT): Promise<SweepJob[]> {
  return sweepSelect(db, clock, "H15-lease", H15_EXPIRED_LEASE_SQL, limit);
}
/** Non-terminal jobs past deadline_at that are also due (every non-terminal row has a wake_at), at most 20. */
export function selectPastDeadline(db: Db, clock: Clock, limit: number = SWEEP_LIMIT): Promise<SweepJob[]> {
  return sweepSelect(db, clock, "H15-deadline", H15_PAST_DEADLINE_SQL, limit);
}

export interface ResendTicket {
  readonly jobId: string;
  readonly searchId: string;
  readonly resendCount: number;
}

/**
 * Atomic re-send arm (`observed` = the SweepJob.attempts the sweep selected: a consumer that claimed the job meanwhile
 * bumped `attempts`, so a stale sweep changes 0 rows and sends nothing): pushes wake_at forward and counts the re-send in ONE statement. Send the queue message ONLY when a
 * ticket is returned: two overlapping sweeps (or a sweep and a live consumer) cannot both receive one.
 */
export async function armResend(db: Db, clock: Clock, jobId: string, observed: JobFence): Promise<ResendTicket | null> {
  const now = nowOf(clock);
  const seen = nonNegInt("observed.attempts", observed?.attempts);
  const rows = await guard("H15-resend", async () => {
    const r = await db
      .prepare(
        `UPDATE jobs SET wake_at = ?2 + ${RESEND_PUSH_MS}, resend_count = resend_count + 1, updated_at = ?2
         WHERE job_id = ?1 AND status IN ('queued','waiting','running') AND wake_at <= ?2 AND resend_count < ${MAX_RESENDS}
           AND attempts = ?3
         RETURNING job_id, search_id, resend_count`,
      )
      .bind(id("jobId", jobId), now, seen)
      .all<Record<string, unknown>>();
    if (r.success !== true) throw new Error("statement reported failure");
    return r.results;
  });
  if (rows.length === 0) return null;
  const r = rows[0] as Record<string, unknown>;
  return { jobId: rStr("H15-resend", r, "job_id"), searchId: rStr("H15-resend", r, "search_id"), resendCount: rInt("H15-resend", r, "resend_count") };
}

/** H15: fails a job whose re-send budget is spent (standalone). True when this call failed it. */
export async function failResendExhausted(db: Db, clock: Clock, jobId: string, observed: JobFence): Promise<boolean> {
  const now = nowOf(clock);
  const seen = nonNegInt("observed.attempts", observed?.attempts);
  return guard("H15-fail", async () => {
    const r = await db
      .prepare(
        `UPDATE jobs SET status = 'failed', last_error_code = 'internal_error', last_error_message = 'too many re-sends',
                         last_error_at = ?2, wake_at = NULL, lease_until = NULL, finished_at = ?2, updated_at = ?2
         WHERE job_id = ?1 AND status IN ('queued','waiting','running') AND resend_count >= ${MAX_RESENDS}
           AND wake_at <= ?2 AND attempts = ?3`,
      )
      .bind(id("jobId", jobId), now, seen)
      .run();
    return r.meta.changes === 1;
  });
}

// ---------------------------------------------------------------- H7: trigger preparation

declare const reservedBrand: unique symbol;

/**
 * Proof that a ledger reservation succeeded AND the `requested` snapshot row was written by this very call under a
 * verified job lease. The provider call function must take this type; only `prepareTrigger` constructs it.
 * `isReservedTrigger` is the runtime check. SINGLE USE: the M4/M5 call wrapper MUST call `consumeReservedTrigger` right
 * before it performs the provider request (a second call is refused), so one reservation can never pay for two calls.
 */
export interface ReservedTrigger {
  readonly [reservedBrand]: true;
  readonly provider: SearchProviderId;
  readonly snapshotId: string;
  readonly searchId: string;
  readonly jobId: string;
  readonly periodKey: string;
  readonly units: number;
  readonly pages: number;
  readonly requestedAt: EpochMs;
}

const issued = new WeakSet<object>();
const consumed = new WeakSet<object>();
export function isReservedTrigger(v: unknown): v is ReservedTrigger {
  return typeof v === "object" && v !== null && issued.has(v);
}

/**
 * Marks the trigger as used by the provider call. Throws `invalid_input` when forged or already consumed.
 * M4 HARD GATE: the provider-call wrapper MUST call this BEFORE issuing the provider request, and must not issue the
 * request when it throws. No provider call exists anywhere in M3 (this module never calls a provider).
 */
export function consumeReservedTrigger(trigger: ReservedTrigger): ReservedTrigger {
  if (!isReservedTrigger(trigger)) bad("not a ReservedTrigger");
  if (consumed.has(trigger)) bad("ReservedTrigger already consumed");
  consumed.add(trigger);
  return trigger;
}

export interface TriggerClaim {
  readonly jobId: string;
  /** `ClaimedJob.attempts` of the H6 claim this consumer holds (fencing token). */
  readonly attempts: number;
  /** `ClaimedJob.leaseUntil` of that claim. */
  readonly leaseUntil: number;
}

export interface PrepareTriggerRequest {
  readonly provider: SearchProviderId;
  /** Fencing fields of the H6 claim: the snapshot row is only written while this exact claim still owns the job. */
  readonly claim: TriggerClaim;
  readonly searchId: string;
  /** Reuse `jobs.snapshot_id` when present, otherwise a freshly generated id. */
  readonly snapshotId: string;
  readonly pages: number;
  /** Must be >= pages x recordsPerPageEstimate (never under-reserve). */
  readonly units: number;
  readonly queryClass: QueryClass;
  /** The SCRAPING_ENABLED configuration switch. */
  readonly configEnabled: boolean;
  /** Optional: demand signal reset (H7 step 3b) for this recent_queries key. */
  readonly queryKey?: string;
}

export type PrepareTriggerResult =
  | { readonly ok: true; readonly trigger: ReservedTrigger; readonly replayedReservation: boolean }
  | {
      readonly ok: false;
      /**
       * A ledger capacity reason (job fails `search_capacity_reached`), or: `already_prepared` (a snapshot row exists:
       * never call the provider), `lease_lost` (this claim no longer owns a running job: ack and stop),
       * `search_not_active` (the persisted search is no longer queued/fetching: nothing written before reserve),
       * `request_mismatch` (searchId/pages disagree with the persisted job/search rows: nothing written),
       * `reservation_mismatch` (the ledger entry for this snapshot id belongs to another search or holds fewer units),
       * `trigger_retries_exhausted` (T6c limit), `job_not_triggerable` (wrong stage, or another snapshot of this job is live
       * or was accepted), `reservation_lost` (the ledger entry is no longer `reserved`, e.g. released by the orphan sweep).
       */
      readonly reason: CapacityReason | "already_prepared" | FenceRefusal | "request_mismatch" | "search_not_active" | "reservation_mismatch" | "reservation_lost";
      readonly resetsAt?: EpochMs;
      readonly error?: DbError;
      /** Set with `already_prepared`: the existing snapshot row. status `requested` without a ref means outcome unknown. */
      readonly existing?: { readonly status: string; readonly providerRef: string | null };
    };

/**
 * Fence shared by the pre-check and the batch statements (?1 snapshot, ?2 job, ?3 attempts, ?4 now): the claim still owns
 * a running trigger-stage job, retries are not exhausted, and the previous snapshot (if any) is this one or was proven
 * not accepted (failed/canceled WITH NO provider ref: a ref means the provider accepted, no second paid scrape).
 */
const FENCE_SQL = `status = 'running' AND stage = 'trigger' AND attempts = ?3 AND lease_until >= ?4 AND trigger_attempts < ${MAX_TRIGGER_ATTEMPTS}
  AND (snapshot_id IS NULL OR snapshot_id = ?1
       OR EXISTS (SELECT 1 FROM fetch_snapshots p WHERE p.snapshot_id = jobs.snapshot_id AND p.status IN ('failed','canceled') AND p.provider_ref IS NULL))`;

type FenceRefusal = "lease_lost" | "trigger_retries_exhausted" | "job_not_triggerable";

/**
 * Reads only: does the job's persisted search agree with the request (search id, pages) AND is it still active
 * (`queued`/`fetching`; a failed/complete search must never get a new paid scrape)?
 */
async function persistedCheck(db: Db, jobId: string, searchId: string, pages: number): Promise<"ok" | "mismatch" | "inactive"> {
  const r = await guard("H7-persisted", () =>
    db
      .prepare("SELECT s.status AS status FROM jobs j JOIN searches s ON s.search_id = j.search_id WHERE j.job_id = ?1 AND s.search_id = ?2 AND s.pages_requested = ?3")
      .bind(jobId, searchId, pages)
      .first<{ status: string }>(),
  );
  if (r === null) return "mismatch";
  return r.status === "queued" || r.status === "fetching" ? "ok" : "inactive";
}

interface EntryRow {
  state: string;
  search_id: string | null;
  units_estimated: number;
}
async function readEntry(db: Db, provider: SearchProviderId, periodKey: string, snapshotId: string): Promise<EntryRow | null> {
  return guard("H7-entry", () =>
    db
      .prepare("SELECT state, search_id, units_estimated FROM budget_ledger WHERE provider = ?1 AND period_key = ?2 AND entry_id = ?3")
      .bind(provider, periodKey, snapshotId)
      .first<EntryRow>(),
  );
}
function entryRefusal(e: EntryRow | null, searchId: string, units: number): "reservation_lost" | "reservation_mismatch" | null {
  if (e === null || e.state !== "reserved") return "reservation_lost";
  if (e.search_id !== searchId || !Number.isSafeInteger(e.units_estimated) || e.units_estimated < units) return "reservation_mismatch";
  return null;
}

/** Reads only: why the fence refused. */
async function classifyFence(db: Db, jobId: string, attempts: number, now: number): Promise<FenceRefusal> {
  const j = await guard("H7-classify", () =>
    db.prepare("SELECT status, attempts, lease_until, trigger_attempts FROM jobs WHERE job_id = ?1").bind(jobId).first<{ status: string; attempts: number; lease_until: number | null; trigger_attempts: number }>(),
  );
  if (j === null || j.status !== "running" || j.attempts !== attempts || j.lease_until === null || j.lease_until < now) return "lease_lost";
  if (j.trigger_attempts >= MAX_TRIGGER_ATTEMPTS) return "trigger_retries_exhausted";
  return "job_not_triggerable";
}

/**
 * H7 steps 1-4. Order (rule B1, each a separate round trip): existing-row + lease pre-check (reads) -> switch pre-check
 * (reads) -> ledger.reserve STANDALONE -> demand reset (best effort) -> ONE batch whose FIRST statement is an INSERT
 * guarded by (job lease fence AND ledger entry still `reserved`). The outcome is decided from that insert's
 * meta.changes === 1. Any refusal writes nothing beyond what the ledger itself wrote. A D1 error anywhere throws and
 * never admits; after a successful reserve the entry stays `reserved` and the ledger's orphan sweep (L11/L5) releases it
 * after 10 minutes if no snapshot row appeared (outcome row 2).
 */
export async function prepareTrigger(ctx: LedgerCtx, req: PrepareTriggerRequest): Promise<PrepareTriggerResult> {
  const now = nowOf(ctx.clock);
  if (!(SEARCH_PROVIDER_IDS as readonly string[]).includes(req.provider)) bad("unknown provider");
  const jobId = id("jobId", req.claim?.jobId);
  const attempts = posInt("claim.attempts", req.claim.attempts);
  nonNegInt("claim.leaseUntil", req.claim.leaseUntil);
  const searchId = id("searchId", req.searchId);
  const snapshotId = id("snapshotId", req.snapshotId);
  if (!Number.isSafeInteger(req.pages) || req.pages < 1 || req.pages > 5) bad("pages must be 1..5");
  const units = posInt("units", req.units);
  const perPage = (ctx.config ?? DEFAULT_BUDGET_CONFIG).recordsPerPageEstimate;
  if (units < req.pages * perPage) bad("units is below pages x recordsPerPageEstimate");
  if (typeof req.configEnabled !== "boolean") bad("configEnabled must be boolean");

  // (0) replay and ownership, before anything is reserved (D6): an existing row is never a capacity refusal.
  const existing = await guard("H7-existing", () =>
    ctx.db.prepare("SELECT status, provider_ref FROM fetch_snapshots WHERE snapshot_id = ?1").bind(snapshotId).first<{ status: string; provider_ref: string | null }>(),
  );
  if (existing !== null) return { ok: false, reason: "already_prepared", existing: { status: existing.status, providerRef: existing.provider_ref } };
  const owner = await guard("H7-fence", () =>
    ctx.db.prepare(`SELECT 1 AS ok FROM jobs WHERE job_id = ?2 AND ${FENCE_SQL}`).bind(snapshotId, jobId, attempts, now).first(),
  );
  if (owner === null) return { ok: false, reason: await classifyFence(ctx.db, jobId, attempts, now) };

  // (0b) the request must agree with the PERSISTED job/search rows (pages drive the reservation floor; never trust the caller).
  const persisted = await persistedCheck(ctx.db, jobId, searchId, req.pages);
  if (persisted === "mismatch") return { ok: false, reason: "request_mismatch" };
  if (persisted === "inactive") return { ok: false, reason: "search_not_active" };

  // (a) switch pre-check: reads only, nothing is written when it refuses.
  const resetsAt = periodBounds(now).endsAt as EpochMs;
  const disabled = { ok: false, reason: "scraping_disabled", resetsAt } as const;
  if (!req.configEnabled) return disabled;
  const flags = await readFlags(ctx.db);
  if (flags.scrapingEnabled !== true || flags.externalTrip !== false) return disabled;
  const sum = await summary(ctx, req.provider, periodKey(now));
  if (sum !== null && sum.period.tripped) return disabled;

  // (b) the reservation, standalone: its result gates everything below.
  const res = await reserve(ctx, {
    provider: req.provider,
    snapshotId,
    searchId,
    units,
    queryClass: req.queryClass,
    configEnabled: req.configEnabled,
  });
  if (!res.ok) {
    return res.error === undefined ? { ok: false, reason: res.reason, resetsAt: res.resetsAt } : { ok: false, reason: res.reason, resetsAt: res.resetsAt, error: res.error };
  }

  // The (possibly replayed) entry must be this search's and hold at least the requested units: never claim more than reserved.
  const held = await readEntry(ctx.db, req.provider, res.periodKey, snapshotId);
  const refusal = entryRefusal(held, searchId, units);
  if (refusal !== null || held === null) return { ok: false, reason: refusal ?? "reservation_lost" };

  // (b2) demand reset: standalone, after the reservation; a failure never blocks the trigger.
  if (req.queryKey !== undefined) {
    try {
      await ctx.db.prepare("UPDATE recent_queries SET requests_since_scrape = 0 WHERE query_key = ?1").bind(req.queryKey).run();
    } catch {
      /* best effort: only delays the refresh signal reset */
    }
  }

  // (c) one batch. The clock is re-read so the lease check reflects the time of the write, not of the pre-check.
  const batchNow = nowOf(ctx.clock);
  // Both statements carry the lease fence; the insert also requires the entry to be still `reserved`.
  const results = await guard("H7-batch", () =>
    ctx.db.batch([
      ctx.db
        .prepare(
          `INSERT INTO fetch_snapshots (snapshot_id, search_id, job_id, provider, status, pages_requested, requested_at)
           SELECT ?1, ?5, ?2, ?6, 'requested', ?7, ?4
           WHERE EXISTS (SELECT 1 FROM jobs j JOIN searches s ON s.search_id = j.search_id
                         WHERE j.job_id = ?2 AND s.search_id = ?5 AND s.pages_requested = ?7
                           AND s.status IN ('queued','fetching'))
             AND EXISTS (SELECT 1 FROM jobs WHERE job_id = ?2 AND ${FENCE_SQL})
             AND EXISTS (SELECT 1 FROM budget_ledger WHERE provider = ?6 AND period_key = ?8 AND entry_id = ?1 AND state = 'reserved' AND search_id = ?5 AND units_estimated >= ?9)
           ON CONFLICT(snapshot_id) DO NOTHING`,
        )
        .bind(snapshotId, jobId, attempts, batchNow, searchId, req.provider, req.pages, res.periodKey, units),
      ctx.db
        .prepare(
          `UPDATE jobs SET snapshot_id = ?1, trigger_attempts = trigger_attempts + 1, updated_at = ?4
           WHERE job_id = ?2 AND ${FENCE_SQL} AND snapshot_id IS NOT ?1
             AND EXISTS (SELECT 1 FROM fetch_snapshots WHERE snapshot_id = ?1 AND job_id = ?2 AND status = 'requested')`,
        )
        .bind(snapshotId, jobId, attempts, batchNow),
    ]),
  );
  if (results[0]?.meta.changes !== 1) {
    // Refused: classify with reads (no writes). The provider must not be called in any of these cases.
    const row = await guard("H7-classify", () =>
      ctx.db.prepare("SELECT status, provider_ref FROM fetch_snapshots WHERE snapshot_id = ?1").bind(snapshotId).first<{ status: string; provider_ref: string | null }>(),
    );
    if (row !== null) return { ok: false, reason: "already_prepared", existing: { status: row.status, providerRef: row.provider_ref } };
    const why = await classifyFence(ctx.db, jobId, attempts, batchNow);
    const fenced = await guard("H7-classify", () =>
      ctx.db.prepare(`SELECT 1 AS ok FROM jobs WHERE job_id = ?2 AND ${FENCE_SQL}`).bind(snapshotId, jobId, attempts, batchNow).first(),
    );
    if (fenced === null) return { ok: false, reason: why };
    const again = await persistedCheck(ctx.db, jobId, searchId, req.pages);
    if (again === "mismatch") return { ok: false, reason: "request_mismatch" };
    if (again === "inactive") return { ok: false, reason: "search_not_active" };
    const why2 = entryRefusal(await readEntry(ctx.db, req.provider, res.periodKey, snapshotId), searchId, units);
    return { ok: false, reason: why2 ?? "reservation_lost" };
  }
  const trigger = Object.freeze({
    provider: req.provider,
    snapshotId,
    searchId,
    jobId,
    periodKey: res.periodKey,
    units: held.units_estimated,
    pages: req.pages,
    requestedAt: batchNow as EpochMs,
  }) as unknown as ReservedTrigger;
  issued.add(trigger);
  return { ok: true, trigger, replayedReservation: res.replayed };
}

// ---------------------------------------------------------------- H7 steps 6 and outcome rows 3 / 4

export interface RecordTriggeredOptions {
  /**
   * Delays before retries 1..n. Default [0, 200, 1000] = 1 initial attempt + 3 retries (4 attempts, <= 1.2 s of sleeping;
   * queue-lifecycle T6a "retried up to 3 times"). Tests inject [].
   */
  readonly retryDelaysMs?: readonly number[];
  readonly sleep?: (ms: number) => Promise<void>;
}

/** The one outcome a trigger may record. recordTriggered = "stored", recordTriggerFailed = "rejected" | "unknown". */
export type SettleKind = "stored" | "rejected" | "unknown";
/** Per-trigger settled outcome (in-process); the persisted rows enforce the same rule across restarts. */
const settled = new WeakMap<object, SettleKind>();

export type RecordTriggeredResult =
  | {
      readonly refStored: true;
      /** false with refStored true: the job was terminal / already past the trigger stage -> caller holds / late-ingests. */
      readonly jobAdvanced: boolean;
    }
  | {
      readonly refStored: false;
      /** Nothing was persisted. `ref_conflict`: a DIFFERENT ref is already stored (first ref wins). */
      readonly reason: "snapshot_not_requested" | "ref_conflict" | "d1_error" | "already_settled";
      readonly first?: SettleKind;
    };

/**
 * H7 step 6. The accepted ref is written FIRST, in its own statement guarded by `status = 'requested'`, so no other row
 * state can roll it back; only then is the job moved (guarded by non-terminal status AND stage 'trigger', so a terminal
 * job cannot violate its CHECK and a late replay cannot move a job back to poll). The result reports what is ACTUALLY
 * persisted: refStored is true only when this ref is the stored one. Mutually exclusive with recordTriggerFailed for one
 * trigger (a different earlier outcome returns `already_settled`, nothing written). Idempotent and retried in-process.
 * A ref arriving after a PERSISTED (cross-restart) `unknown` hold is still stored: an accepted ref is never dropped, the
 * entry simply stays held (over-count only).
 */
export async function recordTriggered(
  ctx: LedgerCtx,
  trigger: ReservedTrigger,
  providerRef: string,
  nextAttemptAt: number,
  opts: RecordTriggeredOptions = {},
): Promise<RecordTriggeredResult> {
  if (!isReservedTrigger(trigger)) bad("recordTriggered requires a ReservedTrigger");
  if (typeof providerRef !== "string" || providerRef.length === 0 || providerRef.length > 200 || /[\u0000-\u001f]/.test(providerRef)) bad("providerRef is not valid");
  const next = posInt("nextAttemptAt", nextAttemptAt);
  const now = nowOf(ctx.clock);
  const first = settled.get(trigger);
  if (first !== undefined && first !== "stored") return { refStored: false, reason: "already_settled", first };
  const delays = opts.retryDelaysMs ?? [0, 200, 1000];
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let refStored = false;
  for (let i = 0; i <= delays.length; i += 1) {
    if (i > 0) await sleep(delays[i - 1] ?? 0);
    try {
      if (!refStored) {
        const r = await ctx.db
          .prepare("UPDATE fetch_snapshots SET provider_ref = ?2, status = 'triggered', triggered_at = ?3 WHERE snapshot_id = ?1 AND status = 'requested' AND provider_ref IS NULL")
          .bind(trigger.snapshotId, providerRef, now)
          .run();
        if (r.meta.changes === 1) {
          refStored = true;
        } else {
          const row = await ctx.db.prepare("SELECT provider_ref FROM fetch_snapshots WHERE snapshot_id = ?1").bind(trigger.snapshotId).first<{ provider_ref: string | null }>();
          if (row !== null && row.provider_ref === providerRef) refStored = true; // idempotent replay of the same ref
          else {
            return { refStored: false, reason: row !== null && row.provider_ref !== null ? "ref_conflict" : "snapshot_not_requested" };
          }
        }
        settled.set(trigger, "stored");
      }
      const out = await ctx.db.batch([
        ctx.db
          .prepare(
            `UPDATE jobs SET stage = 'poll', status = 'waiting', next_attempt_at = ?2, wake_at = ?2 + 120000, lease_until = NULL, updated_at = ?3
             WHERE job_id = ?1 AND snapshot_id = ?4 AND stage = 'trigger' AND status IN ('running','waiting','queued')`,
          )
          .bind(trigger.jobId, next, now, trigger.snapshotId),
        ctx.db
          .prepare("UPDATE searches SET status = 'fetching', listing_stage = 'running', version = version + 1, updated_at = ?2 WHERE search_id = ?1 AND status = 'queued'")
          .bind(trigger.searchId, now),
      ]);
      return { refStored: true, jobAdvanced: out[0]?.meta.changes === 1 };
    } catch {
      /* retried; exhaustion is reported below */
    }
  }
  return refStored ? { refStored: true, jobAdvanced: false } : { refStored: false, reason: "d1_error" };
}

export type TriggerFailure =
  /** HTTP 429 or 4xx before acceptance (outcome row 4): proven not accepted -> release. */
  | { readonly kind: "rejected"; readonly reason: string }
  /** 5xx / timeout / crash / ref-storage failure (outcome row 3): unknown -> hold the full estimate. */
  | { readonly kind: "unknown"; readonly reason: string };

export interface TriggerFailureResult {
  /** false: a DIFFERENT outcome is already settled for this trigger (in-process or persisted); nothing was written. */
  readonly applied: boolean;
  readonly reason?: "already_settled";
  readonly first?: SettleKind;
  /** The ledger entry changed state (false on a replay or when it was no longer `reserved`). */
  readonly ledgerChanged: boolean;
  /** The snapshot row was moved to `failed` (rejected only). */
  readonly snapshotFailed: boolean;
}

const notApplied = (first: SettleKind): TriggerFailureResult => ({ applied: false, reason: "already_settled", first, ledgerChanged: false, snapshotFailed: false });

/**
 * One outcome per trigger. Rejected: snapshot `failed` first (guarded: requested, no ref), then release only when that is
 * proven and the entry was not explicitly held as unknown. Unknown: hold (L6), snapshot stays `requested`. The in-process
 * WeakMap AND the persisted rows enforce exclusivity: a stored ref (provider_ref set), a failed snapshot, or an
 * `uncertain_held` entry each mean a different outcome already happened -> `already_settled`, nothing written.
 * An identical replay is idempotent. Does not touch the job: the caller fails or reschedules it.
 */
export async function recordTriggerFailed(ctx: LedgerCtx, trigger: ReservedTrigger, failure: TriggerFailure): Promise<TriggerFailureResult> {
  if (!isReservedTrigger(trigger)) bad("recordTriggerFailed requires a ReservedTrigger");
  if (failure.kind !== "rejected" && failure.kind !== "unknown") bad("unknown failure kind");
  const prior = settled.get(trigger);
  if (prior !== undefined && prior !== failure.kind) return notApplied(prior);
  const key = { provider: trigger.provider, periodKey: trigger.periodKey, entryId: trigger.snapshotId };
  const snapRow = await guard("H7-failed-read", () =>
    ctx.db.prepare("SELECT status, provider_ref FROM fetch_snapshots WHERE snapshot_id = ?1").bind(trigger.snapshotId).first<{ status: string; provider_ref: string | null }>(),
  );
  const entryRow = await readEntry(ctx.db, trigger.provider, trigger.periodKey, trigger.snapshotId);

  if (failure.kind === "unknown") {
    if (snapRow !== null && snapRow.provider_ref !== null) return notApplied("stored");
    if (snapRow !== null && snapRow.status === "failed") return notApplied("rejected");
    const ledgerChanged = await holdUncertain(ctx, key, failure.reason);
    settled.set(trigger, "unknown");
    return { applied: true, ledgerChanged, snapshotFailed: false };
  }

  // rejected. `failed` + NULL ref is proven-not-accepted ONLY because this module (or an operator) moved the snapshot
  // from `requested` while no ref existed. NOTE: ingest.failListing no longer flips requested/triggered ref-less snapshots
  // (ingest change in progress), so a `failed` ref-less row is not produced by the search-failure path.
  if (snapRow !== null && snapRow.provider_ref !== null) return notApplied("stored"); // accepted: stays reserved and counted
  if (entryRow !== null && entryRow.state === "uncertain_held") return notApplied("unknown"); // explicitly held as unknown
  const snap = await guard("H7-failed", async () => {
    const r = await ctx.db
      .prepare("UPDATE fetch_snapshots SET status = 'failed' WHERE snapshot_id = ?1 AND status = 'requested' AND provider_ref IS NULL")
      .bind(trigger.snapshotId)
      .run();
    if (r.meta.changes === 1) return { changed: true, proven: true };
    const row = await ctx.db.prepare("SELECT status, provider_ref FROM fetch_snapshots WHERE snapshot_id = ?1").bind(trigger.snapshotId).first<{ status: string; provider_ref: string | null }>();
    return { changed: false, proven: row !== null && row.status === "failed" && row.provider_ref === null };
  });
  if (!snap.proven) return { applied: true, ledgerChanged: false, snapshotFailed: false };
  // Re-read before the release (early exit); the release itself is `releaseReserved` (state = 'reserved' ONLY), so an
  // `uncertain_held` that lands between this read and the statement is never released.
  const latest = await readEntry(ctx.db, trigger.provider, trigger.periodKey, trigger.snapshotId);
  if (latest !== null && latest.state === "uncertain_held") return { ...notApplied("unknown"), snapshotFailed: snap.changed };
  const ledgerChanged = (await releaseReserved(ctx, key, failure.reason)).changed;
  settled.set(trigger, "rejected");
  return { applied: true, ledgerChanged, snapshotFailed: snap.changed };
}
