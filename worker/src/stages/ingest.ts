// Poll + ingest + finalize + reconcile stage (queue-lifecycle 4.3 and 5, provider-budget 5.4 rows 5-16, section 7, 10).
// Library level: one invocation does at most one poll and a bounded number of download parts; it never sleeps. Order:
//   fenced binding (job lease + persisted ref) -> poll (triggered only) -> markReady -> recordPartsTotal BEFORE the first
//   part -> fetchPart/ingestPart parts (offset = persisted records_ingested; R6 proof only on the final part, only from
//   FetchPartResult.emptyPages) -> finalizeListing -> (snapshot persisted `ingested`) -> ledger.reconcile with the PERSISTED
//   delivered_units -> ledger.autoTrip.
// D1 statement budget (statements.ts): every statement of the delivery is counted (batch members included). A phase only
// starts when it fits under SOFT_STOP, leaving FAILURE_RESERVE for a failure path; otherwise the delivery ends with
// `ingest_continue` and the next one resumes from persisted state. Part-count rule: a non-final part never makes
// parts_done reach parts_total (parts_total is raised first). A resumed delivery that finds parts_done = parts_total still
// re-fetches at the persisted offset and finalizes only when the provider confirms nothing remains (rawCount 0, hasMore
// false); otherwise it keeps ingesting (a stale writer can lower parts_total, so the counters alone are never trusted).
// Lease: renewLease (fenced) before each download, after each download before any write, and before finalize.
// Failures after acceptance re-check the claim (renewLease) and then HOLD (L6, seenUnits = persisted delivered_units),
// failListing, failJob; never finalize, never release. Reconcile/autoTrip errors fail closed as `reconcile_pending`.
// F1 (user decision, option B; supersedes provider-budget section 10 "in-flight runs continue"): the WHOLE effective switch
// (gate.evaluateEffectiveSwitch: live gate + runtime flag scraping_enabled + external_trip + the entry's period not tripped)
// is evaluated at the TOP of every delivery that could reach the provider (after the fenced binding read, before any
// poll/fetchPart). Any component closed or unreadable => ZERO provider
// requests; the run keeps its provider_ref and its reservation (no release, no consume) and is HELD through failRun with
// the distinct reason PROVIDER_DISABLED_CODE; result kind `blocked_provider_disabled` (terminal, never retried). Recovery
// is only the fenced admin late-ingest path (queue/late-ingest.ts).
import type { SearchId, SnapshotId } from "@valuescope/contracts";
import { failListing, finalizeListing, ingestPart, readDeliveryEvidence, recordPartsTotal, type ListingFailureCode } from "../db/ingest";
import { failJob, renewLease } from "../db/jobs";
import type { LedgerAutoTripDecision } from "../db/ledger";
import { DEFAULT_BUDGET_CONFIG } from "../domain/budget";
import type { JobFailureCode } from "../internal/enums";
import { PROVIDER_DISABLED_CODE } from "../app/types";
import type { FetchPartResult } from "../internal/providers";
import type { AmazonProductRecord } from "../internal/records";
import { budgetOps, clampDelay, codeToken, runStore, safeLog, withDb, type BoundDeps, type StageDeps } from "./deps";
import { evaluateEffectiveSwitch, evaluateLiveGate, runtimeFlagsOpen, fetchPartGuarded, pollGuarded, type LiveGateClosedReason, type SwitchClosedReason } from "./gate";
import type { BindingRefusal, RunBinding } from "./run-store";
import {
  DEFAULT_PART_SIZE, FAILURE_RESERVE, FINALIZE_STATEMENTS, PARTS_TOTAL_STATEMENTS, RENEW_STATEMENTS, SETTLE_STATEMENTS, countingDb, partStatements, worstPartStatements,
  type StatementCounter,
} from "./statements";

export const POLL_WINDOW_MS = 20 * 60_000;
export const UNKNOWN_STATUS_LIMIT = 3;
export const POLL_ERROR_LIMIT = 5;
export const DOWNLOAD_ERROR_LIMIT = 3;
/** One re-download retry for an invalid payload (queue-lifecycle 5), then payload_invalid. */
export const PAYLOAD_RETRY_LIMIT = 1;
export const DEFAULT_MAX_PARTS_PER_INVOCATION = 3;
/** Hard ceiling regardless of configuration (Free plan: 50 subrequests per invocation). */
export const MAX_PARTS_HARD_CAP = 24;
export const CONTINUE_DELAY_MS = 1_000;

