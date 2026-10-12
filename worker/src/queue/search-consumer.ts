// SEARCH_QUEUE consumer (M5, queue-lifecycle 4.1 skeleton, 10-12, 14). A handler over injected deps that RETURNS exactly
// one ConsumerOutcome; it never touches message.ack/retry, never constructs a provider, never reads env, never throws.
// Order per delivery:
//   (1) validate the body (validateQueueMessage, search.advance v1); invalid/poison/wrong type => ack + `poison_message`
//       alert, ZERO D1 statements;
//   (2) jobs.readJob (one read). Unknown job, a searchId that does not match the persisted job, or a terminal job => ack with
//       no writes. Message fields `stage`, `resend`, `origin` are diagnostic only;
//   (3) H6 claimJob (no row => ack: duplicate, early, terminal, past deadline or out of attempts);
//   (4) dispatch from the persisted stage: `trigger` => readQueryClass + the search row, then the trigger stage. T1 inside the
//       trigger stage (stored ref) => the ingest stage in the SAME delivery (G4: never trigger again; F1: the ingest stage
//       evaluates the live gate before any provider request). Any other stage => the ingest stage;
//   (5) map the stage result to ack / retry({delaySeconds}).
// Fencing: every write here is fenced by the H6 claim (failJob with { attempts }); failJob(..., null) is never used.
// Statements: readJob 1 + claim 1 (+ readQueryClass 1 + search row 1 on the trigger path), the trigger stage <=
// TRIGGER_WORST_STATEMENTS (40, of which 2 are margin), then failJob (<= 2); every optional write (failSearchForCapacity,
// cooldown, failListing) only while the per-delivery total stays <= STATEMENT_HARD_LIMIT (45). The ingest stage is told how
// many statements the consumer already spent plus 2 reserved for the cooldown (priorStatements) and plans against the rest.
import { CAPACITY_REASONS, type CapacityReason, type CurrencyCode, type EpochMs, type SearchId, type SnapshotId } from "@valuescope/contracts";
import type { Alert, ConsumerOutcome, DeliveryInfo, SearchConsumerDeps } from "../app/types";
import { DbError, type Db } from "../db/core";
import { failListing, failSearchForCapacity, failSearchForTerminalJob, readDeliveryEvidence, type ListingFailureCode } from "../db/ingest";
import { claimJob, failJob, readJob, type ClaimedJob } from "../db/jobs";
import { holdUncertain } from "../db/ledger";
import { armFailureCooldown, readQueryClass } from "../db/search";
import { DEFAULT_FRESHNESS_POLICY } from "../domain/freshness";
import { sha256Hex } from "../domain/sha256";
import type { JobFailureCode, QueryClass } from "../internal/enums";
import type { SearchAdvanceMessage } from "../internal/queue";
import { validateQueueMessage } from "../internal/validate-queue";
import type { MaterialiseContext } from "../db/nutrition";
import { fanOutNutrition, type FanOutIds } from "./fanout";
import { DEFAULT_RANKING_VERSION } from "./nutrition-consumer";
import type { StageDeps } from "../stages/deps";
import { runIngestStage, type IngestStageResult } from "../stages/ingest";
import { createD1RunStore } from "../stages/run-store";
import { STATEMENT_HARD_LIMIT, countingDb, type StatementCounter } from "../stages/statements";
import { runTriggerStage, type TriggerStageResult } from "../stages/trigger";

/** queue-lifecycle 4.1 / 11: min(300, 5 * 2^(deliveryAttempt - 1)) seconds. */
export function backoffSeconds(deliveryAttempt: number): number {
  const n = Number.isSafeInteger(deliveryAttempt) && deliveryAttempt >= 1 ? deliveryAttempt : 1;
  return Math.min(300, 5 * 2 ** Math.min(n - 1, 16));
}

/**
 * Deterministic snapshot id for the NEXT trigger of a job: `snap_` + the first 20 hex chars of
 * SHA-256("vs-snapshot|<jobId>|<trigger_attempts>"), where trigger_attempts is the persisted jobs.trigger_attempts returned
 * by the H6 claim. It is stable across redeliveries of the same attempt (a `prepare_failed` retry replays the same
 * reservation instead of creating a new one) and changes only when T4 has incremented trigger_attempts (the T6c 429
 * retry gets a fresh id). Matches the snapshot id pattern ^snap_[0-9A-Za-z_-]{20}$.
 */
