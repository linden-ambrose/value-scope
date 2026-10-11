import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { DbError } from "../../../src/db/core";
import { DELIVERY_CLASSES } from "../../../src/domain/drift";
import {
  MAX_RECONCILED_SAMPLES,
  autoTrip,
  clearExternalTrip,
  ensurePeriod,
  holdUncertain,
  l12HoldTerminalJobs,
  l12bReconcileOne,
  l13ReconcileOne,
  l3CheckAndReserve,
  l4Reconcile,
  l5Release,
  lateAudit,
  lowerCeiling,
  manualReconcile,
  MAX_SWEEP_RECONCILES_PER_RUN,
  readFlags,
  readRecentReconciled,
  readRecentReconciledInPeriod,
  reconcile,
  release,
  releaseOrphans,
  releaseReserved,
  reserve,
  resolveUncertain,
  seed,
  setExternalTrip,
  summary,
  sweepOrphansAndTerminal,
  tripPeriod,
  untripPeriod,
  type LedgerCtx,
  type ReserveRequest,
} from "../../../src/db/ledger";
import {
  FailingDb,
  H,
  MIN,
  SimClock,
  at,
  cleanup,
  db,
  entry,
  ledgerCount,
  mkJob,
  mkSnapshot,
  openReady,
  periodRowOf,
  restoreFlags,
  setSnapshot,
  theSearch,
  uid,
  usedOf,
} from "./ledger-helpers";

const P = "creators_api" as const;
const KEY = "2031-03";
const T0 = at("2031-03-10T12:00:00Z");

let clock: SimClock;
let ctx: LedgerCtx;

function req(id: string, units = 80, queryClass: ReserveRequest["queryClass"] = "curated"): ReserveRequest {
  return { provider: P, snapshotId: id, searchId: "search-x", units, queryClass, configEnabled: true };
}
const ek = (entryId: string) => ({ provider: P, periodKey: KEY, entryId });

async function reserved(id: string, units = 80, cls: ReserveRequest["queryClass"] = "curated"): Promise<void> {
  const r = await reserve(ctx, req(id, units, cls));
  expect(r.ok).toBe(true);
}

beforeEach(async () => {
  await cleanup(P);
  clock = new SimClock(T0);
  ctx = { db, clock };
  await openReady(ctx, P);
});
afterAll(async () => {
  await cleanup(P);
  await restoreFlags();
});

describe("L1 / L2 period and summary", () => {
  it("ensurePeriod is idempotent, never rewrites an existing row, and computes ceiling = 4500", async () => {
    const a = await ensurePeriod(ctx, P);
    expect(a.period).toMatchObject({ periodKey: KEY, allowance: 5000, safetyMarginPct: 10, ceiling: 4500, tripped: false, shadowsDone: true });
    const other: LedgerCtx = { db, clock, config: { ...(await import("../../../src/domain/budget")).DEFAULT_BUDGET_CONFIG, safetyMarginPct: 40 } };
    const b = await ensurePeriod(other, P);
    expect(b.period.ceiling).toBe(4500); // mid-month config change applies from the next period only
    expect(await ledgerCount(P)).toBe(0);
  });

  it("summary sums the buckets and reports used / remaining / fraction", async () => {
    await reserved("ledt-a", 80);
    await seed(ctx, P, KEY, "s1", 100, "prototype_runs");
    const s = await summary(ctx, P, KEY);
    expect(s).toMatchObject({ reserved: 80, consumed: 100, uncertain: 0, adjust: 0, used: 180, remainingToCeiling: 4320 });
    expect(s?.usedFraction).toBeCloseTo(180 / 4500);
    expect(await summary(ctx, P, "2031-09")).toBeNull();
  });

  it("refuses an unusable clock and an invalid configuration (fail closed)", async () => {
    await expect(ensurePeriod({ db, clock: { now: () => Number.NaN as never } }, P)).rejects.toMatchObject({ code: "invalid_input" });
    const cfg = { ...(await import("../../../src/domain/budget")).DEFAULT_BUDGET_CONFIG, allowance: -1 };
    await expect(ensurePeriod({ db, clock, config: cfg }, P)).rejects.toBeInstanceOf(DbError);
  });
});

describe("L3 check-and-reserve", () => {
  it("admits, writes one reserved entry keyed by snapshot id, and a replay is a no-op", async () => {
    const r1 = await reserve(ctx, req("ledt-r1"));
    expect(r1).toMatchObject({ ok: true, entryId: "ledt-r1", replayed: false });
    const r2 = await reserve(ctx, req("ledt-r1"));
    expect(r2).toMatchObject({ ok: true, replayed: true });
    expect(await ledgerCount(P, KEY)).toBe(1);
    expect(await usedOf(P, KEY)).toBe(80);
    expect(await entry(P, KEY, "ledt-r1")).toMatchObject({ kind: "reservation", state: "reserved", units_estimated: 80, units_reserved: 80 });
  });

  it("two concurrent reserves that together exceed the ceiling admit exactly one", async () => {
    await seed(ctx, P, KEY, "s", 4400, "prototype_runs");
    const [a, b] = await Promise.all([reserve(ctx, req("ledt-c1")), reserve(ctx, req("ledt-c2"))]);
    expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
    const refused = a.ok ? b : a;
    expect(refused).toMatchObject({ ok: false, reason: "allowance_exhausted" });
    expect(await usedOf(P, KEY)).toBe(4480);
  });

  it("direct L3 calls racing for the last unit of room admit exactly one", async () => {
    await seed(ctx, P, KEY, "s", 4420, "prototype_runs");
    const p = (id: string) => l3CheckAndReserve(db, { provider: P, periodKey: KEY, entryId: id, searchId: "s", units: 80, now: T0, classLimit: 4500 });
    const out = await Promise.all([p("ledt-d1"), p("ledt-d2"), p("ledt-d3")]);
    expect(out.filter(Boolean)).toHaveLength(1);
    expect(await usedOf(P, KEY)).toBe(4500);
  });

  it("many concurrent reserves never exceed the ceiling", async () => {
    await seed(ctx, P, KEY, "s", 4100, "prototype_runs");
    const res = await Promise.all(Array.from({ length: 10 }, (_, i) => reserve(ctx, req(`ledt-m${i}`))));
    expect(res.filter((r) => r.ok)).toHaveLength(5); // 4100 + 5 x 80 = 4500
    expect(await usedOf(P, KEY)).toBe(4500);
  });

  it("the same snapshot reserved concurrently yields one entry and two ok results", async () => {
    const [a, b] = await Promise.all([reserve(ctx, req("ledt-same")), reserve(ctx, req("ledt-same"))]);
    expect(a.ok && b.ok).toBe(true);
    expect(await ledgerCount(P, KEY)).toBe(1);
    expect(await usedOf(P, KEY)).toBe(80);
  });

  it("class-limit refusal returns no row, writes nothing, and classifies headroom_reserved vs allowance_exhausted", async () => {
    await seed(ctx, P, KEY, "s", 3100, "prototype_runs"); // public_new limit 3150
    const before = await ledgerCount(P, KEY);
    const r = await reserve(ctx, req("ledt-pub", 80, "public_new"));
    expect(r).toMatchObject({ ok: false, reason: "headroom_reserved" });
    expect(await ledgerCount(P, KEY)).toBe(before);
    expect(await entry(P, KEY, "ledt-pub")).toBeNull();
    // the raw statement behaves the same way: class limit 3150, used 3100 + 80
    expect(await l3CheckAndReserve(db, { provider: P, periodKey: KEY, entryId: "ledt-pub2", searchId: "s", units: 80, now: T0, classLimit: 3150 })).toBe(false);
    expect(await ledgerCount(P, KEY)).toBe(before);
    // curated still fits
    await reserved("ledt-cur");
    await seed(ctx, P, KEY, "s2", 1300, "more");
    expect(await reserve(ctx, req("ledt-over", 80, "curated"))).toMatchObject({ ok: false, reason: "allowance_exhausted" });
  });

  it("the class limit can never exceed the period ceiling (?7 <= ceiling)", async () => {
    expect(await l3CheckAndReserve(db, { provider: P, periodKey: KEY, entryId: "ledt-big", searchId: "s", units: 10, now: T0, classLimit: 5000 })).toBe(false);
  });

  it("tripped = 1 refuses (statement and flow)", async () => {
    expect(await tripPeriod(ctx, P, KEY, "uncertain_too_high")).toBe(true);
    expect(await l3CheckAndReserve(db, { provider: P, periodKey: KEY, entryId: "ledt-t", searchId: "s", units: 80, now: T0, classLimit: 4500 })).toBe(false);
    expect(await reserve(ctx, req("ledt-t2"))).toMatchObject({ ok: false, reason: "scraping_disabled" });
    expect(await ledgerCount(P, KEY)).toBe(0);
  });

  it("shadows_done = 0 refuses at the statement", async () => {
    await db.prepare("UPDATE budget_periods SET shadows_done = 0 WHERE provider = ?1 AND period_key = ?2").bind(P, KEY).run();
    expect(await l3CheckAndReserve(db, { provider: P, periodKey: KEY, entryId: "ledt-sd", searchId: "s", units: 80, now: T0, classLimit: 4500 })).toBe(false);
    expect(await ledgerCount(P, KEY)).toBe(0);
  });

  it("switches: config off, runtime flag off, external trip", async () => {
    expect(await reserve(ctx, { ...req("ledt-s1"), configEnabled: false })).toMatchObject({ ok: false, reason: "scraping_disabled" });
    await db.prepare("UPDATE runtime_flags SET value = 0 WHERE flag = 'scraping_enabled'").run();
    expect(await reserve(ctx, req("ledt-s2"))).toMatchObject({ ok: false, reason: "scraping_disabled" });
    await db.prepare("UPDATE runtime_flags SET value = 1 WHERE flag = 'scraping_enabled'").run();
    await setExternalTrip(ctx, "funded_account");
    expect(await reserve(ctx, req("ledt-s3"))).toMatchObject({ ok: false, reason: "scraping_disabled" });
    await clearExternalTrip(ctx);
    expect(await reserve(ctx, req("ledt-s4"))).toMatchObject({ ok: true });
    expect(await ledgerCount(P, KEY)).toBe(1);
  });

  it("boundary guard: refused 29 min before the boundary, resetsAt = boundary + guard", async () => {
    const B = at("2031-04-01T00:00:00Z");
    clock.set(B - 29 * MIN);
    const r = await reserve(ctx, req("ledt-g"));
    expect(r).toMatchObject({ ok: false, reason: "period_boundary", resetsAt: B + 30 * MIN });
    expect(await ledgerCount(P)).toBe(0);
  });

  it("invalid input is a typed refusal, never a write", async () => {
    for (const units of [0, -5, 1.5, Number.NaN]) {
      const r = await reserve(ctx, req(`ledt-bad-${units}`, units));
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error?.code).toBe("invalid_input");
    }
    const bogus = await reserve(ctx, { ...req("ledt-q"), queryClass: "weird" as never });
    expect(bogus.ok).toBe(false);
    const dead = await reserve({ db, clock: { now: () => Number.NaN as never } }, req("ledt-clock"));
    expect(dead.ok).toBe(false);
    expect(await ledgerCount(P)).toBe(0);
  });

  it("an existing non-reserved entry is not re-reserved", async () => {
    await reserved("ledt-done");
    await reconcile(ctx, ek("ledt-done"), 60);
    const r = await reserve(ctx, req("ledt-done"));
    expect(r.ok).toBe(false);
    expect(await usedOf(P, KEY)).toBe(60);
  });
});

