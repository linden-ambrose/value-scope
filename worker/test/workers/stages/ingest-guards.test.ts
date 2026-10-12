// Regression tests for guards that were correct but untested (independent QA): D7 (both periods), D8 (flag re-check between
// download parts), QA minor 2(b) (re-check for the first part after the poll in the same delivery), D4 (priorStatements).
// Each assertion fails when the named guard is removed.
import type { EpochMs } from "@valuescope/contracts";
import { createSearchAndJob } from "../../../src/db/search";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tripPeriod } from "../../../src/db/ledger";
import { MAX_PRIOR_STATEMENTS, runIngestStage } from "../../../src/stages/ingest";
import { runTriggerStage } from "../../../src/stages/trigger";
import { entry, openReady, restoreFlags, at } from "../db/ledger-helpers";
import {
  KEY, MIN, P, claim, db, deps, fakeBody, ingestInput, meter, uid, reclaim, recording, resetWorld, snap, triggerInput, type Job, type Recording, type World,
} from "./stage-fixtures";

let w: World;
const fetchGuard = vi.mocked(globalThis.fetch);
beforeEach(async () => {
  await restoreFlags();
  w = await resetWorld();
  fetchGuard.mockClear();
});
afterEach(async () => {
  expect(fetchGuard).not.toHaveBeenCalled();
  await restoreFlags();
});
afterAll(restoreFlags);

const bodies = (n: number) => Array.from({ length: n }, (_, i) => fakeBody(i + 1));
/** Like the fixture mkJob, with a configurable job deadline (the month-crossing runs outlive the default 30 minutes). */
async function mkJob(world: World, pages: 1 | 2 | 3 | 4 | 5, deadlineMs: number): Promise<Job> {
  const searchId = uid("srch-stg");
  const jobId = uid("ledt-stg-job");
  const q = uid("protein bars");
  const now = Number(world.clock.now());
  const r = await createSearchAndJob(db, {
    searchId, jobId, searchKey: `US|${q}|${pages}`, queryKey: `US|${q}`, marketplace: "US", queryNormalized: q, queryDisplay: q,
    pagesRequested: pages, previousSearchId: null, now: now as EpochMs, deadlineAt: (now + deadlineMs) as EpochMs,
  });
  if (!r.created) throw new Error("search not created");
  return { searchId, jobId, snapshotId: uid("ledt-stg-snap"), pages };
}
const flagOff = () => db.prepare("UPDATE runtime_flags SET value = 0 WHERE flag = 'scraping_enabled'").run();

async function triggered(prov: Recording, pages: 1 | 2 | 3 | 4 | 5 = 1, deadlineMs = 30 * MIN): Promise<Job> {
  const j = await mkJob(w, pages, deadlineMs);
  const r = await runTriggerStage(deps(w, prov), triggerInput(j, await claim(w, j)));
  expect(r.kind).toBe("triggered");
  return j;
}

describe("D7: the effective switch checks BOTH the entry's period and the current period", () => {
  const JUNE = "2032-06";
  /** Triggered in May (entry period KEY), then the clock crosses into June with June's period row open. */
  async function acrossMonths() {
    w.clock.advance(at("2032-05-31T22:30:00Z") - at("2032-05-12T12:00:00Z"));
    const prov = recording({ bodies: bodies(2) });
    const j = await triggered(prov, 1, 4 * 60 * MIN);
    w.clock.advance(100 * MIN); // 00:10 on June 1st
    expect(await openReady(w.ctx, P)).toBe(JUNE);
    return { prov, j };
  }
  async function run(prov: Recording, j: Job) {
    const c = await reclaim(w, j, 10_000);
    return runIngestStage(deps(w, prov), ingestInput(c, { pollWindowMs: 4 * 60 * MIN })); // the clock crossed the month boundary
  }

  it("control: neither period tripped => the run polls", async () => {
    const { prov, j } = await acrossMonths();
    const r = await run(prov, j);
    expect(r.kind).not.toBe("blocked_provider_disabled");
    expect(prov.counts.poll).toBe(1);
  });

  it("entry period (May) open, CURRENT period (June) tripped => held period_tripped, no provider call", async () => {
    const { prov, j } = await acrossMonths();
    await tripPeriod(w.ctx, P, JUNE, "test");
    const r = await run(prov, j);
    expect(r).toMatchObject({ kind: "blocked_provider_disabled", reason: "period_tripped", providerCalls: 0 });
    expect(prov.counts).toEqual({ start: 1, poll: 0, fetchPart: 0 });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held" });
  });

  it("ENTRY period (May) tripped, current period (June) open => held period_tripped, no provider call", async () => {
    const { prov, j } = await acrossMonths();
    await tripPeriod(w.ctx, P, KEY, "test");
    const r = await run(prov, j);
    expect(r).toMatchObject({ kind: "blocked_provider_disabled", reason: "period_tripped", providerCalls: 0 });
    expect(prov.counts).toEqual({ start: 1, poll: 0, fetchPart: 0 });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held" });
  });
});

