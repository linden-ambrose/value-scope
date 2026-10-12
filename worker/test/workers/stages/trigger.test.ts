// Trigger stage: admission order (gate -> prepareTrigger -> consume -> start), refusals, outcome mapping (rows 1-4),
// forged/reused triggers, crash points and duplicate deliveries. Fake providers only; zero network.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareTrigger, type PrepareTriggerResult, type ReservedTrigger } from "../../../src/db/jobs";
import { holdUncertain, release, releaseOrphans, reserve, seed, setExternalTrip, tripPeriod } from "../../../src/db/ledger";
import type { StartResult } from "../../../src/internal/providers";
import { runTriggerStage } from "../../../src/stages/trigger";
import { readProviderConfig } from "../../../src/providers/config";
import { createTriggerStageForTests } from "../../../src/stages/testing";
import { entry, restoreFlags } from "../db/ledger-helpers";
import {
  KEY, MIN, P, claim, db, deps, err, jobRow, mkJob, recording, reclaim, resetWorld, snap, snapCount, triggerInput, uid, type Job, type World,
} from "./stage-fixtures";
import type { ClaimedJob } from "../../../src/db/jobs";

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

const key = (j: Job) => ({ provider: P, periodKey: KEY, entryId: j.snapshotId });

describe("refused reservations: zero provider calls and no snapshot row", () => {
  type Setup = (j: Job, c: ClaimedJob) => Promise<{ input?: Partial<Parameters<typeof triggerInput>[2]>; claim?: ClaimedJob }>;
  const cases: [string, number, Setup][] = [
    ["tripped period", 1, async () => { await tripPeriod(w.ctx, P, KEY, "test"); return {}; }],
    ["external_trip", 1, async () => { await setExternalTrip(w.ctx, "test"); return {}; }],
    ["runtime scraping flag off", 1, async () => { await db.prepare("UPDATE runtime_flags SET value = 0 WHERE flag = 'scraping_enabled'").run(); return {}; }],
    ["class share limit", 5, async () => { await seed(w.ctx, P, KEY, uid("seed"), 3000, "opening"); return { input: { queryClass: "public_new" } }; }],
    ["allowance exhausted", 5, async () => { await seed(w.ctx, P, KEY, uid("seed"), 4400, "opening"); return {}; }],
    ["released existing entry", 1, async (j) => {
      await reserve(w.ctx, { provider: P, snapshotId: j.snapshotId, searchId: j.searchId, units: 80, queryClass: "curated", configEnabled: true });
      expect(await release(w.ctx, key(j), "test")).toBe(true);
      return {};
    }],
    ["held (uncertain) existing entry", 1, async (j) => {
      await reserve(w.ctx, { provider: P, snapshotId: j.snapshotId, searchId: j.searchId, units: 80, queryClass: "curated", configEnabled: true });
      expect(await holdUncertain(w.ctx, key(j), "test")).toBe(true);
      return {};
    }],
    ["reused entry with fewer units", 2, async (j) => {
      await reserve(w.ctx, { provider: P, snapshotId: j.snapshotId, searchId: j.searchId, units: 80, queryClass: "curated", configEnabled: true });
      return {};
    }],
    ["entry of a different search", 1, async (j) => {
      const other = await mkJob(w);
      await reserve(w.ctx, { provider: P, snapshotId: j.snapshotId, searchId: other.searchId, units: 80, queryClass: "curated", configEnabled: true });
      return {};
    }],
    ["wrong search in the request", 1, async () => { const other = await mkJob(w); return { input: { searchId: other.searchId } }; }],
    ["stale claim (older attempts)", 1, async (_j, c) => ({ claim: { ...c, attempts: c.attempts - 1 } })],
    ["lease expired", 1, async () => { w.clock.advance(61_000); return {}; }],
    ["search failed", 1, async (j) => {
      await db.prepare("UPDATE searches SET status = 'failed', failure_code = 'internal_error', listing_stage = 'failed', nutrition_stage = 'skipped', completed_at = 1 WHERE search_id = ?1").bind(j.searchId).run();
      return {};
    }],
  ];

  it.each(cases)("%s", async (_name, pages, setup) => {
    const prov = recording();
    const j = await mkJob(w, pages as 1 | 2 | 5);
    const c = await claim(w, j);
    const s = await setup(j, c);
    const r = await runTriggerStage(deps(w, prov), triggerInput(j, s.claim ?? c, s.input ?? {}));
    expect(r.providerCalled).toBe(false);
    expect(r.kind).toBe("refused");
    expect(prov.counts).toEqual({ start: 0, poll: 0, fetchPart: 0 });
    expect(await snap(j.snapshotId)).toBeNull();
  });

  it("the shadows_done = 0 boundary refusal (period_boundary) makes no call", async () => {
    await db.prepare("UPDATE budget_periods SET shadows_done = 0 WHERE provider = ?1 AND period_key = ?2").bind(P, KEY).run();
    w.clock.set(Date.parse("2032-05-01T00:05:00Z"));
    const prov = recording();
    const j = await mkJob(w);
    const c = await claim(w, j);
    const r = await runTriggerStage(deps(w, prov), triggerInput(j, c));
    expect(r).toMatchObject({ kind: "refused", reason: "period_boundary", providerCalled: false });
    expect(prov.counts.start).toBe(0);
    expect(await snapCount()).toBe(0);
  });
});