export function deriveSnapshotId(jobId: string, triggerAttempts: number): string {
  return `snap_${sha256Hex(`vs-snapshot|${jobId}|${triggerAttempts}`).slice(0, 20)}`;
}

/** Cooldown: the search_key read (when not loaded yet) + the H1b upsert. Reserved for the consumer around the ingest stage. */
const COOLDOWN_STATEMENTS = 2;
/**
 * Nutrition fan-out after a successful finalize (queue-lifecycle 6): selectNutritionFanOut 1 + (empty selection only)
 * finalizeNutrition = materialise <= 5, retried once on a concurrent version bump => <= 11; + 1 margin.
 */
const FANOUT_STATEMENTS = 12;
const MATERIALISE: MaterialiseContext = { policy: DEFAULT_FRESHNESS_POLICY, expectedCurrency: "USD" as CurrencyCode, rankingVersion: DEFAULT_RANKING_VERSION };
/** failJob: the fenced UPDATE + one read when it changed nothing. */
const FAIL_JOB_STATEMENTS = 2;
/** holdJobReservation: readJob 1 + reservation 1 + delivery evidence 1 + L6 1. */
const HOLD_STATEMENTS = 4;
/** failSearchForCapacity: the guarded UPDATE + one read when it changed nothing. */
const CAPACITY_FAIL_STATEMENTS = 2;
/** failListing upper bound (5 pages: 3 reads + 5 page upserts + snapshot + search). */
const FAIL_LISTING_STATEMENTS = 10;
const LEASE_SLACK_S = 1;

/** Failures that arm the 10-minute searchKey cooldown (H1b; queue-lifecycle T6e, 4.3, G5/G7). */
const COOLDOWN_CODES: ReadonlySet<JobFailureCode> = new Set<JobFailureCode>([
  "trigger_rejected", "trigger_retries_exhausted", "trigger_outcome_unknown", "snapshot_failed", "snapshot_canceled",
  "snapshot_deadline_exceeded", "download_failed", "payload_invalid", "ingest_failed",
]);

interface SearchRow {
  readonly searchKey: string;
  readonly marketplace: "US";
  readonly query: string;
  readonly pages: number;
}

/** ONE read of the search row the trigger needs (and the cooldown key). Never writes. Malformed => corrupt_state. */
async function readSearchRow(db: Db, searchId: string): Promise<SearchRow> {
  const r = await db
    .prepare("SELECT search_key, marketplace, query_normalized AS query, pages_requested AS pages FROM searches WHERE search_id = ?1")
    .bind(searchId)
    .first<Record<string, unknown>>();
  if (r === null) throw new DbError("corrupt_state", "consumer: search row missing");
  const key = r["search_key"];
  const query = r["query"];
  const pages = r["pages"];
  if (typeof key !== "string" || key === "" || typeof query !== "string" || query === "" || r["marketplace"] !== "US" ||
    typeof pages !== "number" || !Number.isSafeInteger(pages) || pages < 1 || pages > 5) {
    throw new DbError("corrupt_state", "consumer: search row malformed");
  }
  return { searchKey: key, marketplace: "US", query, pages };
}

const TERMINAL = new Set(["succeeded", "failed", "canceled"]);

const ack = (reason: string): ConsumerOutcome => ({ kind: "ack", reason });
function retry(delaySeconds: number, reason: string): ConsumerOutcome {
  const d = Number.isFinite(delaySeconds) ? Math.ceil(delaySeconds) : 1;
  return { kind: "retry", delaySeconds: Math.min(MAX_STAGE_DELAY_S, Math.max(1, d)), reason };
}
/** Stage delays are <= 15 min (MAX_RETRY_DELAY_MS); never above the queue's 24 h limit. */
const MAX_STAGE_DELAY_S = 900;