/**
 * F1 job failure code: the distinct `provider_disabled` (jobs.last_error_code CHECK via migration 0002 and
 * JOB_FAILURE_CODES). It is an operational hold, not a technical failure: the snapshot reference and the reservation
 * (uncertain_held) are KEPT, nothing is released or settled, and only the fenced admin late-ingest recovers it.
 */
export const PROVIDER_DISABLED_JOB_CODE: JobFailureCode = PROVIDER_DISABLED_CODE;
/** Listing failure code for an F1 hold (not a provider failure; ListingFailureCode has no capacity/disabled value). */
export const PROVIDER_DISABLED_LISTING_CODE: ListingFailureCode = "internal_error";
/**
 * Most statements a caller may already have spent (or reserved) in the same invocation for the ingest plan to still fit:
 * above this the stage runs NOTHING and returns `refused: statement_budget` (the caller retries in a fresh delivery).
 */
export const MAX_PRIOR_STATEMENTS = 10;

/** queue-lifecycle 4.3: delaySeconds(n) = min(60, round(10 x 1.5^(n-1))). Deterministic (jitter is the caller's concern). */
export function pollDelaySeconds(n: number): number {
  const k = Number.isSafeInteger(n) && n >= 1 ? n : 1;
  return Math.min(60, Math.round(10 * 1.5 ** (k - 1)));
}

export interface IngestStageInput {
  readonly claim: { readonly jobId: string; readonly attempts: number };
  /** Records per download part (every snapshot is partitioned). Invalid/absent => DEFAULT_PART_SIZE (statement-sized). */
  readonly partSize?: number;
  /** Invalid (NaN, <= 0) or absent => DEFAULT_MAX_PARTS_PER_INVOCATION; capped at MAX_PARTS_HARD_CAP. */
  readonly maxPartsPerInvocation?: number;
  readonly pollWindowMs?: number;
  /**
   * D1 statements the caller (queue consumer) already executed, or reserves for its own post-stage write, in the same
   * invocation; the stage plans against STATEMENT_HARD_LIMIT minus this. Absent => 0. Invalid (not a non-negative safe
   * integer) or above MAX_PRIOR_STATEMENTS => the stage executes no statement and returns `refused: statement_budget`.
   */
  readonly priorStatements?: number;
  readonly searchListFreshMs: number;
  readonly emptyPageFreshMs: number;
}

/** Bounded, secret-free under-estimate alert (provider-budget section 7). No ref, URL or payload. */
export interface DeliveredExceedsEstimateAlert {
  readonly entryId: string;
  readonly estimated: number;
  readonly delivered: number;
  readonly overBy: number;
}

export interface FailureEffects {
  readonly held: boolean;
  readonly seenUnits: number | null;
  readonly listingFailed: boolean;
  readonly jobFailed: boolean;
}

type Outcome =
  | { readonly kind: "refused"; readonly reason: BindingRefusal | "lease_lost" | "statement_budget"; readonly providerCalls: number }
  | { readonly kind: "poll_again"; readonly delaySeconds: number; readonly providerCalls: number }
  /** More work (download parts, finalize) remains; resumes from persisted state in the next delivery. */
  | { readonly kind: "ingest_continue"; readonly delaySeconds: number; readonly providerCalls: number }
  | { readonly kind: "failed"; readonly code: JobFailureCode; readonly effects: FailureEffects; readonly providerCalls: number }
  /**
   * F1: the live gate was closed for a run with a persisted provider_ref. Zero provider requests; the ref and the reservation
   * are kept (held via failRun, never released); listing and job failed. Terminal: the caller acks, never retries.
   */
  | {
      readonly kind: "blocked_provider_disabled";
      readonly reason: SwitchClosedReason;
      /** The live-gate component when reason = config_closed, else null. */
      readonly configReason: LiveGateClosedReason | null;
      readonly effects: FailureEffects;
      /** 0 when closed at the top of the delivery; earlier parts' calls when a between-parts re-check closed it (D8). */
      readonly providerCalls: number;
    }
  /** Finalized and reconciled. `tripped`: the period is (now) tripped; no further provider call is made by this stage. */
  | {
      readonly kind: "completed";
      readonly replay: boolean;
      readonly deliveredUnits: number;
      readonly reconciled: boolean;
      readonly tripped: boolean;
      readonly tripReasons: readonly string[];
      readonly alert: DeliveredExceedsEstimateAlert | null;
      readonly providerCalls: number;
    }
  /** Finalized but reconcile/autoTrip could not be proven: NOT a success. The entry stays reserved for L13/L12b. */
  | { readonly kind: "reconcile_pending"; readonly deliveredUnits: number | null; readonly providerCalls: number };

