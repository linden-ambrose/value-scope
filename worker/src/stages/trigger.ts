// Trigger stage (queue-lifecycle 4.2 T1-T6, provider-budget 5.4 rows 1-4). Library level: no queue plumbing; the job
// status is NOT changed here except through recordTriggered (T6a). The caller (M5) applies `next` (fail/retry/poll),
// arms the cooldown, and acks. Every path that may have reached the provider without a stored ref HOLDS (never releases).
import type { IdempotencyKey, Marketplace } from "@valuescope/contracts";
import { DEFAULT_BUDGET_CONFIG } from "../domain/budget";
import { recordTriggerFailed, recordTriggered, type ReservedTrigger, type TriggerFailure } from "../db/jobs";
import type { JobFailureCode, QueryClass } from "../internal/enums";
import { budgetOps, clampDelay, codeToken, runStore, safeLog, withDb, type BoundDeps, type StageDeps } from "./deps";
import { TRIGGER_WORST_STATEMENTS, countingDb } from "./statements";
import type { RunStore } from "./run-store";
import { createStartGuardedForTests, isConsumedByGuard, startGuarded, type LiveGateClosedReason, type PrepareFn } from "./gate";

/** queue-lifecycle T6a: first poll 10 s after the trigger. */
export const FIRST_POLL_DELAY_MS = 10_000;
/** T6c: retry the trigger in max(Retry-After, 30 s). */
export const MIN_RATE_LIMIT_RETRY_MS = 30_000;

export interface TriggerStageInput {
  /** Fencing fields of the H6 claim (ClaimedJob). */
  readonly claim: { readonly jobId: string; readonly attempts: number; readonly leaseUntil: number; readonly snapshotId: string | null };
  readonly searchId: string;
  /** Used when the job has no snapshot yet, or its previous snapshot was proven not accepted (T6c retry). */
  readonly newSnapshotId: string;
  readonly pages: number;
  readonly queryClass: QueryClass;
  readonly marketplace: Marketplace;
  readonly query: string;
  readonly queryKey?: string;
}

export type NextAction =
  | { readonly action: "fail"; readonly code: JobFailureCode }
  | { readonly action: "retry"; readonly delayMs: number }
  | { readonly action: "poll"; readonly delayMs: number }
  | { readonly action: "ack" };

export type TriggerStageResult =
  | { readonly kind: "gate_closed"; readonly reason: LiveGateClosedReason; readonly providerCalled: false; readonly next: NextAction }
  | { readonly kind: "refused"; readonly reason: string; readonly resetsAt: number | null; readonly providerCalled: false; readonly next: NextAction }
  | { readonly kind: "not_reserved"; readonly reason: string; readonly providerCalled: false; readonly next: NextAction }
  /** T1: a ref is already stored for this job's snapshot; never trigger again. */
  | { readonly kind: "already_triggered"; readonly providerCalled: false; readonly next: NextAction }
  | { readonly kind: "triggered"; readonly providerCalled: true; readonly jobAdvanced: boolean; readonly next: NextAction }
  | { readonly kind: "rate_limited"; readonly providerCalled: true; readonly retryAfterMs: number; readonly released: boolean; readonly next: NextAction }
  | { readonly kind: "rejected"; readonly providerCalled: true; readonly code: string; readonly released: boolean; readonly next: NextAction }
  /** Acceptance unknown (T2/T6e, sync results): the full estimate is held (`held` false = the hold write failed; L12 recovers). */
  | { readonly kind: "outcome_unknown"; readonly providerCalled: boolean; readonly cause: string; readonly held: boolean; readonly next: NextAction };

const FAIL_UNKNOWN: NextAction = { action: "fail", code: "trigger_outcome_unknown" };
const FAIL_CAPACITY: NextAction = { action: "fail", code: "search_capacity_reached" };

