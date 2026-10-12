// handleSearchAdvance (M5): validation, dispatch from persisted state, idempotency, fencing, outcome mapping, statement cap.
// Real local D1, fake search provider (recording wrapper). No network.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DbError } from "../../../src/db/core";
import { claimJob } from "../../../src/db/jobs";
import { seed, tripPeriod } from "../../../src/db/ledger";
import { backoffSeconds, deriveSnapshotId } from "../../../src/queue/search-consumer";
import { handleSearchAdvance } from "../../../src/queue";
import type { ConsumerOutcome, SearchConsumerDeps } from "../../../src/app/types";
import { readProviderConfig } from "../../../src/providers/config";
import { ID_PATTERNS } from "../../../src/internal/validate-queue";
import { entry, periodRowOf, restoreFlags } from "../db/ledger-helpers";
import { KEY, P, fakeBody, openConfig, recording, type Recording } from "../stages/stage-fixtures";
import { consumerDeps, db, info, jobOf, message, mkQJob, resetQWorld, searchOf, snapOf, sqlLog, type QJob, type QWorld, type SqlLog } from "./queue-fixtures";

const fetchGuard = vi.mocked(globalThis.fetch);
let w: QWorld;
beforeEach(async () => {
  w = await resetQWorld(P);
  fetchGuard.mockClear();
});
afterEach(() => expect(fetchGuard).not.toHaveBeenCalled());
afterAll(restoreFlags);

const capacityOf = (id: string) => db.prepare("SELECT status, failure_code, capacity_reason FROM searches WHERE search_id = ?1").bind(id).first<{ status: string; failure_code: string | null; capacity_reason: string | null }>();
const snapshotsOf = async (jobId: string) => (await db.prepare("SELECT COUNT(*) AS n FROM fetch_snapshots WHERE job_id = ?1").bind(jobId).first<{ n: number }>())?.n;
const bodies = (n: number) => Array.from({ length: n }, (_, i) => fakeBody(i + 1));

function deliver(
  j: QJob, prov: Recording,
  over: { msg?: Record<string, unknown>; attempt?: number; config?: unknown; log?: SqlLog; wrap?: (d: SearchConsumerDeps) => SearchConsumerDeps } = {},
): Promise<ConsumerOutcome> {
  const log = over.log ?? sqlLog();
  const d = consumerDeps(w, prov, over.config ?? openConfig(), log.db);
  return handleSearchAdvance(over.msg ?? message(j), info(w, over.attempt ?? 1), over.wrap ? over.wrap(d) : d);
}

/** Delivers the same message until ack, honouring each retry delay. Returns every outcome and per-delivery statement counts. */
async function drive(j: QJob, prov: Recording, msg = message(j)): Promise<{ outs: ConsumerOutcome[]; statements: number[] }> {
  const outs: ConsumerOutcome[] = [];
  const statements: number[] = [];
  for (let i = 0; i < 60; i++) {
    const log = sqlLog();
    const out = await deliver(j, prov, { msg, attempt: i + 1, log });
    outs.push(out);
    statements.push(log.sql.length);
    if (out.kind === "ack") break;
    w.clock.advance(out.delaySeconds * 1000 + 500);
  }
  return { outs, statements };
}