describe("forged, cloned, spread and reused triggers", () => {
  it.each([
    ["spread", (t: ReservedTrigger) => ({ ...t })],
    ["structured clone", (t: ReservedTrigger) => structuredClone(t)],
    ["prototype child", (t: ReservedTrigger) => Object.create(t)],
    ["JSON round trip", (t: ReservedTrigger) => JSON.parse(JSON.stringify(t))],
  ])("%s trigger => zero calls", async (_n, forge) => {
    const prov = recording();
    const j = await mkJob(w);
    const c = await claim(w, j);
    const prepare = async (ctx: Parameters<typeof prepareTrigger>[0], req: Parameters<typeof prepareTrigger>[1]): Promise<PrepareTriggerResult> => {
      const real = await prepareTrigger(ctx, req);
      if (!real.ok) throw new Error("prepare refused");
      return { ok: true, trigger: forge(real.trigger) as ReservedTrigger, replayedReservation: false };
    };
    const r = await createTriggerStageForTests(prepare)(deps(w, prov), triggerInput(j, c));
    expect(r).toMatchObject({ kind: "not_reserved", reason: "forged_trigger", providerCalled: false });
    expect(prov.counts.start).toBe(0);
  });

  it("a genuine trigger used twice: the second use is refused (single use)", async () => {
    const prov = recording({ startFailure: { kind: "rate_limited", code: "http_429", retryAfterMs: null, httpStatus: 429 } });
    const j = await mkJob(w);
    const c = await claim(w, j);
    let cached: ReservedTrigger | null = null;
    const prepare = async (ctx: Parameters<typeof prepareTrigger>[0], req: Parameters<typeof prepareTrigger>[1]): Promise<PrepareTriggerResult> => {
      if (cached !== null) return { ok: true, trigger: cached, replayedReservation: true };
      const real = await prepareTrigger(ctx, req);
      if (real.ok) cached = real.trigger;
      return real;
    };
    expect((await createTriggerStageForTests(prepare)(deps(w, prov), triggerInput(j, c))).kind).toBe("rate_limited");
    const again = await createTriggerStageForTests(prepare)(deps(w, prov), triggerInput(j, c));
    expect(again).toMatchObject({ kind: "not_reserved", reason: "consume_refused", providerCalled: false });
    expect(prov.counts.start).toBe(1);
  });

  it("a genuine trigger for a different request is refused (request_mismatch)", async () => {
    const prov = recording();
    const a = await mkJob(w);
    const ca = await claim(w, a);
    const b = await mkJob(w);
    const cb = await claim(w, b);
    const realA = await prepareTrigger(w.ctx, {
      provider: P, claim: { jobId: a.jobId, attempts: ca.attempts, leaseUntil: ca.leaseUntil }, searchId: a.searchId, snapshotId: a.snapshotId,
      pages: 1, units: 80, queryClass: "curated", configEnabled: true,
    });
    if (!realA.ok) throw new Error("prep");
    const r = await createTriggerStageForTests(async () => realA)(deps(w, prov), triggerInput(b, cb));
    expect(r).toMatchObject({ kind: "not_reserved", reason: "request_mismatch" });
    expect(prov.counts.start).toBe(0);
  });
});