/** Every result reports the D1 statements this delivery executed (batch members included). */
export type IngestStageResult = Outcome & { readonly statements: number };

interface Run {
  readonly deps: BoundDeps;
  readonly counter: StatementCounter;
  readonly input: IngestStageInput;
  calls: number;
}

const nowOf = (deps: StageDeps): number => Number(deps.clock.now());
const refusedLease = (r: Run): Outcome => ({ kind: "refused", reason: "lease_lost", providerCalls: r.calls });

/** Persisted delivered units (never the provider's figure); null when unreadable. */
async function persistedDelivered(deps: StageDeps, snapshotId: string): Promise<number | null> {
  try {
    const ev = await readDeliveryEvidence(deps.db, snapshotId);
    return ev === null ? null : ev.deliveredUnits;
  } catch {
    return null;
  }
}

/**
 * Rows 5-11. FIRST re-proves the claim with a fenced lease renewal: a stale invocation (lease expired or a newer claim)
 * writes NOTHING and returns lease_lost. Then: hold (money), provider-reported snapshot status (with its ref), listing
 * failure (pages never fresh), fenced job failure. Each later step is attempted even when an earlier one failed; the
 * sweeper (L12) covers a hold that could not be written. Residual: a claim taken between the renewal and these writes is
 * impossible within the renewed 60 s lease unless the clock jumps.
 */
async function failRun(
  r: Run,
  b: RunBinding,
  code: JobFailureCode,
  listingCode: ListingFailureCode,
  reason: string,
  opts: { readonly markProvider?: "failed" | "canceled" } = {},
): Promise<Outcome> {
  const { deps } = r;
  try {
    if (!(await renewLease(deps.db, deps.clock, b.jobId, { attempts: b.attempts })).changed) return refusedLease(r);
  } catch {
    return refusedLease(r);
  }
  const delivered = await persistedDelivered(deps, b.snapshotId);
  const seenUnits = delivered !== null && delivered > 0 ? delivered : null;
  let held = false;
  try {
    const e = await runStore(deps).readReservation(b.provider, b.snapshotId);
    if (e !== null) {
      held = await budgetOps(deps).holdUncertain(deps.ledgerCtx, { provider: b.provider, periodKey: e.periodKey, entryId: b.snapshotId }, reason, seenUnits);
      if (!held && e.state === "uncertain_held") held = true; // replay
    }
  } catch {
    held = false;
  }
  if (opts.markProvider !== undefined) {
    try {
      await runStore(deps).markProviderTerminal(b, opts.markProvider);
    } catch {
      /* the snapshot stays triggered with its ref: still never released, the late check/admin resolves it */
    }
  }
  let listingFailed = false;
  try {
    const out = await failListing(deps.db, deps.clock, { searchId: b.searchId as SearchId, snapshotId: b.snapshotId as SnapshotId, failureCode: listingCode });
    listingFailed = out.outcome === "failed";
  } catch {
    listingFailed = false;
  }
  let jobFailed = false;
  try {
    jobFailed = (await failJob(deps.db, deps.clock, b.jobId, code, reason, { attempts: b.attempts })).changed;
  } catch {
    jobFailed = false;
  }
  safeLog(deps, "stage_failed", { snapshotId: b.snapshotId, code, reason, held, seenUnits, listingFailed, jobFailed });
  return { kind: "failed", code, effects: { held, seenUnits, listingFailed, jobFailed }, providerCalls: r.calls };
}