describe("validation (poison) => ack + poison_message, zero D1 statements", () => {
  it("malformed, wrong version, unknown key, bad idempotency key, wrong queue type, hostile object", async () => {
    const j = await mkQJob(w);
    const prov = recording();
    const valid = message(j);
    const nutrition = {
      v: 1, type: "nutrition.lookup", messageId: "m-1", idempotencyKey: `nutrition.lookup:${j.searchId}:0:1`, enqueuedAt: 1, origin: "api",
      traceId: "t-1", resend: 0, searchId: j.searchId, productIds: ["asin:US:B000000001"], round: 1,
    };
    const hostile = new Proxy({}, { get() { throw new Error("boom"); }, ownKeys() { throw new Error("boom"); } });
    const cases: unknown[] = [
      null, "x", 42, [], {}, { ...valid, v: 2 }, { ...valid, extra: 1 }, { ...valid, idempotencyKey: "search.advance:job_other" },
      { ...valid, jobId: "ledt-x" }, { ...valid, stage: "nope" }, { ...valid, resend: 99 }, nutrition, hostile,
    ];
    for (const c of cases) {
      const log = sqlLog();
      w.alerts.length = 0;
      const out = await handleSearchAdvance(c, info(w), consumerDeps(w, prov, openConfig(), log.db));
      expect(out).toEqual({ kind: "ack", reason: "poison_message" });
      expect(log.sql).toEqual([]);
      expect(w.alerts.map((a) => a.code)).toEqual(["poison_message"]);
    }
    expect(Object.keys(w.alerts[0]?.fields ?? {})).toEqual(["reason", "field"]); // the hostile object: no body dump
    expect(prov.counts).toEqual({ start: 0, poll: 0, fetchPart: 0 });
    expect(await jobOf(j.jobId)).toMatchObject({ status: "queued", attempts: 0 });
  });

  it("the alert sink throwing never escapes", async () => {
    const out = await handleSearchAdvance("junk", info(w), consumerDeps(w, recording(), openConfig(), db, { alerts: { alert: () => { throw new Error("sink down"); } } }));
    expect(out).toEqual({ kind: "ack", reason: "poison_message" });
  });
});

describe("persisted state is authoritative", () => {
  it("unknown job => ack + alert; searchId not matching the persisted job => ack + alert, ONE read, zero writes, no claim", async () => {
    const j = await mkQJob(w);
    const other = await mkQJob(w);
    const prov = recording();
    const missing = { ...j, jobId: "job_qZZZZZZZZZZZZZZZZZZZ" };
    expect(await deliver(missing, prov)).toEqual({ kind: "ack", reason: "job_not_found" });
    const log = sqlLog();
    expect(await deliver(j, prov, { msg: message(j, { searchId: other.searchId }), log })).toEqual({ kind: "ack", reason: "search_id_mismatch" });
    expect(log.sql).toHaveLength(1);
    expect(log.writes()).toEqual([]);
    expect(await jobOf(j.jobId)).toMatchObject({ status: "queued", attempts: 0 });
    expect(w.alerts.map((a) => a.code)).toEqual(["job_not_found", "search_id_mismatch"]);
    expect(prov.counts.start).toBe(0);
  });

  it("end to end: the message stage (always 'trigger', reordered/stale) is diagnostic; ONE start; <= 45 statements per delivery; replay is a no-op", async () => {
    const prov = recording({ bodies: bodies(78), pollsUntilReady: 2 });
    const j = await mkQJob(w);
    const { outs, statements } = await drive(j, prov);
    expect(outs[0]).toEqual({ kind: "retry", delaySeconds: 10, reason: "triggered" });
    expect(outs.at(-1)).toEqual({ kind: "ack", reason: "completed" });
    expect(outs.filter((o) => o.reason === "poll_again")).toHaveLength(2);
    expect(outs.filter((o) => o.reason === "ingest_continue").length).toBeGreaterThan(0);
    expect(Math.max(...statements)).toBeLessThanOrEqual(45);
    expect(prov.counts.start).toBe(1);
    const job = await jobOf(j.jobId);
    expect(job).toMatchObject({ status: "succeeded" });
    expect(job?.snapshot_id).toBe(deriveSnapshotId(j.jobId, 0));
    expect(await snapOf(job?.snapshot_id as string)).toMatchObject({ status: "ingested", delivered_units: 78 });
    expect(await entry(P, KEY, job?.snapshot_id as string)).toMatchObject({ state: "reconciled", units_consumed: 78 });
    expect(w.logs.some((l) => l.event === "stage_mismatch")).toBe(true);
    // message for the terminal job (any stage): ack, one read, zero writes
    for (const stage of ["trigger", "poll", "ingest", "finalize"]) {
      const log = sqlLog();
      expect(await deliver(j, prov, { msg: message(j, { stage, resend: 3, origin: "sweeper" }), log })).toEqual({ kind: "ack", reason: "job_terminal" });
      expect(log.sql).toHaveLength(1);
      expect(log.writes()).toEqual([]);
    }
    expect(prov.counts.start).toBe(1);
  });

  it("a message whose stage says 'finalize' for a job still in trigger runs the trigger stage (persisted stage wins)", async () => {
    const prov = recording({ bodies: bodies(2) });
    const j = await mkQJob(w);
    expect(await deliver(j, prov, { msg: message(j, { stage: "finalize" }) })).toMatchObject({ kind: "retry", reason: "triggered" });
    expect(prov.counts.start).toBe(1);
  });
});

