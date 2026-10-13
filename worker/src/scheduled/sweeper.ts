// Scheduled sweeper helpers (M5 task W; queue-lifecycle.md section 13, provider-budget.md 5.3-5.4 and 11, database-design.md H15).
// Pure orchestration over injected Db / Clock / queue producers / id generators / AlertSink: no provider call, no config read,
// no global fetch. Nothing here ever starts a scrape (G10); the only "writes" are the repository's own fenced statements.
//
// Safety properties (each is tested):
//   - Re-send exactly once: a `search.advance` message is sent ONLY when `armResend` returned a ticket (one atomic UPDATE that
//     also pushes wake_at +120 s and counts the re-send), so two overlapping sweeps cannot both send.
//   - Producer failure: the ticket was already consumed (wake_at pushed, resend_count + 1). The job is NEVER marked "sent": it
//     simply becomes due again after the push (120 s) and is re-armed by a later sweep, costing one of its MAX_RESENDS (5).
//     The sweep stops sending for the rest of the run (the producer is presumed down) but keeps failing deadlines.
//   - Past-deadline jobs fail through the FENCED failJob (the observed `attempts`), never unfenced; their ledger entries are
//     then HELD by L12 / reconciled by L12b in the same run (never released; orphans are released only without a snapshot row).
//   - A D1 error is never read as "zero usage": a failed step is recorded + alerted, and a failed ledger step stops the
//     remaining ledger steps of that run.
//   - Hard statement budget: every executed statement is counted (stages/statements.ts countingDb); the sweep reserves the
//     worst case of the lower-priority steps and stops early with `{stoppedEarly: true, remaining}` instead of exceeding it.
import { CAPACITY_REASONS, type CapacityReason, type EpochMs, type IdempotencyKey, type JobId, type ProductId, type SearchId } from "@valuescope/contracts";
import type { Clock, Db } from "../db/core";
import { DbError } from "../db/core";
import { readOpsSnapshot, type OpsSnapshot } from "../db/ops";
import { pruneRetention, type PruneReport } from "../db/prune";
import {
  SWEEP_LIMIT,
  armResend,
  failJob,
  failResendExhausted,
  selectDueJobs,
  selectExpiredLeases,
  selectPastDeadline,
  type SweepJob,
} from "../db/jobs";
import { autoTrip, l2Summary, sweepBoundary, sweepOrphansAndTerminal, type HourlyResult, type LedgerCtx } from "../db/ledger";
import { failSearchForCapacity, failSearchForTerminalJob, type ListingFailureCode } from "../db/ingest";
import {
  MAX_NUTRITION_MESSAGE_PRODUCTS, finalizeNutrition, releaseStaleNutritionLeases, selectNutritionFanOutWithRound,
  type MaterialiseContext,
  expireNutritionDeadline,
} from "../db/nutrition";
import { markSearchCompleted } from "../db/search";
import { periodBounds, type BudgetPolicyConfig } from "../domain/budget";
import type { JobFailureCode, SearchProviderId } from "../internal/enums";
import type { NutritionLookupMessage, SearchAdvanceMessage } from "../internal/queue";
import type { Alert, AlertSink, QueueProducer } from "../app/types";
import { STATEMENT_HARD_LIMIT, countingDb } from "../stages/statements";

// ------------------------------------------------------------------ constants

/** Counted-statement hard budget per invocation (database-design.md 5.2: 50 per invocation, 5 of slack). */
export const SWEEP_STATEMENT_BUDGET = STATEMENT_HARD_LIMIT;
/** sweepOrphansAndTerminal worst case (ledger.ts): L11 1 + 5 L5 + L12 1 + L13 (1 + 3 x 2) + L12b (1 + 3 x 2). */
export const LEDGER_SWEEP_WORST_STATEMENTS = 21;
/** Previous-period probe (l2Summary) + current-period probe, used only to decide whether the previous period is swept. */
const PERIOD_PROBE_STATEMENTS = 2;
/** The nutrition step: release stale leases (1) + stuck select (1) + owning-search derivation (1). */
export const NUTRITION_SELECT_STATEMENTS = 3;
/** Past-deadline enriching searches handled per run. */
export const MAX_DEADLINE_SEARCHES = 3;
/** Per search: expire UPDATE 1 + materialise (<= 2 attempts x 5: read, input, 2-statement batch, status) + recent_queries mark 1. */
export const DEADLINE_SEARCH_WORST_STATEMENTS = 12;
/** Lost fan-out: an enriching search is re-fanned-out only this long after its listing finished. */
export const FANOUT_GRACE_MS = 10 * 60_000;
export const MAX_FANOUT_SEARCHES = 2;
/** Discovery select + one H10 selection per search. */
export const FANOUT_WORST_STATEMENTS = 1 + MAX_FANOUT_SEARCHES;
export const MAX_FANOUT_MESSAGES = 5;
/** Search repairs per run; each is one guarded UPDATE (+ one read when it changed nothing). */
export const MAX_SEARCH_REPAIRS = 3;
/** Repair step worst case: 1 discovery select + MAX_SEARCH_REPAIRS x 2. */
export const SEARCH_REPAIR_WORST_STATEMENTS = 1 + MAX_SEARCH_REPAIRS * 2;

