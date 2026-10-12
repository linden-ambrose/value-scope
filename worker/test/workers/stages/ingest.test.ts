// Poll/ingest/finalize/reconcile stage (rows 5-16, hard gates 3, 6, 9, 10, 11; provider-budget section 7 alert, section 10).
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readDeliveryEvidence, recordPartsTotal } from "../../../src/db/ingest";
import { claimJob } from "../../../src/db/jobs";
import { autoTrip, reconcile, release, setExternalTrip, sweepOrphansAndTerminal, tripPeriod } from "../../../src/db/ledger";
import type { FetchPartResult, ProviderResult, PollResult } from "../../../src/internal/providers";
import { readProviderConfig } from "../../../src/providers/config";
import { runIngestStage, type IngestStageResult } from "../../../src/stages/ingest";
import { runTriggerStage } from "../../../src/stages/trigger";
import { entry, restoreFlags } from "../db/ledger-helpers";
import {
  KEY, MIN, P, SENTINEL, claim, db, deps, err, fakeBody, ingestInput, jobRow, mkJob, pageRows, recording, reclaim, resetWorld, searchRow, snap,
  triggerInput, type Job, type Recording, type World,
} from "./stage-fixtures";
import type { StageDeps } from "../../../src/stages/deps";

let w: World;
const fetchGuard = vi.mocked(globalThis.fetch); // installed (throwing) by test/workers/setup.ts
beforeEach(async () => {
  w = await resetWorld();
  fetchGuard.mockClear();
});
afterEach(() => {
  expect(fetchGuard).not.toHaveBeenCalled();
});
afterAll(restoreFlags);

const bodies = (n: number, over: Record<string, unknown> = {}) => Array.from({ length: n }, (_, i) => fakeBody(i + 1, over));

/** Trigger the job, then run the ingest stage once (after the first poll delay). */
async function triggered(prov: Recording, pages: 1 | 2 | 3 | 4 | 5 = 1, over: Partial<StageDeps> = {}): Promise<Job> {
  const j = await mkJob(w, pages);
  const r = await runTriggerStage(deps(w, prov, over), triggerInput(j, await claim(w, j)));
  expect(r.kind).toBe("triggered");
  return j;
}
async function ingestOnce(prov: Recording, j: Job, over: Partial<StageDeps> = {}, input: Parameters<typeof ingestInput>[1] = {}, advance = 10_000): Promise<IngestStageResult> {
  const c = await reclaim(w, j, advance);
  const r = await runIngestStage(deps(w, prov, over), ingestInput(c, input));
  expect(r.statements).toBeLessThanOrEqual(45);
  return r;
}
/** One delivery, then follow-up deliveries while the stage asks to continue (statement budget split). */
async function ingestToEnd(prov: Recording, j: Job, over: Partial<StageDeps> = {}, input: Parameters<typeof ingestInput>[1] = {}, advance = 10_000): Promise<IngestStageResult> {
  let r = await ingestOnce(prov, j, over, input, advance);
  for (let i = 0; i < 20 && r.kind === "ingest_continue"; i++) r = await ingestOnce(prov, j, over, input, 2_000);
  return r;
}