describe("duplicates, early and stale deliveries", () => {
  it("two concurrent deliveries of the same message: one claims, the other acks; one start, one snapshot", async () => {
    const prov = recording({ bodies: bodies(2) });
    const j = await mkQJob(w);
    const outs = await Promise.all([deliver(j, prov), deliver(j, prov)]);
    expect(outs.map((o) => o.reason).sort()).toEqual(["not_claimed", "triggered"]);
    expect(prov.counts.start).toBe(1);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM fetch_snapshots WHERE job_id = ?1").bind(j.jobId).first<{ n: number }>())?.n).toBe(1);
  });

  it("an early (delayed-duplicate) delivery before next_attempt_at is acked without provider calls", async () => {
    const prov = recording({ bodies: bodies(2), pollsUntilReady: 1 });
    const j = await mkQJob(w);
    await deliver(j, prov);
    const log = sqlLog();
    expect(await deliver(j, prov, { log })).toEqual({ kind: "ack", reason: "not_claimed" });
    expect(prov.counts).toEqual({ start: 1, poll: 0, fetchPart: 0 });
    expect(log.sql).toHaveLength(2); // pre-read + the H6 CAS that matched nothing
  });

  it("stale lease holder: a newer claim takes the job during the poll => lease_lost, ack, nothing failed or held", async () => {
    const prov = recording({ bodies: bodies(2), pollsUntilReady: 3 });
    const j = await mkQJob(w);
    await deliver(j, prov);
    w.clock.advance(11_000);
    prov.override.poll = async (run, signal) => {
      w.clock.advance(61_000);
      expect(await claimJob(db, w.clock, j.jobId)).not.toBeNull();
      return prov.inner.poll(run, signal);
    };
    const out = await deliver(j, prov, { attempt: 2 });
    expect(out).toEqual({ kind: "ack", reason: "ingest_refused:lease_lost" });
    const job = await jobOf(j.jobId);
    expect(job).toMatchObject({ status: "running", attempts: 3 });
    expect(await entry(P, KEY, job?.snapshot_id as string)).toMatchObject({ state: "reserved" });
    expect(w.alerts.some((a) => a.code === "binding_refused")).toBe(false);
  });
});

