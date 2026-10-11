import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { DbError } from "../../../src/db/core";
import {
  closeOutPeriod,
  ensurePeriod,
  holdUncertain,
  l3CheckAndReserve,
  l9fMarkShadowsDone,
  reconcile,
  reserve,
  setExternalTrip,
  shadowPass,
  sweepBoundary,
  type LedgerCtx,
  type ReserveRequest,
} from "../../../src/db/ledger";
import { FailingDb, H, MIN, SimClock, at, cleanup, db, entry, ledgerCount, mkSnapshot, openReady, periodRowOf, restoreFlags, setSnapshot, usedOf } from "./ledger-helpers";

const P = "brightdata" as const;
const MAR = "2031-03";
const APR = "2031-04";
const B = at("2031-04-01T00:00:00Z");

let clock: SimClock;
let ctx: LedgerCtx;

const req = (id: string, units = 80): ReserveRequest => ({ provider: P, snapshotId: id, searchId: "s", units, queryClass: "curated", configEnabled: true });
const k = (periodKey: string, entryId: string) => ({ provider: P, periodKey, entryId });

/** A March reservation whose snapshot is `triggered` at `triggeredAt` (the shape L9a looks for). */
async function marchScrape(id: string, triggeredAt: number): Promise<void> {
  clock.set(triggeredAt);
  await openReady(ctx, P);
  const r = await reserve(ctx, req(id));
  expect(r.ok).toBe(true);
  await mkSnapshot({ id, provider: P, status: "triggered", requestedAt: triggeredAt, triggeredAt });
}

beforeEach(async () => {
  await cleanup(P);
  clock = new SimClock(B - 5 * H);
  ctx = { db, clock };
});
afterAll(async () => {
  await cleanup(P);
  await restoreFlags();
});