describe("outcome mapping (provider-budget 5.4 rows 3-4, queue-lifecycle T6)", () => {
  it("async start: ref stored, job -> poll, entry stays reserved", async () => {
    const prov = recording();
    const j = await mkJob(w);
    const c = await claim(w, j);
    const r = await runTriggerStage(deps(w, prov), triggerInput(j, c));
    expect(r).toMatchObject({ kind: "triggered", providerCalled: true, jobAdvanced: true, next: { action: "poll", delayMs: 10_000 } });
    expect(await snap(j.snapshotId)).toMatchObject({ status: "triggered" });
    expect(await jobRow(j.jobId)).toMatchObject({ status: "waiting", stage: "poll", trigger_attempts: 1 });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "reserved", units_reserved: 80 });
    expect(prov.counts.start).toBe(1);
  });

  it("rate limited: rejected http_429, released, retryAfterMs >= 30 s; a retry under a new snapshot id calls once more", async () => {
    const prov = recording({ startFailure: { kind: "rate_limited", code: "http_429", retryAfterMs: 45_000, httpStatus: 429 } });
    const j = await mkJob(w);
    const c = await claim(w, j);
    const r = await runTriggerStage(deps(w, prov), triggerInput(j, c));
    expect(r).toMatchObject({ kind: "rate_limited", retryAfterMs: 45_000, released: true, next: { action: "retry", delayMs: 45_000 } });
    expect(await snap(j.snapshotId)).toMatchObject({ status: "failed", provider_ref: null });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "released" });
    const short = recording({ startFailure: { kind: "rate_limited", code: "http_429", retryAfterMs: 1_000, httpStatus: 429 } });
    const j2 = await mkJob(w);
    expect(await runTriggerStage(deps(w, short), triggerInput(j2, await claim(w, j2)))).toMatchObject({ retryAfterMs: 30_000 });

    // T6c retry: the job keeps its failed ref-less snapshot; the stage uses the new id, second (and last) trigger attempt
    const ok = recording();
    const c2 = await reclaim(w, j);
    const second = uid("ledt-stg-snap");
    const r2 = await runTriggerStage(deps(w, ok), triggerInput(j, c2, { newSnapshotId: second }));
    expect(r2.kind).toBe("triggered");
    expect(ok.counts.start).toBe(1);
    expect(await jobRow(j.jobId)).toMatchObject({ trigger_attempts: 2 });
  });

  it("permanent (proven rejected): released, fail trigger_rejected", async () => {
    const prov = recording({ startFailure: { kind: "permanent", code: "http_401", retryAfterMs: null, httpStatus: 401 } });
    const j = await mkJob(w);
    const r = await runTriggerStage(deps(w, prov), triggerInput(j, await claim(w, j)));
    expect(r).toMatchObject({ kind: "rejected", code: "http_401", released: true, next: { action: "fail", code: "trigger_rejected" } });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "released" });
  });

  it.each([
    ["outcome_unknown", { unknownOutcome: { created: true } }],
    ["transient (5xx)", { startFailure: { kind: "transient" as const, code: "http_503", retryAfterMs: null, httpStatus: 503 } }],
    ["invalid_payload", { startFailure: { kind: "invalid_payload" as const, code: "bad_json", retryAfterMs: null, httpStatus: 200 } }],
    ["thrown after acceptance", { crashAfterStart: true }],
  ])("%s: HOLD the full estimate, never release", async (_n, script) => {
    const prov = recording(script);
    const j = await mkJob(w);
    const r = await runTriggerStage(deps(w, prov), triggerInput(j, await claim(w, j)));
    expect(r).toMatchObject({ kind: "outcome_unknown", providerCalled: true, held: true, next: { action: "fail", code: "trigger_outcome_unknown" } });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held", units_uncertain: 80, units_reserved: 0 });
    expect(await snap(j.snapshotId)).toMatchObject({ status: "requested", provider_ref: null });
    expect(prov.counts.start).toBe(1);
  });

  it("timeout (aborted, never resolves in time -> rejects): treated as unknown", async () => {
    const prov = recording();
    prov.override.start = async () => { throw new DOMException("timed out", "TimeoutError"); };
    const j = await mkJob(w);
    const r = await runTriggerStage(deps(w, prov), triggerInput(j, await claim(w, j)));
    expect(r).toMatchObject({ kind: "outcome_unknown", cause: "start_thrown", held: true });
  });

  it("sync StartResult is unsupported: records discarded, full estimate held (conservative)", async () => {
    const prov = recording();
    prov.override.start = async () => ({ ok: true, value: { kind: "sync", records: [], evidence: { pagesRequested: 1, evidenceKind: "single_page_request", pageStates: [] } } as unknown as StartResult });
    const j = await mkJob(w);
    const r = await runTriggerStage(deps(w, prov), triggerInput(j, await claim(w, j)));
    expect(r).toMatchObject({ kind: "outcome_unknown", cause: "sync_unsupported", held: true });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held" });
  });

  it("a non-ProviderResult return value is unknown (hold)", async () => {
    const prov = recording();
    prov.override.start = async () => undefined as never;
    const j = await mkJob(w);
    expect(await runTriggerStage(deps(w, prov), triggerInput(j, await claim(w, j)))).toMatchObject({ kind: "outcome_unknown", held: true });
  });

  it("an async ref that cannot be stored (invalid ref) is unknown: hold", async () => {
    const prov = recording();
    prov.override.start = async () => ({ ok: true, value: { kind: "async", run: { provider: P, ref: "bad\nref" } } });
    const j = await mkJob(w);
    expect(await runTriggerStage(deps(w, prov), triggerInput(j, await claim(w, j)))).toMatchObject({ kind: "outcome_unknown", cause: "ref_storage_failed", held: true });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held" });
  });
});