describe("happy paths", () => {
  it("running -> ready -> ingest -> finalize -> reconcile (dc:delivered), then a whole-stage replay is a no-op", async () => {
    const prov = recording({ bodies: bodies(3), pollsUntilReady: 1 });
    const j = await triggered(prov);
    expect(await ingestToEnd(prov, j)).toMatchObject({ kind: "poll_again", delaySeconds: 10, providerCalls: 1 });
    expect(await jobRow(j.jobId)).toMatchObject({ status: "waiting", stage: "poll", poll_count: 1 });
    const r = await ingestToEnd(prov, j);
    expect(r).toMatchObject({ kind: "completed", replay: false, deliveredUnits: 3, reconciled: true, tripped: false, alert: null });
    expect(await snap(j.snapshotId)).toMatchObject({ status: "ingested", delivered_units: 3, parts_total: 1, parts_done: 1 });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "reconciled", units_consumed: 3, reason: "dc:delivered" });
    expect(await searchRow(j.searchId)).toMatchObject({ status: "enriching" });
    expect(await jobRow(j.jobId)).toMatchObject({ status: "succeeded" });

    const before = { ...prov.counts };
    const ledgerBefore = await entry(P, KEY, j.snapshotId);
    w.clock.advance(MIN);
    const replay = await runIngestStage(deps(w, prov), ingestInput({ jobId: j.jobId, attempts: 3 } as never));
    expect(replay).toMatchObject({ kind: "refused", providerCalls: 0 });
    expect(prov.counts).toEqual(before);
    expect(await entry(P, KEY, j.snapshotId)).toEqual(ledgerBefore);
  });

  it("legit empty single page => dc:legit_empty, consumed 0, no trip", async () => {
    const prov = recording({ bodies: [] });
    const j = await triggered(prov);
    const r = await ingestToEnd(prov, j);
    expect(r).toMatchObject({ kind: "completed", deliveredUnits: 0, tripped: false });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "reconciled", units_consumed: 0, reason: "dc:legit_empty" });
  });

  it("multi-page empty without proof => dc:ambiguous_empty; with final-part proof => dc:legit_empty", async () => {
    const amb = recording({ bodies: [] });
    const j = await triggered(amb, 3);
    expect((await ingestToEnd(amb, j)).kind).toBe("completed");
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ reason: "dc:ambiguous_empty" });
    expect((await pageRows(j.searchId)).filter((p) => p.state === "fetched_empty" && p.page > 1)).toEqual([]);

    const proven = recording({ bodies: [], emptyPages: [1, 2, 3] });
    const k = await triggered(proven, 3);
    expect((await ingestToEnd(proven, k)).kind).toBe("completed");
    expect(await snap(k.snapshotId)).toMatchObject({ proven_empty_pages: "[1,2,3]" });
    expect(await entry(P, KEY, k.snapshotId)).toMatchObject({ reason: "dc:legit_empty" });
  });

  it("partitioned download continues from the persisted checkpoint across deliveries", async () => {
    const prov = recording({ bodies: bodies(5) });
    const j = await triggered(prov);
    const r1 = await ingestOnce(prov, j, {}, { partSize: 2, maxPartsPerInvocation: 1 });
    expect(r1).toMatchObject({ kind: "ingest_continue" });
    expect(await snap(j.snapshotId)).toMatchObject({ status: "ready", records_ingested: 2 });
    const r2 = await ingestToEnd(prov, j, {}, { partSize: 2, maxPartsPerInvocation: 5 }, 2_000);
    expect(r2).toMatchObject({ kind: "completed", deliveredUnits: 5 });
    expect(await snap(j.snapshotId)).toMatchObject({ status: "ingested", records_ingested: 5, parts_done: 3, parts_total: 3 });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ units_consumed: 5, reason: "dc:delivered" });
  });

  it("pagination spoofing (page_number 99) never yields fresh pages", async () => {
    const prov = recording({ bodies: [fakeBody(1, { page_number: 99 }), fakeBody(2, { page_number: 1 })], emptyPages: [] });
    const j = await triggered(prov, 3);
    const r = await ingestToEnd(prov, j);
    expect(r.kind).toBe("completed");
    const pages = await pageRows(j.searchId);
    expect(pages.some((p) => p.page === 99)).toBe(false);
    expect(pages.filter((p) => p.page > 1 && p.state === "fetched_empty")).toEqual([]);
    // a spoofed proof outside 1..pagesRequested is invalid input: failListing, never finalize
    const spoof = recording({ bodies: [], emptyPages: [99] });
    const k = await triggered(spoof, 3);
    expect(await ingestToEnd(spoof, k)).toMatchObject({ kind: "failed", code: "payload_invalid" });
    expect(await snap(k.snapshotId)).toMatchObject({ status: "failed" });
    expect((await pageRows(k.searchId)).filter((p) => p.fetched_at !== null)).toEqual([]);
  });
});