/**
 * Failed jobs whose search is still queued/fetching (failSearchForTerminalJob leaves enriching/complete/partial untouched, so
 * they are not selected: no wasted statements). Driven from the partial index uq_searches_active (active rows only) and joined
 * to jobs through its UNIQUE idempotency_key ('search_fetch:<searchId>'). Capacity failures (the consumer's failJob succeeded
 * but failSearchForCapacity was skipped or threw) are selected too and repaired by failSearchForCapacity; typed refusals
 * (search already settled) are not selected.
 */
export const OPEN_SEARCH_FAILED_JOB_SQL = `SELECT j.job_id AS job_id, j.search_id AS search_id, j.last_error_code AS code,
  j.last_error_message AS message
FROM searches s JOIN jobs j ON j.idempotency_key = 'search_fetch:' || s.search_id
WHERE s.status IN ('queued','fetching') AND j.status = 'failed'
ORDER BY s.requested_at, s.search_id LIMIT ?1`;

/**
 * Capacity reason of a capacity-failed job from its last_error_message (the consumer writes `refused:<reason>` or
 * `gate_closed:<reason>`): same rule as the consumer's capacityReasonOf, over the same CAPACITY_REASONS set. Only a
 * `refused:` message naming a known reason keeps it; a closed gate or anything unrecognised fails closed to scraping_disabled.
 */
export function capacityReasonFromMessage(message: string | null): CapacityReason {
  if (message !== null && message.startsWith("refused:")) {
    const reason = message.slice("refused:".length);
    if ((CAPACITY_REASONS as readonly string[]).includes(reason)) return reason as CapacityReason;
  }
  return "scraping_disabled";
}

/** Job failure code -> the search's listing failure code (never invents a success; unknown maps to internal_error). */
export function listingFailureFor(code: string | null): ListingFailureCode {
  switch (code) {
    case "snapshot_deadline_exceeded":
      return "upstream_timeout";
    case "canceled_by_admin":
      return "canceled";
    case "provider_disabled":
      return "internal_error"; // operational hold (F1); the public mapper reads the job code/capacity notice (M6)
    case "trigger_rejected":
    case "trigger_retries_exhausted":
    case "trigger_outcome_unknown":
    case "snapshot_failed":
    case "snapshot_canceled":
    case "download_failed":
    case "payload_invalid":
    case "ingest_failed":
      return "upstream_failed";
    default:
      return "internal_error";
  }
}
/** Worst statements of one job action: armResend + failResendExhausted, or failJob + its why-unchanged read. */
export const JOB_ACTION_WORST_STATEMENTS = 2;
/** Nutrition ids selected per run (5 messages x 5 products): doc "<= 25 products/run". */
export const MAX_NUTRITION_SWEEP_PRODUCTS = 25;
export const MAX_NUTRITION_SWEEP_MESSAGES = MAX_NUTRITION_SWEEP_PRODUCTS / MAX_NUTRITION_MESSAGE_PRODUCTS;
/**
 * The previous period is swept for this long after the boundary (L12/L13/L12b for jobs that finish late, shadows and the
 * close-out), or longer while the current period's shadow pass is not done.
 */
export const PREVIOUS_PERIOD_SWEEP_MS = 48 * 3_600_000;
/** autoTrip: period summary + reconciled read + optional trip write. */
export const AUTO_TRIP_WORST_STATEMENTS = 6;
/** sweepBoundary worst case (ensure x2, shadow pass 3, close-out 5, L9c x2, L9d, L9e): measured bound with headroom. */
export const BOUNDARY_SWEEP_WORST_STATEMENTS = 20;

export const FAILURE_CODE_BEFORE_READY: JobFailureCode = "snapshot_deadline_exceeded";
export const FAILURE_CODE_AFTER_READY: JobFailureCode = "ingest_failed";

/** Stages at which the provider has already reported ready (queue-lifecycle.md section 13 deadline rows). */
const AFTER_READY_STAGES: readonly string[] = ["ingest", "finalize"];

/** Read-only, served by idx_nutrition_lookups_wake (partial index range scan; the predicate is repeated). */
export const NUTRITION_STUCK_SQL = `SELECT product_id, round FROM nutrition_lookups
WHERE wake_at IS NOT NULL AND wake_at <= ?1 AND status IN ('in_progress','retry_wait')
ORDER BY wake_at, product_id LIMIT ?2`;