function safeAlert(deps: SearchConsumerDeps, code: string, fields: Alert["fields"]): void {
  try {
    deps.alerts.alert({ code, fields });
  } catch {
    /* alert failures are swallowed */
  }
}
function safeLog(deps: SearchConsumerDeps, event: string, fields: Readonly<Record<string, string | number | boolean | null>>): void {
  try {
    deps.logger.log(event, fields);
  } catch {
    /* best effort */
  }
}

/** Deps of one delivery: every D1 user goes through the same counting wrapper. */
/** Exported (with mapIngest/onUnexpected) only so tests can drive those branches with a controlled statement count. */
export interface Delivery {
  readonly deps: SearchConsumerDeps;
  readonly counter: StatementCounter;
  readonly msg: SearchAdvanceMessage;
  readonly info: DeliveryInfo;
  claim: ClaimedJob | null;
  search: SearchRow | null;
}

const fits = (d: Delivery, n: number): boolean => d.counter.count() + n <= STATEMENT_HARD_LIMIT;
const nowOf = (d: Delivery): number => Number(d.deps.clock.now());

function stageDeps(d: Delivery): StageDeps {
  const { deps, counter } = d;
  return {
    db: counter.db, clock: deps.clock, provider: deps.provider, config: deps.config,
    ledgerCtx: { ...deps.ledgerCtx, db: counter.db }, logger: deps.logger, signal: deps.signal,
  };
}

/**
 * Redelivery delay for a job the stage left `running` (no reschedule): a redelivery before the lease ends would be dropped by
 * H6 (and the message lost until the sweeper), so wait at least until the claim's lease has expired.
 */
function afterLease(d: Delivery, stageDelaySeconds: number): number {
  const c = d.claim as ClaimedJob;
  const leaseLeft = Math.ceil((Number(c.leaseUntil) - nowOf(d)) / 1000) + LEASE_SLACK_S;
  return Math.max(stageDelaySeconds, leaseLeft, 1);
}

export async function handleSearchAdvance(msg: unknown, delivery: DeliveryInfo, deps: SearchConsumerDeps): Promise<ConsumerOutcome> {
  let d: Delivery | null = null;
  try {
    const v = validateQueueMessage(msg);
    if (!v.ok) {
      safeAlert(deps, "poison_message", { reason: v.reason, field: v.field ?? null });
      return ack("poison_message");
    }
    if (v.value.type !== "search.advance") {
      safeAlert(deps, "poison_message", { reason: "wrong_queue", field: "type" });
      return ack("poison_message");
    }
    d = { deps, counter: countingDb(deps.db), msg: v.value, info: delivery, claim: null, search: null };
    return await advance(d);
  } catch (e) {
    try {
      return await onUnexpected(deps, d, delivery, e);
    } catch {
      return retry(backoffSeconds(delivery?.deliveryAttempt), "unexpected_error");
    }
  }
}

async function advance(d: Delivery): Promise<ConsumerOutcome> {
  const { deps, msg } = d;
  const job = await readJob(d.counter.db, msg.jobId);
  if (job === null) {
    safeAlert(deps, "job_not_found", { jobId: msg.jobId });
    return ack("job_not_found");
  }
  if (job.searchId !== msg.searchId) {
    safeAlert(deps, "search_id_mismatch", { jobId: msg.jobId });
    return ack("search_id_mismatch");
  }
  if (TERMINAL.has(job.status)) {
    // a finalize whose fan-out did not fit the statement budget (or a lost ack): the succeeded job's search is still
    // `enriching` => fan out now (deterministic idempotency keys; lookups are only created by the nutrition claim). Only
    // when a producer is wired; otherwise one read and zero writes (the sweeper re-sends).
    if (job.status === "succeeded" && deps.nutritionProducer !== undefined) {
      const st = await d.counter.db.prepare("SELECT status FROM searches WHERE search_id = ?1").bind(job.searchId).first<{ status: string }>();
      if (st?.status === "enriching") await nutritionFanOut(d, job.searchId, job.jobId);
    }
    return ack("job_terminal");
  }
  const c = await claimJob(d.counter.db, deps.clock, msg.jobId);
  if (c === null) return ack("not_claimed");
  d.claim = c;
  if (msg.stage !== c.stage) safeLog(deps, "stage_mismatch", { jobId: c.jobId, messageStage: msg.stage, persistedStage: c.stage });
  if (c.stage === "trigger") return triggerPath(d, c);
  return ingestPath(d, c);
}