/**
 * Fenced lease renewal (jobs.renewLease through the counting wrapper): true only while THIS claim still owns a running,
 * unexpired lease; it also extends the lease by 60 s. Called before every download, after every (possibly slow) download
 * before anything is written, and before finalize, so a part fetched under a lost lease is never written.
 */
async function owned(r: Run, b: RunBinding): Promise<boolean> {
  try {
    return (await renewLease(r.deps.db, r.deps.clock, b.jobId, { attempts: b.attempts })).changed;
  } catch {
    return false;
  }
}

async function reschedule(r: Run, b: RunBinding, pollIncrement: boolean, increment: boolean, delayMs: number): Promise<number | null> {
  try {
    return await runStore(r.deps).reschedule(b, { pollIncrement, stageAttempts: increment ? "increment" : "reset", nextAttemptAt: nowOf(r.deps) + delayMs });
  } catch {
    return null;
  }
}

async function continueLater(r: Run, b: RunBinding): Promise<Outcome> {
  if ((await reschedule(r, b, false, false, CONTINUE_DELAY_MS)) === null) return refusedLease(r);
  return { kind: "ingest_continue", delaySeconds: Math.ceil(CONTINUE_DELAY_MS / 1000), providerCalls: r.calls };
}

/** A counted retry; fails the run once `limit` consecutive failures are reached. */
async function retryOrFail(
  r: Run, b: RunBinding, limit: number, delayMs: number,
  fail: { code: JobFailureCode; listing: ListingFailureCode; reason: string; poll: boolean },
): Promise<Outcome> {
  if (b.stageAttempts + 1 >= limit) return failRun(r, b, fail.code, fail.listing, fail.reason);
  if ((await reschedule(r, b, fail.poll, true, delayMs)) === null) return refusedLease(r);
  return { kind: fail.poll ? "poll_again" : "ingest_continue", delaySeconds: Math.ceil(delayMs / 1000), providerCalls: r.calls };
}

function validPart(p: FetchPartResult, offset: number): boolean {
  if (typeof p !== "object" || p === null) return false;
  if (!Number.isSafeInteger(p.rawCount) || p.rawCount < 0 || typeof p.hasMore !== "boolean" || !Array.isArray(p.records) || !Array.isArray(p.emptyPages)) return false;
  if (p.records.length > p.rawCount) return false;
  if (p.hasMore && p.rawCount === 0) return false; // no progress: a provider looping on an empty part
  for (const rec of p.records) {
    if (typeof rec !== "object" || rec === null || !Number.isSafeInteger(rec.ordinal) || rec.ordinal < offset || rec.ordinal >= offset + p.rawCount) return false;
  }
  return p.emptyPages.every((n) => Number.isSafeInteger(n));
}

/** Reconcile -> autoTrip. Only on a persisted `ingested` snapshot (hard gate 9). */
async function settle(r: Run, b: RunBinding, replay: boolean): Promise<Outcome> {
  const { deps } = r;
  let ev: Awaited<ReturnType<typeof readDeliveryEvidence>> = null;
  try {
    ev = await readDeliveryEvidence(deps.db, b.snapshotId);
  } catch {
    ev = null;
  }
  if (ev === null || ev.snapshotStatus !== "ingested") return { kind: "reconcile_pending", deliveredUnits: null, providerCalls: r.calls };
  const delivered = ev.deliveredUnits;
  const ops = budgetOps(deps);
  let alert: DeliveredExceedsEstimateAlert | null = null;
  let decision: LedgerAutoTripDecision;
  try {
    const e = await runStore(deps).readReservation(b.provider, b.snapshotId);
    if (e === null) return { kind: "reconcile_pending", deliveredUnits: delivered, providerCalls: r.calls };
    const key = { provider: b.provider, periodKey: e.periodKey, entryId: b.snapshotId };
    const rec = await ops.reconcile(deps.ledgerCtx, key, delivered);
    if (!(rec.changed || e.state === "reconciled")) return { kind: "reconcile_pending", deliveredUnits: delivered, providerCalls: r.calls };
    if (rec.changed && rec.consumed > rec.estimated) {
      alert = Object.freeze({ entryId: b.snapshotId, estimated: rec.estimated, delivered: rec.consumed, overBy: rec.consumed - rec.estimated });
      safeLog(deps, "delivered_exceeds_estimate", { ...alert });
    }
    decision = await ops.autoTrip(deps.ledgerCtx, b.provider, e.periodKey);
  } catch {
    return { kind: "reconcile_pending", deliveredUnits: delivered, providerCalls: r.calls };
  }
  if (decision.trip) safeLog(deps, "ledger_tripped", { provider: b.provider, reasons: decision.reasons.join(",").slice(0, 200) });
  return {
    kind: "completed", replay, deliveredUnits: delivered, reconciled: true, tripped: decision.trip, tripReasons: [...decision.reasons], alert, providerCalls: r.calls,
  };
}