describe("D8: runtime flags are re-checked before every provider request after the first of a delivery", () => {
  it("scraping_enabled flipped to 0 after part 1 of a multi-part download => held with exactly the calls so far", async () => {
    const prov = recording({ bodies: bodies(6) });
    const j = await triggered(prov);
    // delivery 1: poll + part 1, then continue (open flags)
    const c1 = await reclaim(w, j, 10_000);
    expect(await runIngestStage(deps(w, prov), ingestInput(c1, { partSize: 1, maxPartsPerInvocation: 1 }))).toMatchObject({ kind: "ingest_continue" });
    expect(prov.counts).toEqual({ start: 1, poll: 1, fetchPart: 1 });
    // delivery 2: part 2 contains only unusable entries (rawCount 2, no records), so it costs the minimum of 4 statements and
    // the next part still fits the soft stop (under the real constants a part with records never leaves room for a second part
    // in the same delivery). The flag flips during that download; part 3 must not be requested.
    prov.override.fetchPart = async () => {
      await flagOff();
      return { ok: true, value: { records: [], rawCount: 2, dropped: 2, hasMore: true, emptyPages: [] } };
    };
    const c2 = await reclaim(w, j, 2_000);
    const r = await runIngestStage(deps(w, prov), ingestInput(c2, { partSize: 2, maxPartsPerInvocation: 5 }));
    expect(r).toMatchObject({ kind: "blocked_provider_disabled", reason: "runtime_flag_off", providerCalls: 1, effects: { held: true, jobFailed: true } });
    expect(prov.counts).toEqual({ start: 1, poll: 1, fetchPart: 2 });
    expect(await snap(j.snapshotId)).toMatchObject({ status: "failed", records_ingested: 3 });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held" });
  });

  it("QA minor 2(b): flag flipped by the poll response => the first part right after markReady is NOT requested", async () => {
    const prov = recording({ bodies: bodies(3) });
    const j = await triggered(prov);
    const inner = prov.inner;
    prov.override.poll = async (run, signal) => {
      const out = await inner.poll(run, signal);
      await flagOff();
      return out;
    };
    const c = await reclaim(w, j, 10_000);
    const r = await runIngestStage(deps(w, prov), ingestInput(c));
    expect(r).toMatchObject({ kind: "blocked_provider_disabled", reason: "runtime_flag_off", providerCalls: 1 });
    expect(prov.counts).toEqual({ start: 1, poll: 1, fetchPart: 0 });
    expect(await snap(j.snapshotId)).toMatchObject({ status: "failed", delivered_units: 0 });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held" });
  });
});

describe("D4: priorStatements above MAX_PRIOR_STATEMENTS or not a safe integer => refused, zero statements, zero calls", () => {
  for (const [label, prior] of [["11", MAX_PRIOR_STATEMENTS + 1], ["NaN", Number.NaN], ["-1", -1], ["Infinity", Infinity]] as const) {
    it(`priorStatements ${label}`, async () => {
      const prov = recording({ bodies: bodies(2) });
      const j = await triggered(prov);
      const m = meter();
      const c = await reclaim(w, j, 10_000);
      const r = await runIngestStage(deps(w, prov, { db: m.db }), ingestInput(c, { priorStatements: prior }));
      expect(r).toEqual({ kind: "refused", reason: "statement_budget", providerCalls: 0, statements: 0 });
      expect(m.count).toBe(0);
      expect(prov.counts).toEqual({ start: 1, poll: 0, fetchPart: 0 });
      expect(await snap(j.snapshotId)).toMatchObject({ status: "triggered" });
    });
  }
  it("control: priorStatements = MAX_PRIOR_STATEMENTS is accepted", async () => {
    const prov = recording({ bodies: bodies(2) });
    const j = await triggered(prov);
    const c = await reclaim(w, j, 10_000);
    const r = await runIngestStage(deps(w, prov), ingestInput(c, { priorStatements: MAX_PRIOR_STATEMENTS }));
    expect(r.kind).not.toBe("refused");
  });
});

describe("transport deny while the gate is open: an F1 hold, never a provider or download failure", () => {
  const DENY = { ok: false as const, error: { kind: "permanent" as const, code: "live_calls_disabled", retryAfterMs: null, httpStatus: null } };

  it("trigger: a denied start releases (nothing was sent), fails as capacity (scraping disabled), never trigger_rejected", async () => {
    const prov = recording({ bodies: bodies(1) });
    prov.override.start = async () => DENY;
    const j = await mkJob(w, 1, 30 * MIN);
    const r = await runTriggerStage(deps(w, prov), triggerInput(j, await claim(w, j)));
    expect(r).toMatchObject({ kind: "rejected", code: "live_calls_disabled", released: true, next: { action: "fail", code: "search_capacity_reached" } });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "released" });
  });

  it("poll: denied => held (ref + reservation kept), no stage_attempts burned, repeated delivery stays held", async () => {
    const prov = recording({ bodies: bodies(1) });
    const j = await triggered(prov);
    prov.override.poll = async () => DENY;
    const r = await runIngestStage(deps(w, prov), ingestInput(await reclaim(w, j, 10_000)));
    expect(r).toMatchObject({ kind: "blocked_provider_disabled", providerCalls: 0, effects: { held: true, jobFailed: true } });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held", reason: "provider_disabled" });
    expect(await snap(j.snapshotId)).toMatchObject({ status: "triggered" });
    expect(prov.counts.start).toBe(1);
  });

  it("download: denied after ready => held, not download_failed; nothing consumed or released", async () => {
    const prov = recording({ bodies: bodies(1) });
    const j = await triggered(prov);
    prov.override.fetchPart = async () => DENY;
    const r = await runIngestStage(deps(w, prov), ingestInput(await reclaim(w, j, 10_000)));
    expect(r).toMatchObject({ kind: "blocked_provider_disabled", effects: { held: true, jobFailed: true } });
    const e = await entry(P, KEY, j.snapshotId);
    expect(e).toMatchObject({ state: "uncertain_held", reason: "provider_disabled" });
  });
});