/** Reservation units: never below pages x recordsPerPageEstimate, and never below the provider policy estimate. */
function unitsFor(deps: StageDeps, input: TriggerStageInput, idempotencyKey: IdempotencyKey): number {
  const floor = input.pages * (deps.ledgerCtx.config ?? DEFAULT_BUDGET_CONFIG).recordsPerPageEstimate;
  try {
    const est = deps.provider.capabilities.budget.estimate({ marketplace: input.marketplace, query: input.query, pagesRequested: input.pages, idempotencyKey });
    return Number.isSafeInteger(est) && est > floor ? est : floor;
  } catch {
    return floor;
  }
}

async function failTrigger(deps: StageDeps, trigger: ReservedTrigger, failure: TriggerFailure): Promise<{ applied: boolean; ledgerChanged: boolean }> {
  try {
    const r = await recordTriggerFailed(deps.ledgerCtx, trigger, failure);
    return { applied: r.applied, ledgerChanged: r.ledgerChanged };
  } catch {
    return { applied: false, ledgerChanged: false };
  }
}

async function unknown(deps: StageDeps, trigger: ReservedTrigger, cause: string): Promise<TriggerStageResult> {
  const r = await failTrigger(deps, trigger, { kind: "unknown", reason: cause });
  safeLog(deps, "trigger_outcome_unknown", { snapshotId: trigger.snapshotId, cause, held: r.ledgerChanged });
  return { kind: "outcome_unknown", providerCalled: true, cause, held: r.ledgerChanged, next: FAIL_UNKNOWN };
}

/**
 * T2: a requested snapshot without a ref from an earlier attempt -> hold the full estimate, never trigger again.
 * UNFENCED by design: it runs without re-checking the job lease. The only write is L6 (`reserved` -> `uncertain_held`,
 * guarded by state), which can only OVER-count; it never releases, never touches the snapshot or the job.
 */
async function holdOrphanedRequest(deps: BoundDeps, snapshotId: string): Promise<TriggerStageResult> {
  let held = false;
  try {
    const e = await runStore(deps).readReservation(deps.provider.id, snapshotId);
    if (e !== null) {
      held = await budgetOps(deps).holdUncertain(deps.ledgerCtx, { provider: deps.provider.id, periodKey: e.periodKey, entryId: snapshotId }, "trigger_outcome_unknown");
      if (!held && e.state === "uncertain_held") held = true; // replay: already held
    }
  } catch {
    held = false;
  }
  return { kind: "outcome_unknown", providerCalled: false, cause: "requested_without_ref", held, next: FAIL_UNKNOWN };
}

/**
 * NOTE for M5: `newSnapshotId` MUST be derived deterministically from (jobId, trigger_attempts) by the caller. A random id per
 * delivery would turn every `prepare_failed` retry into a NEW reservation (unbounded orphan reservations until L11 sweeps).
 */
export function runTriggerStage(deps: StageDeps, input: TriggerStageInput): Promise<TriggerStageResult> {
  return triggerStage(startGuarded, deps, input);
}

/** @internal TEST-ONLY (re-exported solely by stages/testing.ts): the trigger stage over a substituted prepare step. */
export function createTriggerStageForTests(prepare: PrepareFn): (deps: StageDeps, input: TriggerStageInput) => Promise<TriggerStageResult> {
  return (deps, input) => triggerStage(createStartGuardedForTests(prepare), deps, input);
}

type StartFn = typeof startGuarded;

