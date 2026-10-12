// Dead-letter consumers (queue-lifecycle.md section 14). Tiny, idempotent, bounded (<= 10 statements; counted), never throw.
// The DLQ contents are never relied on (Free retention 24 h): D1 already holds the state; these handlers only make sure a
// dead-lettered job/lookup does not stay in flight.
//
// Search DLQ: the job is failed `internal_error` through the FENCED failJob (fence = the attempts value just read, so a newer
// claim is never overwritten) and only when no live lease exists. The ledger is NEVER released here (and a job already settled by another path, e.g. capacity or an F1 hold, keeps its code and
// its search is not rewritten): when the run has a
// snapshot row (a `requested` snapshot or a persisted provider_ref) its reserved entry is HELD (L6 holdUncertain, with the
// delivered units as seen); a reservation without a snapshot row is left to the sweeper's orphan rule (L11). The search is
// then failed via failSearchForTerminalJob (guarded by the failed job). No unfenced failJob(..., null) exists in this file.
// Nutrition DLQ (queue-lifecycle 14, authoritative): first the message's lookups still `in_progress` are reset to `retry_wait` with a long backoff (+24 h; attempts not incremented; never failed, never no_match)
// via persistLookupOutcomes' retry_wait outcome (guarded by status = 'in_progress'), then releaseStaleNutritionLeases.
import type { EpochMs, ProductId, SnapshotId } from "@valuescope/contracts";
import type { ConsumerOutcome, DeliveryInfo } from "./types";
import type { AppDeps } from "./compose";
import { DbError } from "../db/core";
import { failSearchForTerminalJob, readDeliveryEvidence } from "../db/ingest";
import { failJob, readJob } from "../db/jobs";
import { holdUncertain } from "../db/ledger";
import { persistLookupOutcomes, releaseStaleNutritionLeases, type LookupOutcome } from "../db/nutrition";
import { validateQueueMessage } from "../internal/validate-queue";
import { createD1RunStore } from "../stages/run-store";
import { countingDb } from "../stages/statements";

/** Hard ceiling for one DLQ delivery (measured worst: search 9, nutrition 2). */
export const DLQ_STATEMENT_LIMIT = 45;
/** Long backoff for a dead-lettered lookup's retry_wait (sweeper re-queues it when due). */
export const DLQ_NUTRITION_RETRY_BACKOFF_MS = 24 * 3_600_000;
export const DLQ_RELEASE_LIMIT = 25;

const TERMINAL = new Set(["succeeded", "failed", "canceled"]);

export function dlqBackoffSeconds(deliveryAttempt: number): number {
  const n = Number.isSafeInteger(deliveryAttempt) && deliveryAttempt >= 1 ? Math.min(deliveryAttempt, 10) : 1;
  return Math.min(300, 5 * 2 ** (n - 1));
}

function alert(app: AppDeps, code: string, fields: Record<string, string | number | boolean | null>): void {
  try {
    app.alerts.alert({ code, fields });
  } catch {
    /* swallowed */
  }
}

function errCode(e: unknown): string {
  return e instanceof DbError ? e.code : "unexpected";
}