describe("trigger outcomes", () => {
  it("outcome unknown => job failed trigger_outcome_unknown, entry held, cooldown armed, search failed; redelivery acks with zero writes", async () => {
    const prov = recording({ unknownOutcome: { created: true } });
    const j = await mkQJob(w);
    expect(await deliver(j, prov)).toEqual({ kind: "ack", reason: "trigger_outcome_unknown" });
    const job = await jobOf(j.jobId);
    expect(job).toMatchObject({ status: "failed", last_error_code: "trigger_outcome_unknown" });
    expect(await entry(P, KEY, job?.snapshot_id as string)).toMatchObject({ state: "uncertain_held" });
    expect(await db.prepare("SELECT 1 AS x FROM rate_limit_counters WHERE counter_key = ?1").bind(`fail:${j.searchKey}`).first()).not.toBeNull();
    expect(await searchOf(j.searchId)).toMatchObject({ status: "failed", failure_code: "upstream_failed" });
    expect(w.alerts.map((a) => a.code)).toContain("trigger_outcome_unknown");
    w.clock.advance(120_000);
    const log = sqlLog();
    expect(await deliver(j, prov, { log })).toEqual({ kind: "ack", reason: "job_terminal" });
    expect(log.writes()).toEqual([]);
    expect(prov.counts.start).toBe(1);
  });

  it("closed gate with no stored ref => no trigger, job failed search_capacity_reached, nothing reserved", async () => {
    const prov = recording();
    const j = await mkQJob(w);
    const out = await deliver(j, prov, { config: readProviderConfig({ SCRAPING_ENABLED: "false" }) });
    expect(out).toEqual({ kind: "ack", reason: "trigger_gate_closed" });
    expect(prov.counts.start).toBe(0);
    expect(await jobOf(j.jobId)).toMatchObject({ status: "failed", last_error_code: "search_capacity_reached", snapshot_id: null });
    expect(await capacityOf(j.searchId)).toEqual({ status: "failed", failure_code: "search_capacity_reached", capacity_reason: "scraping_disabled" });
    expect(await snapshotsOf(j.jobId)).toBe(0);
  });

  it("ledger capacity refusal (tripped period) => job failed, search failed with capacity_reason, no snapshot row, nothing reserved", async () => {
    const prov = recording();
    const j = await mkQJob(w);
    await tripPeriod(w.ctx, P, KEY, "test");
    const out = await deliver(j, prov);
    expect(out).toEqual({ kind: "ack", reason: "trigger_refused" });
    expect(prov.counts.start).toBe(0);
    expect(await jobOf(j.jobId)).toMatchObject({ status: "failed", last_error_code: "search_capacity_reached", snapshot_id: null });
    const s = await capacityOf(j.searchId);
    expect(s).toMatchObject({ status: "failed", failure_code: "search_capacity_reached" });
    expect(s?.capacity_reason).toBeTruthy();
    expect(await snapshotsOf(j.jobId)).toBe(0);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM budget_ledger WHERE provider = ?1 AND kind = 'reservation'").bind(P).first<{ n: number }>())?.n).toBe(0);
    // replay: terminal, no writes
    w.clock.advance(120_000);
    const log = sqlLog();
    expect(await deliver(j, prov, { log })).toEqual({ kind: "ack", reason: "job_terminal" });
    expect(log.writes()).toEqual([]);
  });

  it("query class UNKNOWN (readQueryClass fails closed: corrupt_state) => no reserve, no trigger, no hold; job failed internal_error + alert; search failed", async () => {
    const prov = recording();
    const j = await mkQJob(w);
    const log = sqlLog();
    log.throwOn = { re: /FROM recent_queries q WHERE q.query_key/, error: () => new DbError("corrupt_state", "readQueryClass: unknown search") };
    expect(await deliver(j, prov, { log })).toEqual({ kind: "ack", reason: "query_class_unknown" });
    expect(prov.counts.start).toBe(0);
    expect(await jobOf(j.jobId)).toMatchObject({ status: "failed", last_error_code: "internal_error", last_error_message: "query_class_unknown", snapshot_id: null });
    expect(await capacityOf(j.searchId)).toEqual({ status: "failed", failure_code: "internal_error", capacity_reason: null });
    expect(await snapshotsOf(j.jobId)).toBe(0);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM budget_ledger WHERE provider = ?1").bind(P).first<{ n: number }>())?.n).toBe(0);
    expect(w.alerts.find((a) => a.code === "query_class_unknown")?.fields).toMatchObject({ jobFailed: true, searchFailed: true });
  });

  it("query class UNKNOWN while the search is already enriching: job failed once, listing left alone, ack (already settled), replay acks with no writes", async () => {
    const prov = recording();
    const j = await mkQJob(w);
    // artificial state (no real path produces an enriching search for a trigger-stage job): raw SQL on purpose
    await db.prepare("UPDATE searches SET status = 'enriching', listing_stage = 'done', as_of = ?2 WHERE search_id = ?1").bind(j.searchId, Number(w.clock.now())).run();
    const before = await db.prepare("SELECT * FROM searches WHERE search_id = ?1").bind(j.searchId).first();
    const log = sqlLog();
    log.throwOn = { re: /FROM recent_queries q WHERE q.query_key/, error: () => new DbError("corrupt_state", "readQueryClass: malformed") };
    expect(await deliver(j, prov, { log })).toEqual({ kind: "ack", reason: "query_class_unknown:search_not_active" });
    expect(prov.counts.start).toBe(0);
    expect(await jobOf(j.jobId)).toMatchObject({ status: "failed", last_error_code: "internal_error", last_error_message: "query_class_unknown" });
    expect(await db.prepare("SELECT * FROM searches WHERE search_id = ?1").bind(j.searchId).first()).toEqual(before);
    expect(w.alerts.find((a) => a.code === "query_class_unknown")?.fields).toMatchObject({ jobFailed: true, searchFailed: false, repair: "search_not_active" });
    expect(log.writes().filter((q) => /UPDATE jobs/.test(q) && /failed/.test(q))).toHaveLength(1);
    w.clock.advance(120_000);
    const again = sqlLog();
    expect(await deliver(j, prov, { log: again })).toEqual({ kind: "ack", reason: "job_terminal" });
    expect(again.writes()).toEqual([]);
  });

  it("a transient readQueryClass error is retried with backoff (job untouched beyond the claim)", async () => {
    const prov = recording();
    const j = await mkQJob(w);
    const log = sqlLog();
    log.throwOn = { re: /FROM recent_queries q WHERE q.query_key/, error: () => new Error("d1 hiccup") };
    expect(await deliver(j, prov, { log, attempt: 2 })).toEqual({ kind: "retry", delaySeconds: 10, reason: "unexpected_error" });
    expect(prov.counts.start).toBe(0);
    expect(await jobOf(j.jobId)).toMatchObject({ status: "running" });
  });

  it("the query class is read from persisted data: above the public_new share, a public query is refused and a curated one triggers", async () => {
    const ceiling = (await periodRowOf(P, KEY))?.ceiling as number;
    await seed(w.ctx, P, KEY, "qc-share", Math.ceil(ceiling * 0.75), "test_above_public_share");
    const prov = recording({ bodies: [] });
    const pub = await mkQJob(w);
    expect(await deliver(pub, prov)).toEqual({ kind: "ack", reason: "trigger_refused" });
    expect(await capacityOf(pub.searchId)).toMatchObject({ status: "failed", failure_code: "search_capacity_reached" });
    const cur = await mkQJob(w);
    await db.prepare("UPDATE recent_queries SET curated = 1 WHERE query_key = ?1").bind(`US|${cur.query}`).run();
    expect(await deliver(cur, prov)).toMatchObject({ kind: "retry", reason: "triggered" });
    expect(prov.counts.start).toBe(1);
  });

  it("HTTP 429 twice: retries after the lease with DETERMINISTIC snapshot ids per trigger attempt, then trigger_retries_exhausted", async () => {
    const prov = recording({ startFailure: { kind: "rate_limited", code: "http_429", retryAfterMs: null, httpStatus: 429 } });
    const j = await mkQJob(w);
    const r1 = await deliver(j, prov);
    expect(r1).toMatchObject({ kind: "retry", reason: "trigger_rate_limited" });
    expect((r1 as { delaySeconds: number }).delaySeconds).toBeGreaterThanOrEqual(61); // never before the lease ends
    expect((await jobOf(j.jobId))?.snapshot_id).toBe(deriveSnapshotId(j.jobId, 0));
    expect(await entry(P, KEY, deriveSnapshotId(j.jobId, 0))).toMatchObject({ state: "released" });
    w.clock.advance((r1 as { delaySeconds: number }).delaySeconds * 1000);
    expect(await deliver(j, prov, { attempt: 2 })).toMatchObject({ kind: "retry", reason: "trigger_rate_limited" });
    expect((await jobOf(j.jobId))?.snapshot_id).toBe(deriveSnapshotId(j.jobId, 1));
    w.clock.advance(62_000);
    expect(await deliver(j, prov, { attempt: 3 })).toEqual({ kind: "ack", reason: "trigger_refused" });
    expect(await jobOf(j.jobId)).toMatchObject({ status: "failed", last_error_code: "trigger_retries_exhausted", trigger_attempts: 2 });
    expect(prov.counts.start).toBe(2);
  });
});