/** enriching searches past nutrition_deadline_at (active-rows scan of uq_searches_active; the IN term lets SQLite use the partial index). */
export const ENRICHING_PAST_DEADLINE_SQL = `SELECT search_id FROM searches
WHERE status IN ('queued','fetching','enriching') AND status = 'enriching' AND nutrition_deadline_at IS NOT NULL AND nutrition_deadline_at < ?1
ORDER BY nutrition_deadline_at, search_id LIMIT ?2`;

/** enriching searches whose listing finished more than the grace ago and whose deadline has not passed (fan-out may be lost). */
export const LOST_FANOUT_SEARCHES_SQL = `SELECT search_id FROM searches
WHERE status IN ('queued','fetching','enriching') AND status = 'enriching' AND listing_done_at IS NOT NULL AND listing_done_at <= ?1
  AND (nutrition_deadline_at IS NULL OR nutrition_deadline_at >= ?2)
ORDER BY listing_done_at, search_id LIMIT ?3`;

/** Owning enriching search of products: driven from the partial active-search index, probing UNIQUE(search_id, product_id). */
export function ownerSql(n: number): string {
  const ph = Array.from({ length: n }, (_, i) => `?${i + 1}`).join(", ");
  return `SELECT sp.product_id AS product_id, s.search_id AS search_id
FROM searches s CROSS JOIN search_products sp ON sp.search_id = s.search_id
WHERE s.status IN ('queued','fetching','enriching') AND s.status = 'enriching' AND sp.product_id IN (${ph})`;
}

// ------------------------------------------------------------------ deps and results

export interface SweepIds {
  messageId(): string;
  traceId(): string;
}

export interface SweepDeps {
  readonly db: Db;
  readonly clock: Clock;
  readonly alerts: AlertSink;
  readonly provider: SearchProviderId;
  readonly searchProducer: QueueProducer<SearchAdvanceMessage>;
  readonly nutritionProducer: QueueProducer<NutritionLookupMessage>;
  readonly ids: SweepIds;
  /** Validated by the caller (never read from env here); defaults to the ledger's DEFAULT_BUDGET_CONFIG. */
  readonly ledgerConfig?: BudgetPolicyConfig;
  /** Ranking inputs for the deadline materialisation (same values the nutrition consumer uses). Absent => that step is skipped. */
  readonly materialise?: MaterialiseContext;
  /** Lowers (never raises) the counted-statement budget; used by tests. */
  readonly statementBudget?: number;
  /** Daily prune mode: true only when env.PRUNE_APPLY === "true" (exact); absent/false => dry run. */
  readonly pruneApply?: boolean;
}

export interface SweepStepError {
  readonly step: string;
  readonly code: string;
  readonly message: string;
}

export interface JobsSweepCounts {
  readonly selectedDue: number;
  readonly selectedExpiredLeases: number;
  readonly selectedPastDeadline: number;
  /** search.advance messages sent after a ticket. */
  readonly resent: number;
  /** A ticket was armed but the producer failed (job re-armable after the push). */
  readonly producerFailed: number;
  readonly deadlineFailed: number;
  readonly exhaustedFailed: number;
  /** The fence no longer matched (a live claim moved on) or the job was already terminal: nothing was done. */
  readonly staleSkipped: number;
}

export interface SearchRepairCounts {
  readonly found: number;
  readonly repaired: number;
  readonly skipped: number;
}

export interface DeadlineSweepCounts {
  readonly found: number;
  /** Materialised and (when still enriching) flipped to partial. */
  readonly expired: number;
  /** Became complete/partial in this run and recent_queries was stamped. */
  readonly completed: number;
  /** A concurrent writer won: nothing marked done, the next run retries. */
  readonly superseded: number;
}

export interface NutritionSweepCounts {
  readonly fanoutSearches: number;
  readonly fanoutMessages: number;
  readonly fanoutProducts: number;
  /** Expired in_progress leases moved to retry_wait (due now) before the re-send select. */
  readonly released: number;
  readonly candidates: number;
  readonly messages: number;
  readonly productsSent: number;
  readonly producerFailed: number;
}

export interface LedgerPeriodSweep {
  readonly periodKey: string;
  readonly orphansReleased: number;
  readonly held: number;
  readonly reconciled: number;
  readonly reconciledAfterFailedJob: number;
}

export interface FiveMinuteSweepResult {
  readonly now: number;
  readonly statements: number;
  readonly stoppedEarly: boolean;
  /** Work items known but not done because of the statement budget or a down producer. */
  readonly remaining: number;
  readonly jobs: JobsSweepCounts;
  readonly searches: SearchRepairCounts;
  readonly deadline: DeadlineSweepCounts;
  readonly nutrition: NutritionSweepCounts;
  readonly ledger: readonly LedgerPeriodSweep[];
  readonly errors: readonly SweepStepError[];
}