// ---------------------------------------------------------------- trigger

async function triggerPath(d: Delivery, c: ClaimedJob): Promise<ConsumerOutcome> {
  let queryClass: QueryClass;
  try {
    queryClass = await readQueryClass(d.counter.db, c.searchId);
  } catch (e) {
    if (e instanceof DbError && e.code === "corrupt_state") return unknownQueryClass(d, c);
    throw e; // transient: the catch path retries with backoff
  }
  const p = await readSearchRow(d.counter.db, c.searchId);
  d.search = p;
  const newSnapshotId = deriveSnapshotId(c.jobId, c.triggerAttempts);
  const r = await runTriggerStage(stageDeps(d), {
    claim: { jobId: c.jobId, attempts: c.attempts, leaseUntil: c.leaseUntil, snapshotId: c.snapshotId },
    searchId: c.searchId,
    newSnapshotId,
    pages: p.pages,
    queryClass,
    marketplace: p.marketplace,
    query: p.query,
    queryKey: `${p.marketplace}|${p.query}`,
  });
  // T1: a ref is stored for the job's snapshot (the stage move to poll was lost): continue in the ingest stage now, under the
  // same claim, so the live gate (F1) is evaluated before any provider request. Never a second trigger.
  if (r.kind === "already_triggered") return ingestPath(d, c);
  return mapTrigger(d, c, r, c.snapshotId ?? newSnapshotId);
}

/**
 * readQueryClass failed closed (missing/malformed search): the class is UNKNOWN. Nothing is reserved, nothing is triggered,
 * nothing is held (no reservation exists for this attempt); the job fails `internal_error` (fenced) and its search is failed
 * through failSearchForTerminalJob; alert.
 */
async function unknownQueryClass(d: Delivery, c: ClaimedJob): Promise<ConsumerOutcome> {
  const { deps } = d;
  let jobFailed = false;
  try {
    jobFailed = (await failJob(d.counter.db, deps.clock, c.jobId, "internal_error", "query_class_unknown", { attempts: c.attempts })).changed;
  } catch {
    jobFailed = false;
  }
  // A refused repair (typed `search_not_active`: the search is already enriching/complete/partial/failed, or `not_found`) is
  // treated as ALREADY SETTLED: the listing is left alone, the job is not failed again, and the delivery acks once with a
  // diagnostic reason (no retry, no loop). A thrown repair is left to the sweeper.
  let searchFailed = false;
  let repair = "not_attempted";
  if (jobFailed && fits(d, 2)) {
    try {
      const out = await failSearchForTerminalJob(d.counter.db, deps.clock, { searchId: c.searchId, jobId: c.jobId, failureCode: "internal_error" });
      searchFailed = out.changed;
      repair = out.changed ? "search_failed" : out.reason;
    } catch {
      repair = "repair_error"; // sweeper repair is the backstop
    }
  }
  safeAlert(deps, "query_class_unknown", { jobId: c.jobId, jobFailed, searchFailed, repair });
  return ack(searchFailed || repair === "not_attempted" ? "query_class_unknown" : `query_class_unknown:${repair}`);
}