describe("crash points and duplicate deliveries", () => {
  it("crash after reserve, before the snapshot row: no call; the orphan is released by L11 after 10 min", async () => {
    const prov = recording();
    const j = await mkJob(w);
    const c = await claim(w, j);
    const prepare = async (ctx: Parameters<typeof prepareTrigger>[0], req: Parameters<typeof prepareTrigger>[1]): Promise<PrepareTriggerResult> => {
      await reserve(ctx, { provider: req.provider, snapshotId: req.snapshotId, searchId: req.searchId, units: req.units, queryClass: req.queryClass, configEnabled: true });
      throw new Error("worker killed");
    };
    const r = await createTriggerStageForTests(prepare)(deps(w, prov), triggerInput(j, c));
    expect(r).toMatchObject({ kind: "refused", reason: "prepare_failed", providerCalled: false });
    expect(prov.counts.start).toBe(0);
    expect(await snap(j.snapshotId)).toBeNull();
    w.clock.advance(11 * MIN);
    expect(await releaseOrphans(w.ctx, P, KEY)).toEqual([j.snapshotId]);
  });

  it("crash after the snapshot row (requested, no ref): the next delivery holds (T2) and never calls again", async () => {
    const prov = recording();
    const j = await mkJob(w);
    const c = await claim(w, j);
    const pre = await prepareTrigger(w.ctx, {
      provider: P, claim: { jobId: j.jobId, attempts: c.attempts, leaseUntil: c.leaseUntil }, searchId: j.searchId, snapshotId: j.snapshotId,
      pages: 1, units: 80, queryClass: "curated", configEnabled: true,
    });
    expect(pre.ok).toBe(true); // ...killed here, before or during the provider call
    const c2 = await reclaim(w, j);
    const r = await runTriggerStage(deps(w, prov), triggerInput(j, c2));
    expect(r).toMatchObject({ kind: "outcome_unknown", providerCalled: false, cause: "requested_without_ref", held: true });
    expect(prov.counts.start).toBe(0);
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "uncertain_held" });
    // and again: still no call, still held
    const c3 = await reclaim(w, j);
    expect(await runTriggerStage(deps(w, prov), triggerInput(j, c3))).toMatchObject({ kind: "outcome_unknown", providerCalled: false });
    expect(prov.counts.start).toBe(0);
  });

  it("crash after start returned, before recordTriggered: same as unknown (hold), no re-trigger", async () => {
    const prov = recording({ crashAfterStart: true });
    const j = await mkJob(w);
    await runTriggerStage(deps(w, prov), triggerInput(j, await claim(w, j)));
    const c2 = await reclaim(w, j);
    expect(await runTriggerStage(deps(w, prov), triggerInput(j, c2))).toMatchObject({ kind: "outcome_unknown", providerCalled: false });
    expect(prov.counts.start).toBe(1);
    expect(prov.inner.calls.createdRuns).toBe(1);
  });

  it("duplicate delivery of the same claim, sequential and concurrent: exactly one provider.start", async () => {
    const prov = recording();
    const j = await mkJob(w);
    const c = await claim(w, j);
    expect((await runTriggerStage(deps(w, prov), triggerInput(j, c))).kind).toBe("triggered");
    const dup = await runTriggerStage(deps(w, prov), triggerInput(j, c));
    expect(dup.providerCalled).toBe(false);
    expect(prov.counts.start).toBe(1);

    const prov2 = recording();
    const j2 = await mkJob(w);
    const c2 = await claim(w, j2);
    const rs = await Promise.all([1, 2, 3].map(() => runTriggerStage(deps(w, prov2), triggerInput(j2, c2))));
    expect(prov2.counts.start).toBe(1);
    expect(rs.filter((r) => r.kind === "triggered")).toHaveLength(1);
    // a racing duplicate may see the requested row before the ref lands and HOLD it (T2): over-count only, never released
    expect(["reserved", "uncertain_held"]).toContain((await entry(P, KEY, j2.snapshotId))?.state);
    expect(await snap(j2.snapshotId)).toMatchObject({ status: "triggered" });
  });

  it("a duplicate delivery after a stored ref is already_triggered (T1)", async () => {
    const prov = recording();
    const j = await mkJob(w);
    const c = await claim(w, j);
    await runTriggerStage(deps(w, prov), triggerInput(j, c));
    // the job is now in the poll stage; a stale trigger delivery with the job's snapshot id is refused without a call
    const r = await runTriggerStage(deps(w, prov), triggerInput(j, { ...c, snapshotId: j.snapshotId }));
    expect(r).toMatchObject({ kind: "already_triggered", providerCalled: false, next: { action: "poll" } });
    expect(prov.counts.start).toBe(1);
  });

  it("start errors and transport results never leak through: the result has no provider message", async () => {
    const prov = recording();
    prov.override.start = async () => err("transient", "SENTINEL-SECRET-7f3a9c");
    const j = await mkJob(w);
    const r = await runTriggerStage(deps(w, prov), triggerInput(j, await claim(w, j)));
    expect(JSON.stringify(r)).not.toContain("SENTINEL");
    expect(JSON.stringify(w.logs)).not.toContain("SENTINEL");
  });

  it("T1/T2 are decided BEFORE the gate: closed gate + stored ref => already_triggered (poll); closed gate + requested => hold", async () => {
    const prov = recording();
    const closed = readProviderConfig({ SCRAPING_ENABLED: "false" });
    const j = await mkJob(w);
    const c = await claim(w, j);
    expect((await runTriggerStage(deps(w, prov), triggerInput(j, c))).kind).toBe("triggered");
    const r = await runTriggerStage(deps(w, prov, { config: closed }), triggerInput(j, { ...c, snapshotId: j.snapshotId }));
    expect(r).toMatchObject({ kind: "already_triggered", providerCalled: false, next: { action: "poll" } });
    expect(await entry(P, KEY, j.snapshotId)).toMatchObject({ state: "reserved" }); // not failed BY THE TRIGGER STAGE (F1: the ingest stage holds it, see ingest.test)

    const k = await mkJob(w);
    const ck = await claim(w, k);
    const pre = await prepareTrigger(w.ctx, {
      provider: P, claim: { jobId: k.jobId, attempts: ck.attempts, leaseUntil: ck.leaseUntil }, searchId: k.searchId, snapshotId: k.snapshotId,
      pages: 1, units: 80, queryClass: "curated", configEnabled: true,
    });
    expect(pre.ok).toBe(true);
    const ck2 = await reclaim(w, k);
    const h = await runTriggerStage(deps(w, prov, { config: closed }), triggerInput(k, ck2));
    expect(h).toMatchObject({ kind: "outcome_unknown", providerCalled: false, held: true, next: { action: "fail", code: "trigger_outcome_unknown" } });
    expect(await entry(P, KEY, k.snapshotId)).toMatchObject({ state: "uncertain_held" });
    expect(prov.counts.start).toBe(1);
  });
});