export interface HourlySweepResult {
  readonly now: number;
  readonly statements: number;
  readonly stoppedEarly: boolean;
  readonly remaining: number;
  readonly boundary: HourlyResult | null;
  readonly autoTrip: { readonly periodKey: string; readonly trip: boolean; readonly reasons: readonly string[] } | null;
  readonly errors: readonly SweepStepError[];
  /** Read-only M8 snapshot taken after the hourly work; null when skipped (budget) or failed. Never part of `errors`. */
  readonly opsSnapshot: OpsSnapshot | null;
  readonly opsSnapshotFailed: boolean;
}

export interface DailySweepResult {
  readonly mode: "dry_run" | "apply";
  readonly statements: number;
  readonly report: PruneReport | null;
  /** Error name only (never a message) when the prune threw. */
  readonly errorName: string | null;
}

/** Worst-case statements of readOpsSnapshot (documented <= 4). Hourly worst case = 20 + 6 + 4 = 30 <= 45. */
export const OPS_SNAPSHOT_WORST_STATEMENTS = 4;

// ------------------------------------------------------------------ helpers

function safeAlert(alerts: AlertSink, a: Alert): void {
  try {
    alerts.alert(a);
  } catch {
    // an alert sink must not break a sweep
  }
}

function describeError(step: string, e: unknown): SweepStepError {
  const code = e instanceof DbError ? e.code : "error";
  const raw = e instanceof Error ? e.message : "non-error thrown";
  // single line, bounded, no control characters; repository messages carry an operation name, never bound values
  const message = raw.replace(/[\u0000-\u001f]/g, " ").slice(0, 160);
  return { step, code, message };
}

function recordError(errors: SweepStepError[], alerts: AlertSink, step: string, e: unknown): void {
  const err = describeError(step, e);
  errors.push(err);
  safeAlert(alerts, { code: "sweep_step_failed", fields: { step: err.step, code: err.code } });
}

function clampBudget(requested: number | undefined): number {
  if (requested === undefined || !Number.isSafeInteger(requested) || requested < 1) return SWEEP_STATEMENT_BUDGET;
  return Math.min(requested, SWEEP_STATEMENT_BUDGET);
}

function ledgerCtx(deps: SweepDeps, db: Db): LedgerCtx {
  return deps.ledgerConfig === undefined ? { db, clock: deps.clock } : { db, clock: deps.clock, config: deps.ledgerConfig };
}

function currentPeriod(now: number): { periodKey: string; startsAt: number } {
  const b = periodBounds(now);
  return { periodKey: b.periodKey, startsAt: b.startsAt };
}

// ------------------------------------------------------------------ 5-minute sweep

interface JobAction {
  readonly kind: "deadline" | "resend";
  readonly job: SweepJob;
}

/**
 * Cron 5-minute sweep: jobs (H15), nutrition stuck lookups, ledger orphans/terminal reconciliation. Never throws.
 * Order and budget: the three H15 selects, then deadline failures, then re-sends; the nutrition select and the ledger sweep
 * (worst case reserved up front) always keep room; the previous period is swept only when the budget still fits.
 */