async function mapTrigger(d: Delivery, c: ClaimedJob, r: TriggerStageResult, snapshotId: string): Promise<ConsumerOutcome> {
  const { deps } = d;
  if (r.kind === "triggered") {
    // T6a: the job is `waiting` with next_attempt_at = now + 10 s; if it could not be advanced it is still running
    return r.jobAdvanced ? retry(10, "triggered") : retry(afterLease(d, 10), "triggered_job_not_advanced");
  }
  if (r.kind === "outcome_unknown") safeAlert(deps, "trigger_outcome_unknown", { jobId: c.jobId, cause: r.cause, held: r.held });
  if (r.kind === "rejected") safeAlert(deps, "trigger_rejected", { jobId: c.jobId, code: r.code });
  const next = r.next;
  switch (next.action) {
    case "fail": {
      // capacity: the search is failed by failSearchForCapacity (no snapshot row exists). internal_error: snapshot ownership
      // is not established (e.g. snapshot_job_mismatch): job failed here, the sweeper repairs the search.
      const listing: ListingFailureCode | null = next.code === "search_capacity_reached" || next.code === "internal_error" ? null : "upstream_failed";
      const capacity = next.code === "search_capacity_reached"
        ? { reason: capacityReasonOf(r), resetsAt: r.kind === "refused" ? r.resetsAt : null }
        : null;
      await applyFailure(d, c, next.code, r.kind === "refused" || r.kind === "not_reserved" || r.kind === "gate_closed" ? `${r.kind}:${r.reason}` : r.kind, listing, snapshotId, capacity);
      return ack(`trigger_${r.kind}`);
    }
    case "retry":
      return retry(afterLease(d, next.delayMs / 1000), `trigger_${r.kind}`);
    case "poll":
      return retry(afterLease(d, next.delayMs / 1000), `trigger_${r.kind}`);
    case "ack":
      return ack(`trigger_${r.kind}`);
  }
}

/** CapacityReason of a capacity refusal; a closed gate is `scraping_disabled`; anything unrecognised fails closed the same way. */
function capacityReasonOf(r: TriggerStageResult): CapacityReason {
  if (r.kind === "refused" && (CAPACITY_REASONS as readonly string[]).includes(r.reason)) return r.reason as CapacityReason;
  return "scraping_disabled";
}

/**
 * Fenced job failure decided by the trigger stage (the stage itself only settles the ledger/snapshot). failJob carries the
 * claim's attempts; only when it changed the row (this claim owned the job) are the cooldown and the listing failure written,
 * each only while the delivery's statement total stays <= STATEMENT_HARD_LIMIT (otherwise the sweeper repairs the search).
 */
async function applyFailure(
  d: Delivery, c: ClaimedJob, code: JobFailureCode, reason: string, listing: ListingFailureCode | null, snapshotId: string | null,
  capacity: { readonly reason: CapacityReason; readonly resetsAt: number | null } | null,
): Promise<void> {
  const { deps } = d;
  const db = d.counter.db;
  let changed = false;
  try {
    changed = (await failJob(db, deps.clock, c.jobId, code, reason, { attempts: c.attempts })).changed;
  } catch {
    changed = false;
  }
  if (!changed) return;
  if (capacity !== null) {
    // right AFTER the fenced failJob (the repository requires the job failed); sweeper repair remains the backstop
    if (fits(d, CAPACITY_FAIL_STATEMENTS)) {
      try {
        await failSearchForCapacity(db, deps.clock, { searchId: c.searchId, jobId: c.jobId, reason: capacity.reason, resetsAt: capacity.resetsAt as EpochMs | null });
      } catch {
        /* sweeper repair */
      }
    }
    return;
  }
  await armCooldown(d, code);
  if (listing !== null && snapshotId !== null && fits(d, FAIL_LISTING_STATEMENTS)) {
    try {
      await failListing(db, deps.clock, { searchId: c.searchId as SearchId, snapshotId: snapshotId as SnapshotId, failureCode: listing });
    } catch {
      /* no snapshot row (prepare never wrote one) or D1 error: the sweeper repairs the search of a failed job */
    }
  }
}

async function armCooldown(d: Delivery, code: JobFailureCode): Promise<void> {
  const c = d.claim;
  if (c === null || !COOLDOWN_CODES.has(code) || !fits(d, d.search === null ? COOLDOWN_STATEMENTS : COOLDOWN_STATEMENTS - 1)) return;
  try {
    const p = d.search ?? (await readSearchRow(d.counter.db, c.searchId));
    await armFailureCooldown(d.counter.db, p.searchKey, nowOf(d) as EpochMs);
  } catch {
    /* best effort: the job is already failed */
  }
}

// ---------------------------------------------------------------- poll / ingest / finalize