describe("failures after acceptance: hold, failListing, failJob; never finalize, never release", () => {
  it("poll failed (row 5): hold full, snapshot failed WITH its ref, search failed, L5 refuses", async () => {
    const prov = recording({ bodies: bodies(2), terminal: "failed" });
    const j = await triggered(prov);
    expect(await ingestToEnd(prov, j)).toMatchObject({ kind: "failed", code: "snapshot_failed", effects: { held: true, seenUnits: null, listingFailed: true, jobFailed: true } });
    const s = await snap(j.snapshotId);
    expect(s?.status).toBe("failed");
    expect(s?.provider_ref).not.toBeNull(); // hard gate 11
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held", units_uncertain: 80 });
    expect(await release(w.ctx, { provider: P, periodKey: KEY, entryId: j.snapshotId }, "x")).toBe(false);
    expect(await searchRow(j.searchId)).toMatchObject({ status: "failed", failure_code: "upstream_failed" });
    expect(await jobRow(j.jobId)).toMatchObject({ status: "failed", last_error_code: "snapshot_failed" });
    expect(prov.counts.fetchPart).toBe(0);
  });

  it("poll canceled (row 5): hold, snapshot canceled with ref, job snapshot_canceled", async () => {
    const prov = recording({ terminal: "canceled" });
    const j = await triggered(prov);
    expect(await ingestToEnd(prov, j)).toMatchObject({ kind: "failed", code: "snapshot_canceled" });
    expect(await snap(j.snapshotId)).toMatchObject({ status: "canceled" });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held" });
    expect(await searchRow(j.searchId)).toMatchObject({ failure_code: "canceled" });
  });

  it("poll deadline exceeded (row 6): no poll, hold, snapshot stays triggered", async () => {
    const prov = recording({ pollsUntilReady: 100 });
    const j = await triggered(prov);
    const r = await ingestToEnd(prov, j, {}, {}, 21 * MIN);
    expect(r).toMatchObject({ kind: "failed", code: "snapshot_deadline_exceeded" });
    expect(prov.counts.poll).toBe(0);
    expect(await snap(j.snapshotId)).toMatchObject({ status: "triggered" });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held" });
  });

  it("unknown status strings are bounded (3 consecutive -> snapshot_failed), never ingested", async () => {
    const prov = recording({ bodies: bodies(1) });
    prov.override.poll = async () => ({ ok: true, value: { status: "frobnicating", providerMessage: SENTINEL } } as unknown as ProviderResult<PollResult>);
    const j = await triggered(prov);
    expect((await ingestToEnd(prov, j)).kind).toBe("poll_again");
    expect((await ingestToEnd(prov, j, {}, {}, 60_000)).kind).toBe("poll_again");
    const r = await ingestToEnd(prov, j, {}, {}, 60_000);
    expect(r).toMatchObject({ kind: "failed", code: "snapshot_failed" });
    expect(prov.counts).toMatchObject({ poll: 3, fetchPart: 0 });
    expect(JSON.stringify(w.logs) + JSON.stringify(r)).not.toContain(SENTINEL);
  });

  it("unrecognised statuses (statusRecognised false) are bounded: 3 consecutive -> hold + failListing + failJob, never release", async () => {
    const prov = recording({ bodies: bodies(1) });
    prov.override.poll = async () => ({ ok: true, value: { status: "running", providerMessage: null, statusRecognised: false } });
    const j = await triggered(prov);
    expect((await ingestToEnd(prov, j)).kind).toBe("poll_again");
    expect(await jobRow(j.jobId)).toMatchObject({ stage_attempts: 1 });
    expect((await ingestToEnd(prov, j, {}, {}, 60_000)).kind).toBe("poll_again");
    const r = await ingestToEnd(prov, j, {}, {}, 60_000);
    expect(r).toMatchObject({ kind: "failed", code: "snapshot_failed", effects: { held: true, listingFailed: true, jobFailed: true } });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held", units_uncertain: 80 });
    expect(await release(w.ctx, { provider: P, periodKey: KEY, entryId: j.snapshotId }, "x")).toBe(false);
    expect(await searchRow(j.searchId)).toMatchObject({ status: "failed" });
    expect(prov.counts).toMatchObject({ poll: 3, fetchPart: 0 });
  });

  it("a recognised running poll resets the unrecognised streak", async () => {
    const prov = recording({ bodies: bodies(1) });
    let n = 0;
    prov.override.poll = async () => ({ ok: true, value: { status: "running", providerMessage: null, statusRecognised: ++n % 3 !== 0 ? false : true } });
    const j = await triggered(prov);
    const kinds: string[] = [];
    for (let i = 0; i < 6; i++) kinds.push((await ingestToEnd(prov, j, {}, {}, 61_000)).kind);
    expect(kinds).toEqual(Array(6).fill("poll_again"));
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "reserved" });
  });

  it("poll errors are retried (bounded at 5) and then held", async () => {
    const prov = recording();
    prov.override.poll = async () => err("transient", "http_503");
    const j = await triggered(prov);
    const kinds: string[] = [];
    for (let i = 0; i < 5; i++) kinds.push((await ingestToEnd(prov, j, {}, {}, 61_000)).kind);
    expect(kinds).toEqual(["poll_again", "poll_again", "poll_again", "poll_again", "failed"]);
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held" });
  });

  it("mid-ingest failure (row 8): consumed = persisted delivered, rest held; search failed; no fresh pages", async () => {
    const prov = recording({ bodies: bodies(5) });
    const j = await triggered(prov);
    expect((await ingestOnce(prov, j, {}, { partSize: 2, maxPartsPerInvocation: 1 })).kind).toBe("ingest_continue");
    prov.override.fetchPart = async () => { throw new Error("connection reset"); };
    const r = await ingestToEnd(prov, j, {}, { partSize: 2 }, 2_000);
    expect(r).toMatchObject({ kind: "failed", code: "download_failed", effects: { held: true, seenUnits: 2, listingFailed: true, jobFailed: true } });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held", units_consumed: 2, units_uncertain: 78 });
    expect(await snap(j.snapshotId)).toMatchObject({ status: "failed" });
    expect(await searchRow(j.searchId)).toMatchObject({ status: "failed" });
    expect((await pageRows(j.searchId)).every((p) => p.fetched_at === null && (p.state === "failed" || p.state === "incomplete"))).toBe(true);
  });

  it("invalid payload (row 9): one re-download retry, then payload_invalid via failListing, never finalize", async () => {
    const prov = recording({ bodies: bodies(2), fetchFailure: { kind: "invalid_payload", code: "not_json", retryAfterMs: null, httpStatus: 200 } });
    const finalized = vi.fn();
    const j = await triggered(prov);
    expect((await ingestOnce(prov, j, { budget: { reconcile: finalized as never } })).kind).toBe("ingest_continue");
    const r = await ingestToEnd(prov, j, { budget: { reconcile: finalized as never } }, {}, 2_000);
    expect(r).toMatchObject({ kind: "failed", code: "payload_invalid" });
    expect(await snap(j.snapshotId)).toMatchObject({ status: "failed" });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held", units_consumed: 0, units_uncertain: 80 });
    expect(finalized).not.toHaveBeenCalled();
    expect(await jobRow(j.jobId)).toMatchObject({ last_error_code: "payload_invalid" });
  });

  it("a malformed part (ordinal outside the part) is treated as invalid payload", async () => {
    const prov = recording({ bodies: bodies(2) });
    prov.override.fetchPart = async (req, s) => {
      const r = await prov.inner.fetchPart(req, s);
      if (!r.ok) return r;
      const v = r.value;
      return { ok: true, value: { ...v, records: v.records.map((x) => ({ ...x, ordinal: x.ordinal + 50 })) } } as ProviderResult<FetchPartResult>;
    };
    const j = await triggered(prov);
    expect((await ingestOnce(prov, j)).kind).toBe("ingest_continue");
    expect(await ingestToEnd(prov, j, {}, {}, 2_000)).toMatchObject({ kind: "failed", code: "payload_invalid" });
    expect(await snap(j.snapshotId)).toMatchObject({ status: "failed" });
  });

  it("a D1 error during ingest (row 10) fails closed with a hold; the job still fails", async () => {
    const prov = recording({ bodies: bodies(2) });
    const j = await triggered(prov);
    // first delivery: ready, then a transient download error (snapshot stays ready, job rescheduled)
    prov.override.fetchPart = async () => err("transient", "http_503");
    expect((await ingestOnce(prov, j)).kind).toBe("ingest_continue");
    delete prov.override.fetchPart;
    const brokenBatch = new Proxy(db, {
      get(t, p) {
        if (p === "batch") return async () => { throw new Error("D1_ERROR: unavailable"); };
        const v = Reflect.get(t, p);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    const r = await ingestToEnd(prov, j, { db: brokenBatch }, {}, 2_000);
    expect(r).toMatchObject({ kind: "failed", code: "ingest_failed", effects: { held: true, jobFailed: true } });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held" });
    expect((await snap(j.snapshotId))?.status).toBe("ready"); // failListing could not run either: never ingested, L12 covers
    expect(await jobRow(j.jobId)).toMatchObject({ status: "failed", last_error_code: "ingest_failed" });
  });
});

describe("reconcile ordering, fail-closed and alerts", () => {
  it("reconcile is invoked only on an ingested snapshot (spy), never on failure paths", async () => {
    const seen: string[] = [];
    const spy: typeof reconcile = async (ctx, k, n) => {
      seen.push((await readDeliveryEvidence(db, k.entryId))?.snapshotStatus ?? "missing");
      return reconcile(ctx, k, n);
    };
    const ok = recording({ bodies: bodies(2), pollsUntilReady: 1 });
    const j = await triggered(ok);
    await ingestToEnd(ok, j, { budget: { reconcile: spy } });
    await ingestToEnd(ok, j, { budget: { reconcile: spy } });
    const bad = recording({ terminal: "failed" });
    const k = await triggered(bad);
    await ingestToEnd(bad, k, { budget: { reconcile: spy } });
    expect(seen).toEqual(["ingested"]);
  });

  it("reconcile error => reconcile_pending (never success); the entry stays reserved and L13 recovers it", async () => {
    const prov = recording({ bodies: bodies(2) });
    const j = await triggered(prov);
    const r = await ingestToEnd(prov, j, { budget: { reconcile: async () => { throw new Error("D1 down"); } } });
    expect(r).toMatchObject({ kind: "reconcile_pending", deliveredUnits: 2 });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "reserved" });
    await sweepOrphansAndTerminal(w.ctx, P, KEY);
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "reconciled", units_consumed: 2 });
  });

  it("autoTrip error => reconcile_pending (fail closed)", async () => {
    const prov = recording({ bodies: bodies(1) });
    const j = await triggered(prov);
    const r = await ingestToEnd(prov, j, { budget: { autoTrip: async () => { throw new Error("unavailable"); } } });
    expect(r.kind).toBe("reconcile_pending");
  });

  it("delivered > estimated: one bounded, secret-free alert; consumed recorded uncapped", async () => {
    // 100 array entries delivered (3 usable records, 97 non-objects), estimate 80
    const prov = recording({ bodies: [...bodies(3), ...Array.from({ length: 97 }, () => 0)] });
    prov.override.poll = async (run, s) => {
      const r = await prov.inner.poll(run, s);
      return r.ok ? { ok: true, value: { ...r.value, providerMessage: `${SENTINEL} https://example.invalid/x?token=${SENTINEL}` } } : r;
    };
    const j = await triggered(prov);
    const r = await ingestToEnd(prov, j);
    expect(r).toMatchObject({ kind: "completed", deliveredUnits: 100, alert: { entryId: j.snapshotId, estimated: 80, delivered: 100, overBy: 20 } });
    if (r.kind !== "completed" || r.alert === null) throw new Error("no alert");
    expect(Object.keys(r.alert).sort()).toEqual(["delivered", "entryId", "estimated", "overBy"]);
    const alerts = w.logs.filter((l) => l.event === "delivered_exceeds_estimate");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.fields).toEqual({ entryId: j.snapshotId, estimated: 80, delivered: 100, overBy: 20 });
    const ref = (await snap(j.snapshotId))?.provider_ref as string;
    expect(JSON.stringify(r)).not.toContain(SENTINEL);
    expect(JSON.stringify(r)).not.toContain(ref);
    expect(JSON.stringify(alerts)).not.toContain(ref);
    expect(JSON.stringify(w.logs)).not.toContain(SENTINEL);
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ units_consumed: 100 });
  });
});