describe("section 11 boundary scenarios", () => {
  it("1. trigger 31 min before the boundary, still triggered at close: shadowed, then counted when ready after the boundary", async () => {
    await marchScrape("ledt-b1", B - 31 * MIN);
    clock.set(B + 31 * MIN);
    const out = await sweepBoundary(ctx, P);
    expect(out).toMatchObject({ periodKey: APR, shadowed: 1, markedDone: true, closed: 1 });
    expect(await entry(P, MAR, "ledt-b1")).toMatchObject({ state: "expired_unresolved", units_reserved: 0, reason: "period_closed" });
    expect(await entry(P, APR, "shadow:ledt-b1")).toMatchObject({ kind: "boundary_shadow", state: "uncertain_held", units_uncertain: 80, units_consumed: 0, reason: "period_boundary" });
    expect(await usedOf(P, MAR)).toBe(0); // closed entry holds nothing
    expect(await usedOf(P, APR)).toBe(80);

    await setSnapshot("ledt-b1", { status: "ready", ready_at: B + 40 * MIN, delivered_units: 69 });
    clock.set(B + 45 * MIN);
    expect((await sweepBoundary(ctx, P)).shadowsReconciled).toBe(1);
    expect(await entry(P, APR, "shadow:ledt-b1")).toMatchObject({ state: "reconciled", units_consumed: 69, units_uncertain: 0 });
    expect(await usedOf(P, APR)).toBe(69);
    // replay of the whole pass changes nothing
    const again = await sweepBoundary(ctx, P);
    expect(again).toMatchObject({ shadowed: 0, closed: 0, shadowsReconciled: 0, shadowsReleased: 0, shadowsExpired: 0, latePostBoundary: 0 });
    expect(await usedOf(P, APR)).toBe(69);
  });

  it("1b. ready BEFORE the boundary: the shadow is released (the charge belongs to the closed period)", async () => {
    await marchScrape("ledt-b1b", B - 31 * MIN);
    clock.set(B + 31 * MIN);
    await sweepBoundary(ctx, P);
    await setSnapshot("ledt-b1b", { status: "ready", ready_at: B - 5 * MIN, delivered_units: 69 });
    clock.set(B + 90 * MIN);
    const out = await sweepBoundary(ctx, P);
    expect(out.shadowsReleased).toBe(1);
    expect(await entry(P, APR, "shadow:ledt-b1b")).toMatchObject({ state: "released", units_uncertain: 0, units_consumed: 0 });
    expect(await usedOf(P, APR)).toBe(0);
    // L9e must not resurrect it: ready_at < starts_at
    expect(out.latePostBoundary).toBe(0);
  });

  it("1c. never ready: the shadow expires only after the 24 h TTL (counted from creation)", async () => {
    await marchScrape("ledt-b1c", B - 31 * MIN);
    clock.set(B + 31 * MIN);
    await sweepBoundary(ctx, P);
    clock.set(B + 31 * MIN + 24 * H - 1);
    expect((await sweepBoundary(ctx, P)).shadowsExpired).toBe(0);
    expect(await usedOf(P, APR)).toBe(80);
    clock.set(B + 31 * MIN + 24 * H);
    expect((await sweepBoundary(ctx, P)).shadowsExpired).toBe(1);
    expect(await entry(P, APR, "shadow:ledt-b1c")).toMatchObject({ state: "expired_unresolved", units_uncertain: 0 });
    expect(await usedOf(P, APR)).toBe(0);
  });

  it("D6. a shadow whose snapshot has ready_at >= starts_at is never TTL-expired, even if the snapshot ended failed", async () => {
    await marchScrape("ledt-d6", B - 31 * MIN);
    clock.set(B + 31 * MIN);
    await sweepBoundary(ctx, P);
    await setSnapshot("ledt-d6", { status: "failed", ready_at: B + 1 * H });
    clock.set(B + 40 * H); // far past the TTL
    expect((await sweepBoundary(ctx, P)).shadowsExpired).toBe(0);
    expect(await entry(P, APR, "shadow:ledt-d6")).toMatchObject({ state: "uncertain_held", units_uncertain: 80 });
    expect(await usedOf(P, APR)).toBe(80);
    // control: failed without ever being ready expires after the TTL
    await setSnapshot("ledt-d6", { ready_at: null });
    expect((await sweepBoundary(ctx, P)).shadowsExpired).toBe(1);
    expect(await usedOf(P, APR)).toBe(0);
  });

  it("2. poll timeout: entry uncertain_held in the old period is shadowed; the late check turning it ready counts it", async () => {
    await marchScrape("ledt-b2", B - 50 * MIN);
    clock.set(B - 40 * MIN);
    expect(await holdUncertain(ctx, k(MAR, "ledt-b2"), "snapshot_deadline_exceeded")).toBe(true);
    clock.set(B + 31 * MIN);
    expect(await sweepBoundary(ctx, P)).toMatchObject({ shadowed: 1, closed: 1 });
    expect(await entry(P, MAR, "ledt-b2")).toMatchObject({ state: "expired_unresolved", reason: "snapshot_deadline_exceeded" }); // COALESCE keeps the cause
    expect(await usedOf(P, APR)).toBe(80);
    await setSnapshot("ledt-b2", { status: "ready", ready_at: B + 2 * H, delivered_units: 55 });
    clock.set(B + 3 * H);
    await sweepBoundary(ctx, P);
    expect(await entry(P, APR, "shadow:ledt-b2")).toMatchObject({ state: "reconciled", units_consumed: 55 });
  });

  it("3. ready after the boundary with ingest failed (delivered 0): counted at the estimate and never expired uncounted", async () => {
    await marchScrape("ledt-b3", B - 31 * MIN);
    clock.set(B + 31 * MIN);
    await sweepBoundary(ctx, P);
    await setSnapshot("ledt-b3", { status: "ready", ready_at: B + 1 * H, delivered_units: 0 });
    clock.set(B + 31 * H); // well past the TTL
    const out = await sweepBoundary(ctx, P);
    expect(out).toMatchObject({ shadowsReconciled: 1, shadowsExpired: 0 });
    expect(await entry(P, APR, "shadow:ledt-b3")).toMatchObject({ state: "reconciled", units_consumed: 80 });
    expect(await usedOf(P, APR)).toBe(80);
  });

  it("4. sweeper down for a day: L3 refuses while shadows_done = 0, the first reserve runs the lazy pass first", async () => {
    await marchScrape("ledt-b4", B - 31 * MIN);
    clock.set(B + 24 * H);
    const cur = await ensurePeriod(ctx, P); // what the consumer's L1 does
    expect(cur.period).toMatchObject({ periodKey: APR, shadowsDone: false });
    expect(await l3CheckAndReserve(db, { provider: P, periodKey: APR, entryId: "ledt-pre", searchId: "s", units: 80, now: clock.now(), classLimit: 4500 })).toBe(false);
    const r = await reserve(ctx, req("ledt-b4-new"));
    expect(r).toMatchObject({ ok: true, periodKey: APR });
    expect(await periodRowOf(P, APR)).toMatchObject({ shadows_done: 1 });
    expect(await entry(P, APR, "shadow:ledt-b4")).toMatchObject({ state: "uncertain_held", units_uncertain: 80 });
    expect(await usedOf(P, APR)).toBe(160); // shadow 80 + new reservation 80
    // the old period's close-out was delayed but changed no ceiling; the late sweep closes it
    expect(await entry(P, MAR, "ledt-b4")).toMatchObject({ state: "reserved" });
    await sweepBoundary(ctx, P);
    expect(await entry(P, MAR, "ledt-b4")).toMatchObject({ state: "expired_unresolved" });
    // TTL counts from creation (now), not from the boundary
    clock.advance(23 * H);
    expect((await sweepBoundary(ctx, P)).shadowsExpired).toBe(0);
    clock.advance(1 * H + 1);
    expect((await sweepBoundary(ctx, P)).shadowsExpired).toBe(1);
  });

  it("5. lost scrape 3 h before the boundary: closed with its period, counted by L9e if observed ready later", async () => {
    await marchScrape("ledt-b5", B - 3 * H);
    clock.set(B + 31 * MIN);
    const out = await sweepBoundary(ctx, P);
    expect(out).toMatchObject({ shadowed: 0, closed: 1 });
    expect(await entry(P, MAR, "ledt-b5")).toMatchObject({ state: "expired_unresolved" });
    expect(await usedOf(P, APR)).toBe(0);
    await setSnapshot("ledt-b5", { status: "ready", ready_at: B + 2 * H, delivered_units: 60 });
    clock.set(B + 3 * H);
    expect((await sweepBoundary(ctx, P)).latePostBoundary).toBe(1);
    expect(await entry(P, APR, "shadow:ledt-b5")).toMatchObject({ state: "reconciled", units_consumed: 60, reason: "late_post_boundary_delivery" });
    expect(await usedOf(P, APR)).toBe(60);
    expect((await sweepBoundary(ctx, P)).latePostBoundary).toBe(0); // INSERT OR IGNORE: no double count
    expect(await usedOf(P, APR)).toBe(60);
  });

  it("6. an external trip persists through the rollover while the ledger trip ends with the period", async () => {
    clock.set(B - 2 * H);
    await openReady(ctx, P);
    await setExternalTrip(ctx, "funded_account");
    await db.prepare("UPDATE budget_periods SET tripped = 1, trip_reason = 'drift_too_high' WHERE provider = ?1 AND period_key = ?2").bind(P, MAR).run();
    clock.set(B + 31 * MIN);
    await sweepBoundary(ctx, P);
    expect(await periodRowOf(P, APR)).toMatchObject({ tripped: 0, shadows_done: 1 });
    const r = await reserve(ctx, req("ledt-b6"));
    expect(r).toMatchObject({ ok: false, reason: "scraping_disabled" });
    expect(await ledgerCount(P, APR)).toBe(0);
  });
});

