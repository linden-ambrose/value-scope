import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { DbError } from "../../../src/db/core";
import {
  H6_SQL,
  H15_DUE_SQL,
  H15_EXPIRED_LEASE_SQL,
  H15_PAST_DEADLINE_SQL,
  armResend,
  claimJob,
  failJob,
  failResendExhausted,
  isReservedTrigger,
  prepareTrigger,
  readJob,
  recordTriggerFailed,
  recordTriggered,
  renewLease,
  selectDueJobs,
  selectExpiredLeases,
  selectPastDeadline,
  consumeReservedTrigger,
  type PrepareTriggerRequest,
  type ReservedTrigger,
} from "../../../src/db/jobs";
import { holdUncertain, releaseOrphans, reserve, tripPeriod, setExternalTrip, type LedgerCtx } from "../../../src/db/ledger";
import { H, MIN, SimClock, at, cleanup, db, entry, ledgerCount, openReady, restoreFlags, theSearch, uid, usedOf } from "./ledger-helpers";

const P = "fake" as const;
const KEY = "2031-03";
const T0 = at("2031-03-10T12:00:00Z");

let clock: SimClock;
let ctx: LedgerCtx;

interface JobOpts {
  status?: "queued" | "running" | "waiting" | "succeeded" | "failed";
  stage?: "trigger" | "poll" | "ingest" | "finalize";
  wakeAt?: number | null;
  leaseUntil?: number | null;
  nextAttemptAt?: number | null;
  deadlineAt?: number;
  attempts?: number;
  maxAttempts?: number;
  resendCount?: number;
  snapshotId?: string | null;
}

async function mkJob(o: JobOpts = {}): Promise<string> {
  const id = uid("ledt-jobs");
  const status = o.status ?? "queued";
  const terminal = status === "succeeded" || status === "failed";
  await db
    .prepare(
      `INSERT INTO jobs (job_id, type, search_id, idempotency_key, status, stage, attempts, max_attempts, resend_count, snapshot_id,
                         lease_until, next_attempt_at, wake_at, deadline_at, created_at, updated_at, finished_at)
       VALUES (?1, 'search_fetch', ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?14, ?15)`,
    )
    .bind(
      id,
      await theSearch(),
      uid("ledt-idem"),
      status,
      o.stage ?? "trigger",
      o.attempts ?? 0,
      o.maxAttempts ?? 60,
      o.resendCount ?? 0,
      o.snapshotId ?? null,
      o.leaseUntil ?? null,
      o.nextAttemptAt ?? null,
      terminal ? null : o.wakeAt === undefined ? T0 + 2 * MIN : o.wakeAt,
      o.deadlineAt ?? T0 + 30 * MIN,
      T0,
      terminal ? T0 : null,
    )
    .run();
  return id;
}