async function triggerStage(start: StartFn, outer: StageDeps, input: TriggerStageInput): Promise<TriggerStageResult> {
  const counter = countingDb(outer.db);
  const deps = withDb(outer, counter.db);
  const idempotencyKey = `search_fetch:${input.searchId}` as IdempotencyKey;
  const units = unitsFor(deps, input, idempotencyKey);

  // T1/T2 FIRST (decided before the gate; a closed gate never starts a new trigger): read the job's snapshot. A stored ref
  // returns `already_triggered` without a provider call; under F1 the ingest stage (which the consumer runs next for a job
  // with a stored ref) evaluates the gate before any poll/download and holds the run when it is closed.
  let snapshotId = input.newSnapshotId;
  if (input.claim.snapshotId !== null) {
    let s: Awaited<ReturnType<RunStore["readSnapshotState"]>>;
    try {
      s = await runStore(deps).readSnapshotState(input.claim.snapshotId);
    } catch {
      return { kind: "refused", reason: "prepare_failed", resetsAt: null, providerCalled: false, next: { action: "retry", delayMs: MIN_RATE_LIMIT_RETRY_MS } };
    }
    if (s !== null && s.jobId === input.claim.jobId) {
      if (s.providerRef !== null) return { kind: "already_triggered", providerCalled: false, next: { action: "poll", delayMs: 0 } };
      if (s.status === "requested") return holdOrphanedRequest(deps, input.claim.snapshotId);
      // failed/canceled WITHOUT a ref = proven not accepted (T6c): a new trigger under newSnapshotId, gated below
    } else if (s === null) {
      snapshotId = input.claim.snapshotId; // no row yet (crash before the snapshot batch): reuse the id, the reservation replays
    } else {
      return { kind: "refused", reason: "snapshot_job_mismatch", resetsAt: null, providerCalled: false, next: { action: "fail", code: "internal_error" } };
    }
  }

  // statement budget: the worst trigger path (prepare with the lazy shadow pass, 4 ref-storage attempts, unknown hold) must fit
  if (!counter.fitsTotal(TRIGGER_WORST_STATEMENTS - 1)) {
    return { kind: "refused", reason: "statement_budget", resetsAt: null, providerCalled: false, next: { action: "retry", delayMs: MIN_RATE_LIMIT_RETRY_MS } };
  }
  const g = await start(
    { ledgerCtx: deps.ledgerCtx, provider: deps.provider, config: deps.config, signal: deps.signal },
    {
      prepare: {
        provider: deps.provider.id,
        claim: { jobId: input.claim.jobId, attempts: input.claim.attempts, leaseUntil: input.claim.leaseUntil },
        searchId: input.searchId,
        snapshotId,
        pages: input.pages,
        units,
        queryClass: input.queryClass,
        ...(input.queryKey === undefined ? {} : { queryKey: input.queryKey }),
      },
      marketplace: input.marketplace,
      query: input.query,
      idempotencyKey,
    },
  );

  switch (g.kind) {
    case "gate_closed":
      return { kind: "gate_closed", reason: g.reason, providerCalled: false, next: FAIL_CAPACITY };
    case "prepare_failed":
      return { kind: "refused", reason: "prepare_failed", resetsAt: null, providerCalled: false, next: { action: "retry", delayMs: MIN_RATE_LIMIT_RETRY_MS } };
    case "not_reserved":
      return { kind: "not_reserved", reason: g.reason, providerCalled: false, next: { action: "ack" } };
    case "not_prepared": {
      const p = g.prep;
      if (p.reason === "already_prepared") {
        const ex = p.existing;
        if (ex !== undefined && ex.providerRef !== null) return { kind: "already_triggered", providerCalled: false, next: { action: "poll", delayMs: 0 } };
        if (ex !== undefined && ex.status === "requested") return holdOrphanedRequest(deps, snapshotId);
        return { kind: "refused", reason: p.reason, resetsAt: null, providerCalled: false, next: { action: "ack" } };
      }
      if (p.reason === "lease_lost" || p.reason === "job_not_triggerable") {
        return { kind: "refused", reason: p.reason, resetsAt: null, providerCalled: false, next: { action: "ack" } };
      }
      if (p.reason === "trigger_retries_exhausted") {
        return { kind: "refused", reason: p.reason, resetsAt: null, providerCalled: false, next: { action: "fail", code: "trigger_retries_exhausted" } };
      }
      if (p.reason === "search_not_active" || p.reason === "request_mismatch" || p.reason === "reservation_mismatch" || p.reason === "reservation_lost") {
        return { kind: "refused", reason: p.reason, resetsAt: null, providerCalled: false, next: { action: "fail", code: "internal_error" } };
      }
      return { kind: "refused", reason: p.reason, resetsAt: p.resetsAt ?? null, providerCalled: false, next: FAIL_CAPACITY };
    }
    case "called":
      break;
  }

  const trigger = g.trigger;
  // every ledger/snapshot settlement below requires a trigger whose single use was consumed by the guard before the call
  if (!isConsumedByGuard(trigger)) return { kind: "not_reserved", reason: "not_consumed", providerCalled: false, next: { action: "ack" } };
  const out = g.outcome;
  if (out.kind === "thrown") return unknown(deps, trigger, "start_thrown");
  const res = out.result;
  if (res.ok) {
    const v = res.value;
    if (v.kind === "async") {
      const ref: unknown = v.run?.ref;
      if (v.run?.provider !== deps.provider.id || typeof ref !== "string") return unknown(deps, trigger, "invalid_run_ref");
      let stored: Awaited<ReturnType<typeof recordTriggered>>;
      try {
        stored = await recordTriggered(deps.ledgerCtx, trigger, ref, Number(deps.clock.now()) + FIRST_POLL_DELAY_MS, deps.recordTriggeredOptions);
      } catch {
        // recordTriggered rejects malformed refs before writing; the provider may still have accepted the request
        return unknown(deps, trigger, "ref_storage_failed");
      }
      if (!stored.refStored) return unknown(deps, trigger, "ref_storage_failed");
      // internal recovery handle (queue-lifecycle T6a); never in API responses or alerts
      safeLog(deps, "trigger_ok", { snapshotId: trigger.snapshotId, providerRef: ref, jobAdvanced: stored.jobAdvanced });
      return { kind: "triggered", providerCalled: true, jobAdvanced: stored.jobAdvanced, next: { action: "poll", delayMs: FIRST_POLL_DELAY_MS } };
    }
    // T6b (sync provider): NOT supported in M4. Records were delivered (spent) but there is no ready snapshot to ingest them
    // into; conservative choice: discard them and HOLD the full estimate (over-count only), fail trigger_outcome_unknown.
    return unknown(deps, trigger, "sync_unsupported");
  }

  const e = res.error;
  if (e.kind === "rate_limited") {
    const r = await failTrigger(deps, trigger, { kind: "rejected", reason: "http_429" });
    const retryAfterMs = clampDelay(e.retryAfterMs, MIN_RATE_LIMIT_RETRY_MS);
    if (!r.applied) return unknown(deps, trigger, "rate_limited_unrecorded");
    return { kind: "rate_limited", providerCalled: true, retryAfterMs, released: r.ledgerChanged, next: { action: "retry", delayMs: retryAfterMs } };
  }
  if (e.kind === "permanent") {
    // The adapter guarantees `permanent` at start means PROVEN not accepted (rejected before/at the request).
    const code = codeToken(e.code);
    const r = await failTrigger(deps, trigger, { kind: "rejected", reason: `trigger_rejected:${code}` });
    if (!r.applied) return unknown(deps, trigger, "rejected_unrecorded");
    // A transport deny (`live_calls_disabled`) proves nothing reached the provider (the reservation is released above); it
    // is an operational capacity refusal (scraping disabled), never a provider rejection.
    const next: NextAction = e.code === "live_calls_disabled" ? FAIL_CAPACITY : { action: "fail", code: "trigger_rejected" };
    return { kind: "rejected", providerCalled: true, code, released: r.ledgerChanged, next };
  }
  // outcome_unknown / transient / invalid_payload / anything else: acceptance not disproven -> hold
  return unknown(deps, trigger, `start_${codeToken(e.kind)}`);
}