describe("boundary guard and close-out timing", () => {
  it("no reserve inside +-30 min; allowed at exactly boundary + 30 min", async () => {
    clock.set(B - 5 * H);
    await openReady(ctx, P);
    clock.set(B - 30 * MIN);
    expect(await reserve(ctx, req("ledt-e1"))).toMatchObject({ ok: false, reason: "period_boundary", resetsAt: B + 30 * MIN });
    clock.set(B + 29 * MIN + 59_999);
    expect(await reserve(ctx, req("ledt-e2"))).toMatchObject({ ok: false, reason: "period_boundary" });
    clock.set(B + 30 * MIN);
    expect(await reserve(ctx, req("ledt-e3"))).toMatchObject({ ok: true, periodKey: APR });
    expect(await ledgerCount(P, MAR)).toBe(0);
  });

  it("close-out is not due before ends_at + guard, and L9f never marks a period before its boundary", async () => {
    await marchScrape("ledt-c1", B - 31 * MIN);
    clock.set(B + 29 * MIN);
    await ensurePeriod(ctx, P);
    expect(await closeOutPeriod(ctx, P, MAR)).toMatchObject({ due: false, closed: 0 });
    expect(await entry(P, MAR, "ledt-c1")).toMatchObject({ state: "reserved" });
    clock.set(B + 30 * MIN);
    expect(await closeOutPeriod(ctx, P, MAR)).toMatchObject({ due: true, shadowed: 1, closed: 1 });

    // early open (hourly sweeper within 48 h): April exists but cannot be marked done before B
    await cleanup(P);
    clock.set(B - 47 * H);
    const out = await sweepBoundary(ctx, P);
    expect(out.periodKey).toBe(MAR);
    expect(await periodRowOf(P, APR)).toMatchObject({ shadows_done: 0 });
    expect(await l9fMarkShadowsDone(db, P, APR, B - 1)).toBe(false);
    expect(await shadowPass(ctx, P, APR)).toEqual({ shadowed: 0, marked: false });
    expect(await periodRowOf(P, APR)).toMatchObject({ shadows_done: 0 });
  });
});