describe("kill switch (F1, option B) and auto-trip", () => {
  // F1 supersedes section 10 "in-flight runs continue": the WHOLE effective switch (config live gate + runtime flag
  // scraping_enabled + external_trip + the entry's period not tripped) stops every provider request of a run with a ref.
  async function expectHeld(j: Job, prov: Recording, reason: string, over: Partial<StageDeps> = {}): Promise<void> {
    const c = await reclaim(w, j, 10_000);
    const r = await runIngestStage(deps(w, prov, over), ingestInput(c));
    expect(r).toMatchObject({ kind: "blocked_provider_disabled", reason, providerCalls: 0, effects: { held: true, jobFailed: true } });
    expect(r.statements).toBeLessThanOrEqual(45);
    expect(prov.counts).toEqual({ start: 1, poll: 0, fetchPart: 0 });
    expect((await snap(j.snapshotId))?.provider_ref).toBeTruthy();
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held", reason: "provider_disabled" });
    expect(await db.prepare("SELECT status, last_error_message FROM jobs WHERE job_id = ?1").bind(j.jobId).first()).toEqual({ status: "failed", last_error_message: "provider_disabled" });
    expect(await searchRow(j.searchId)).toMatchObject({ status: "failed" });
  }

  it("F1: runtime flag scraping_enabled = 0 (config open) => held as runtime_flag_off, zero provider requests", async () => {
    const prov = recording({ bodies: bodies(2) });
    const j = await triggered(prov);
    await db.prepare("UPDATE runtime_flags SET value = 0 WHERE flag = 'scraping_enabled'").run(); // no ledger helper for this flag
    await expectHeld(j, prov, "runtime_flag_off");
  });

  it("F1: external trip (config open) => held as external_trip", async () => {
    const prov = recording({ bodies: bodies(2) });
    const j = await triggered(prov);
    await setExternalTrip(w.ctx, "test");
    await expectHeld(j, prov, "external_trip");
  });

  it("F1: the entry's period tripped (config open) => held as period_tripped; new triggers do not start either", async () => {
    const prov = recording({ bodies: bodies(2) });
    const j = await triggered(prov);
    await tripPeriod(w.ctx, P, KEY, "test");
    await expectHeld(j, prov, "period_tripped");
    const k = await mkJob(w);
    const t = await runTriggerStage(deps(w, prov), triggerInput(k, await claim(w, k)));
    expect(t.providerCalled).toBe(false);
    expect(prov.counts.start).toBe(1);
  });

  it("F1: the flags read failing (injected D1 error) => switch_unreadable => held", async () => {
    const prov = recording({ bodies: bodies(2) });
    const j = await triggered(prov);
    const failing = {
      prepare: (sql: string) => {
        if (/FROM runtime_flags/.test(sql)) throw new Error("injected flags failure");
        return db.prepare(sql);
      },
      batch: (st: D1PreparedStatement[]) => db.batch(st),
      exec: (q: string) => db.exec(q),
      dump: () => db.dump(),
    } as unknown as typeof db;
    await expectHeld(j, prov, "switch_unreadable", { db: failing, ledgerCtx: { ...w.ctx, db: failing } });
  });

  it("F1: every component open => polling proceeds and the run completes", async () => {
    const prov = recording({ bodies: bodies(2) });
    const j = await triggered(prov);
    expect(await ingestToEnd(prov, j)).toMatchObject({ kind: "completed", deliveredUnits: 2 });
    expect(prov.counts.poll).toBe(1);
  });

  it("F1: config gate CLOSED on a triggered run => blocked_provider_disabled: zero poll/fetch, ref kept, entry held (never released), job + search failed", async () => {
    for (const env of [{ SCRAPING_ENABLED: "false" }, { SCRAPING_ENABLED: "TRUE" }, { SCRAPING_ENABLED: " true" }, {}]) {
      const prov = recording({ bodies: bodies(2) });
      const j = await triggered(prov);
      const closedCfg = readProviderConfig(env, { liveTransportEnabled: true });
      const c = await reclaim(w, j, 10_000);
      const r = await runIngestStage(deps(w, prov, { config: closedCfg }), ingestInput(c));
      expect(r).toMatchObject({ kind: "blocked_provider_disabled", reason: "config_closed", configReason: "scraping_disabled", providerCalls: 0, effects: { held: true, jobFailed: true, listingFailed: true } });
      expect(prov.counts).toEqual({ start: 1, poll: 0, fetchPart: 0 });
      expect((await snap(j.snapshotId))?.provider_ref).toBeTruthy();
      expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held", units_consumed: 0, units_reserved: 0, reason: "provider_disabled" });
      const job = await db.prepare("SELECT status, last_error_code, last_error_message FROM jobs WHERE job_id = ?1").bind(j.jobId).first();
      // the distinct F1 code (migration 0002), not a technical internal_error
      expect(job).toEqual({ status: "failed", last_error_code: "provider_disabled", last_error_message: "provider_disabled" });
      expect(await searchRow(j.searchId)).toMatchObject({ status: "failed" });
    }
  });

  it("F1: config gate closed after a partial ingest (ready) => hold with seenUnits = persisted delivered_units; no fetch; live transport missing also closes", async () => {
    const prov = recording({ bodies: bodies(30) });
    const j = await triggered(prov);
    const r1 = await ingestOnce(prov, j, {}, { maxPartsPerInvocation: 1 });
    expect(r1.kind).toBe("ingest_continue");
    const delivered = (await snap(j.snapshotId))?.delivered_units ?? -1;
    expect(delivered).toBeGreaterThan(0);
    const fetches = prov.counts.fetchPart;
    const noTransport = readProviderConfig({ SCRAPING_ENABLED: "true" }); // liveTransportEnabled missing
    const c = await reclaim(w, j, 2_000);
    const r = await runIngestStage(deps(w, prov, { config: noTransport }), ingestInput(c));
    expect(r).toMatchObject({ kind: "blocked_provider_disabled", reason: "config_closed", configReason: "live_transport_disabled", providerCalls: 0 });
    expect(prov.counts.fetchPart).toBe(fetches);
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held", units_consumed: delivered });
    const row = await snap(j.snapshotId);
    expect(row?.provider_ref).toBeTruthy();
    expect(row?.status).not.toBe("ingested");
    expect(await jobRow(j.jobId)).toMatchObject({ status: "failed" });
  });

  it("F1: a stale claim with a closed gate writes nothing (lease re-proved before the hold)", async () => {
    const prov = recording({ bodies: bodies(2) });
    const j = await triggered(prov);
    const stale = await reclaim(w, j, 10_000);
    await reclaim(w, j, 61_000); // newer claim
    const r = await runIngestStage(deps(w, prov, { config: readProviderConfig({ SCRAPING_ENABLED: "false" }) }), ingestInput(stale));
    expect(r).toMatchObject({ kind: "refused" });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "reserved" });
    expect(await jobRow(j.jobId)).toMatchObject({ status: "running" });
    expect(prov.counts.poll).toBe(0);
  });

  it("4 delivered + 1 legit empty: no trip; a 5th consecutive legit empty after 4 more trips empty_streak and stops new triggers", async () => {
    for (let i = 0; i < 4; i++) {
      const p = recording({ bodies: bodies(78) });
      const j = await triggered(p);
      expect(await ingestToEnd(p, j)).toMatchObject({ kind: "completed", tripped: false });
    }
    const e = recording({ bodies: [] });
    const je = await triggered(e);
    expect(await ingestToEnd(e, je)).toMatchObject({ kind: "completed", tripped: false });
    expect((await autoTrip(w.ctx, P, KEY)).trip).toBe(false);

    for (let i = 0; i < 4; i++) {
      const p = recording({ bodies: [] });
      const j = await triggered(p);
      const r = await ingestToEnd(p, j);
      expect(r).toMatchObject({ kind: "completed", tripped: i === 3 });
      if (i === 3 && r.kind === "completed") expect(r.tripReasons).toContain("empty_streak");
    }
    const after = recording();
    const k = await mkJob(w);
    const t = await runTriggerStage(deps(w, after), triggerInput(k, await claim(w, k)));
    expect(t).toMatchObject({ kind: "refused", reason: "scraping_disabled", providerCalled: false });
    expect(after.counts.start).toBe(0);
  });
});