describe("L4 / L5 / L6 / L7 / L7b transitions", () => {
  it("L4: delivered above the estimate is recorded uncapped (even past the ceiling); drift derived", async () => {
    await seed(ctx, P, KEY, "s", 4420, "x");
    await reserved("ledt-o");
    const r = await reconcile(ctx, ek("ledt-o"), 95);
    expect(r).toEqual({ changed: true, estimated: 80, consumed: 95, drift: 15 });
    expect(await entry(P, KEY, "ledt-o")).toMatchObject({ state: "reconciled", units_consumed: 95, units_reserved: 0, units_uncertain: 0 });
    expect((await summary(ctx, P, KEY))?.used).toBe(4515); // above the ceiling: the truth wins
  });

  it("L4 replay changes zero rows and cannot double count", async () => {
    await reserved("ledt-rp");
    expect((await reconcile(ctx, ek("ledt-rp"), 69)).changed).toBe(true);
    expect(await reconcile(ctx, ek("ledt-rp"), 500)).toMatchObject({ changed: false, drift: 0 });
    expect(await usedOf(P, KEY)).toBe(69);
  });

  it("L4 accepts an uncertain_held entry (late-ingest) with the total", async () => {
    await reserved("ledt-li");
    await holdUncertain(ctx, ek("ledt-li"), "download_failed");
    expect((await reconcile(ctx, ek("ledt-li"), 66)).changed).toBe(true);
    expect(await entry(P, KEY, "ledt-li")).toMatchObject({ state: "reconciled", units_consumed: 66, units_uncertain: 0 });
  });

  it("L5 releases a reserved entry once; cannot release consumed > 0", async () => {
    await reserved("ledt-rel");
    expect(await release(ctx, ek("ledt-rel"), "provider_429")).toBe(true);
    expect(await release(ctx, ek("ledt-rel"), "provider_429")).toBe(false);
    expect(await entry(P, KEY, "ledt-rel")).toMatchObject({ state: "released", units_reserved: 0, reason: "provider_429" });
    expect(await usedOf(P, KEY)).toBe(0);

    await reserved("ledt-part");
    await holdUncertain(ctx, ek("ledt-part"), "ingest_failed", 30);
    expect(await l5Release(db, ek("ledt-part"), "attempt", T0)).toBe(false);
    expect(await entry(P, KEY, "ledt-part")).toMatchObject({ state: "uncertain_held", units_consumed: 30, units_uncertain: 50 });
  });

  it("L6: full hold, partial hold (seen < estimate), seen > estimate uncapped; replay is a no-op", async () => {
    await reserved("ledt-h1");
    expect(await holdUncertain(ctx, ek("ledt-h1"), "trigger_outcome_unknown")).toBe(true);
    expect(await entry(P, KEY, "ledt-h1")).toMatchObject({ state: "uncertain_held", units_reserved: 0, units_consumed: 0, units_uncertain: 80, reason: "trigger_outcome_unknown" });
    expect(await holdUncertain(ctx, ek("ledt-h1"), "again")).toBe(false);

    await reserved("ledt-h2");
    await holdUncertain(ctx, ek("ledt-h2"), "ingest_failed", 30);
    expect(await entry(P, KEY, "ledt-h2")).toMatchObject({ units_consumed: 30, units_uncertain: 50 });

    await reserved("ledt-h3");
    await holdUncertain(ctx, ek("ledt-h3"), "ingest_failed", 100);
    expect(await entry(P, KEY, "ledt-h3")).toMatchObject({ state: "uncertain_held", units_consumed: 100, units_uncertain: 0 });
    expect(await usedOf(P, KEY)).toBe(80 + 80 + 100);
  });

  it("L7: consumed N (0 allowed) and released, only from uncertain_held; replay is a no-op", async () => {
    await reserved("ledt-u1");
    await reserved("ledt-u2");
    await reserved("ledt-u3");
    expect(await resolveUncertain(ctx, ek("ledt-u1"), { consumed: 5 })).toBe(false); // still reserved
    for (const id of ["ledt-u1", "ledt-u2", "ledt-u3"]) await holdUncertain(ctx, ek(id), "trigger_outcome_unknown");
    expect(await resolveUncertain(ctx, ek("ledt-u1"), { consumed: 69 })).toBe(true);
    expect(await resolveUncertain(ctx, ek("ledt-u1"), { consumed: 1 })).toBe(false);
    expect(await resolveUncertain(ctx, ek("ledt-u2"), { consumed: 0 })).toBe(true);
    expect(await resolveUncertain(ctx, ek("ledt-u3"), "released")).toBe(true);
    expect(await resolveUncertain(ctx, ek("ledt-u3"), "released")).toBe(false);
    expect(await entry(P, KEY, "ledt-u1")).toMatchObject({ state: "reconciled", units_consumed: 69, units_uncertain: 0 });
    expect(await entry(P, KEY, "ledt-u2")).toMatchObject({ state: "reconciled", units_consumed: 0 });
    expect(await entry(P, KEY, "ledt-u3")).toMatchObject({ state: "released", units_consumed: 0, units_uncertain: 0 });
    expect(await usedOf(P, KEY)).toBe(69);
  });

  it("L7b annotates only expired_unresolved reservations", async () => {
    await reserved("ledt-l7b");
    expect(await lateAudit(ctx, ek("ledt-l7b"), 70)).toBe(false);
    await db.prepare("UPDATE budget_ledger SET state='expired_unresolved', units_reserved=0 WHERE provider=?1 AND entry_id='ledt-l7b'").bind(P).run();
    expect(await lateAudit(ctx, ek("ledt-l7b"), 70)).toBe(true);
    expect(await entry(P, KEY, "ledt-l7b")).toMatchObject({ state: "expired_unresolved", units_consumed: 70, reason: "late_resolved_audit" });
  });

  it("L4 writes nothing for tokens that are not valid (input guards)", async () => {
    await expect(reconcile(ctx, ek("ledt-x"), -1)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(reconcile(ctx, ek("ledt-x"), 1.5)).rejects.toMatchObject({ code: "invalid_input" });
    // a free-form release reason is sanitised (never throws, never leaves the entry reserved)
    await reserved("ledt-x");
    expect(await release(ctx, ek("ledt-x"), "has space")).toBe(true);
    expect((await entry(P, KEY, "ledt-x"))?.reason).toBe("has_space");
  });
});

describe("L8 seed and authoritative reconcile", () => {
  it("seed is idempotent per key", async () => {
    expect(await seed(ctx, P, KEY, "t1", 193, "prototype_run")).toBe(true);
    expect(await seed(ctx, P, KEY, "t1", 999, "prototype_run")).toBe(false);
    expect(await usedOf(P, KEY)).toBe(193);
    await expect(seed(ctx, P, "2031-09", "t1", 1, "x")).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("manual reconcile folds uncertain entries so SUM(consumed + adjust) equals the authoritative figure", async () => {
    await seed(ctx, P, KEY, "s1", 100, "prototype_run");
    await reserved("ledt-m1");
    await reconcile(ctx, ek("ledt-m1"), 69);
    await reserved("ledt-m2");
    await holdUncertain(ctx, ek("ledt-m2"), "trigger_outcome_unknown");
    await reserved("ledt-m3");
    await holdUncertain(ctx, ek("ledt-m3"), "ingest_failed", 30);
    await reserved("ledt-inflight"); // stays reserved: not part of the authoritative figure
    const out = await manualReconcile(ctx, P, KEY, "r1", 400);
    expect(out).toMatchObject({ adjusted: true, foldedUncertain: 2 });
    const sum = await db
      .prepare("SELECT SUM(units_consumed + units_adjust) AS v FROM budget_ledger WHERE provider=?1 AND period_key=?2 AND state <> 'reserved'")
      .bind(P, KEY)
      .first<{ v: number }>();
    expect(sum?.v).toBe(400);
    const s = await summary(ctx, P, KEY);
    expect(s).toMatchObject({ uncertain: 0, reserved: 80, used: 480 });
    expect(await entry(P, KEY, "ledt-m2")).toMatchObject({ state: "reconciled", units_uncertain: 0 });
    // replay with the same key: nothing folded, nothing inserted
    const again = await manualReconcile(ctx, P, KEY, "r1", 400);
    expect(again).toMatchObject({ adjusted: false, foldedUncertain: 0 });
    expect((await summary(ctx, P, KEY))?.used).toBe(480);
  });

  it("authoritative figure below the accounted consumption gives a negative adjustment (still exact)", async () => {
    await seed(ctx, P, KEY, "s1", 300, "x");
    await manualReconcile(ctx, P, KEY, "r2", 120);
    expect((await summary(ctx, P, KEY))?.used).toBe(120);
    expect((await summary(ctx, P, KEY))?.adjust).toBe(-180);
  });

  it("an authoritative figure above the ceiling trips the period (rule d)", async () => {
    const out = await manualReconcile(ctx, P, KEY, "r3", 4600);
    expect(out.trip.trip).toBe(true);
    expect(out.trip.reasons).toContain("reconcile_above_ceiling");
    expect(await periodRowOf(P, KEY)).toMatchObject({ tripped: 1 });
  });

  it("fails closed when the period is not open", async () => {
    await expect(manualReconcile(ctx, P, "2031-09", "r4", 10)).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("L10 trips and L14 ceiling", () => {
  it("period trip is guarded and per period; external trip lives in runtime_flags", async () => {
    expect(await tripPeriod(ctx, P, KEY, "drift_too_high")).toBe(true);
    expect(await tripPeriod(ctx, P, KEY, "other")).toBe(false);
    expect((await summary(ctx, P, KEY))?.period).toMatchObject({ tripped: true, tripReason: "drift_too_high" });
    expect(await untripPeriod(ctx, P, KEY)).toBe(true);
    expect(await untripPeriod(ctx, P, KEY)).toBe(false);
    await setExternalTrip(ctx, "admin_kill");
    expect((await readFlags(db)).externalTrip).toBe(true);
    await clearExternalTrip(ctx);
    expect((await readFlags(db)).externalTrip).toBe(false);
  });

  it("autoTrip trips when uncertain exceeds 10 percent of the allowance", async () => {
    await seed(ctx, P, KEY, "s", 100, "x");
    for (let i = 0; i < 7; i++) {
      await reserved(`ledt-at${i}`);
      await holdUncertain(ctx, ek(`ledt-at${i}`), "trigger_outcome_unknown");
    }
    expect((await autoTrip(ctx, P, KEY)).trip).toBe(true); // 560 > 500
    expect((await summary(ctx, P, KEY))?.period.tripped).toBe(true);
  });

  it("L14 only lowers, never raises, never above the allowance", async () => {
    expect(await lowerCeiling(ctx, P, KEY, 10)).toBe(false); // equal
    expect(await lowerCeiling(ctx, P, KEY, 5)).toBe(false); // would raise to 4750
    expect(await lowerCeiling(ctx, P, KEY, 20)).toBe(true); // 4000
    expect(await periodRowOf(P, KEY)).toMatchObject({ ceiling: 4000, safety_margin_pct: 20 });
    expect(await lowerCeiling(ctx, P, KEY, 15)).toBe(false); // 4250 > 4000
    await expect(lowerCeiling(ctx, P, KEY, 101)).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("5.4 consolidated outcome table, rows 1-16", () => {
  it("row 1: refused by the ledger creates no entry", async () => {
    await seed(ctx, P, KEY, "s", 4500, "x");
    const r = await reserve(ctx, req("ledt-o1"));
    expect(r.ok).toBe(false);
    expect(await entry(P, KEY, "ledt-o1")).toBeNull();
  });

  it("row 2: orphan (no snapshot row) is released after 10 minutes, at most 5 per run", async () => {
    for (let i = 0; i < 7; i++) await reserved(`ledt-or${i}`, 10);
    clock.advance(9 * MIN);
    expect(await releaseOrphans(ctx, P, KEY)).toEqual([]);
    clock.advance(2 * MIN);
    const first = await releaseOrphans(ctx, P, KEY);
    expect(first).toHaveLength(5);
    expect(await usedOf(P, KEY)).toBe(20);
    const second = await releaseOrphans(ctx, P, KEY);
    expect(second).toHaveLength(2);
    expect(await usedOf(P, KEY)).toBe(0);
    expect(await entry(P, KEY, "ledt-or0")).toMatchObject({ state: "released", reason: "orphan_no_snapshot" });
  });

  it("row 2: a snapshot row that appears after the L11 select blocks the orphan release", async () => {
    await reserved("ledt-race");
    clock.advance(11 * MIN);
    await mkSnapshot({ id: "ledt-race", provider: P, status: "requested", requestedAt: T0 });
    expect(await releaseOrphans(ctx, P, KEY)).toEqual([]); // has a snapshot: not an orphan
    // and the statement itself refuses even if the candidate list was stale
    const { l5ReleaseOrphan } = await import("../../../src/db/ledger");
    expect(await l5ReleaseOrphan(db, ek("ledt-race"), clock.now())).toBe(false);
    expect(await entry(P, KEY, "ledt-race")).toMatchObject({ state: "reserved" });
  });

  it("row 3: requested snapshot without a ref is held (trigger_outcome_unknown) with the full estimate", async () => {
    await reserved("ledt-o3");
    await mkSnapshot({ id: "ledt-o3", provider: P, status: "requested", requestedAt: T0 });
    await holdUncertain(ctx, ek("ledt-o3"), "trigger_outcome_unknown");
    expect(await entry(P, KEY, "ledt-o3")).toMatchObject({ state: "uncertain_held", units_uncertain: 80, reason: "trigger_outcome_unknown" });
    expect(await usedOf(P, KEY)).toBe(80);
  });

  it("row 4: HTTP 429/4xx before acceptance releases", async () => {
    await reserved("ledt-o4");
    expect(await release(ctx, ek("ledt-o4"), "provider_rejected")).toBe(true);
    expect(await usedOf(P, KEY)).toBe(0);
  });

  it("row 5: failed/canceled poll holds, or releases when the provider reports 0 delivered", async () => {
    await reserved("ledt-o5a");
    await holdUncertain(ctx, ek("ledt-o5a"), "snapshot_failed");
    expect(await entry(P, KEY, "ledt-o5a")).toMatchObject({ state: "uncertain_held", units_uncertain: 80 });
    await reserved("ledt-o5b");
    expect(await release(ctx, ek("ledt-o5b"), "snapshot_failed_zero_delivered")).toBe(true);
    expect(await entry(P, KEY, "ledt-o5b")).toMatchObject({ state: "released" });
  });

  it.each([
    ["row 6 poll deadline", "snapshot_deadline_exceeded"],
    ["row 7 download failed", "download_failed"],
    ["row 9 payload invalid", "payload_invalid"],
    ["row 11 job deadline after ready", "job_deadline_exceeded"],
    ["row 12 admin cancel", "canceled_by_admin"],
  ])("%s holds the full estimate", async (_n, reason) => {
    const id = uid("ledt-hold");
    await reserved(id);
    expect(await holdUncertain(ctx, ek(id), reason)).toBe(true);
    expect(await entry(P, KEY, id)).toMatchObject({ state: "uncertain_held", units_reserved: 0, units_consumed: 0, units_uncertain: 80, reason });
    expect(await usedOf(P, KEY)).toBe(80);
  });

  it.each([
    ["row 8 partial ingest", 30, 30, 50],
    ["row 10 ingest_failed none seen", null, 0, 80],
    ["row 10 ingest_failed some seen", 20, 20, 60],
    ["row 8 seen above estimate", 120, 120, 0],
  ])("%s: records seen consumed uncapped, the rest held", async (_n, seen, consumed, uncertain) => {
    const id = uid("ledt-part");
    await reserved(id);
    await holdUncertain(ctx, ek(id), "ingest_failed", seen);
    expect(await entry(P, KEY, id)).toMatchObject({ state: "uncertain_held", units_consumed: consumed, units_uncertain: uncertain });
    expect(await usedOf(P, KEY)).toBe(Math.max(80, consumed));
  });

  it("row 13: terminal failed/canceled job never leaves the entry reserved (L12), delivered count wins", async () => {
    const cases: Array<[string, "failed" | "canceled", number, number, number]> = [
      ["ledt-f1", "failed", 0, 0, 80],
      ["ledt-f2", "canceled", 30, 30, 50],
      ["ledt-f3", "failed", 100, 100, 0],
    ];
    for (const [id, status, delivered] of cases) {
      const job = `ledt-job-${id}`;
      await reserved(id);
      await mkSnapshot({ id, provider: P, status: "triggered", requestedAt: T0, triggeredAt: T0, jobId: job, delivered });
      await mkJob(job, status, T0);
    }
    // a non-terminal job and an ingested snapshot are not touched
    await reserved("ledt-live");
    await mkSnapshot({ id: "ledt-live", provider: P, status: "triggered", requestedAt: T0, triggeredAt: T0, jobId: "ledt-job-live" });
    await mkJob("ledt-job-live", "running", T0);
    const held = await l12HoldTerminalJobs(db, P, KEY, T0 + MIN);
    expect([...held].sort()).toEqual(["ledt-f1", "ledt-f2", "ledt-f3"]);
    for (const [id, , , consumed, uncertain] of cases) {
      expect(await entry(P, KEY, id)).toMatchObject({ state: "uncertain_held", units_reserved: 0, units_consumed: consumed, units_uncertain: uncertain, reason: "job_terminal_unreconciled" });
    }
    expect(await entry(P, KEY, "ledt-live")).toMatchObject({ state: "reserved" });
    expect(await l12HoldTerminalJobs(db, P, KEY, T0 + 2 * MIN)).toEqual([]); // replay: zero rows
  });

  it("row 14: succeeded job with an ingested snapshot is reconciled (L13) with delivered_units", async () => {
    await reserved("ledt-o14");
    await mkSnapshot({ id: "ledt-o14", provider: P, status: "ingested", requestedAt: T0, triggeredAt: T0, readyAt: T0 + MIN, delivered: 66, jobId: "ledt-job14" });
    await mkJob("ledt-job14", "succeeded", T0);
    const out = await sweepOrphansAndTerminal(ctx, P, KEY);
    expect(out.reconciled).toEqual(["ledt-o14"]);
    expect(await entry(P, KEY, "ledt-o14")).toMatchObject({ state: "reconciled", units_consumed: 66, units_reserved: 0 });
    expect((await sweepOrphansAndTerminal(ctx, P, KEY)).reconciled).toEqual([]);
  });

  it("row 15: success with records consumes delivered, releases the rest, drift is derived", async () => {
    await reserved("ledt-o15");
    const r = await reconcile(ctx, ek("ledt-o15"), 69);
    expect(r).toMatchObject({ changed: true, drift: -11 });
    expect(await usedOf(P, KEY)).toBe(69);
    const samples = await readRecentReconciled(db, P, 5);
    expect(samples).toHaveLength(1);
    expect(samples[0]).toMatchObject({ entryId: "ledt-o15", unitsEstimated: 80, unitsConsumed: 69, reason: "dc:incomplete" }); // no evidence row: never a healthy default
  });

  it("row 16: success with zero records consumes 0 and releases the whole reservation", async () => {
    await reserved("ledt-o16");
    expect(await reconcile(ctx, ek("ledt-o16"), 0)).toMatchObject({ changed: true, consumed: 0, drift: -80 });
    expect(await entry(P, KEY, "ledt-o16")).toMatchObject({ state: "reconciled", units_consumed: 0, units_reserved: 0 });
    expect(await usedOf(P, KEY)).toBe(0);
  });
});

describe("readRecentReconciled", () => {
  it("returns reconciled reservations newest first, bounded to 20, excluding seeds, shadows and other states", async () => {
    await seed(ctx, P, KEY, "s", 10, "x");
    for (let i = 0; i < 22; i++) {
      clock.advance(1000);
      const id = `ledt-rr${String(i).padStart(2, "0")}`;
      await reserved(id, 10);
      await reconcile(ctx, ek(id), i);
    }
    await reserved("ledt-held", 10);
    await holdUncertain(ctx, ek("ledt-held"), "x");
    const five = await readRecentReconciled(db, P, 5);
    expect(five.map((s) => s.entryId)).toEqual(["ledt-rr21", "ledt-rr20", "ledt-rr19", "ledt-rr18", "ledt-rr17"]);
    const many = await readRecentReconciled(db, P, 500);
    expect(many).toHaveLength(MAX_RECONCILED_SAMPLES);
    expect(many.every((s) => s.entryId.startsWith("ledt-rr"))).toBe(true);
    await expect(readRecentReconciled(db, P, 0)).rejects.toBeInstanceOf(DbError);
  });

  it("surfaces a D1 failure as DbError, never as an empty sample", async () => {
    const f = new FailingDb(db, 1, "before");
    await expect(readRecentReconciled(f.asDb(), P, 5)).rejects.toMatchObject({ code: "unavailable" });
  });
});

describe("injected D1 failures", () => {
  it("reserve: a failure at any statement gives a typed refusal and no partial state", async () => {
    for (const mode of ["before", "after"] as const) {
      for (let n = 1; n <= 12; n++) {
        await db.prepare("DELETE FROM budget_ledger WHERE provider = ?1 AND kind = 'reservation'").bind(P).run();
        const f = new FailingDb(db, n, mode);
        const id = `ledt-inj-${mode}-${n}`;
        const r = await reserve({ db: f.asDb(), clock }, req(id));
        const rows = await ledgerCount(P, KEY);
        const used = await usedOf(P, KEY);
        if (f.count < n) {
          expect(r).toMatchObject({ ok: true }); // the failure point was never reached
          expect(rows).toBe(1);
          expect(used).toBe(80);
        } else if (r.ok) {
          expect(rows).toBe(1);
        } else {
          expect(r.error).toBeInstanceOf(DbError);
          expect(r.reason).toBe("scraping_disabled");
          // at most the single reservation, and only in the reserved state with the full estimate (over-count only)
          expect(rows).toBeLessThanOrEqual(1);
          expect(used === 0 || used === 80).toBe(true);
          const e = await entry(P, KEY, id);
          if (e !== null) expect(e).toMatchObject({ state: "reserved", units_reserved: 80 });
        }
      }
    }
  });

  it("a D1 failure is never read as zero usage by the summary", async () => {
    const f = new FailingDb(db, 1, "before");
    await expect(summary({ db: f.asDb(), clock }, P, KEY)).rejects.toBeInstanceOf(DbError);
  });

  it("sweeper L12/L13: a failure leaves entries untouched or fully transitioned", async () => {
    await reserved("ledt-sw");
    await mkSnapshot({ id: "ledt-sw", provider: P, status: "triggered", requestedAt: T0, triggeredAt: T0, jobId: "ledt-job-sw", delivered: 10 });
    await mkJob("ledt-job-sw", "failed", T0);
    const f = new FailingDb(db, 1, "before");
    await expect(l12HoldTerminalJobs(f.asDb(), P, KEY, T0)).rejects.toBeInstanceOf(DbError);
    expect(await entry(P, KEY, "ledt-sw")).toMatchObject({ state: "reserved", units_reserved: 80 });
    expect(await l12HoldTerminalJobs(db, P, KEY, T0)).toEqual(["ledt-sw"]);
  });
});

describe("searches helper sanity", () => {
  it("the fixture search exists", async () => {
    expect(await theSearch()).toMatch(/^ledt-search/);
    expect(H).toBe(3_600_000);
    void setSnapshot;
  });
});

// ---------------------------------------------------------------- review cycle 1: L12b, L11, drift policy

type EvKind = "delivered" | "legit" | "ambiguous";

/** Writes the real D1 evidence rows a finalized snapshot would have (reconcile reads them; callers cannot supply them). */
async function evSnapshot(id: string, kind: EvKind, units: number): Promise<void> {
  const sid = uid("ledt-evsearch");
  await db
    .prepare(
      `INSERT INTO searches (search_id, search_key, marketplace, query_normalized, query_display, pages_requested, status,
                             listing_stage, nutrition_stage, requested_at, updated_at)
       VALUES (?1, ?2, 'US', 'protein bars', 'Protein Bars', 1, 'queued', 'pending', 'pending', 1, 1)`,
    )
    .bind(sid, uid("ledt-key"))
    .run();
  await db
    .prepare(
      `INSERT INTO fetch_snapshots (snapshot_id, search_id, job_id, provider, provider_ref, status, pages_requested, requested_at,
                                    triggered_at, ready_at, record_count, unattributed_count, evidence_kind, proven_empty_pages,
                                    parts_total, parts_done, records_ingested, delivered_units)
       VALUES (?1, ?2, ?3, ?4, ?5, 'ingested', ?6, ?7, ?7, ?7, ?8, 0, ?9, NULL, 1, 1, ?8, ?8)`,
    )
    .bind(id, sid, uid("ledt-job"), P, uid("ref"), kind === "ambiguous" ? 2 : 1, T0, units, kind === "ambiguous" ? "none" : "single_page_request")
    .run();
  if (kind === "legit") {
    await db
      .prepare(
        `INSERT INTO page_fetch_state (search_id, page, state, record_count, evidence_kind, fetched_at, expires_at, snapshot_id)
         VALUES (?1, 1, 'fetched_empty', 0, 'single_page_request', ?2, ?3, ?4)`,
      )
      .bind(sid, T0, T0 + H, id)
      .run();
  }
}

async function recon(id: string, units: number, kind: EvKind): Promise<void> {
  clock.advance(1000);
  await reserved(id, 80);
  await evSnapshot(id, kind, units);
  const r = await reconcile(ctx, ek(id), units);
  expect(r.changed).toBe(true);
}
const delivered = "delivered" as const;
const legitEmpty = "legit" as const;
const ambiguousEmpty = "ambiguous" as const;

describe("L12b, L11 starvation and delivery classification", () => {
  it("L12b: failed/canceled job with an ingested snapshot is reconciled with delivered_units, replay is a no-op", async () => {
    for (const [id, status, n] of [["ledt-b1", "failed", 66], ["ledt-b2", "canceled", 0]] as const) {
      await reserved(id);
      await mkSnapshot({ id, provider: P, status: "ingested", requestedAt: T0, triggeredAt: T0, readyAt: T0 + MIN, delivered: n, jobId: `ledt-job-${id}` });
      await mkJob(`ledt-job-${id}`, status, T0);
    }
    await setSnapshot("ledt-b1", { record_count: 66, parts_total: 1, parts_done: 1, records_ingested: 66, unattributed_count: 0, evidence_kind: "single_page_request" });
    const out = await sweepOrphansAndTerminal(ctx, P, KEY);
    expect([...out.reconciledAfterFailedJob].sort()).toEqual(["ledt-b1", "ledt-b2"]);
    expect(out.held).toEqual([]); // L12 excludes ingested snapshots
    expect(await entry(P, KEY, "ledt-b1")).toMatchObject({ state: "reconciled", units_consumed: 66, units_reserved: 0, reason: "dc:delivered" });
    expect(await entry(P, KEY, "ledt-b2")).toMatchObject({ state: "reconciled", units_consumed: 0, units_reserved: 0, reason: "dc:ambiguous_empty" });
    expect((await sweepOrphansAndTerminal(ctx, P, KEY)).reconciledAfterFailedJob).toEqual([]);
    expect(await usedOf(P, KEY)).toBe(66);
  });

  it("L13 persists a class from the DELIVERY_CLASSES vocabulary; at most 5 per run", async () => {
    for (let i = 0; i < MAX_SWEEP_RECONCILES_PER_RUN + 2; i++) {
      const id = `ledt-s${i}`;
      await reserved(id, 10);
      await mkSnapshot({ id, provider: P, status: "ingested", requestedAt: T0, triggeredAt: T0, readyAt: T0, delivered: 5, jobId: `ledt-job-${id}` });
      await mkJob(`ledt-job-${id}`, "succeeded", T0);
    }
    expect((await sweepOrphansAndTerminal(ctx, P, KEY)).reconciled).toHaveLength(MAX_SWEEP_RECONCILES_PER_RUN);
    expect((await sweepOrphansAndTerminal(ctx, P, KEY)).reconciled).toHaveLength(2);
    const e = await entry(P, KEY, "ledt-s0");
    expect(DELIVERY_CLASSES.map((c) => `dc:${c}`)).toContain(e?.reason);
  });

  it("reconcile without evidence: unknown is never healthy (0 => ambiguous_empty, >0 => incomplete)", async () => {
    await reserved("ledt-u0");
    await reconcile(ctx, ek("ledt-u0"), 0);
    await reserved("ledt-u69");
    await reconcile(ctx, ek("ledt-u69"), 69);
    expect((await entry(P, KEY, "ledt-u0"))?.reason).toBe("dc:ambiguous_empty");
    expect((await entry(P, KEY, "ledt-u69"))?.reason).toBe("dc:incomplete");
  });

  it("reconcile persists legit_empty only with proof", async () => {
    await recon("ledt-le", 0, legitEmpty);
    await recon("ledt-ae", 0, ambiguousEmpty);
    await recon("ledt-dl", 69, delivered);
    expect((await entry(P, KEY, "ledt-le"))?.reason).toBe("dc:legit_empty");
    expect((await entry(P, KEY, "ledt-ae"))?.reason).toBe("dc:ambiguous_empty");
    expect((await entry(P, KEY, "ledt-dl"))?.reason).toBe("dc:delivered");
  });

  it("L11: five old reserved entries WITH snapshots cannot starve an orphan", async () => {
    for (let i = 0; i < 5; i++) {
      const id = `ledt-live${i}`;
      await reserved(id, 10);
      await mkSnapshot({ id, provider: P, status: "triggered", requestedAt: T0, triggeredAt: T0, jobId: `ledt-job-${id}` });
      await mkJob(`ledt-job-${id}`, "running", T0);
    }
    clock.advance(MIN);
    await reserved("ledt-orphan", 10); // created later than all five
    clock.advance(30 * MIN);
    expect(await releaseOrphans(ctx, P, KEY)).toEqual(["ledt-orphan"]);
    for (let i = 0; i < 5; i++) expect(await entry(P, KEY, `ledt-live${i}`)).toMatchObject({ state: "reserved" });
  });
});

describe("drift policy wiring (autoTrip)", () => {
  // delivered 69 vs 80 = 13.75% (normal); delivered 40 vs 80 = 50% (anomalous); ambiguous empty = anomalous
  const good = (id: string) => recon(id, 69, delivered);
  const badDelivery = (id: string) => recon(id, 40, delivered);

  it("one legit empty among four delivered does not trip (insufficient); 4 anomalous of 5 trips and L3 refuses afterwards", async () => {
    for (let i = 0; i < 4; i++) await good(`ledt-d${i}`);
    await recon("ledt-le", 0, legitEmpty);
    const first = await autoTrip(ctx, P, KEY);
    expect(first).toMatchObject({ trip: false, drift: { window: "insufficient_samples", evaluable: 4, legitEmptySkipped: 1 } });
    await good("ledt-d4");
    expect((await autoTrip(ctx, P, KEY)).drift).toMatchObject({ trip: false, window: "ok", anomalous: 0, evaluable: 5, legitEmptySkipped: 1 });
    expect((await periodRowOf(P, KEY))?.tripped).toBe(0);

    await cleanup(P);
    await openReady(ctx, P);
    await good("ledt-e0");
    await badDelivery("ledt-e1");
    await recon("ledt-e2", 0, ambiguousEmpty);
    await badDelivery("ledt-e3");
    await recon("ledt-e4", 0, ambiguousEmpty);
    const d = await autoTrip(ctx, P, KEY);
    expect(d).toMatchObject({ trip: true, reasons: ["drift_ratio"], drift: { anomalous: 4, evaluable: 5 } });
    expect(await summary(ctx, P, KEY)).toMatchObject({ period: { tripped: true, tripReason: "drift_ratio" } });
    expect(await reserve(ctx, req("ledt-after-drift"))).toMatchObject({ ok: false, reason: "scraping_disabled" });
    expect(await l3CheckAndReserve(db, { provider: P, periodKey: KEY, entryId: "ledt-l3d", searchId: "s", units: 1, now: T0, classLimit: 4500 })).toBe(false);
  });

  it("exactly 3 anomalous of 5 does not trip", async () => {
    await badDelivery("ledt-x0");
    await good("ledt-x1");
    await recon("ledt-x2", 0, ambiguousEmpty);
    await good("ledt-x3");
    await badDelivery("ledt-x4");
    expect(await autoTrip(ctx, P, KEY)).toMatchObject({ trip: false, reasons: [], drift: { anomalous: 3, evaluable: 5 } });
    expect((await periodRowOf(P, KEY))?.tripped).toBe(0);
  });

  it("five legit empties trip the streak; 4 legit + 1 delivered does not (1 evaluable)", async () => {
    await good("ledt-ld");
    for (let i = 0; i < 4; i++) await recon(`ledt-ls${i}`, 0, legitEmpty);
    expect(await autoTrip(ctx, P, KEY)).toMatchObject({ trip: false, drift: { window: "insufficient_samples", evaluable: 1, legitEmptySkipped: 4 } });
    await recon("ledt-ls4", 0, legitEmpty);
    const d = await autoTrip(ctx, P, KEY);
    expect(d.reasons).toEqual(["empty_streak"]);
    expect((await periodRowOf(P, KEY))?.tripped).toBe(1);
  });

  it("an ambiguous empty breaks the streak", async () => {
    for (let i = 0; i < 2; i++) await recon(`ledt-sa${i}`, 0, legitEmpty);
    await recon("ledt-sab", 0, ambiguousEmpty);
    for (let i = 2; i < 6; i++) await recon(`ledt-sa${i}`, 0, legitEmpty);
    // newest 5: legit x4 + ... the ambiguous one is 5th newest
    expect(await autoTrip(ctx, P, KEY)).toMatchObject({ trip: false, drift: { evaluable: 1 } });
  });

  it("fewer than five evaluable samples never trips drift, other trips are still evaluated", async () => {
    for (let i = 0; i < 4; i++) await recon(`ledt-f${i}`, 0, ambiguousEmpty); // anomalous each but only 4
    expect((await autoTrip(ctx, P, KEY)).trip).toBe(false);
    const d = await autoTrip(ctx, P, KEY, 4600); // manual reconcile above the ceiling
    expect(d.reasons).toEqual(["reconcile_above_ceiling"]);
    expect((await periodRowOf(P, KEY))?.tripped).toBe(1);
  });

  it("NULL, bare-class and non-dc reasons are unclassified and anomalous", async () => {
    for (let i = 0; i < 5; i++) await recon(`ledt-n${i}`, 0, legitEmpty);
    await untripPeriod(ctx, P, KEY);
    const set = async (id: string, v: string | null) =>
      db.prepare("UPDATE budget_ledger SET reason = ?2 WHERE provider = ?1 AND entry_id = ?3").bind(P, v, id).run();
    await set("ledt-n0", null);
    await set("ledt-n1", "legit_empty");
    await set("ledt-n2", "DC:legit_empty");
    await set("ledt-n3", "x:legit_empty");
    const d = await autoTrip(ctx, P, KEY);
    expect(d.drift).toMatchObject({ anomalous: 4, legitEmptySkipped: 1, window: "insufficient_samples" });
    expect(d.trip).toBe(false);
    await set("ledt-n4", null); // now 5 evaluable, all anomalous
    expect(await autoTrip(ctx, P, KEY)).toMatchObject({ trip: true, reasons: ["drift_ratio"], drift: { anomalous: 5 } });
  });

  it("equal updated_at: newest first breaks ties on entry_id desc (D1 read and rule agree)", async () => {
    for (const id of ["ledt-q1", "ledt-q2", "ledt-q3", "ledt-q4", "ledt-q5"]) await recon(id, 0, legitEmpty);
    await recon("ledt-q0", 40, delivered); // anomalous, reconciled last (newest)
    await db.prepare("UPDATE budget_ledger SET updated_at = 777 WHERE provider = ?1 AND period_key = ?2 AND kind = 'reservation'").bind(P, KEY).run();
    const rows = await readRecentReconciledInPeriod(db, P, KEY, 20);
    expect(rows.map((r) => r.entryId)).toEqual(["ledt-q5", "ledt-q4", "ledt-q3", "ledt-q2", "ledt-q1", "ledt-q0"]);
    // ledt-q0 sorts last at the tie: the newest 5 are all legit -> streak
    expect((await autoTrip(ctx, P, KEY)).reasons).toEqual(["empty_streak"]);
    await untripPeriod(ctx, P, KEY);
    await db.prepare("UPDATE budget_ledger SET entry_id = 'ledt-q9' WHERE provider = ?1 AND entry_id = 'ledt-q0'").bind(P).run();
    expect((await autoTrip(ctx, P, KEY)).reasons).toEqual([]); // now it sorts first and breaks the streak
  });

  it("simultaneous trip reasons still trip the period (autoTrip): uncertain_too_high + drift_ratio", async () => {
    for (let i = 0; i < 5; i++) await recon(`ledt-t${i}`, 0, ambiguousEmpty); // 5 anomalous
    for (let i = 0; i < 7; i++) {
      await reserved(`ledt-tu${i}`);
      await holdUncertain(ctx, ek(`ledt-tu${i}`), "trigger_outcome_unknown"); // 560 uncertain > 500
    }
    const d = await autoTrip(ctx, P, KEY);
    expect([...d.reasons].sort()).toEqual(["drift_ratio", "uncertain_too_high"]);
    expect((await periodRowOf(P, KEY))?.tripped).toBe(1);
    expect((await summary(ctx, P, KEY))?.period.tripReason).toBe(d.reasons.join(","));
    expect(await reserve(ctx, req("ledt-after-trip"))).toMatchObject({ ok: false, reason: "scraping_disabled" });
  });

  it("simultaneous trip reasons via manualReconcile: used_reached_allowance + reconcile_above_ceiling", async () => {
    const out = await manualReconcile(ctx, P, KEY, "rt", 5000);
    expect([...out.trip.reasons].sort()).toEqual(["reconcile_above_ceiling", "used_reached_allowance"]);
    expect((await periodRowOf(P, KEY))?.tripped).toBe(1);
    expect(await reserve(ctx, req("ledt-after-trip2"))).toMatchObject({ ok: false, reason: "scraping_disabled" });
    expect(await l3CheckAndReserve(db, { provider: P, periodKey: KEY, entryId: "ledt-l3", searchId: "s", units: 1, now: T0, classLimit: 4500 })).toBe(false);
    // and the direct autoTrip form on a fresh period state
    await untripPeriod(ctx, P, KEY);
    const d = await autoTrip(ctx, P, KEY, 5000);
    expect(d.reasons).toContain("reconcile_above_ceiling");
    expect((await periodRowOf(P, KEY))?.tripped).toBe(1);
  });

  it("manualReconcile replay with the same key does not fold NEW uncertain entries (units cannot vanish)", async () => {
    await reserved("ledt-f1");
    await holdUncertain(ctx, ek("ledt-f1"), "trigger_outcome_unknown");
    expect(await manualReconcile(ctx, P, KEY, "rf", 300)).toMatchObject({ adjusted: true, foldedUncertain: 1 });
    await reserved("ledt-f2");
    await holdUncertain(ctx, ek("ledt-f2"), "trigger_outcome_unknown");
    const before = await usedOf(P, KEY);
    expect(await manualReconcile(ctx, P, KEY, "rf", 300)).toMatchObject({ adjusted: false, foldedUncertain: 0 });
    expect(await usedOf(P, KEY)).toBe(before);
    expect(await entry(P, KEY, "ledt-f2")).toMatchObject({ state: "uncertain_held", units_uncertain: 80 });
  });

  it("reconcile classifies from D1 and a delivered_units disagreement is 'incomplete'", async () => {
    await reserved("ledt-mm");
    await evSnapshot("ledt-mm", "delivered", 30); // snapshot says 30 delivered
    await reconcile(ctx, ek("ledt-mm"), 69); // caller says 69
    expect((await entry(P, KEY, "ledt-mm"))?.reason).toBe("dc:incomplete");
    expect(reconcile.length).toBe(3); // no caller-supplied evidence parameter
  });

  it("N2/N3: never records less than the snapshot delivered; a delivered mismatch is never legit_empty", async () => {
    await reserved("ledt-n3");
    await evSnapshot("ledt-n3", "legit", 0); // R2 evidence, record_count 0, fetched_empty page 1
    await db.prepare("UPDATE fetch_snapshots SET delivered_units = 5 WHERE snapshot_id = 'ledt-n3'").run();
    const r = await reconcile(ctx, ek("ledt-n3"), 0); // caller claims 0
    expect(r).toMatchObject({ changed: true, consumed: 5 });
    expect(await entry(P, KEY, "ledt-n3")).toMatchObject({ units_consumed: 5, reason: "dc:incomplete" });
    // a larger caller figure still wins
    await reserved("ledt-n2");
    await evSnapshot("ledt-n2", "delivered", 30);
    expect((await reconcile(ctx, ek("ledt-n2"), 69)).consumed).toBe(69);
  });

  const BAD_REASONS = ["has spaces", "a,b;c", "\u00fcn\u00ef\u{1F600}", "", "x".repeat(500)];

  it("N1: an unusable reason never prevents a trip (tripPeriod, setExternalTrip, autoTrip, manualReconcile)", async () => {
    for (const bad of BAD_REASONS) {
      await untripPeriod(ctx, P, KEY);
      expect(await tripPeriod(ctx, P, KEY, bad)).toBe(true);
      const row = await summary(ctx, P, KEY);
      expect(row?.period.tripped).toBe(true);
      expect(row?.period.tripReason).toMatch(/^[A-Za-z0-9_.:,-]{1,200}$/);
      expect(await reserve(ctx, req(`ledt-nb-${bad.length}`))).toMatchObject({ ok: false, reason: "scraping_disabled" });

      await clearExternalTrip(ctx);
      await setExternalTrip(ctx, bad);
      expect((await readFlags(db)).externalTrip).toBe(true);
      const flag = await db.prepare("SELECT reason FROM runtime_flags WHERE flag = 'external_trip'").first<{ reason: string }>();
      expect(flag?.reason).toMatch(/^[A-Za-z0-9_.:,-]{1,200}$/);
      await clearExternalTrip(ctx);
    }
    await expect(tripPeriod(ctx, P, "bad-key", "x")).rejects.toMatchObject({ code: "invalid_input" }); // identifiers are strict
    await expect(tripPeriod(ctx, "nope" as never, KEY, "x")).rejects.toBeInstanceOf(DbError);
    await untripPeriod(ctx, P, KEY);
    // autoTrip / manualReconcile trips use fixed vocabulary reasons and run through the same sanitising entry point
    expect((await autoTrip(ctx, P, KEY, 4600)).trip).toBe(true);
    expect((await periodRowOf(P, KEY))?.tripped).toBe(1);
    await untripPeriod(ctx, P, KEY);
    expect((await manualReconcile(ctx, P, KEY, "rn1", 4600)).trip.trip).toBe(true);
    expect((await periodRowOf(P, KEY))?.tripped).toBe(1);
  });

  it("N1: a bad hold reason still holds the entry; untrip stays strict and admin-only", async () => {
    for (const [i, bad] of BAD_REASONS.entries()) {
      const id = `ledt-hb${i}`;
      await reserved(id, 10);
      expect(await holdUncertain(ctx, ek(id), bad)).toBe(true);
      expect(await entry(P, KEY, id)).toMatchObject({ state: "uncertain_held", units_uncertain: 10 });
    }
    await expect(untripPeriod(ctx, P, "bad-key")).rejects.toMatchObject({ code: "invalid_input" });
    await tripPeriod(ctx, P, KEY, "x");
    expect(await autoTrip(ctx, P, KEY).then(() => periodRowOf(P, KEY))).toMatchObject({ tripped: 1 }); // autoTrip never untrips
  });

  it("legit empties cannot restore a tripped period", async () => {
    for (let i = 0; i < 3; i++) await recon(`ledt-r${i}`, 0, legitEmpty);
    await tripPeriod(ctx, P, KEY, "uncertain_too_high");
    await autoTrip(ctx, P, KEY);
    expect((await periodRowOf(P, KEY))?.tripped).toBe(1);
    expect(await reserve(ctx, req("ledt-after"))).toMatchObject({ ok: false, reason: "scraping_disabled" });
    expect(await untripPeriod(ctx, P, KEY)).toBe(true); // only the explicit admin call clears it
  });

  it("samples of the previous period are not used", async () => {
    const FEB = "2031-02";
    clock.set(at("2031-02-10T12:00:00Z"));
    await openReady(ctx, P);
    for (let i = 0; i < 5; i++) {
      clock.advance(1000);
      await reserve(ctx, req(`ledt-feb${i}`));
      await evSnapshot(`ledt-feb${i}`, "ambiguous", 0);
      await reconcile(ctx, { provider: P, periodKey: FEB, entryId: `ledt-feb${i}` }, 0);
    }
    clock.set(T0);
    expect((await readRecentReconciled(db, P, 5)).length).toBe(5); // provider-wide read still sees them
    expect(await readRecentReconciledInPeriod(db, P, KEY, 15)).toEqual([]);
    expect((await autoTrip(ctx, P, KEY)).trip).toBe(false);
    expect((await autoTrip(ctx, P, FEB)).reasons).toContain("drift_ratio");
    // rollover mid-window: 3 anomalous in March never combine with February's five
    for (let i = 0; i < 3; i++) await recon(`ledt-mar${i}`, 0, ambiguousEmpty);
    expect(await autoTrip(ctx, P, KEY)).toMatchObject({ trip: false, drift: { evaluable: 3, anomalous: 3, window: "insufficient_samples" } });
  });

  it("a hold/release/trip reason 'legit_empty' or 'dc:legit_empty' never decodes as a class after L7/L8", async () => {
    const reasons = ["legit_empty", "dc:legit_empty", "DC:legit_empty", "dc:legit_empty", "legit_empty"];
    for (const [i, r] of reasons.entries()) {
      await reserved(`ledt-h${i}`);
      expect(await holdUncertain(ctx, ek(`ledt-h${i}`), r)).toBe(true);
    }
    expect((await entry(P, KEY, "ledt-h1"))?.reason).toBe("x:legit_empty");
    expect((await entry(P, KEY, "ledt-h2"))?.reason).toBe("x:legit_empty");
    // L7 (consumed 0) for three, L8 fold for the rest: all become reconciled with consumed 0 and keep the hold reason
    for (const i of [0, 1, 2]) expect(await resolveUncertain(ctx, ek(`ledt-h${i}`), { consumed: 0 })).toBe(true);
    await manualReconcile(ctx, P, KEY, "hfold", 0);
    await untripPeriod(ctx, P, KEY);
    const rows = await readRecentReconciledInPeriod(db, P, KEY, 20);
    expect(rows).toHaveLength(5);
    for (const row of rows) expect(row.reason === "dc:legit_empty").toBe(false);
    const d = await autoTrip(ctx, P, KEY);
    expect(d.reasons).toEqual(["drift_ratio"]); // unclassified: 5 anomalous, never a legit streak
    expect(d.drift).toMatchObject({ anomalous: 5, legitEmptySkipped: 0 });

    // release and trip reasons are neutralised too
    await untripPeriod(ctx, P, KEY);
    await reserved("ledt-rl");
    expect(await release(ctx, ek("ledt-rl"), "dc:legit_empty")).toBe(true);
    expect((await entry(P, KEY, "ledt-rl"))?.reason).toBe("x:legit_empty");
    await tripPeriod(ctx, P, KEY, "dc:legit_empty");
    expect((await summary(ctx, P, KEY))?.period.tripReason).toBe("x:legit_empty");
    await seed(ctx, P, KEY, "dcseed", 0, "dc:legit_empty");
    expect((await entry(P, KEY, "seed:dcseed"))?.reason).toBe("x:legit_empty");
  });

  it("exported class writers reject anything that is not a dc:<class> token", async () => {
    await reserved("ledt-w");
    for (const r of ["legit_empty", "dc:bogus", "x:legit_empty", "", "dc:"]) {
      await expect(l4Reconcile(db, ek("ledt-w"), 0, T0, r)).rejects.toMatchObject({ code: "invalid_input" });
      await expect(l13ReconcileOne(db, ek("ledt-w"), T0, r)).rejects.toMatchObject({ code: "invalid_input" });
      await expect(l12bReconcileOne(db, ek("ledt-w"), T0, r)).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect(await entry(P, KEY, "ledt-w")).toMatchObject({ state: "reserved" });
    expect(await l4Reconcile(db, ek("ledt-w"), 69, T0, "dc:delivered")).toMatchObject({ consumed: 69 });
  });

  it("setExternalTrip does not depend on the clock", async () => {
    for (const bad of [() => { throw new Error("clock down"); }, () => Number.NaN, () => -5]) {
      await clearExternalTrip(ctx);
      await setExternalTrip({ db, clock: { now: bad as () => number } as LedgerCtx["clock"] }, "funded_account");
      expect((await readFlags(db)).externalTrip).toBe(true);
    }
    await clearExternalTrip(ctx);
  });

  it("D4: L5 never releases an entry whose snapshot may have been accepted (release, l5Release, releaseReserved)", async () => {
    const cases: Array<[string, Parameters<typeof mkSnapshot>[0] | null, boolean]> = [
      ["ledt-d4ref", { id: "ledt-d4ref", provider: P, status: "triggered", requestedAt: T0, triggeredAt: T0 }, false], // provider_ref set
      ["ledt-d4ready", { id: "ledt-d4ready", provider: P, status: "ready", requestedAt: T0, triggeredAt: T0, readyAt: T0 }, false],
      ["ledt-d4ing", { id: "ledt-d4ing", provider: P, status: "ingested", requestedAt: T0, triggeredAt: T0, readyAt: T0, delivered: 0 }, false],
      ["ledt-d4req", { id: "ledt-d4req", provider: P, status: "requested", requestedAt: T0 }, true], // NULL ref: row 4
      ["ledt-d4none", null, true],
    ];
    for (const [id, snap, releasable] of cases) {
      for (const via of ["release", "releaseReserved"] as const) {
        const eid = `${id}-${via}`;
        await reserved(eid);
        if (snap !== null) await mkSnapshot({ ...snap, id: eid });
        const ok = via === "release" ? await release(ctx, ek(eid), "provider_rejected") : (await releaseReserved(ctx, ek(eid), "provider_rejected")).changed;
        expect([eid, ok]).toEqual([eid, releasable]);
        expect((await entry(P, KEY, eid))?.state).toBe(releasable ? "released" : "reserved");
        if (!releasable && via === "releaseReserved") {
          expect(await releaseReserved(ctx, ek(eid), "x")).toEqual({ changed: false, refused: "accepted_snapshot" });
        }
      }
    }
    // delivered_units > 0 on a failed snapshot also blocks
    await reserved("ledt-d4del");
    await mkSnapshot({ id: "ledt-d4del", provider: P, status: "requested", requestedAt: T0 });
    await setSnapshot("ledt-d4del", { delivered_units: 3 });
    expect(await l5Release(db, ek("ledt-d4del"), "x", T0)).toBe(false);
    // the orphan path is unaffected (no snapshot row => released; any snapshot row => kept)
    await reserved("ledt-d4orph");
    clock.advance(30 * MIN);
    expect(await releaseOrphans(ctx, P, KEY)).toContain("ledt-d4orph");
  });

  it("releaseReserved releases only reserved entries (never uncertain_held), sanitised, replay-safe", async () => {
    await reserved("ledt-rr1");
    await reserved("ledt-rr2");
    await holdUncertain(ctx, ek("ledt-rr2"), "trigger_outcome_unknown");
    expect(await releaseReserved(ctx, ek("ledt-rr1"), "provider rejected")).toEqual({ changed: true });
    expect(await entry(P, KEY, "ledt-rr1")).toMatchObject({ state: "released", units_reserved: 0, reason: "provider_rejected" });
    expect(await releaseReserved(ctx, ek("ledt-rr1"), "provider_rejected")).toEqual({ changed: false, refused: "not_releasable" });
    expect(await releaseReserved(ctx, ek("ledt-rr2"), "provider_rejected")).toEqual({ changed: false, refused: "not_releasable" });
    expect(await entry(P, KEY, "ledt-rr2")).toMatchObject({ state: "uncertain_held", units_uncertain: 80 });
    // a reconciled entry (consumed > 0; the schema forbids reserved with consumed > 0) is never released
    await reserved("ledt-rr3");
    await reconcile(ctx, ek("ledt-rr3"), 5);
    expect(await releaseReserved(ctx, ek("ledt-rr3"), "x")).toEqual({ changed: false, refused: "not_releasable" });
    expect(await entry(P, KEY, "ledt-rr3")).toMatchObject({ state: "reconciled", units_consumed: 5 });
    await expect(releaseReserved(ctx, { provider: P, periodKey: "bad", entryId: "e" }, "x")).rejects.toMatchObject({ code: "invalid_input" });
  });
});