describe("helpers", () => {
  it("deriveSnapshotId is deterministic, distinct per trigger attempt and a valid snapshot id", () => {
    const a = deriveSnapshotId("job_q0000000000000000000", 0);
    expect(deriveSnapshotId("job_q0000000000000000000", 0)).toBe(a);
    expect(deriveSnapshotId("job_q0000000000000000000", 1)).not.toBe(a);
    expect(deriveSnapshotId("job_q0000000000000000001", 0)).not.toBe(a);
    expect(ID_PATTERNS.snapshotId.test(a)).toBe(true);
  });

  it("backoffSeconds = min(300, 5 * 2^(attempt-1)); invalid attempts count as 1", () => {
    expect([1, 2, 3, 6, 7, 50].map(backoffSeconds)).toEqual([5, 10, 20, 160, 300, 300]);
    expect([0, -1, Number.NaN, 1.5].map(backoffSeconds)).toEqual([5, 5, 5, 5]);
  });
});

describe("unexpected errors: never thrown; backoff; bounded exit", () => {
  it("pre-read throws: retry with backoff; on the last deliveries without a claim => ack + alert, nothing written", async () => {
    const prov = recording();
    const j = await mkQJob(w);
    // readJob wraps a plain Error as `unavailable` (transient); corrupt_state is UNCLASSIFIED
    const boom = () => ({ re: /FROM jobs WHERE job_id/, error: () => new DbError("corrupt_state", "boom") });
    const log = sqlLog();
    log.throwOn = boom();
    expect(await deliver(j, prov, { log, attempt: 3 })).toEqual({ kind: "retry", delaySeconds: 20, reason: "unexpected_error" });
    log.throwOn = { re: /FROM jobs WHERE job_id/, error: () => new DbError("unavailable", "d1 down") };
    expect(await deliver(j, prov, { log, attempt: 80 })).toEqual({ kind: "retry", delaySeconds: 300, reason: "unexpected_error" }); // transient: DLQ backstop
    log.throwOn = boom();
    expect(await deliver(j, prov, { log, attempt: 80 })).toEqual({ kind: "ack", reason: "consumer_exhausted_unclaimed" });
    expect(log.writes()).toEqual([]);
    expect(await jobOf(j.jobId)).toMatchObject({ status: "queued", attempts: 0 });
    expect(w.alerts.map((a) => a.code)).toEqual(["consumer_exhausted_unclaimed"]);
  });

  it("claimed + unclassified error: retry before the limit (job untouched); at the limit a fenced fail + HOLD (never release), then ack", async () => {
    const prov = recording({ bodies: bodies(2) });
    const j = await mkQJob(w);
    await deliver(j, prov);
    const snapshotId = (await jobOf(j.jobId))?.snapshot_id as string;
    const throwing = (d: SearchConsumerDeps): SearchConsumerDeps => Object.defineProperty({ ...d }, "partSize", { get() { throw new Error("boom"); } });
    w.clock.advance(11_000);
    expect(await deliver(j, prov, { attempt: 2, wrap: throwing })).toEqual({ kind: "retry", delaySeconds: 10, reason: "unexpected_error" });
    expect(await jobOf(j.jobId)).toMatchObject({ status: "running" });
    expect(await entry(P, KEY, snapshotId)).toMatchObject({ state: "reserved" });
    w.clock.advance(61_000);
    expect(await deliver(j, prov, { attempt: 80, wrap: throwing })).toEqual({ kind: "ack", reason: "consumer_exhausted" });
    expect(await jobOf(j.jobId)).toMatchObject({ status: "failed", last_error_code: "internal_error", last_error_message: "consumer_exhausted" });
    expect(await entry(P, KEY, snapshotId)).toMatchObject({ state: "uncertain_held", units_consumed: 0 });
    expect((await snapOf(snapshotId))?.provider_ref).toBeTruthy();
    expect(prov.counts).toEqual({ start: 1, poll: 0, fetchPart: 0 });
    expect(w.alerts.find((a) => a.code === "consumer_exhausted")?.fields).toMatchObject({ jobFailed: true, held: true });
  });
});