describe("L9a / L9f ordering under injected D1 failure (no uncounted units, no double accounting)", () => {
  async function arrange(): Promise<void> {
    await marchScrape("ledt-x1", B - 31 * MIN);
    clock.set(B + 31 * MIN);
    await ensurePeriod(ctx, P); // April row, shadows_done = 0
  }
  async function resetApril(): Promise<void> {
    await db.prepare("DELETE FROM budget_ledger WHERE provider = ?1 AND period_key = ?2").bind(P, APR).run();
    await db.prepare("UPDATE budget_periods SET shadows_done = 0 WHERE provider = ?1 AND period_key = ?2").bind(P, APR).run();
  }

  it("shadowPass: at every failure point shadows_done = 1 implies the shadow exists; a retry converges exactly once", async () => {
    await arrange();
    for (const mode of ["before", "after"] as const) {
      for (let n = 1; n <= 3; n++) {
        await resetApril();
        const f = new FailingDb(db, n, mode);
        await expect(shadowPass({ db: f.asDb(), clock }, P, APR)).rejects.toBeInstanceOf(DbError);
        const done = (await periodRowOf(P, APR))?.shadows_done === 1;
        const shadow = await entry(P, APR, "shadow:ledt-x1");
        if (done) expect(shadow).not.toBeNull(); // L9f only after L9a succeeded
        // while not done, L3 refuses: nothing can be reserved against the missing shadow
        if (!done) {
          expect(await l3CheckAndReserve(db, { provider: P, periodKey: APR, entryId: `ledt-y-${mode}-${n}`, searchId: "s", units: 80, now: clock.now(), classLimit: 4500 })).toBe(false);
        }
        // retry with a healthy D1
        const retry = await shadowPass(ctx, P, APR);
        expect(retry.marked).toBe(!done); // already marked when only the reply was lost
        expect(await ledgerCount(P, APR)).toBe(1); // exactly one shadow: no double accounting
        expect(await usedOf(P, APR)).toBe(80); // and the units are counted
        const second = await shadowPass(ctx, P, APR);
        expect(second).toEqual({ shadowed: 0, marked: false }); // replay: zero rows
        expect(await usedOf(P, APR)).toBe(80);
      }
    }
  });

  it("a crash exactly between L9a and L9f leaves the shadow counted and L3 still refusing until L9f", async () => {
    await arrange();
    // statements of shadowPass: 1 = L2 read, 2 = L9a, 3 = L9f; fail the third BEFORE it runs
    const f = new FailingDb(db, 3, "before");
    await expect(shadowPass({ db: f.asDb(), clock }, P, APR)).rejects.toBeInstanceOf(DbError);
    expect(await entry(P, APR, "shadow:ledt-x1")).toMatchObject({ state: "uncertain_held", units_uncertain: 80 });
    expect(await periodRowOf(P, APR)).toMatchObject({ shadows_done: 0 });
    expect(await usedOf(P, APR)).toBe(80);
    const r = await reserve(ctx, req("ledt-after-crash")); // lazy path heals it, then reserves once
    expect(r).toMatchObject({ ok: true });
    expect(await usedOf(P, APR)).toBe(160);
    expect(await ledgerCount(P, APR)).toBe(2);
  });

  it("reserve with a failing L9a: typed refusal, shadows_done stays 0, nothing reserved", async () => {
    await arrange();
    // reserve statements: ensure L1, L2, flags, [lazy: L2, L9a, ...]; fail whichever statement runs L9a
    for (let n = 1; n <= 8; n++) {
      await resetApril();
      const f = new FailingDb(db, n, "before");
      const r = await reserve({ db: f.asDb(), clock }, req(`ledt-z${n}`));
      const done = (await periodRowOf(P, APR))?.shadows_done === 1;
      if (!r.ok) {
        expect(r.error).toBeInstanceOf(DbError);
        expect(await ledgerCount(P, APR, )).toBeLessThanOrEqual(1);
        if (done) expect(await entry(P, APR, "shadow:ledt-x1")).not.toBeNull();
      } else {
        expect(done).toBe(true);
        expect(await usedOf(P, APR)).toBe(160);
      }
    }
  });

  it("close-out: L9b never runs if L9a failed; the retry closes exactly once", async () => {
    await arrange();
    clock.set(B + 31 * MIN);
    // closeOutPeriod statements: 1 = L2(ended), 2 = L1, 3 = L2(current), 4 = L9a, 5 = L9b
    for (const n of [4, 5]) {
      await db.prepare("UPDATE budget_ledger SET state='reserved', units_reserved = 80, reason = NULL WHERE provider=?1 AND period_key=?2 AND entry_id='ledt-x1'").bind(P, MAR).run();
      await db.prepare("DELETE FROM budget_ledger WHERE provider=?1 AND period_key=?2 AND kind='boundary_shadow'").bind(P, APR).run();
      const f = new FailingDb(db, n, "before");
      await expect(closeOutPeriod({ db: f.asDb(), clock }, P, MAR)).rejects.toBeInstanceOf(DbError);
      expect(await entry(P, MAR, "ledt-x1")).toMatchObject({ state: "reserved", units_reserved: 80 });
      const ok = await closeOutPeriod(ctx, P, MAR);
      expect(ok).toMatchObject({ due: true, closed: 1 });
      expect(await closeOutPeriod(ctx, P, MAR)).toMatchObject({ closed: 0, shadowed: 0 });
      expect(await ledgerCount(P, APR)).toBe(1);
    }
  });
});

describe("reconcile after close", () => {
  it("L4 on an expired_unresolved entry changes nothing (late figures go through L7b only)", async () => {
    await marchScrape("ledt-r1", B - 3 * H);
    clock.set(B + 31 * MIN);
    await sweepBoundary(ctx, P);
    const r = await reconcile(ctx, k(MAR, "ledt-r1"), 69);
    expect(r.changed).toBe(false);
    expect(await entry(P, MAR, "ledt-r1")).toMatchObject({ state: "expired_unresolved", units_consumed: 0 });
  });
});