export async function runFiveMinuteSweep(deps: SweepDeps): Promise<FiveMinuteSweepResult> {
  const counter = countingDb(deps.db);
  const db = counter.db;
  const budget = clampBudget(deps.statementBudget);
  const used = (): number => counter.count();
  const errors: SweepStepError[] = [];
  const now = deps.clock.now();
  let stoppedEarly = false;
  let remaining = 0;

  const jobs = { selectedDue: 0, selectedExpiredLeases: 0, selectedPastDeadline: 0, resent: 0, producerFailed: 0, deadlineFailed: 0, exhaustedFailed: 0, staleSkipped: 0 };
  const searches = { found: 0, repaired: 0, skipped: 0 };
  const deadline = { found: 0, expired: 0, completed: 0, superseded: 0 };
  const nutrition = { fanoutSearches: 0, fanoutMessages: 0, fanoutProducts: 0, released: 0, candidates: 0, messages: 0, productsSent: 0, producerFailed: 0 };
  const ledger: LedgerPeriodSweep[] = [];

  // ---- (a) jobs: expired leases, due, past deadline
  try {
    const pastDeadline = await selectPastDeadline(db, deps.clock, SWEEP_LIMIT);
    const expired = await selectExpiredLeases(db, deps.clock, SWEEP_LIMIT);
    const due = await selectDueJobs(db, deps.clock, SWEEP_LIMIT);
    jobs.selectedPastDeadline = pastDeadline.length;
    jobs.selectedExpiredLeases = expired.length;
    jobs.selectedDue = due.length;

    const seen = new Set<string>();
    const actions: JobAction[] = [];
    const add = (j: SweepJob, kind: JobAction["kind"]): void => {
      if (seen.has(j.jobId)) return;
      seen.add(j.jobId);
      actions.push({ kind, job: j });
    };
    for (const j of pastDeadline) add(j, "deadline");
    for (const j of expired) add(j, "resend");
    for (const j of due) add(j, "resend");

    // Room kept for the lower-priority steps that must still run after the jobs.
    const reserveAfter = SEARCH_REPAIR_WORST_STATEMENTS + NUTRITION_SELECT_STATEMENTS + LEDGER_SWEEP_WORST_STATEMENTS;
    let producerDown = false;
    for (let i = 0; i < actions.length; i++) {
      const a = actions[i] as JobAction;
      if (used() + JOB_ACTION_WORST_STATEMENTS + reserveAfter > budget) {
        stoppedEarly = true;
        remaining += actions.length - i;
        break;
      }
      if (a.kind === "resend" && producerDown) {
        remaining += 1; // not armed: stays due, the next sweep retries it
        continue;
      }
      try {
        if (a.kind === "deadline") {
          const code = AFTER_READY_STAGES.includes(a.job.stage) ? FAILURE_CODE_AFTER_READY : FAILURE_CODE_BEFORE_READY;
          const r = await failJob(db, deps.clock, a.job.jobId, code, "job deadline exceeded (sweeper)", { attempts: a.job.attempts });
          if (r.changed) jobs.deadlineFailed += 1;
          else jobs.staleSkipped += 1;
          continue;
        }
        const ticket = await armResend(db, deps.clock, a.job.jobId, { attempts: a.job.attempts });
        if (ticket === null) {
          // no ticket: out of re-sends, no longer due, or a newer claim exists; the fenced fail is a no-op unless exhausted
          if (await failResendExhausted(db, deps.clock, a.job.jobId, { attempts: a.job.attempts })) jobs.exhaustedFailed += 1;
          else jobs.staleSkipped += 1;
          continue;
        }
        const msg: SearchAdvanceMessage = {
          v: 1,
          type: "search.advance",
          messageId: deps.ids.messageId(),
          idempotencyKey: `search.advance:${ticket.jobId}` as IdempotencyKey,
          enqueuedAt: deps.clock.now() as EpochMs,
          origin: "sweeper",
          traceId: deps.ids.traceId(),
          resend: ticket.resendCount,
          jobId: ticket.jobId as JobId,
          searchId: ticket.searchId as SearchId,
          stage: a.job.stage,
        };
        try {
          await deps.searchProducer.send(msg);
          jobs.resent += 1;
        } catch {
          jobs.producerFailed += 1;
          producerDown = true;
          safeAlert(deps.alerts, { code: "sweep_producer_failed", fields: { queue: "search", resend: ticket.resendCount } });
        }
      } catch (e) {
        recordError(errors, deps.alerts, "jobs", e); // D1 error: stop the job loop (storage is suspect), keep later steps
        stoppedEarly = true;
        remaining += actions.length - i;
        break;
      }
    }
  } catch (e) {
    recordError(errors, deps.alerts, "jobs.select", e);
  }

  // ---- (a2) search repair: a failed job whose search is still open => search failed (idempotent, guarded, one UPDATE each)
  if (used() + SEARCH_REPAIR_WORST_STATEMENTS + NUTRITION_SELECT_STATEMENTS + LEDGER_SWEEP_WORST_STATEMENTS > budget) {
    stoppedEarly = true;
    remaining += 1;
  } else {
    try {
      const r = await db.prepare(OPEN_SEARCH_FAILED_JOB_SQL).bind(MAX_SEARCH_REPAIRS).all<{ job_id: string; search_id: string; code: string | null; message: string | null }>();
      if (r.success !== true) throw new DbError("unavailable", "search repair select reported failure");
      searches.found = r.results.length;
      for (const row of r.results) {
        const res =
          row.code === "search_capacity_reached"
            ? await failSearchForCapacity(db, deps.clock, {
                searchId: row.search_id,
                jobId: row.job_id,
                reason: capacityReasonFromMessage(row.message),
                resetsAt: null, // not persisted by the repository (derived at read time)
              })
            : await failSearchForTerminalJob(db, deps.clock, {
                searchId: row.search_id,
                jobId: row.job_id,
                failureCode: listingFailureFor(row.code),
              });
        if (res.changed) searches.repaired += 1;
        else searches.skipped += 1;
      }
    } catch (e) {
      recordError(errors, deps.alerts, "searches.repair", e);
    }
  }

  // ---- (a3) nutrition deadline: enriching past nutrition_deadline_at => materialise, then partial (never "done" on superseded)
  if (deps.materialise !== undefined && used() + 1 + DEADLINE_SEARCH_WORST_STATEMENTS + LEDGER_SWEEP_WORST_STATEMENTS > budget) {
    stoppedEarly = true; // step skipped for lack of budget (not silently): a later run with room repeats the select
    remaining += 1;
  } else if (deps.materialise !== undefined) {
    try {
      const r = await db.prepare(ENRICHING_PAST_DEADLINE_SQL).bind(now, MAX_DEADLINE_SEARCHES).all<{ search_id: string }>();
      if (r.success !== true) throw new DbError("unavailable", "deadline select reported failure");
      deadline.found = r.results.length;
      const list = r.results.map((x) => x.search_id);
      for (let i = 0; i < list.length; i++) {
        if (used() + DEADLINE_SEARCH_WORST_STATEMENTS + LEDGER_SWEEP_WORST_STATEMENTS > budget) {
          stoppedEarly = true;
          remaining += list.length - i;
          break;
        }
        const sid = list[i] as string;
        // 1. materialise first: a crash or a superseded write leaves the search enriching, so the next run repeats it
        const m = await finalizeNutrition(db, deps.clock, sid, deps.materialise);
        if (m.superseded) {
          deadline.superseded += 1;
          continue;
        }
        if (!m.materialised) continue;
        // 2. then the H15 deadline flip (guarded; no-op when the materialisation already made it final)
        const flipped = (await expireNutritionDeadline(db, deps.clock, { searchId: sid })).changed;
        if (flipped) deadline.expired += 1;
        if (flipped || m.becameFinal) {
          const mark = await markSearchCompleted(db, deps.clock, { searchId: sid });
          if (mark.changed) deadline.completed += 1;
          if (flipped) safeAlert(deps.alerts, { code: "nutrition_deadline_partial", fields: { pending: m.pending } });
        }
      }
    } catch (e) {
      recordError(errors, deps.alerts, "nutrition.deadline", e);
    }
  }

  // ---- (b2) lost fan-out: enriching searches whose products have no lookup (or are due) after the grace => re-send
  let nutritionProducerDown = false;
  if (used() + FANOUT_WORST_STATEMENTS + NUTRITION_SELECT_STATEMENTS + LEDGER_SWEEP_WORST_STATEMENTS > budget) {
    stoppedEarly = true; // step skipped for lack of budget (not silently): a later run with room repeats the select
    remaining += 1;
  } else {
    try {
      const r = await db.prepare(LOST_FANOUT_SEARCHES_SQL).bind(now - FANOUT_GRACE_MS, now, MAX_FANOUT_SEARCHES).all<{ search_id: string }>();
      if (r.success !== true) throw new DbError("unavailable", "fan-out select reported failure");
      let sentMessages = 0;
      outerFan: for (const row of r.results) {
        const picks = await selectNutritionFanOutWithRound(db, row.search_id, MAX_NUTRITION_MESSAGE_PRODUCTS, deps.clock);
        if (picks.length === 0) continue;
        nutrition.fanoutSearches += 1;
        const byRound = new Map<number, string[]>();
        for (const p of picks) {
          const l = byRound.get(p.round) ?? [];
          l.push(p.productId);
          byRound.set(p.round, l);
        }
        let batchIndex = 0;
        for (const [round, ids] of byRound) {
          if (sentMessages >= MAX_FANOUT_MESSAGES) break outerFan;
          const msg: NutritionLookupMessage = {
            v: 1,
            type: "nutrition.lookup",
            messageId: deps.ids.messageId(),
            idempotencyKey: `nutrition.lookup:${row.search_id}:${batchIndex}:${round}` as IdempotencyKey,
            enqueuedAt: deps.clock.now() as EpochMs,
            origin: "sweeper",
            traceId: deps.ids.traceId(),
            resend: 0,
            searchId: row.search_id as SearchId,
            productIds: ids as ProductId[],
            round,
          };
          try {
            await deps.nutritionProducer.send(msg);
          } catch {
            nutrition.producerFailed += 1;
            nutritionProducerDown = true;
            remaining += 1;
            safeAlert(deps.alerts, { code: "sweep_producer_failed", fields: { queue: "nutrition", resend: 0 } });
            break outerFan;
          }
          batchIndex += 1;
          sentMessages += 1;
          nutrition.fanoutMessages += 1;
          nutrition.fanoutProducts += ids.length;
        }
      }
    } catch (e) {
      recordError(errors, deps.alerts, "nutrition.fanout", e);
    }
  }

  // ---- (c) nutrition: stuck in_progress leases and due retry_wait rows
  if (nutritionProducerDown) {
    // producer presumed down: read-only step, the next sweep retries the same rows
  } else if (used() + NUTRITION_SELECT_STATEMENTS + LEDGER_SWEEP_WORST_STATEMENTS > budget) {
    stoppedEarly = true;
    remaining += 1;
  } else {
    try {
      // expired in_progress leases become retry_wait (due now, no attempt increment); the select below then sees them
      nutrition.released = (await releaseStaleNutritionLeases(db, deps.clock, { limit: MAX_NUTRITION_SWEEP_PRODUCTS })).length;
      const rows = await db.prepare(NUTRITION_STUCK_SQL).bind(now, MAX_NUTRITION_SWEEP_PRODUCTS).all<{ product_id: string; round: number }>();
      if (rows.success !== true) throw new DbError("unavailable", "nutrition sweep select reported failure");
      const cands: { productId: string; round: number }[] = [];
      for (const r of rows.results) {
        if (typeof r.product_id !== "string" || !Number.isSafeInteger(r.round) || r.round < 1) {
          throw new DbError("corrupt_state", "nutrition_lookups row out of range");
        }
        if (!cands.some((c) => c.productId === r.product_id)) cands.push({ productId: r.product_id, round: r.round });
      }
      nutrition.candidates = rows.results.length;
      // owning search: only when EXACTLY one enriching search contains the product, else null (consumer skips progress)
      const owners = new Map<string, Set<string>>();
      if (cands.length > 0) {
        const o = await db.prepare(ownerSql(cands.length)).bind(...cands.map((c) => c.productId)).all<{ product_id: string; search_id: string }>();
        if (o.success !== true) throw new DbError("unavailable", "owner select reported failure");
        for (const x of o.results) {
          const set = owners.get(x.product_id) ?? new Set<string>();
          set.add(x.search_id);
          owners.set(x.product_id, set);
        }
      }
      const groups = new Map<string, { owner: string | null; round: number; ids: string[] }>();
      for (const c of cands) {
        const set = owners.get(c.productId);
        const owner = set !== undefined && set.size === 1 ? ([...set][0] as string) : null;
        const k = `${owner ?? "sweep"}|${c.round}`;
        const g = groups.get(k) ?? { owner, round: c.round, ids: [] };
        g.ids.push(c.productId);
        groups.set(k, g);
      }
      let batchIndex = 0;
      outer: for (const g of groups.values()) {
        for (let i = 0; i < g.ids.length; i += MAX_NUTRITION_MESSAGE_PRODUCTS) {
          if (batchIndex >= MAX_NUTRITION_SWEEP_MESSAGES) break outer;
          const productIds = g.ids.slice(i, i + MAX_NUTRITION_MESSAGE_PRODUCTS) as ProductId[];
          const msg: NutritionLookupMessage = {
            v: 1,
            type: "nutrition.lookup",
            messageId: deps.ids.messageId(),
            idempotencyKey: `nutrition.lookup:${g.owner ?? "sweep"}:${batchIndex}:${g.round}` as IdempotencyKey,
            enqueuedAt: deps.clock.now() as EpochMs,
            origin: "sweeper",
            traceId: deps.ids.traceId(),
            resend: 0,
            searchId: g.owner as SearchId | null,
            productIds,
            round: g.round,
          };
          try {
            await deps.nutritionProducer.send(msg);
          } catch {
            nutrition.producerFailed += 1;
            remaining += 1;
            safeAlert(deps.alerts, { code: "sweep_producer_failed", fields: { queue: "nutrition", resend: 0 } });
            break outer; // producer presumed down: read-only step, the next sweep retries the same rows
          }
          batchIndex += 1;
          nutrition.messages += 1;
          nutrition.productsSent += productIds.length;
        }
      }
    } catch (e) {
      recordError(errors, deps.alerts, "nutrition", e);
    }
  }

  // ---- (b) ledger: orphans (no snapshot row, > 10 min), L12 hold, L13 / L12b reconcile
  await sweepLedgerPeriods();

  async function sweepLedgerPeriods(): Promise<boolean> {
    let cur: { periodKey: string; startsAt: number };
    try {
      cur = currentPeriod(now);
    } catch (e) {
      recordError(errors, deps.alerts, "ledger.period", e);
      return false;
    }
    const ctx = ledgerCtx(deps, db);
    const sweepOne = async (periodKey: string): Promise<boolean> => {
      try {
        const r = await sweepOrphansAndTerminal(ctx, deps.provider, periodKey);
        ledger.push({
          periodKey,
          orphansReleased: r.orphansReleased.length,
          held: r.held.length,
          reconciled: r.reconciled.length,
          reconciledAfterFailedJob: r.reconciledAfterFailedJob.length,
        });
        if (r.held.length > 0) {
          safeAlert(deps.alerts, { code: "ledger_entries_held", fields: { periodKey, held: r.held.length } });
        }
        return true;
      } catch (e) {
        recordError(errors, deps.alerts, "ledger.sweep", e); // fail closed: the remaining ledger steps of this run are skipped
        return false;
      }
    };

    if (used() + LEDGER_SWEEP_WORST_STATEMENTS > budget) {
      stoppedEarly = true;
      remaining += 1;
      return true;
    }
    if (!(await sweepOne(cur.periodKey))) return false;

    // Previous period: pending by time window (known without a statement) or, beyond it, while the current period's shadow
    // pass is not done (one probe). Only swept when probe + sweep fit; a window-pending period that does not fit is
    // `remaining`; a beyond-window probe that does not fit is skipped silently and retried by a later run with room.
    const withinWindow = now - cur.startsAt < PREVIOUS_PERIOD_SWEEP_MS;
    if (used() + PERIOD_PROBE_STATEMENTS + LEDGER_SWEEP_WORST_STATEMENTS > budget) {
      if (withinWindow) {
        stoppedEarly = true;
        remaining += 1;
      }
      return true;
    }
    try {
      let pending = withinWindow;
      if (!pending) {
        const curRow = await l2Summary(db, deps.provider, cur.periodKey);
        pending = curRow !== null && !curRow.period.shadowsDone;
      }
      if (!pending) return true;
      const prevKey = periodBounds(cur.startsAt - 1).periodKey;
      const prev = await l2Summary(db, deps.provider, prevKey);
      if (prev === null) return true;
      if (used() + LEDGER_SWEEP_WORST_STATEMENTS > budget) {
        stoppedEarly = true;
        remaining += 1;
        return true;
      }
      return await sweepOne(prevKey);
    } catch (e) {
      recordError(errors, deps.alerts, "ledger.previous", e);
      return false;
    }
  }

  if (stoppedEarly && remaining > 0) {
    safeAlert(deps.alerts, { code: "sweep_stopped_early", fields: { remaining, statements: used() } });
  }
  return { now, statements: used(), stoppedEarly, remaining, jobs, searches, deadline, nutrition, ledger, errors };
}