async function prep(over: Partial<PrepareTriggerRequest> = {}): Promise<{ jobId: string; snap: string; req: PrepareTriggerRequest }> {
  const jobId = await mkJob({ status: "queued", wakeAt: T0 + MIN });
  const c = await claimJob(db, clock, jobId);
  if (c === null) throw new Error("claim failed");
  const snap = uid("ledt-snap");
  const req: PrepareTriggerRequest = {
    provider: P,
    claim: { jobId, attempts: c.attempts, leaseUntil: c.leaseUntil },
    searchId: await theSearch(),
    snapshotId: snap,
    pages: 1,
    units: 80,
    queryClass: "curated",
    configEnabled: true,
    ...over,
  };
  return { jobId, snap, req };
}
async function snapRow(id: string): Promise<{ status: string; provider_ref: string | null; job_id: string } | null> {
  return db.prepare("SELECT status, provider_ref, job_id FROM fetch_snapshots WHERE snapshot_id = ?1").bind(id).first();
}
async function snapCount(): Promise<number> {
  return (await db.prepare("SELECT COUNT(*) AS n FROM fetch_snapshots WHERE provider = ?1").bind(P).first<{ n: number }>())?.n ?? -1;
}
async function jobCount(): Promise<number> {
  return (await db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE job_id LIKE 'ledt-jobs%'").first<{ n: number }>())?.n ?? -1;
}

beforeEach(async () => {
  await cleanup(P);
  await db.prepare("DELETE FROM jobs WHERE job_id LIKE 'ledt-jobs%'").run();
  clock = new SimClock(T0);
  ctx = { db, clock };
  await openReady(ctx, P);
});
afterAll(async () => {
  await cleanup(P);
  await db.prepare("DELETE FROM jobs WHERE job_id LIKE 'ledt-jobs%'").run();
  await restoreFlags();
});

describe("H6 claim", () => {
  it("claims a queued job, increments attempts, sets lease and wake_at", async () => {
    const id = await mkJob({ status: "queued", stage: "poll" });
    const c = await claimJob(db, clock, id, 60_000);
    expect(c).toMatchObject({ jobId: id, stage: "poll", attempts: 1, leaseUntil: T0 + 60_000, pollCount: 0 });
    expect(await readJob(db, id)).toMatchObject({ status: "running", attempts: 1, leaseUntil: T0 + 60_000, wakeAt: T0 + 60_000 });
  });

  it("a live lease cannot be re-claimed; an expired one can (attempts increments)", async () => {
    const id = await mkJob();
    expect(await claimJob(db, clock, id)).not.toBeNull();
    expect(await claimJob(db, clock, id)).toBeNull();
    clock.advance(60_001);
    const again = await claimJob(db, clock, id);
    expect(again?.attempts).toBe(2);
  });

  it("never claims a terminal job, a past-deadline job, an out-of-attempts job or an early delivery", async () => {
    expect(await claimJob(db, clock, await mkJob({ status: "succeeded" }))).toBeNull();
    expect(await claimJob(db, clock, await mkJob({ status: "failed" }))).toBeNull();
    expect(await claimJob(db, clock, await mkJob({ deadlineAt: T0 }))).toBeNull();
    expect(await claimJob(db, clock, await mkJob({ attempts: 3, maxAttempts: 3 }))).toBeNull();
    const early = await mkJob({ status: "waiting", nextAttemptAt: T0 + 10_000 });
    expect(await claimJob(db, clock, early)).toBeNull();
    clock.advance(8_001); // within the 2 s tolerance
    expect(await claimJob(db, clock, early)).not.toBeNull();
    expect(await claimJob(db, clock, "ledt-jobs-missing")).toBeNull();
  });

  it("concurrent claimers: exactly one wins (D1 serialises statements on a single connection; the CAS predicate is what guarantees it)", async () => {
    const id = await mkJob();
    const results = await Promise.all(Array.from({ length: 6 }, () => claimJob(db, clock, id)));
    expect(results.filter((r) => r !== null)).toHaveLength(1);
    expect((await readJob(db, id))?.attempts).toBe(1);
  });

  it("idempotent replay of the same delivery after the lease was taken is a no-op", async () => {
    const id = await mkJob();
    await claimJob(db, clock, id);
    const before = await readJob(db, id);
    expect(await claimJob(db, clock, id)).toBeNull();
    expect(await readJob(db, id)).toEqual(before);
  });

  it("renewLease extends only a live running lease", async () => {
    const id = await mkJob();
    expect((await renewLease(db, clock, id, { attempts: 1 })).changed).toBe(false);
    await claimJob(db, clock, id);
    clock.advance(30_000);
    expect((await renewLease(db, clock, id, { attempts: 1 }, 60_000)).changed).toBe(true);
    expect((await readJob(db, id))?.leaseUntil).toBe(T0 + 90_000);
    clock.advance(120_000);
    expect((await renewLease(db, clock, id, { attempts: 1 })).changed).toBe(false);
  });

  it("a corrupted job row surfaces corrupt_state (never a silent default)", async () => {
    const id = await mkJob();
    await db.prepare("UPDATE jobs SET poll_count = 'abc' WHERE job_id = ?1").bind(id).run();
    await expect(claimJob(db, clock, id)).rejects.toMatchObject({ code: "corrupt_state" });
    const id2 = await mkJob({ snapshotId: null });
    await db.prepare("UPDATE jobs SET attempts = 'x' WHERE job_id = ?1").bind(id2).run();
    await expect(readJob(db, id2)).rejects.toBeInstanceOf(DbError);
  });

  it("rejects invalid input before touching D1", async () => {
    await expect(claimJob(db, clock, "", 60_000)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(claimJob(db, clock, "j", 0)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(claimJob(db, { now: () => Number.NaN as never }, "j")).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("failJob only fails a non-terminal job and caps the message", async () => {
    const id = await mkJob();
    expect((await failJob(db, clock, id, "snapshot_deadline_exceeded", "x".repeat(500), null)).changed).toBe(true);
    expect(await failJob(db, clock, id, "internal_error", "again", null)).toEqual({ changed: false, reason: "already_terminal" });
    const r = await db.prepare("SELECT status, last_error_code, length(last_error_message) AS n, wake_at, finished_at FROM jobs WHERE job_id = ?1").bind(id).first();
    expect(r).toMatchObject({ status: "failed", last_error_code: "snapshot_deadline_exceeded", n: 300, wake_at: null, finished_at: T0 });
  });
});

describe("H15 sweeper", () => {
  it("selects due, expired-lease and past-deadline jobs, bounded and ordered by wake_at", async () => {
    const due = await mkJob({ status: "waiting", wakeAt: T0 - 5 });
    const notDue = await mkJob({ status: "waiting", wakeAt: T0 + H });
    const lease = await mkJob({ status: "running", leaseUntil: T0 - 10, wakeAt: T0 - 10 });
    const liveLease = await mkJob({ status: "running", leaseUntil: T0 + 10, wakeAt: T0 + 10 });
    const late = await mkJob({ status: "waiting", wakeAt: T0 - 20, deadlineAt: T0 - 1 });
    await mkJob({ status: "succeeded" });
    const ids = (rows: { jobId: string }[]) => rows.map((r) => r.jobId);
    expect(ids(await selectDueJobs(db, clock))).toEqual([late, lease, due]);
    expect(ids(await selectDueJobs(db, clock))).not.toContain(notDue);
    expect(ids(await selectExpiredLeases(db, clock))).toEqual([lease]);
    expect(ids(await selectExpiredLeases(db, clock))).not.toContain(liveLease);
    expect(ids(await selectPastDeadline(db, clock))).toEqual([late]);
    expect(await selectDueJobs(db, clock, 2)).toHaveLength(2);
  });

  it("caps the limit at 20 even when asked for more", async () => {
    for (let i = 0; i < 22; i += 1) await mkJob({ status: "queued", wakeAt: T0 - 1 - i });
    expect(await selectDueJobs(db, clock, 500)).toHaveLength(20);
  });

  it("armResend: two concurrent sweeps send once; wake_at is pushed 120 s and resend_count counts", async () => {
    const id = await mkJob({ status: "queued", wakeAt: T0 - 1 });
    const out = await Promise.all([armResend(db, clock, id, { attempts: 0 }), armResend(db, clock, id, { attempts: 0 }), armResend(db, clock, id, { attempts: 0 })]);
    expect(out.filter((x) => x !== null)).toHaveLength(1);
    expect(out.find((x) => x !== null)).toMatchObject({ jobId: id, resendCount: 1 });
    expect(await readJob(db, id)).toMatchObject({ wakeAt: T0 + 120_000, resendCount: 1 });
    expect(await armResend(db, clock, id, { attempts: 0 })).toBeNull(); // not due any more
  });

  it("re-send budget: 5 re-sends, then armResend refuses and failResendExhausted fails the job once", async () => {
    const id = await mkJob({ status: "waiting", wakeAt: T0 - 1, resendCount: 4 });
    expect(await armResend(db, clock, id, { attempts: 0 })).toMatchObject({ resendCount: 5 });
    clock.advance(121_000);
    expect(await armResend(db, clock, id, { attempts: 0 })).toBeNull();
    expect(await failResendExhausted(db, clock, id, { attempts: 0 })).toBe(true);
    expect(await failResendExhausted(db, clock, id, { attempts: 0 })).toBe(false);
    expect(await readJob(db, id)).toMatchObject({ status: "failed", wakeAt: null });
    const live = await mkJob({ status: "waiting", wakeAt: T0 - 1, resendCount: 1 });
    expect(await failResendExhausted(db, clock, live, { attempts: 0 })).toBe(false);
  });

  it("does not re-send terminal jobs", async () => {
    expect(await armResend(db, clock, await mkJob({ status: "succeeded" }), { attempts: 0 })).toBeNull();
  });
});

describe("query plans", () => {
  async function plan(sql: string, binds: (string | number)[]): Promise<string> {
    const r = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
    return r.results.map((x) => x.detail).join(" | ");
  }
  it("H6 is a primary-key point update (no scan)", async () => {
    const p = await plan(H6_SQL, ["j", T0, 60_000]);
    expect(p).toMatch(/SEARCH jobs USING (PRIMARY KEY|INDEX sqlite_autoindex_jobs)/);
    expect(p).not.toMatch(/SCAN jobs/);
  });
  it("H15 selects are served by idx_jobs_wake without a full scan or temp sort", async () => {
    for (const sql of [H15_DUE_SQL, H15_EXPIRED_LEASE_SQL, H15_PAST_DEADLINE_SQL]) {
      const p = await plan(sql, [T0, 20]);
      expect(p).toContain("idx_jobs_wake");
      expect(p).not.toMatch(/SCAN jobs(?! USING)/);
      expect(p).not.toMatch(/TEMP B-TREE/);
    }
  });
});

describe("H7 prepareTrigger", () => {
  it("reserves, then writes the requested snapshot row and job update in one step; the provider is not called", async () => {
    const { jobId, snap, req } = await prep({ queryKey: "US|x" });
    const r = await prepareTrigger(ctx, req);
    expect(r.ok).toBe(true);
    if (!r.ok) throw new Error("unreachable");
    expect(isReservedTrigger(r.trigger)).toBe(true);
    expect(isReservedTrigger({ ...r.trigger })).toBe(false); // a structural copy is not a reservation
    expect(r.trigger).toMatchObject({ snapshotId: snap, periodKey: KEY, units: 80, requestedAt: T0 });
    expect(await entry(P, KEY, snap)).toMatchObject({ state: "reserved", units_estimated: 80 });
    expect(await snapRow(snap)).toMatchObject({ status: "requested", provider_ref: null, job_id: jobId });
    expect(await readJob(db, jobId)).toMatchObject({ snapshotId: snap, triggerAttempts: 1 });
  });

  it("replay (same snapshot id) never yields a second ReservedTrigger and does not double-count", async () => {
    const { jobId, snap, req } = await prep();
    expect((await prepareTrigger(ctx, req)).ok).toBe(true);
    const again = await prepareTrigger(ctx, req);
    expect(again).toMatchObject({ ok: false, reason: "already_prepared", existing: { status: "requested", providerRef: null } });
    expect(await snapCount()).toBe(1);
    expect(await ledgerCount(P, KEY)).toBe(1);
    expect((await readJob(db, jobId))?.triggerAttempts).toBe(1);
    expect(snap).toBeTruthy();
  });

  it("concurrent preparers of one snapshot id: exactly one gets the trigger", async () => {
    const { req } = await prep();
    const rs = await Promise.all([prepareTrigger(ctx, req), prepareTrigger(ctx, req), prepareTrigger(ctx, req)]);
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(await snapCount()).toBe(1);
  });

  it("refused paths (config off, runtime off, external trip, period tripped) write no snapshot and no ledger rows", async () => {
    const jobsBefore = await jobCount();
    const a = await prep({ configEnabled: false });
    expect(await prepareTrigger(ctx, a.req)).toMatchObject({ ok: false, reason: "scraping_disabled" });

    await db.prepare("UPDATE runtime_flags SET value = 0 WHERE flag = 'scraping_enabled'").run();
    const b = await prep();
    expect(await prepareTrigger(ctx, b.req)).toMatchObject({ ok: false, reason: "scraping_disabled" });
    await db.prepare("UPDATE runtime_flags SET value = 1 WHERE flag = 'scraping_enabled'").run();

    await setExternalTrip(ctx, "test");
    const c = await prep();
    expect(await prepareTrigger(ctx, c.req)).toMatchObject({ ok: false, reason: "scraping_disabled" });
    await db.prepare("UPDATE runtime_flags SET value = 0 WHERE flag = 'external_trip'").run();

    await tripPeriod(ctx, P, KEY, "test");
    const d = await prep();
    expect(await prepareTrigger(ctx, d.req)).toMatchObject({ ok: false, reason: "scraping_disabled" });

    expect(await snapCount()).toBe(0);
    expect(await ledgerCount(P)).toBe(0);
    expect((await readJob(db, d.jobId))?.snapshotId).toBeNull();
    expect(await jobCount()).toBe(jobsBefore + 4); // only the fixture rows
  });

  it("class limit / allowance refusals write nothing else", async () => {
    const big = await prep({ units: 4600 });
    expect(await prepareTrigger(ctx, big.req)).toMatchObject({ ok: false, reason: "allowance_exhausted" });
    const share = await prep({ units: 3200, queryClass: "public_new" });
    expect(await prepareTrigger(ctx, share.req)).toMatchObject({ ok: false, reason: "headroom_reserved" });
    expect(await snapCount()).toBe(0);
    expect(await ledgerCount(P, KEY)).toBe(0);
  });

  it("shadows_done = 0 refuses (period_boundary) and writes nothing", async () => {
    await db.prepare("UPDATE budget_periods SET shadows_done = 0 WHERE provider = ?1 AND period_key = ?2").bind(P, KEY).run();
    // Inside the guard window the lazy shadow pass cannot run, so the refusal is certain.
    clock.set(at("2031-03-01T00:05:00Z"));
    const p = await prep();
    expect(await prepareTrigger(ctx, p.req)).toMatchObject({ ok: false, reason: "period_boundary" });
    expect(await snapCount()).toBe(0);
    expect(await ledgerCount(P, KEY)).toBe(0);
  });

  it("crash window: reserve done, process dies before the snapshot batch -> orphan the ledger releases after 10 min", async () => {
    const { req, snap } = await prep();
    const res = await reserve(ctx, { provider: P, snapshotId: snap, searchId: req.searchId, units: 80, queryClass: "curated", configEnabled: true });
    expect(res.ok).toBe(true); // ...crash here: no snapshot row, no provider call
    expect(await snapCount()).toBe(0);
    expect(await releaseOrphans(ctx, P, KEY)).toEqual([]); // too young
    clock.advance(11 * MIN);
    expect(await releaseOrphans(ctx, P, KEY)).toEqual([snap]);
    expect(await entry(P, KEY, snap)).toMatchObject({ state: "released", units_reserved: 0 });
  });

  it("a retried consumer after that crash may prepare again (reservation replayed, snapshot row absent)", async () => {
    const { req, snap } = await prep();
    await reserve(ctx, { provider: P, snapshotId: snap, searchId: req.searchId, units: 80, queryClass: "curated", configEnabled: true });
    const r = await prepareTrigger(ctx, req);
    expect(r).toMatchObject({ ok: true, replayedReservation: true });
    expect(await ledgerCount(P, KEY)).toBe(1);
  });
});

describe("H7 outcomes", () => {
  async function ready(): Promise<{ trigger: ReservedTrigger; jobId: string; snap: string; searchId: string }> {
    const { jobId, snap, req } = await prep();
    const r = await prepareTrigger(ctx, req);
    if (!r.ok) throw new Error("not ok");
    return { trigger: r.trigger, jobId, snap, searchId: req.searchId };
  }

  it("recordTriggered stores the ref, marks triggered, moves search and job forward; replay is harmless", async () => {
    const { trigger, jobId, snap, searchId } = await ready();
    expect(await recordTriggered(ctx, trigger, "ref-1", T0 + 30_000, { retryDelaysMs: [] })).toEqual({ refStored: true, jobAdvanced: true });
    expect(await snapRow(snap)).toMatchObject({ status: "triggered", provider_ref: "ref-1" });
    expect(await readJob(db, jobId)).toMatchObject({ status: "waiting", stage: "poll", wakeAt: T0 + 30_000 + 120_000 });
    const s = await db.prepare("SELECT status FROM searches WHERE search_id = ?1").bind(searchId).first<{ status: string }>();
    expect(s?.status).toBe("fetching");
    expect(await recordTriggered(ctx, trigger, "ref-other", T0 + 30_000, { retryDelaysMs: [] })).toMatchObject({ refStored: false, reason: "ref_conflict" });
    expect(await recordTriggered(ctx, trigger, "ref-1", T0 + 30_000, { retryDelaysMs: [] })).toMatchObject({ refStored: true }); // same ref: idempotent
    expect((await snapRow(snap))?.provider_ref).toBe("ref-1"); // first ref wins
    await db.prepare("UPDATE searches SET status = 'queued' WHERE search_id = ?1").bind(searchId).run();
  });

  it("recordTriggered retries D1 failures in-process with injected sleeps and reports exhaustion", async () => {
    const { trigger } = await ready();
    const sleeps: number[] = [];
    const failing = { ...ctx, db: { prepare: () => { throw new Error("d1 down"); }, batch: () => { throw new Error("d1 down"); } } as unknown as typeof db };
    const ok = await recordTriggered(failing, trigger, "ref-2", T0 + 1, { sleep: async (ms) => void sleeps.push(ms) });
    expect(ok).toEqual({ refStored: false, reason: "d1_error" });
    expect(sleeps).toEqual([0, 200, 1000]);
  });

  it("429 / 4xx before acceptance -> ledger released, snapshot failed", async () => {
    const { trigger, snap } = await ready();
    const r = await recordTriggerFailed(ctx, trigger, { kind: "rejected", reason: "http_429" });
    expect(r).toMatchObject({ applied: true, ledgerChanged: true, snapshotFailed: true });
    expect(await entry(P, KEY, snap)).toMatchObject({ state: "released", units_reserved: 0, reason: "http_429" });
    expect((await snapRow(snap))?.status).toBe("failed");
    expect(await recordTriggerFailed(ctx, trigger, { kind: "rejected", reason: "http_429" })).toMatchObject({ applied: true, ledgerChanged: false, snapshotFailed: false });
  });

  it("unknown outcome -> ledger held (full estimate), snapshot stays requested, never released by the orphan sweep", async () => {
    const { trigger, snap } = await ready();
    const r = await recordTriggerFailed(ctx, trigger, { kind: "unknown", reason: "trigger_outcome_unknown" });
    expect(r).toMatchObject({ applied: true, ledgerChanged: true, snapshotFailed: false });
    expect(await entry(P, KEY, snap)).toMatchObject({ state: "uncertain_held", units_uncertain: 80, units_reserved: 0 });
    expect((await snapRow(snap))?.status).toBe("requested");
    clock.advance(H);
    expect(await releaseOrphans(ctx, P, KEY)).toEqual([]);
  });

  it("helpers refuse a forged trigger", async () => {
    const forged = { provider: P, snapshotId: "a", searchId: "b", jobId: "c", periodKey: KEY, units: 1, pages: 1, requestedAt: T0 } as unknown as ReservedTrigger;
    await expect(recordTriggerFailed(ctx, forged, { kind: "unknown", reason: "x" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(recordTriggered(ctx, forged, "r", 1)).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("recordTriggered on a job that went terminal still keeps the accepted provider_ref", async () => {
    const { trigger, jobId, snap } = await ready();
    await failJob(db, clock, jobId, "canceled_by_admin", "admin", null);
    const r = await recordTriggered(ctx, trigger, "ref-keep", T0 + 1000, { retryDelaysMs: [] });
    expect(r).toEqual({ refStored: true, jobAdvanced: false });
    expect(await snapRow(snap)).toMatchObject({ status: "triggered", provider_ref: "ref-keep" });
    expect((await readJob(db, jobId))?.status).toBe("failed");
  });

  it("a trigger is single use", async () => {
    const { trigger } = await ready();
    expect(consumeReservedTrigger(trigger)).toBe(trigger);
    expect(() => consumeReservedTrigger(trigger)).toThrow(DbError);
    expect(() => consumeReservedTrigger({ ...trigger })).toThrow(DbError);
  });
});

describe("H7 fencing", () => {
  it("two claims across a lease expiry then two prepares: exactly one trigger, the stale claimer gets lease_lost", async () => {
    const jobId = await mkJob({ status: "queued", wakeAt: T0 + MIN });
    const c1 = await claimJob(db, clock, jobId);
    clock.advance(61_000);
    const c2 = await claimJob(db, clock, jobId);
    expect(c1).not.toBeNull();
    expect(c2).not.toBeNull();
    const base = { provider: P, searchId: await theSearch(), pages: 1, units: 80, queryClass: "curated", configEnabled: true } as const;
    const stale = await prepareTrigger(ctx, { ...base, snapshotId: uid("ledt-s1"), claim: { jobId, attempts: c1!.attempts, leaseUntil: c1!.leaseUntil } });
    const fresh = await prepareTrigger(ctx, { ...base, snapshotId: uid("ledt-s2"), claim: { jobId, attempts: c2!.attempts, leaseUntil: c2!.leaseUntil } });
    expect(stale).toMatchObject({ ok: false, reason: "lease_lost" });
    expect(fresh.ok).toBe(true);
    expect(await snapCount()).toBe(1);
    expect(await ledgerCount(P, KEY)).toBe(1); // the stale claimer reserved nothing
  });

  it("same snapshot id, two claimers racing in parallel: one trigger", async () => {
    const jobId = await mkJob({ status: "queued", wakeAt: T0 + MIN });
    const c1 = await claimJob(db, clock, jobId);
    clock.advance(61_000);
    const c2 = await claimJob(db, clock, jobId);
    const snap = uid("ledt-same");
    const base = { provider: P, searchId: await theSearch(), snapshotId: snap, pages: 1, units: 80, queryClass: "curated", configEnabled: true } as const;
    const rs = await Promise.all([
      prepareTrigger(ctx, { ...base, claim: { jobId, attempts: c1!.attempts, leaseUntil: c1!.leaseUntil } }),
      prepareTrigger(ctx, { ...base, claim: { jobId, attempts: c2!.attempts, leaseUntil: c2!.leaseUntil } }),
    ]);
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(await snapCount()).toBe(1);
  });

  it("job failed/canceled before the batch -> no trigger", async () => {
    const { jobId, req } = await prep();
    await failJob(db, clock, jobId, "canceled_by_admin", "admin", null);
    expect(await prepareTrigger(ctx, req)).toMatchObject({ ok: false, reason: "lease_lost" });
    expect(await snapCount()).toBe(0);
    expect(await ledgerCount(P, KEY)).toBe(0);
  });

  it("job cancelled between reserve and batch -> no trigger, entry left reserved for the orphan sweep", async () => {
    const { jobId, req } = await prep();
    const inner = db;
    const racing = {
      prepare: (sql: string) => inner.prepare(sql),
      batch: async (stmts: D1PreparedStatement[]) => {
        await failJob(inner, clock, jobId, "canceled_by_admin", "admin", null);
        return inner.batch(stmts);
      },
    } as unknown as typeof db;
    const r = await prepareTrigger({ ...ctx, db: racing }, req);
    expect(r).toMatchObject({ ok: false, reason: "lease_lost" });
    expect(await snapCount()).toBe(0);
    expect(await entry(P, KEY, req.snapshotId)).toMatchObject({ state: "reserved" });
    clock.advance(11 * MIN);
    expect(await releaseOrphans(ctx, P, KEY)).toEqual([req.snapshotId]);
  });

  it("orphan released between reserve and batch -> no trigger (reservation_lost)", async () => {
    const { req } = await prep();
    const inner = db;
    const racing = {
      prepare: (sql: string) => inner.prepare(sql),
      batch: async (stmts: D1PreparedStatement[]) => {
        await inner.prepare("UPDATE budget_ledger SET state = 'released', units_reserved = 0 WHERE provider = ?1 AND entry_id = ?2").bind(P, req.snapshotId).run();
        return inner.batch(stmts);
      },
    } as unknown as typeof db;
    expect(await prepareTrigger({ ...ctx, db: racing }, req)).toMatchObject({ ok: false, reason: "reservation_lost" });
    expect(await snapCount()).toBe(0);
    // the job UPDATE must not run when the insert was refused (its EXISTS(fetch_snapshots) guard)
    expect(await readJob(db, req.claim.jobId)).toMatchObject({ snapshotId: null, triggerAttempts: 0 });
  });

  it("a replay returns already_prepared even when capacity is now exhausted", async () => {
    const { req } = await prep();
    expect((await prepareTrigger(ctx, req)).ok).toBe(true);
    await db.prepare("UPDATE runtime_flags SET value = 0 WHERE flag = 'scraping_enabled'").run();
    expect(await prepareTrigger(ctx, req)).toMatchObject({ ok: false, reason: "already_prepared" });
    await db.prepare("UPDATE runtime_flags SET value = 1 WHERE flag = 'scraping_enabled'").run();
  });

  it("units below pages x recordsPerPageEstimate are rejected", async () => {
    const { req } = await prep({ pages: 2, units: 100 });
    await expect(prepareTrigger(ctx, req)).rejects.toMatchObject({ code: "invalid_input" });
    expect(await ledgerCount(P, KEY)).toBe(0);
  });

  function failing(match: RegExp, batch = false): typeof db {
    return {
      prepare: (sql: string) => {
        if (!batch && match.test(sql)) throw new Error("injected D1 failure");
        return db.prepare(sql);
      },
      batch: async (s: D1PreparedStatement[]) => {
        if (batch) throw new Error("injected D1 failure");
        return db.batch(s);
      },
    } as unknown as typeof db;
  }

  it("D1 failure in the existing-row read, the flag pre-check or the batch never admits", async () => {
    for (const [m, batch, entryExists] of [
      [/FROM fetch_snapshots WHERE snapshot_id = \?1$/, false, false],
      [/FROM runtime_flags/, false, false],
      [/./, true, true],
    ] as const) {
      const { req } = await prep();
      await expect(prepareTrigger({ ...ctx, db: failing(m, batch) }, req)).rejects.toBeInstanceOf(DbError);
      expect(await snapRow(req.snapshotId)).toBeNull();
      expect((await entry(P, KEY, req.snapshotId)) !== null).toBe(entryExists);
      if (entryExists) expect(await entry(P, KEY, req.snapshotId)).toMatchObject({ state: "reserved" });
    }
  });
});

describe("H7 sweep of invariants", () => {
  it("recordTriggerFailed(rejected) after recordTriggered keeps the entry reserved and counted, and keeps the ref", async () => {
    const { jobId, snap, req } = await prep();
    const r = await prepareTrigger(ctx, req);
    if (!r.ok) throw new Error("not ok");
    expect(await recordTriggered(ctx, r.trigger, "ref-acc", T0 + 1000, { retryDelaysMs: [] })).toMatchObject({ refStored: true });
    const used = await usedOf(P, KEY);
    expect(await recordTriggerFailed(ctx, r.trigger, { kind: "rejected", reason: "http_429" })).toMatchObject({ applied: false, reason: "already_settled", first: "stored", ledgerChanged: false, snapshotFailed: false });
    expect(await entry(P, KEY, snap)).toMatchObject({ state: "reserved", units_reserved: 80 });
    expect(await usedOf(P, KEY)).toBe(used);
    expect(await snapRow(snap)).toMatchObject({ status: "triggered", provider_ref: "ref-acc" });
    expect(jobId).toBeTruthy();
  });

  it("T6c: re-prepare after a FAILED previous snapshot succeeds (S2, trigger_attempts 2); a third try is refused", async () => {
    const { jobId, req } = await prep();
    const a = await prepareTrigger(ctx, req);
    if (!a.ok) throw new Error("not ok");
    await recordTriggerFailed(ctx, a.trigger, { kind: "rejected", reason: "http_429" });
    const s2 = uid("ledt-s2");
    const b = await prepareTrigger(ctx, { ...req, snapshotId: s2 });
    expect(b.ok).toBe(true);
    expect(await readJob(db, jobId)).toMatchObject({ snapshotId: s2, triggerAttempts: 2 });
    if (!b.ok) throw new Error("not ok");
    await recordTriggerFailed(ctx, b.trigger, { kind: "rejected", reason: "http_429" });
    expect(await prepareTrigger(ctx, { ...req, snapshotId: uid("ledt-s3") })).toMatchObject({ ok: false, reason: "trigger_retries_exhausted" });
    expect(await ledgerCount(P, KEY)).toBe(2);
  });

  it("a second fresh snapshot id while S1 is requested is refused and reserves nothing", async () => {
    const { req } = await prep();
    expect((await prepareTrigger(ctx, req)).ok).toBe(true);
    expect(await prepareTrigger(ctx, { ...req, snapshotId: uid("ledt-s2") })).toMatchObject({ ok: false, reason: "job_not_triggerable" });
    expect(await ledgerCount(P, KEY)).toBe(1);
    expect(await snapCount()).toBe(1);
  });

  it("a failed previous snapshot WITH a provider ref refuses a second scrape", async () => {
    const { req, snap } = await prep();
    expect((await prepareTrigger(ctx, req)).ok).toBe(true);
    await db.prepare("UPDATE fetch_snapshots SET status = 'failed', provider_ref = 'r-acc' WHERE snapshot_id = ?1").bind(snap).run();
    expect(await prepareTrigger(ctx, { ...req, snapshotId: uid("ledt-s2") })).toMatchObject({ ok: false, reason: "job_not_triggerable" });
    expect(await ledgerCount(P, KEY)).toBe(1);
  });

  it("a job past the trigger stage is refused", async () => {
    const { jobId, req } = await prep();
    await db.prepare("UPDATE jobs SET stage = 'poll' WHERE job_id = ?1").bind(jobId).run();
    expect(await prepareTrigger(ctx, req)).toMatchObject({ ok: false, reason: "job_not_triggerable" });
    expect(await ledgerCount(P, KEY)).toBe(0);
  });

  it("an expired lease nobody re-claimed is refused before reserving", async () => {
    const { req } = await prep();
    clock.advance(61_000);
    expect(await prepareTrigger(ctx, req)).toMatchObject({ ok: false, reason: "lease_lost" });
    expect(await ledgerCount(P, KEY)).toBe(0);
    expect(await snapCount()).toBe(0);
  });

  it("the batch re-reads the clock: a lease that expires after the pre-check yields no trigger", async () => {
    const { req } = await prep({ queryKey: "US|x" });
    const racing = {
      prepare: (sql: string) => {
        if (/recent_queries/.test(sql)) clock.advance(61_000); // time passes between reserve and the batch
        return db.prepare(sql);
      },
      batch: (s: D1PreparedStatement[]) => db.batch(s),
    } as unknown as typeof db;
    expect(await prepareTrigger({ ...ctx, db: racing }, req)).toMatchObject({ ok: false, reason: "lease_lost" });
    expect(await snapCount()).toBe(0);
    expect(await readJob(db, req.claim.jobId)).toMatchObject({ snapshotId: null, triggerAttempts: 0 });
    expect(await entry(P, KEY, req.snapshotId)).toMatchObject({ state: "reserved" });
  });
});

describe("H7 request is bound to persisted rows", () => {
  async function pagesOf(searchId: string, pages: number): Promise<void> {
    await db.prepare("UPDATE searches SET pages_requested = ?2 WHERE search_id = ?1").bind(searchId, pages).run();
  }
  beforeEach(async () => pagesOf(await theSearch(), 1));
  afterAll(async () => pagesOf(await theSearch(), 1));

  async function nothingWritten(jobId: string): Promise<void> {
    expect(await ledgerCount(P)).toBe(0);
    expect(await snapCount()).toBe(0);
    expect(await readJob(db, jobId)).toMatchObject({ snapshotId: null, triggerAttempts: 0, status: "running" });
  }

  it("pages=1/units=80 for a persisted 5-page search is refused with no writes", async () => {
    const { jobId, req } = await prep();
    await pagesOf(req.searchId, 5);
    expect(await prepareTrigger(ctx, req)).toMatchObject({ ok: false, reason: "request_mismatch" });
    await nothingWritten(jobId);
  });

  it("a searchId that is not the job's search is refused with no writes", async () => {
    const { jobId, req } = await prep();
    expect(await prepareTrigger(ctx, { ...req, searchId: "some-other-search" })).toMatchObject({ ok: false, reason: "request_mismatch" });
    await nothingWritten(jobId);
  });

  it("correct persisted pages with units below the floor is refused with no writes", async () => {
    const { jobId, req } = await prep();
    await pagesOf(req.searchId, 5);
    await expect(prepareTrigger(ctx, { ...req, pages: 5, units: 80 })).rejects.toMatchObject({ code: "invalid_input" });
    await nothingWritten(jobId);
    const ok = await prepareTrigger(ctx, { ...req, pages: 5, units: 400 });
    expect(ok.ok).toBe(true);
    expect(await entry(P, KEY, req.snapshotId)).toMatchObject({ units_estimated: 400 });
  });

  it("the guarded insert itself rejects a mismatch that appears after the pre-check", async () => {
    const { jobId, req } = await prep();
    const racing = {
      prepare: (sql: string) => {
        return db.prepare(sql);
      },
      batch: async (s: D1PreparedStatement[]) => {
        await pagesOf(req.searchId, 5);
        return db.batch(s);
      },
    } as unknown as typeof db;
    expect(await prepareTrigger({ ...ctx, db: racing }, req)).toMatchObject({ ok: false, reason: "request_mismatch" });
    expect(await snapCount()).toBe(0);
    expect(await readJob(db, jobId)).toMatchObject({ snapshotId: null, triggerAttempts: 0 });
  });

  it("R5: a reused snapshot id whose entry holds fewer units is refused (reservation_mismatch); an entry with enough admits", async () => {
    const small = await prep();
    await pagesOf(small.req.searchId, 5);
    const r0 = await reserve(ctx, { provider: P, snapshotId: small.snap, searchId: small.req.searchId, units: 80, queryClass: "curated", configEnabled: true });
    expect(r0.ok).toBe(true);
    expect(await prepareTrigger(ctx, { ...small.req, pages: 5, units: 400 })).toMatchObject({ ok: false, reason: "reservation_mismatch" });
    expect(await snapCount()).toBe(0);
    expect(await readJob(db, small.jobId)).toMatchObject({ snapshotId: null, triggerAttempts: 0 });

    const other = await prep();
    await reserve(ctx, { provider: P, snapshotId: other.snap, searchId: "another-search", units: 400, queryClass: "curated", configEnabled: true });
    expect(await prepareTrigger(ctx, { ...other.req, pages: 5, units: 400 })).toMatchObject({ ok: false, reason: "reservation_mismatch" });

    const good = await prep();
    await reserve(ctx, { provider: P, snapshotId: good.snap, searchId: good.req.searchId, units: 400, queryClass: "curated", configEnabled: true });
    const ok = await prepareTrigger(ctx, { ...good.req, pages: 5, units: 400 });
    expect(ok).toMatchObject({ ok: true, replayedReservation: true });
    if (ok.ok) expect(ok.trigger.units).toBe(400);
  });
});

describe("M3 closeout: claim fencing, one outcome per trigger, honest labels", () => {
  async function trig(over: Partial<PrepareTriggerRequest> = {}): Promise<{ trigger: ReservedTrigger; jobId: string; snap: string; req: PrepareTriggerRequest }> {
    const { jobId, snap, req } = await prep(over);
    const r = await prepareTrigger(ctx, req);
    if (!r.ok) throw new Error("not ok");
    return { trigger: r.trigger, jobId, snap, req };
  }

  it("stale consumer (attempts N) cannot renew or fail after a re-claim (N+1); the current claim still can", async () => {
    const id = await mkJob();
    const c1 = await claimJob(db, clock, id);
    clock.advance(61_000);
    const c2 = await claimJob(db, clock, id);
    expect(c2?.attempts).toBe((c1?.attempts ?? 0) + 1);
    expect(await renewLease(db, clock, id, { attempts: c1!.attempts })).toEqual({ changed: false, reason: "stale_claim" });
    expect(await failJob(db, clock, id, "internal_error", "stale", { attempts: c1!.attempts })).toEqual({ changed: false, reason: "stale_claim" });
    expect(await readJob(db, id)).toMatchObject({ status: "running", leaseUntil: c2!.leaseUntil, attempts: c2!.attempts });
    expect((await renewLease(db, clock, id, { attempts: c2!.attempts }, 90_000)).changed).toBe(true);
    expect((await failJob(db, clock, id, "internal_error", "mine", { attempts: c2!.attempts })).changed).toBe(true);
  });

  it("a stale sweep (observed attempts N) cannot re-send or fail a job a newer claim holds", async () => {
    const id = await mkJob({ status: "waiting", wakeAt: T0 - 1, resendCount: 5 });
    const [seen] = await selectDueJobs(db, clock);
    expect(seen?.jobId).toBe(id);
    await db.prepare("UPDATE jobs SET attempts = attempts + 1, status = 'running', lease_until = ?2, wake_at = ?2 WHERE job_id = ?1").bind(id, T0 + MIN).run();
    expect(await failResendExhausted(db, clock, id, { attempts: seen!.attempts })).toBe(false);
    const id2 = await mkJob({ status: "waiting", wakeAt: T0 - 1 });
    const [s2] = (await selectDueJobs(db, clock)).filter((j) => j.jobId === id2);
    await db.prepare("UPDATE jobs SET attempts = attempts + 1 WHERE job_id = ?1").bind(id2).run();
    expect(await armResend(db, clock, id2, { attempts: s2!.attempts })).toBeNull();
    expect((await readJob(db, id2))?.resendCount).toBe(0);
  });

  it("recordTriggered then unknown/rejected: already_settled, nothing written", async () => {
    const { trigger, snap } = await trig();
    expect(await recordTriggered(ctx, trigger, "ref-x", T0 + 1000, { retryDelaysMs: [] })).toMatchObject({ refStored: true });
    expect(await recordTriggerFailed(ctx, trigger, { kind: "unknown", reason: "u" })).toMatchObject({ applied: false, reason: "already_settled", first: "stored" });
    expect(await entry(P, KEY, snap)).toMatchObject({ state: "reserved" });
    expect(await snapRow(snap)).toMatchObject({ status: "triggered", provider_ref: "ref-x" });
  });

  it("rejected then recordTriggered / unknown: already_settled; identical replay stays idempotent", async () => {
    const { trigger, snap } = await trig();
    expect(await recordTriggerFailed(ctx, trigger, { kind: "rejected", reason: "http_429" })).toMatchObject({ applied: true, ledgerChanged: true });
    expect(await recordTriggered(ctx, trigger, "late", T0 + 1000, { retryDelaysMs: [] })).toEqual({ refStored: false, reason: "already_settled", first: "rejected" });
    expect(await recordTriggerFailed(ctx, trigger, { kind: "unknown", reason: "u" })).toMatchObject({ applied: false, first: "rejected" });
    expect(await recordTriggerFailed(ctx, trigger, { kind: "rejected", reason: "http_429" })).toMatchObject({ applied: true, ledgerChanged: false });
    expect(await entry(P, KEY, snap)).toMatchObject({ state: "released" });
    expect((await snapRow(snap))?.provider_ref).toBeNull();
  });

  it("unknown then rejected/recordTriggered in-process: already_settled; the entry stays held", async () => {
    const { trigger, snap } = await trig();
    expect(await recordTriggerFailed(ctx, trigger, { kind: "unknown", reason: "u" })).toMatchObject({ applied: true, ledgerChanged: true });
    expect(await recordTriggerFailed(ctx, trigger, { kind: "rejected", reason: "r" })).toMatchObject({ applied: false, reason: "already_settled", first: "unknown" });
    expect(await recordTriggered(ctx, trigger, "r", T0 + 1000, { retryDelaysMs: [] })).toMatchObject({ refStored: false, reason: "already_settled", first: "unknown" });
    expect(await entry(P, KEY, snap)).toMatchObject({ state: "uncertain_held", units_uncertain: 80 });
    expect((await snapRow(snap))?.status).toBe("requested");
  });

  it("persisted enforcement (process restart): a held entry is never released by the rejected path", async () => {
    const { trigger, snap } = await trig();
    // another process held the entry as unknown; this process has no in-memory settled state for the trigger
    expect(await holdUncertain(ctx, { provider: P, periodKey: KEY, entryId: snap }, "trigger_outcome_unknown")).toBe(true);
    expect(await recordTriggerFailed(ctx, trigger, { kind: "rejected", reason: "http_429" })).toMatchObject({ applied: false, reason: "already_settled", first: "unknown" });
    expect(await entry(P, KEY, snap)).toMatchObject({ state: "uncertain_held" });
    expect((await snapRow(snap))?.status).toBe("requested");
  });

  it("persisted enforcement: a hold landing between the snapshot update and the release is not released", async () => {
    const { trigger, snap } = await trig();
    const inner = db;
    let held = false;
    const racing = {
      prepare: (sql: string) => {
        if (!held && /UPDATE budget_ledger SET state = 'released'/.test(sql)) {
          held = true; // unreachable when the re-read sees the hold; kept so the test fails loudly if the release runs
        }
        return inner.prepare(sql);
      },
      batch: (s: D1PreparedStatement[]) => inner.batch(s),
    } as unknown as typeof db;
    // Hold lands right after the snapshot UPDATE statement ran.
    const wrapped = {
      prepare: (sql: string) => {
        const st = racing.prepare(sql);
        if (/UPDATE fetch_snapshots SET status = 'failed'/.test(sql)) {
          return {
            bind: (...a: unknown[]) => {
              const b = st.bind(...a);
              return {
                run: async () => {
                  const r = await b.run();
                  await holdUncertain(ctx, { provider: P, periodKey: KEY, entryId: snap }, "trigger_outcome_unknown");
                  return r;
                },
              };
            },
          };
        }
        return st;
      },
      batch: (s: D1PreparedStatement[]) => inner.batch(s),
    } as unknown as typeof db;
    const r = await recordTriggerFailed({ ...ctx, db: wrapped }, trigger, { kind: "rejected", reason: "http_429" });
    expect(r).toMatchObject({ applied: false, first: "unknown" });
    expect(held).toBe(false);
    expect(await entry(P, KEY, snap)).toMatchObject({ state: "uncertain_held" });
  });

  it("recordTriggered labels: snapshot_not_requested, ref_conflict, and never refStored:true for a different ref", async () => {
    const a = await trig();
    await db.prepare("UPDATE fetch_snapshots SET status = 'canceled' WHERE snapshot_id = ?1").bind(a.snap).run();
    expect(await recordTriggered(ctx, a.trigger, "r1", T0 + 1, { retryDelaysMs: [] })).toEqual({ refStored: false, reason: "snapshot_not_requested" });
    const b = await trig();
    await db.prepare("UPDATE fetch_snapshots SET status = 'triggered', provider_ref = 'other' WHERE snapshot_id = ?1").bind(b.snap).run();
    expect(await recordTriggered(ctx, b.trigger, "mine", T0 + 1, { retryDelaysMs: [] })).toEqual({ refStored: false, reason: "ref_conflict" });
    expect((await snapRow(b.snap))?.provider_ref).toBe("other");
  });

  it("a late replay cannot move a job past the trigger stage back to poll", async () => {
    const { trigger, jobId } = await trig();
    expect(await recordTriggered(ctx, trigger, "ref-s", T0 + 1000, { retryDelaysMs: [] })).toEqual({ refStored: true, jobAdvanced: true });
    await db.prepare("UPDATE jobs SET stage = 'ingest', status = 'running', wake_at = ?2, lease_until = ?2 WHERE job_id = ?1").bind(jobId, T0 + MIN).run();
    expect(await recordTriggered(ctx, trigger, "ref-s", T0 + 9000, { retryDelaysMs: [] })).toEqual({ refStored: true, jobAdvanced: false });
    expect(await readJob(db, jobId)).toMatchObject({ stage: "ingest", status: "running" });
  });
});

describe("rejected release is reserved-only", () => {
  it("a hold landing between the re-read and the release statement is not released", async () => {
    const { jobId, snap, req } = await prep();
    const r = await prepareTrigger(ctx, req);
    if (!r.ok) throw new Error("not ok");
    expect(jobId).toBeTruthy();
    const inner = db;
    const key = { provider: P, periodKey: KEY, entryId: snap };
    const wrapped = {
      prepare: (sql: string) => {
        if (/UPDATE budget_ledger/.test(sql) && /'released'/.test(sql)) {
          // the hold lands right before the release statement is issued (synchronous prepare hook, run it via inner)
          return {
            bind: (...a: unknown[]) => ({
              run: async () => {
                await holdUncertain(ctx, key, "trigger_outcome_unknown");
                return inner.prepare(sql).bind(...a).run();
              },
              all: async () => {
                await holdUncertain(ctx, key, "trigger_outcome_unknown");
                return inner.prepare(sql).bind(...a).all();
              },
            }),
          };
        }
        return inner.prepare(sql);
      },
      batch: (s: D1PreparedStatement[]) => inner.batch(s),
    } as unknown as typeof db;
    const out = await recordTriggerFailed({ ...ctx, db: wrapped }, r.trigger, { kind: "rejected", reason: "http_429" });
    expect(out).toMatchObject({ applied: true, ledgerChanged: false });
    expect(await entry(P, KEY, snap)).toMatchObject({ state: "uncertain_held", units_uncertain: 80 });
  });
});

describe("H7 search must be active", () => {
  async function setStatus(searchId: string, status: string): Promise<void> {
    await db
      .prepare("UPDATE searches SET status = ?2, failure_code = CASE WHEN ?2 = 'failed' THEN 'upstream_failed' ELSE NULL END WHERE search_id = ?1")
      .bind(searchId, status)
      .run();
  }
  beforeEach(async () => setStatus(await theSearch(), "queued"));
  afterAll(async () => setStatus(await theSearch(), "queued"));

  it("a failed search is refused before reserve: no ledger entry, no snapshot", async () => {
    const { jobId, req } = await prep();
    await setStatus(req.searchId, "failed");
    expect(await prepareTrigger(ctx, req)).toMatchObject({ ok: false, reason: "search_not_active" });
    expect(await ledgerCount(P)).toBe(0);
    expect(await snapCount()).toBe(0);
    expect(await readJob(db, jobId)).toMatchObject({ snapshotId: null, triggerAttempts: 0 });
  });

  it("search failed between reserve and batch: no snapshot/trigger, entry left reserved for the orphan sweep", async () => {
    const { req } = await prep();
    const racing = {
      prepare: (sql: string) => db.prepare(sql),
      batch: async (s: D1PreparedStatement[]) => {
        await setStatus(req.searchId, "failed");
        return db.batch(s);
      },
    } as unknown as typeof db;
    expect(await prepareTrigger({ ...ctx, db: racing }, req)).toMatchObject({ ok: false, reason: "search_not_active" });
    expect(await snapCount()).toBe(0);
    expect(await readJob(db, req.claim.jobId)).toMatchObject({ snapshotId: null, triggerAttempts: 0 });
    expect(await entry(P, KEY, req.snapshotId)).toMatchObject({ state: "reserved" });
    clock.advance(11 * MIN);
    expect(await releaseOrphans(ctx, P, KEY)).toEqual([req.snapshotId]);
  });

  it("queued and fetching searches admit", async () => {
    for (const st of ["queued", "fetching"]) {
      const { req } = await prep();
      await setStatus(req.searchId, st);
      expect((await prepareTrigger(ctx, req)).ok).toBe(true);
    }
  });
});