/** Finalize (own budget check: finalize + settle must fit) then settle. Resumable: needs only persisted counters. */
async function finalizePhase(r: Run, b: RunBinding, expectedRecordsIngested: number): Promise<Outcome> {
  // worst path: renewal + finalize + (settle, or the failure path when finalize refuses)
  if (!r.counter.fitsTotal(RENEW_STATEMENTS + FINALIZE_STATEMENTS + Math.max(SETTLE_STATEMENTS, FAILURE_RESERVE))) return continueLater(r, b);
  if (!(await owned(r, b))) return refusedLease(r);
  try {
    const f = await finalizeListing(r.deps.db, r.deps.clock, {
      searchId: b.searchId as SearchId,
      snapshotId: b.snapshotId as SnapshotId,
      jobId: b.jobId,
      expectedRecordsIngested,
      searchListFreshMs: r.input.searchListFreshMs,
      emptyPageFreshMs: r.input.emptyPageFreshMs,
    });
    if (f.outcome !== "finalized") return failRun(r, b, "ingest_failed", "upstream_failed", `finalize_${f.outcome}`);
  } catch {
    return failRun(r, b, "ingest_failed", "upstream_failed", "finalize_error");
  }
  // No renewal before this settle: finalize just made the job terminal (renewLease would refuse). settle writes only
  // state-guarded, idempotent ledger statements on a persisted `ingested` snapshot, so a late duplicate is a no-op.
  return settle(r, b, false);
}

function validCount(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 1 ? v : fallback;
}