async function ingestPath(d: Delivery, c: ClaimedJob): Promise<ConsumerOutcome> {
  const r = await runIngestStage(stageDeps(d), {
    claim: { jobId: c.jobId, attempts: c.attempts },
    ...(d.deps.partSize === undefined ? {} : { partSize: d.deps.partSize }),
    ...(d.deps.maxPartsPerInvocation === undefined ? {} : { maxPartsPerInvocation: d.deps.maxPartsPerInvocation }),
    priorStatements: d.counter.count() + COOLDOWN_STATEMENTS,
    searchListFreshMs: DEFAULT_FRESHNESS_POLICY.searchList.freshMs,
    emptyPageFreshMs: DEFAULT_FRESHNESS_POLICY.emptyPageFreshMs,
  });
  return mapIngest(d, c, r);
}

export async function mapIngest(d: Delivery, c: ClaimedJob, r: IngestStageResult): Promise<ConsumerOutcome> {
  const { deps } = d;
  switch (r.kind) {
    case "poll_again":
    case "ingest_continue":
      return retry(r.delaySeconds, r.kind); // the stage rescheduled the job (waiting, next_attempt_at)
    case "refused":
      // D4: the ingest plan cannot absorb what this delivery already spent: nothing ran; the job is still running under
      // this claim, so redeliver once the lease has expired (fresh statement budget).
      if (r.reason === "statement_budget") return retry(afterLease(d, 1), "ingest_statement_budget");
      if (r.reason !== "lease_lost" && r.reason !== "job_not_owned") safeAlert(deps, "binding_refused", { jobId: c.jobId, reason: r.reason });
      return ack(`ingest_refused:${r.reason}`);
    case "blocked_provider_disabled":
      safeAlert(deps, "provider_disabled_hold", {
        jobId: c.jobId, reason: r.reason, configReason: r.configReason, held: r.effects.held, jobFailed: r.effects.jobFailed, listingFailed: r.effects.listingFailed,
      });
      return ack("provider_disabled_hold");
    case "failed":
      if (r.effects.jobFailed) await armCooldown(d, r.code);
      safeAlert(deps, "stage_failed", { jobId: c.jobId, code: r.code, held: r.effects.held, jobFailed: r.effects.jobFailed });
      return ack(`ingest_failed:${r.code}`);
    case "completed": {
      if (r.alert !== null) safeAlert(deps, "delivered_exceeds_estimate", { ...r.alert });
      if (r.tripped) safeAlert(deps, "ledger_tripped", { reasons: r.tripReasons.join(",").slice(0, 200) });
      // the job is succeeded now; a fan-out that does not fit runs in the next (terminal-job) delivery
      return (await nutritionFanOut(d, c.searchId, c.jobId)) === "deferred" ? retry(1, "nutrition_fanout_pending") : ack("completed");
    }
    case "reconcile_pending":
      safeAlert(deps, "reconcile_pending", { jobId: c.jobId, deliveredUnits: r.deliveredUnits });
      return ack("reconcile_pending");
  }
}

// ---------------------------------------------------------------- nutrition fan-out

/**
 * Sends nutrition.lookup messages for a finalized search (fanout.ts). Writes no lookup rows (the nutrition consumer's claim
 * creates them), so a producer failure leaves every product unclaimed for the sweeper and never fails the job. Planned
 * against the statement budget: `deferred` when it does not fit. Absent producer => `skipped` (sweeper).
 */
async function nutritionFanOut(d: Delivery, searchId: string, jobId: string): Promise<"sent" | "deferred" | "skipped" | "failed"> {
  const { deps } = d;
  const producer = deps.nutritionProducer;
  if (producer === undefined) return "skipped";
  if (!fits(d, FANOUT_STATEMENTS)) {
    safeLog(deps, "nutrition_fanout_deferred", { jobId, statements: d.counter.count() });
    return "deferred";
  }
  let n = 0;
  const ids: FanOutIds = deps.ids ?? { messageId: () => `nf-${jobId}-${++n}`, traceId: () => `nf-${jobId}` };
  try {
    const out = await fanOutNutrition(d.counter.db, deps.clock, searchId as SearchId, producer, ids, { origin: "consumer", materialise: MATERIALISE });
    if (out.producerFailed || out.invalid > 0) {
      safeAlert(deps, "nutrition_fanout_failed", { jobId, sent: out.sent, messages: out.messages, invalid: out.invalid });
      return "failed";
    }
    safeLog(deps, "nutrition_fanout", { jobId, selected: out.selected, sent: out.sent });
    return "sent";
  } catch {
    safeAlert(deps, "nutrition_fanout_failed", { jobId, sent: null, messages: null, invalid: null });
    return "failed"; // D1 error: nothing was marked; the sweeper re-sends
  }
}