export async function handleSearchDeadLetter(body: unknown, delivery: DeliveryInfo, app: AppDeps): Promise<ConsumerOutcome> {
  const v = validateQueueMessage(body);
  if (!v.ok || v.value.type !== "search.advance") {
    alert(app, "poison_message", { queue: "vs-search-dlq", reason: v.ok ? "wrong_type" : v.reason });
    return { kind: "ack", reason: "poison_message" };
  }
  const m = v.value;
  alert(app, "dead_letter", { queue: "vs-search-dlq", jobId: m.jobId, deliveryAttempt: delivery.deliveryAttempt });
  const counter = countingDb(app.db);
  const db = counter.db;
  try {
    const job = await readJob(db, m.jobId);
    if (job === null) return { kind: "ack", reason: "dlq_job_not_found" };
    if (job.searchId !== m.searchId) {
      alert(app, "search_id_mismatch", { queue: "vs-search-dlq", jobId: m.jobId });
      return { kind: "ack", reason: "dlq_search_id_mismatch" };
    }
    const now = Number(app.clock.now());
    let status: string = job.status;
    // True only when THIS handler wrote the terminal state. A job another path already settled (capacity, F1 hold,
    // admin) keeps its authoritative code and its search is left to that path / the sweeper's repair, never rewritten
    // with a generic internal_error here.
    let failedHere = false;
    if (!TERMINAL.has(status)) {
      if (status === "running" && job.leaseUntil !== null && job.leaseUntil >= now) {
        // a live claim is working the job; failing it here would race that claim (the deadline sweeper bounds it)
        alert(app, "dlq_job_active", { jobId: m.jobId });
        return { kind: "ack", reason: "dlq_job_active" };
      }
      const r = await failJob(db, app.clock, job.jobId, "internal_error", "dead_letter", { attempts: job.attempts });
      if (r.changed) {
        status = "failed";
        failedHere = true;
      } else if (r.reason === "stale_claim" || r.reason === "not_running") {
        alert(app, "dlq_job_stale", { jobId: m.jobId, reason: r.reason });
        return { kind: "ack", reason: "dlq_job_stale" };
      } else {
        const again = await readJob(db, job.jobId);
        status = again?.status ?? "failed";
      }
    }
    if (status !== "failed" && status !== "canceled") return { kind: "ack", reason: "dlq_job_terminal" };
    const held = job.snapshotId === null ? false : await holdIfReserved(app, db, job.snapshotId);
    // Search repair: a typed refusal (search_not_active: enriching/complete/partial, job_not_failed, not_found) is SETTLED:
    // the finalized listing is never touched, no further writes, one summary alert, ack (no retry loop).
    let search = "skipped";
    if (status === "failed" && !failedHere) {
      search = "left_to_authoritative_path";
    } else if (status === "failed") {
      const r = await failSearchForTerminalJob(db, app.clock, { searchId: job.searchId, jobId: job.jobId, failureCode: "internal_error" });
      search = r.changed ? "failed" : r.reason;
    }
    alert(app, "dead_letter_handled", { jobId: m.jobId, status, held, search, statements: counter.count() });
    return { kind: "ack", reason: "dlq_job_failed" };
  } catch (e) {
    alert(app, "dead_letter_error", { queue: "vs-search-dlq", code: errCode(e), statements: counter.count() });
    return { kind: "retry", delaySeconds: dlqBackoffSeconds(delivery.deliveryAttempt), reason: `dlq_exception:${errCode(e)}` };
  }
}

/** L6 hold of a still-reserved entry, only when the snapshot row exists (requested or with a ref). Never a release. */
async function holdIfReserved(app: AppDeps, db: AppDeps["db"], snapshotId: string): Promise<boolean> {
  const ev = await readDeliveryEvidence(db, snapshotId as SnapshotId);
  if (ev === null) return false; // no snapshot row: no provider call is recorded; L11 owns orphan reservations
  const provider = app.searchProvider.id;
  const e = await createD1RunStore(db, app.clock).readReservation(provider, snapshotId);
  if (e === null) return false;
  if (e.state === "uncertain_held") return true;
  if (e.state !== "reserved") return false;
  const seen = ev.deliveredUnits > 0 ? ev.deliveredUnits : null;
  return holdUncertain({ ...app.ledgerCtx, db }, { provider, periodKey: e.periodKey, entryId: snapshotId }, "dead_letter", seen);
}

export async function handleNutritionDeadLetter(body: unknown, delivery: DeliveryInfo, app: AppDeps): Promise<ConsumerOutcome> {
  const v = validateQueueMessage(body);
  if (!v.ok || v.value.type !== "nutrition.lookup") {
    alert(app, "poison_message", { queue: "vs-nutrition-dlq", reason: v.ok ? "wrong_type" : v.reason });
    return { kind: "ack", reason: "poison_message" };
  }
  const m = v.value;
  alert(app, "dead_letter", { queue: "vs-nutrition-dlq", searchId: m.searchId ?? null, products: m.productIds.length, deliveryAttempt: delivery.deliveryAttempt });
  const counter = countingDb(app.db);
  const db = counter.db;
  try {
    // Order matters: the message's own lookups get their +24 h retry_wait FIRST (guard: status = 'in_progress', whether or not
    // the lease expired); only then are OTHER expired leases released (the message's ids are no longer in_progress, so the
    // release cannot reset them to due-now).
    const next = (Number(app.clock.now()) + DLQ_NUTRITION_RETRY_BACKOFF_MS) as EpochMs;
    const ids = [...new Set(m.productIds)] as ProductId[];
    const outcomes: LookupOutcome[] = ids.map((productId) => ({ kind: "retry_wait", productId, nextAttemptAt: next, errorCode: "dead_letter" }));
    const persisted = outcomes.length === 0 ? [] : await persistLookupOutcomes(db, app.clock, outcomes);
    const reset = persisted.filter((p) => p.lookupUpdated).length;
    const released = await releaseStaleNutritionLeases(db, app.clock, { limit: DLQ_RELEASE_LIMIT });
    alert(app, "dead_letter_handled", { queue: "vs-nutrition-dlq", released: released.length, reset, statements: counter.count() });
    return { kind: "ack", reason: "dlq_lookups_reset" };
  } catch (e) {
    alert(app, "dead_letter_error", { queue: "vs-nutrition-dlq", code: errCode(e), statements: counter.count() });
    return { kind: "retry", delaySeconds: dlqBackoffSeconds(delivery.deliveryAttempt), reason: `dlq_exception:${errCode(e)}` };
  }
}