describe("stale invocations (lease lost between the binding read and the writes) write nothing", () => {
  async function snapshotOfWorld(j: Job) {
    return { snap: await snap(j.snapshotId), entry: await entry(P, KEY, j.snapshotId), search: await searchRow(j.searchId) };
  }
  /** The provider call takes longer than the 60 s lease; optionally a newer claim takes the job meanwhile. */
  const slow = <T>(j: Job, value: T, newer: boolean) => async (): Promise<T> => {
    w.clock.advance(61_000);
    if (newer) expect(await claimJob(db, w.clock, j.jobId)).not.toBeNull();
    return value;
  };

  it.each([
    ["ready -> markReady refused", { status: "ready", providerMessage: null }, true],
    ["running -> reschedule refused", { status: "running", providerMessage: null }, true],
    ["failed -> failRun refused (newer claim)", { status: "failed", providerMessage: null }, true],
    ["canceled -> failRun refused (lease merely expired)", { status: "canceled", providerMessage: null }, false],
  ])("poll %s", async (_n, value, newer) => {
    const prov = recording({ bodies: bodies(2) });
    const j = await triggered(prov);
    prov.override.poll = slow(j, { ok: true, value } as ProviderResult<PollResult>, newer);
    const before = await snapshotOfWorld(j);
    const r = await ingestOnce(prov, j);
    expect(r).toMatchObject({ kind: "refused", reason: "lease_lost" });
    expect(await snapshotOfWorld(j)).toEqual(before);
    expect(prov.counts.fetchPart).toBe(0);
    expect(await jobRow(j.jobId)).toMatchObject({ status: "running", last_error_code: null }); // newer claim or expired lease, never failed
  });

  it("download error after the lease was lost: no hold, no failListing, no failJob", async () => {
    const prov = recording({ bodies: bodies(2) });
    const j = await triggered(prov);
    // reach ready in a first delivery whose download fails transiently
    prov.override.fetchPart = async () => err("transient", "http_503");
    expect((await ingestOnce(prov, j)).kind).toBe("ingest_continue");
    prov.override.fetchPart = async () => {
      w.clock.advance(61_000);
      await claimJob(db, w.clock, j.jobId);
      throw new Error("connection reset");
    };
    const before = await snapshotOfWorld(j);
    expect(await ingestOnce(prov, j, {}, {}, 2_000)).toMatchObject({ kind: "refused", reason: "lease_lost" });
    expect(await snapshotOfWorld(j)).toEqual(before);
    expect((await jobRow(j.jobId))?.last_error_code).toBeNull();
  });
});