describe("bounds", () => {
  it("T6c: after two rate-limited attempts the third delivery is trigger_retries_exhausted with no call", async () => {
    const prov = recording({ startFailure: { kind: "rate_limited", code: "http_429", retryAfterMs: null, httpStatus: 429 } });
    const j = await mkJob(w);
    expect((await runTriggerStage(deps(w, prov), triggerInput(j, await claim(w, j)))).kind).toBe("rate_limited");
    const c2 = await reclaim(w, j);
    expect((await runTriggerStage(deps(w, prov), triggerInput(j, c2, { newSnapshotId: uid("ledt-stg-snap") }))).kind).toBe("rate_limited");
    const c3 = await reclaim(w, j);
    const r = await runTriggerStage(deps(w, prov), triggerInput(j, c3, { newSnapshotId: uid("ledt-stg-snap") }));
    expect(r).toMatchObject({ kind: "refused", reason: "trigger_retries_exhausted", providerCalled: false, next: { action: "fail", code: "trigger_retries_exhausted" } });
    expect(prov.counts.start).toBe(2);
    expect(await jobRow(j.jobId)).toMatchObject({ trigger_attempts: 2 });
  });

  it("a huge Retry-After is capped at 15 minutes", async () => {
    const prov = recording({ startFailure: { kind: "rate_limited", code: "http_429", retryAfterMs: 10 * 3_600_000, httpStatus: 429 } });
    const j = await mkJob(w);
    expect(await runTriggerStage(deps(w, prov), triggerInput(j, await claim(w, j)))).toMatchObject({ kind: "rate_limited", retryAfterMs: 900_000 });
  });
});
