// Consumer guards found correct-but-untested by independent QA: D4 (the real stage refuses a priorStatements it cannot plan
// against => the consumer RETRIES, never acks) and D5 (unexpected error on the LAST delivery with the statement budget spent =>
// retry consumer_exhausted_deferred, no failJob). The statement count of a delivery cannot be driven from outside through the
// public handler (every stage statement goes through the consumer's own counter), so mapIngest/onUnexpected are exercised
// directly with a real claimed job, a real D1 and a counter pinned at the interesting value.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleSearchAdvance } from "../../../src/queue";
import { onUnexpected, mapIngest, type Delivery } from "../../../src/queue/search-consumer";
import { claimJob, type ClaimedJob } from "../../../src/db/jobs";
import { readProviderConfig } from "../../../src/providers/config";
import type { StageDeps } from "../../../src/stages/deps";
import { MAX_PRIOR_STATEMENTS, runIngestStage } from "../../../src/stages/ingest";
import type { StatementCounter } from "../../../src/stages/statements";
import { cleanup, db, entry, restoreFlags } from "../db/ledger-helpers";
import { KEY, fakeBody } from "../stages/stage-fixtures";
import { bdScenario, consumerDeps, info, jobOf, message, mkQJob, resetQWorld, sqlLog, type QWorld } from "./queue-fixtures";

const BD = "brightdata" as const;
const fetchGuard = vi.mocked(globalThis.fetch);
let w: QWorld;
beforeEach(async () => {
  w = await resetQWorld(BD);
  fetchGuard.mockClear();
});
afterEach(() => expect(fetchGuard).not.toHaveBeenCalled());
afterAll(async () => {
  await cleanup(BD);
  await restoreFlags();
});

const openCfg = () => readProviderConfig({ SCRAPING_ENABLED: "true" }, { liveTransportEnabled: true });

/** Real path: delivery 1 triggers (retry 10 s); then the job is claimed again for the ingest path. */
async function claimedAfterTrigger() {
  const sc = bdScenario(w, Array.from({ length: 3 }, (_, i) => fakeBody(i + 1)));
  const j = await mkQJob(w);
  expect(await handleSearchAdvance(message(j), info(w), consumerDeps(w, sc.provider, openCfg(), sqlLog().db))).toMatchObject({ kind: "retry", reason: "triggered" });
  w.clock.advance(11_000);
  const claim = (await claimJob(db, w.clock, j.jobId)) as ClaimedJob;
  expect(claim).not.toBeNull();
  const snapshotId = (await jobOf(j.jobId))?.snapshot_id as string;
  const deps = consumerDeps(w, sc.provider, openCfg(), db);
  const pinned = (n: number): StatementCounter => ({ db, count: () => n, fits: (e) => n + e <= 27, fitsTotal: (e) => n + e <= 45 });
  const delivery = (count: number): Delivery => ({ deps, counter: pinned(count), msg: message(j) as never, info: info(w, 1), claim, search: null });
  const stageDeps: StageDeps = { db, clock: w.clock, provider: sc.provider, config: openCfg(), ledgerCtx: w.ctx, logger: deps.logger, signal: deps.signal };
  return { sc, j, claim, snapshotId, deps, delivery, stageDeps };
}

describe("D4: the stage refuses priorStatements it cannot plan against; the consumer maps that to retry", () => {
  for (const [label, prior] of [["11 (> MAX_PRIOR_STATEMENTS)", MAX_PRIOR_STATEMENTS + 1], ["NaN (not a safe integer)", Number.NaN]] as const) {
    it(`priorStatements ${label}: stage executes nothing, consumer => retry ingest_statement_budget (not ack)`, async () => {
      const { sc, claim, j, delivery, stageDeps } = await claimedAfterTrigger();
      const requests = sc.requests.length;
      const r = await runIngestStage(stageDeps, {
        claim: { jobId: claim.jobId, attempts: claim.attempts }, searchListFreshMs: 7 * 86_400_000, emptyPageFreshMs: 86_400_000, priorStatements: prior,
      });
      expect(r).toEqual({ kind: "refused", reason: "statement_budget", providerCalls: 0, statements: 0 });
      expect(sc.requests).toHaveLength(requests);
      const out = await mapIngest(delivery(12), claim, r);
      expect(out).toMatchObject({ kind: "retry", reason: "ingest_statement_budget" });
      expect((out as { delaySeconds: number }).delaySeconds).toBeGreaterThanOrEqual(1);
      expect(await jobOf(j.jobId)).toMatchObject({ status: "running" }); // still ours: redelivered after the lease
      expect(w.alerts).toEqual([]);
    });
  }
});

describe("D5: unexpected error on the last delivery with the statement budget spent", () => {
  const last = () => info(w, 80, 81); // deliveryAttempt >= maxDeliveries - 1

  it("44 statements spent: failJob (2) does not fit => retry consumer_exhausted_deferred, job NOT failed, nothing held", async () => {
    const { j, snapshotId, deps, delivery } = await claimedAfterTrigger();
    const out = await onUnexpected(deps, delivery(44), last(), new Error("boom"));
    expect(out).toMatchObject({ kind: "retry", reason: "consumer_exhausted_deferred" });
    expect(await jobOf(j.jobId)).toMatchObject({ status: "running" });
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "reserved" });
    expect(w.alerts.some((a) => a.code === "consumer_exhausted")).toBe(false);
    expect(w.logs.some((l) => l.event === "consumer_exhausted_deferred")).toBe(true);
  });

  it("control: 43 statements spent => failJob fits and the job is ended; the hold (4) does not fit so L12 holds later", async () => {
    const { j, snapshotId, deps, delivery } = await claimedAfterTrigger();
    const out = await onUnexpected(deps, delivery(43), last(), new Error("boom"));
    expect(out).toEqual({ kind: "ack", reason: "consumer_exhausted" });
    expect(await jobOf(j.jobId)).toMatchObject({ status: "failed", last_error_code: "internal_error" });
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "reserved" });
    expect(w.alerts.find((a) => a.code === "consumer_exhausted")?.fields).toMatchObject({ jobFailed: true, held: false });
  });

  it("control: not the last delivery => plain retry with backoff regardless of the count", async () => {
    const { j, deps, delivery } = await claimedAfterTrigger();
    expect(await onUnexpected(deps, delivery(44), info(w, 1, 81), new Error("boom"))).toMatchObject({ kind: "retry", reason: "unexpected_error" });
    expect(await jobOf(j.jobId)).toMatchObject({ status: "running" });
  });
});