describe("input and delay hardening", () => {
  it.each([[Number.NaN], [0], [-3], [1.5]])("maxPartsPerInvocation %s falls back to the default and still completes", async (v) => {
    const prov = recording({ bodies: bodies(3) });
    const j = await triggered(prov);
    expect(await ingestToEnd(prov, j, {}, { maxPartsPerInvocation: v, partSize: v })).toMatchObject({ kind: "completed", deliveredUnits: 3 });
  });

  it("a provider Retry-After on poll is capped at 15 minutes", async () => {
    const prov = recording();
    prov.override.poll = async () => err("rate_limited", "http_429", 10 * 3_600_000);
    const j = await triggered(prov);
    expect(await ingestOnce(prov, j)).toMatchObject({ kind: "poll_again", delaySeconds: 900 });
  });
});

describe("lease renewal between parts (M1) and resume confirmation (L2)", () => {
  it("a download that outlives the lease while another consumer claims the job writes NOTHING", async () => {
    const prov = recording({ bodies: bodies(3) });
    const j = await triggered(prov);
    prov.override.fetchPart = async () => err("transient", "http_503");
    expect((await ingestOnce(prov, j)).kind).toBe("ingest_continue"); // ready, nothing ingested yet
    const before = { snap: await snap(j.snapshotId), entry: await entry(P, KEY, j.snapshotId), search: await searchRow(j.searchId) };
    prov.override.fetchPart = async (req, s) => {
      const r = await prov.inner.fetchPart(req, s);
      w.clock.advance(61_000);
      expect(await claimJob(db, w.clock, j.jobId)).not.toBeNull(); // consumer B
      return r;
    };
    const r = await ingestOnce(prov, j, {}, {}, 2_000);
    expect(r).toMatchObject({ kind: "refused", reason: "lease_lost" });
    expect({ snap: await snap(j.snapshotId), entry: await entry(P, KEY, j.snapshotId), search: await searchRow(j.searchId) }).toEqual(before);
    expect((await snap(j.snapshotId))?.records_ingested).toBe(0);
    expect(await jobRow(j.jobId)).toMatchObject({ status: "running", last_error_code: null });
  });

  it("a slow but valid download (within the lease) still completes", async () => {
    const prov = recording({ bodies: bodies(3) });
    const j = await triggered(prov);
    prov.override.fetchPart = async (req, s) => {
      w.clock.advance(30_000);
      return prov.inner.fetchPart(req, s);
    };
    expect(await ingestToEnd(prov, j)).toMatchObject({ kind: "completed", deliveredUnits: 3 });
  });

  it("crash after a stale writer lowered parts_total to parts_done: the next delivery does NOT finalize a truncated listing", async () => {
    const prov = recording({ bodies: bodies(5) });
    const j = await triggered(prov);
    expect((await ingestOnce(prov, j, {}, { partSize: 2, maxPartsPerInvocation: 1 })).kind).toBe("ingest_continue");
    const s1 = await snap(j.snapshotId);
    expect(s1).toMatchObject({ records_ingested: 2, parts_done: 1 });
    // stale consumer A wrote parts_total = parts_done (a false "final part counted" marker), then B crashed
    await recordPartsTotal(db, j.snapshotId, 1);
    expect(await snap(j.snapshotId)).toMatchObject({ parts_done: 1, parts_total: 1 });
    const next = await ingestOnce(prov, j, {}, { partSize: 2, maxPartsPerInvocation: 1 }, 2_000);
    expect(next.kind).toBe("ingest_continue");
    expect((await snap(j.snapshotId))?.status).toBe("ready"); // not finalized at 2 records
    const done = await ingestToEnd(prov, j, {}, { partSize: 2, maxPartsPerInvocation: 1 }, 2_000);
    expect(done).toMatchObject({ kind: "completed", deliveredUnits: 5 });
    expect(await snap(j.snapshotId)).toMatchObject({ status: "ingested", records_ingested: 5 });
    expect((await db.prepare("SELECT products_total FROM searches WHERE search_id = ?1").bind(j.searchId).first<{ products_total: number }>())?.products_total).toBe(5);
  });

  it("a genuinely complete resume is confirmed by the provider (nothing beyond the offset) and finalized without new writes", async () => {
    const prov = recording({ bodies: bodies(2) });
    const j = await triggered(prov);
    // one part per delivery: the final part lands first, a later delivery confirms with the provider and finalizes
    let r = await ingestOnce(prov, j, {}, { partSize: 2, maxPartsPerInvocation: 1 });
    for (let i = 0; i < 5 && r.kind === "ingest_continue"; i++) r = await ingestOnce(prov, j, {}, { partSize: 2, maxPartsPerInvocation: 1 }, 2_000);
    expect(r).toMatchObject({ kind: "completed", deliveredUnits: 2 });
    expect(await snap(j.snapshotId)).toMatchObject({ records_ingested: 2, parts_done: 1, parts_total: 1 });
  });
});