// ---------------------------------------------------------------- unexpected errors

/** Transient: D1 reported unavailable. Anything else (corrupt state, invalid input, a non-DbError) is UNCLASSIFIED. */
function isTransient(e: unknown): boolean {
  return e instanceof DbError && e.code === "unavailable";
}

/**
 * Catch path (4.1 step 4). Retry with min(300, 5 * 2^(attempt-1)). Once deliveryAttempt >= maxDeliveries - 1 (one delivery of
 * margin before the queue's DLQ boundary) an UNCLASSIFIED error ends the job instead of looping: with a claim, a fenced
 * failJob('internal_error') and THEN (only if this claim owned the job) a hold of the job's reservation (L6, seenUnits =
 * persisted delivered_units; never a release), then ack. Without a claim nothing is written: ack + alert (D1 is
 * authoritative; the sweeper re-sends or fails the job).
 */
export async function onUnexpected(deps: SearchConsumerDeps, d: Delivery | null, info: DeliveryInfo, e: unknown): Promise<ConsumerOutcome> {
  const attempt = info?.deliveryAttempt;
  const max = info?.maxDeliveries;
  const last = Number.isSafeInteger(attempt) && Number.isSafeInteger(max) && attempt >= max - 1;
  const errCode = e instanceof DbError ? e.code : "unclassified";
  safeLog(deps, "consumer_error", { code: errCode, attempt: Number.isSafeInteger(attempt) ? attempt : null });
  if (isTransient(e) || !last) return retry(backoffSeconds(attempt), "unexpected_error");
  const c = d?.claim ?? null;
  if (d === null || c === null) {
    safeAlert(deps, "consumer_exhausted_unclaimed", { jobId: d?.msg.jobId ?? null, code: errCode });
    return ack("consumer_exhausted_unclaimed");
  }
  const db = d.counter.db;
  // D5: the exit path is budgeted like every other phase: failJob (<= 2) only when it fits, else retry (the next delivery
  // has a fresh budget and repeats this decision); the hold (<= 4) only when it fits, else L12 holds the terminal job's entry.
  if (!fits(d, FAIL_JOB_STATEMENTS)) {
    safeLog(deps, "consumer_exhausted_deferred", { jobId: c.jobId, statements: d.counter.count() });
    return retry(backoffSeconds(attempt), "consumer_exhausted_deferred");
  }
  let jobFailed = false;
  try {
    jobFailed = (await failJob(db, deps.clock, c.jobId, "internal_error", "consumer_exhausted", { attempts: c.attempts })).changed;
  } catch {
    jobFailed = false;
  }
  let held = false;
  if (jobFailed && fits(d, HOLD_STATEMENTS)) held = await holdJobReservation(d, c.jobId);
  safeAlert(deps, "consumer_exhausted", { jobId: c.jobId, code: errCode, jobFailed, held });
  return ack("consumer_exhausted");
}

async function holdJobReservation(d: Delivery, jobId: string): Promise<boolean> {
  const { deps } = d;
  const db = d.counter.db;
  try {
    const job = await readJob(db, jobId);
    const snapshotId = job?.snapshotId ?? null;
    if (snapshotId === null) return false; // no snapshot row => no reservation tied to a provider call (L11 releases orphans)
    const e = await createD1RunStore(db, deps.clock).readReservation(deps.provider.id, snapshotId);
    if (e === null) return false;
    if (e.state === "uncertain_held") return true;
    const ev = await readDeliveryEvidence(db, snapshotId);
    const seen = ev !== null && ev.deliveredUnits > 0 ? ev.deliveredUnits : null;
    return await holdUncertain({ ...deps.ledgerCtx, db }, { provider: deps.provider.id, periodKey: e.periodKey, entryId: snapshotId }, "consumer_exhausted", seen);
  } catch {
    return false; // L12 holds a terminal job's reserved entry
  }
}