/** Largest m (entries from `offset`) whose ingest fits the budget; monotone, so a binary search. */
function fittingEntries(r: Run, part: FetchPartResult, offset: number, proof: boolean): number {
  const est = (m: number) => {
    const recs: AmazonProductRecord[] = part.records.filter((x) => x.ordinal < offset + m);
    return partStatements(recs, proof && m === part.rawCount) + PARTS_TOTAL_STATEMENTS;
  };
  if (r.counter.fits(est(part.rawCount))) return part.rawCount;
  let lo = 0;
  let hi = part.rawCount - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (r.counter.fits(est(mid))) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

async function download(r: Run, b: RunBinding): Promise<Outcome> {
  const { deps, input } = r;
  const partSize = validCount(input.partSize, DEFAULT_PART_SIZE);
  const maxParts = Math.min(MAX_PARTS_HARD_CAP, validCount(input.maxPartsPerInvocation, DEFAULT_MAX_PARTS_PER_INVOCATION));
  const ingestFail = (code: JobFailureCode, reason: string) => failRun(r, b, code, "upstream_failed", reason);
  const payloadRetry = () =>
    retryOrFail(r, b, PAYLOAD_RETRY_LIMIT + 1, CONTINUE_DELAY_MS, { code: "payload_invalid", listing: "upstream_failed", reason: "payload_invalid", poll: false });
  // local view of the persisted checkpoint (the branded binding itself is immutable)
  let recordsIngested = b.recordsIngested;
  let partsDone = b.partsDone;
  let partsTotal = b.partsTotal;

  const setPartsTotal = async (n: number): Promise<boolean> => {
    if (!(await recordPartsTotal(deps.db, b.snapshotId, n))) return false;
    partsTotal = n;
    return true;
  };

  // recordPartsTotal BEFORE the first part: a plan from the estimate, raised as needed, made exact before the final part.
  if (partsTotal === null) {
    const perPage = (deps.ledgerCtx.config ?? DEFAULT_BUDGET_CONFIG).recordsPerPageEstimate;
    try {
      if (!(await setPartsTotal(Math.max(1, partsDone + 1, Math.ceil((b.pagesRequested * perPage) / partSize))))) return ingestFail("ingest_failed", "parts_total_refused");
    } catch {
      return ingestFail("ingest_failed", "d1_error");
    }
  }

  for (let i = 0; i < maxParts; i++) {
    // smallest useful part (one record) must fit; the fetched part is trimmed to the remaining budget below. D8: every part
    // after the first re-checks the runtime flags (1 statement) so a mid-invocation flip of scraping_enabled/external_trip is
    // seen before the next download; when that re-check does not fit, the part is left to the next delivery (whose top-of-
    // stage switch check runs first). Config and period trips cannot change within one invocation before its own settle.
    // QA minor 2: the same re-check applies to the first part of a delivery that already made a provider request (the poll
    // that just moved the snapshot to ready), so the condition is "a request was already made", not "i > 0".
    const recheck = i > 0 || r.calls > 0;
    if (!r.counter.fits((recheck ? 1 : 0) + 2 * RENEW_STATEMENTS + worstPartStatements(1) + PARTS_TOTAL_STATEMENTS)) return continueLater(r, b);
    if (recheck) {
      const closedBy = await runtimeFlagsOpen(deps.db);
      if (closedBy !== null) return blockedHold(r, b, closedBy, null);
    }
    if (!(await owned(r, b))) return refusedLease(r);
    const offset = recordsIngested;
    // parts_done = parts_total claims "final part counted", but a stale writer can produce that state with a lower
    // parts_total (L2). It is never trusted alone: the provider must confirm, at the persisted offset, that nothing remains.
    const claimsComplete = partsTotal !== null && partsDone > 0 && partsDone === partsTotal;
    const call = await fetchPartGuarded(deps.provider, b, offset, partSize, deps.signal);
    if (call.kind === "refused") return refusedLease(r);
    // The transport itself denied the call (deny client: gate open but no live transport): nothing reached the provider.
    // It is the F1 hold, never a download failure (no failure count, no listing/provider failure label).
    if (transportDenied(call)) return blockedHold(r, b, "config_closed", "live_transport_disabled");
    r.calls++;
    // a slow download may have outlived the lease: nothing fetched under a lost lease is written (no hold either)
    if (!(await owned(r, b))) return refusedLease(r);
    if (call.kind === "thrown") return ingestFail("download_failed", "fetch_thrown");
    if (!call.result.ok) {
      const e = call.result.error;
      if (e.kind === "invalid_payload") return payloadRetry();
      if (e.kind === "permanent") return ingestFail("download_failed", `download_${codeToken(e.code)}`);
      return retryOrFail(r, b, DOWNLOAD_ERROR_LIMIT, clampDelay(e.retryAfterMs, CONTINUE_DELAY_MS), {
        code: "download_failed", listing: "upstream_failed", reason: `download_${codeToken(e.kind)}`, poll: false,
      });
    }
    const part = call.result.value;
    if (!validPart(part, offset)) return payloadRetry();
    // confirmed complete: the provider has nothing beyond the persisted offset -> finalize with the TRUE total, no write
    if (claimsComplete && part.rawCount === 0 && !part.hasMore) return finalizePhase(r, b, offset);
    const proof = !part.hasMore && part.emptyPages.length > 0;
    const m = fittingEntries(r, part, offset, proof);
    if (part.rawCount > 0 && m === 0) return continueLater(r, b); // not even one record fits: next delivery
    if (part.rawCount === 0 && !r.counter.fits(partStatements([], proof) + PARTS_TOTAL_STATEMENTS)) return continueLater(r, b);
    const final = !part.hasMore && m === part.rawCount;
    try {
      // parts_done may reach parts_total ONLY with the final part
      if (final && partsTotal !== partsDone + 1 && !(await setPartsTotal(partsDone + 1))) return ingestFail("ingest_failed", "parts_total_refused");
      if (!final && partsTotal !== null && partsDone + 1 >= partsTotal && !(await setPartsTotal(partsDone + 2))) return ingestFail("ingest_failed", "parts_total_refused");
      const res = await ingestPart(deps.db, {
        searchId: b.searchId as SearchId,
        snapshotId: b.snapshotId as SnapshotId,
        startOffset: offset,
        entryCount: m,
        records: m === part.rawCount ? part.records : part.records.filter((x) => x.ordinal < offset + m),
        ...(final ? { isFinalPart: true } : {}),
        // R6 proof: ONLY from the final part's FetchPartResult.emptyPages
        ...(final && proof ? { provenEmptyPages: [...part.emptyPages] } : {}),
      });
      if (res.outcome === "already_ingested") return settle(r, b, true);
      if (res.outcome !== "ingested" && res.outcome !== "replayed") return ingestFail("ingest_failed", `ingest_${res.outcome}`);
      recordsIngested = res.recordsIngested;
      if (res.checkpointAdvanced) partsDone += 1;
    } catch (err) {
      const invalid = typeof err === "object" && err !== null && (err as { code?: unknown }).code === "invalid_input";
      return invalid ? ingestFail("payload_invalid", "payload_invalid") : ingestFail("ingest_failed", "d1_error");
    }
    if (final) return finalizePhase(r, b, offset + m);
  }
  return continueLater(r, b);
}

/** True when the HTTP transport (deny client) answered `live_calls_disabled`: no provider request was made. */
function transportDenied(call: { readonly kind: string; readonly result?: unknown }): boolean {
  if (call.kind !== "result") return false;
  const res = call.result as { ok?: unknown; error?: { code?: unknown } } | undefined;
  return res?.ok === false && res.error?.code === "live_calls_disabled";
}

/** F1 hold: failRun with PROVIDER_DISABLED_CODE (ref and reservation kept, never released); terminal result. */
async function blockedHold(r: Run, b: RunBinding, reason: SwitchClosedReason, configReason: LiveGateClosedReason | null): Promise<Outcome> {
  const f = await failRun(r, b, PROVIDER_DISABLED_JOB_CODE, PROVIDER_DISABLED_LISTING_CODE, PROVIDER_DISABLED_CODE);
  if (f.kind !== "failed") return f; // lease lost: nothing written by this invocation
  safeLog(r.deps, "provider_disabled_hold", { snapshotId: b.snapshotId, reason, configReason, held: f.effects.held, jobFailed: f.effects.jobFailed });
  return { kind: "blocked_provider_disabled", reason, configReason, effects: f.effects, providerCalls: r.calls };
}

/** The period of the run's reservation entry (for the period-trip component); null when unknown/unreadable (=> closed).
 *  Skipped (no statement) when the config already closes the switch. */
async function entryPeriod(r: Run, b: RunBinding): Promise<string | null> {
  if (!evaluateLiveGate(r.deps.config).open) return null;
  try {
    return (await runStore(r.deps).readReservation(b.provider, b.snapshotId))?.periodKey ?? null;
  } catch {
    return null;
  }
}

async function stage(r: Run): Promise<Outcome> {
  const { deps, input } = r;
  const store = runStore(deps);
  let bound;
  try {
    bound = await store.readRunBinding(input.claim.jobId, { attempts: input.claim.attempts });
  } catch {
    return { kind: "refused", reason: "job_not_owned", providerCalls: 0 };
  }
  if (!bound.ok) return { kind: "refused", reason: bound.reason, providerCalls: 0 };
  let b = bound.binding;
  const now = nowOf(deps);

  if (b.snapshotStatus === "ingested") {
    if (!(await owned(r, b))) return refusedLease(r);
    return settle(r, b, true);
  }
  if (b.snapshotStatus !== "triggered" && b.snapshotStatus !== "ready") return { kind: "refused", reason: "no_provider_ref", providerCalls: 0 };

  // F1: the effective switch, BEFORE anything that can reach the provider (deadline handling makes no call either, but a
  // closed switch is reported as such). Statements: reservation read 1 (the entry's period) + flags 1 + period summary 1,
  // none when the config is closed. Closed => hold through failRun (fenced renewLease, L6 with the persisted delivered units,
  // failListing, fenced failJob); the snapshot keeps its ref, the reservation is never released or consumed here.
  // D8: this applies to EVERY run with a ref, including one that only has finalize/settle-free work left (a finalize-only
  // delivery is held too: the user decision stops the run, it does not distinguish the remaining phase).
  const sw = await evaluateEffectiveSwitch(deps.db, deps.clock, deps.config, b.provider, await entryPeriod(r, b));
  if (!sw.open) return blockedHold(r, b, sw.reason, sw.configReason);

  // deadlines (rows 6 and 11): never poll or download past them
  const pollWindow = input.pollWindowMs ?? POLL_WINDOW_MS;
  if (now >= b.deadlineAt || (b.snapshotStatus === "triggered" && b.triggeredAt !== null && now > b.triggeredAt + pollWindow)) {
    return b.snapshotStatus === "triggered"
      ? failRun(r, b, "snapshot_deadline_exceeded", "upstream_timeout", "snapshot_deadline_exceeded")
      : failRun(r, b, "ingest_failed", "upstream_timeout", "job_deadline_exceeded");
  }

  if (b.snapshotStatus === "triggered") {
    const call = await pollGuarded(deps.provider, b, deps.signal);
    if (call.kind === "refused") return refusedLease(r);
    if (transportDenied(call)) return blockedHold(r, b, "config_closed", "live_transport_disabled"); // same as the download path
    r.calls++;
    const pollFail = { code: "snapshot_failed" as const, listing: "upstream_failed" as const, poll: true };
    const pollDelay = pollDelaySeconds(b.pollCount + 1) * 1000;
    if (call.kind === "thrown") return retryOrFail(r, b, POLL_ERROR_LIMIT, pollDelay, { ...pollFail, reason: "progress_unreachable" });
    if (!call.result.ok) {
      return retryOrFail(r, b, POLL_ERROR_LIMIT, clampDelay(call.result.error.retryAfterMs, pollDelay), { ...pollFail, reason: "progress_unreachable" });
    }
    const status: unknown = call.result.value?.status;
    // An unrecognised provider status (adapter flag) or a value outside FetchStatus: the run exists but its state is unknown.
    // Counted as consecutive stage_attempts; the cap leads to failRun = HOLD + failListing + failJob (never a release).
    if (call.result.value?.statusRecognised === false) {
      return retryOrFail(r, b, UNKNOWN_STATUS_LIMIT, pollDelay, { ...pollFail, reason: "unknown_provider_status" });
    }
    if (status === "failed") return failRun(r, b, "snapshot_failed", "upstream_failed", "snapshot_failed", { markProvider: "failed" });
    if (status === "canceled") return failRun(r, b, "snapshot_canceled", "canceled", "snapshot_canceled", { markProvider: "canceled" });
    if (status === "running" || status === "pending") {
      if ((await reschedule(r, b, true, false, pollDelay)) === null) return refusedLease(r);
      return { kind: "poll_again", delaySeconds: pollDelay / 1000, providerCalls: r.calls };
    }
    if (status !== "ready") return retryOrFail(r, b, UNKNOWN_STATUS_LIMIT, pollDelay, { ...pollFail, reason: "unknown_provider_status" });
    let moved = false;
    try {
      moved = await store.markReady(b);
    } catch {
      moved = false;
    }
    if (!moved) return refusedLease(r);
    const again = await store.readRunBinding(b.jobId, { attempts: b.attempts }).catch(() => null);
    if (again === null || !again.ok || again.binding.snapshotStatus !== "ready") return refusedLease(r);
    b = again.binding;
  }
  return download(r, b);
}

/** The stage's counter, planning as if `prior` statements of the same invocation were already spent. */
function precharged(c: StatementCounter, prior: number): StatementCounter {
  if (prior === 0) return c;
  return { db: c.db, count: () => c.count() + prior, fits: (e) => c.fits(e + prior), fitsTotal: (w) => c.fitsTotal(w + prior) };
}

/** `statements` reports the statements THIS stage executed (the caller adds its own). */
export async function runIngestStage(outer: StageDeps, input: IngestStageInput): Promise<IngestStageResult> {
  const own = countingDb(outer.db);
  const p = input.priorStatements ?? 0;
  if (typeof p !== "number" || !Number.isSafeInteger(p) || p < 0 || p > MAX_PRIOR_STATEMENTS) {
    return { kind: "refused", reason: "statement_budget", providerCalls: 0, statements: 0 }; // never a silent cap
  }
  const prior = p;
  const r: Run = { deps: withDb(outer, own.db), counter: precharged(own, prior), input, calls: 0 };
  const out = await stage(r);
  return { ...out, statements: own.count() };
}