// ------------------------------------------------------------------ hourly sweep

/**
 * Hourly ledger pass: sweepBoundary (L1 ensure, L9a + L9f shadow pass, close-out only when due, L9c/L9d/L9e late checks),
 * then autoTrip for the current period. `shadows_done` is written only after L9a by the ledger itself (shadowPass); if the
 * pass throws, nothing after it runs and L3 keeps refusing (proved by the injected-failure test). autoTrip is the ledger's own
 * cheap path (period summary + <= 20 reconciled rows + an idempotent trip write); it runs only after a successful boundary
 * pass and only when the budget fits. Never throws; never starts a scrape.
 */
export async function runHourlySweep(deps: SweepDeps): Promise<HourlySweepResult> {
  const counter = countingDb(deps.db);
  const db = counter.db;
  const budget = clampBudget(deps.statementBudget);
  const used = (): number => counter.count();
  const errors: SweepStepError[] = [];
  const now = deps.clock.now();
  let stoppedEarly = false;
  let remaining = 0;
  let boundary: HourlyResult | null = null;
  let trip: HourlySweepResult["autoTrip"] = null;
  const ctx = ledgerCtx(deps, db);

  if (used() + BOUNDARY_SWEEP_WORST_STATEMENTS > budget) {
    stoppedEarly = true;
    remaining += 2;
  } else {
    try {
      boundary = await sweepBoundary(ctx, deps.provider);
    } catch (e) {
      recordError(errors, deps.alerts, "ledger.boundary", e);
    }
    if (boundary !== null) {
      if (used() + AUTO_TRIP_WORST_STATEMENTS > budget) {
        stoppedEarly = true;
        remaining += 1;
      } else {
        try {
          const d = await autoTrip(ctx, deps.provider, boundary.periodKey);
          trip = { periodKey: boundary.periodKey, trip: d.trip, reasons: [...d.reasons] };
          if (d.trip) {
            safeAlert(deps.alerts, { code: "ledger_auto_trip", fields: { periodKey: boundary.periodKey, reasons: d.reasons.join(",").slice(0, 120) } });
          }
        } catch (e) {
          recordError(errors, deps.alerts, "ledger.autotrip", e);
        }
      }
    }
  }
  if (stoppedEarly && remaining > 0) {
    safeAlert(deps.alerts, { code: "sweep_stopped_early", fields: { remaining, statements: used() } });
  }
  // M8 ops snapshot: read-only, counted, never an error of the sweep and never a reason to stop early.
  let opsSnapshot: OpsSnapshot | null = null;
  let opsSnapshotFailed = false;
  if (used() + OPS_SNAPSHOT_WORST_STATEMENTS <= budget) {
    try {
      opsSnapshot = await readOpsSnapshot(db, deps.provider, now);
    } catch {
      opsSnapshotFailed = true;
    }
  }
  return { now, statements: used(), stoppedEarly, remaining, boundary, autoTrip: trip, errors, opsSnapshot, opsSnapshotFailed };
}

// ------------------------------------------------------------------ daily sweep

/**
 * Daily 03:00 cron: bounded retention prune (db/prune.ts). Dry run unless deps.pruneApply === true. Never throws, never
 * touches a provider or a producer; the prune's own statements are counted and bounded by its per-run LIMITs.
 */
export async function runDailySweep(deps: SweepDeps): Promise<DailySweepResult> {
  const mode: "dry_run" | "apply" = deps.pruneApply === true ? "apply" : "dry_run";
  const counter = countingDb(deps.db);
  try {
    const report = await pruneRetention(counter.db, deps.clock.now(), { mode });
    return { mode, statements: counter.count(), report, errorName: null };
  } catch (e) {
    return { mode, statements: counter.count(), report: null, errorName: e instanceof Error ? e.name.slice(0, 40) : "non_error" };
  }
}
