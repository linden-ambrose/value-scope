import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { adminCancelSearch, markQueryCurated, setScrapingFlag } from "../../../src/db/admin";
import { reserve, type LedgerCtx } from "../../../src/db/ledger";
import { countingDb } from "../../../src/stages/statements";
import { at, cleanup, db, entry, mkSnapshot, openReady, restoreFlags, SimClock, uid } from "./ledger-helpers";
import { insert, NOW } from "./schema-helpers";

const P = "fake" as const;
const T0 = at("2033-04-10T12:30:00Z");
let clock: SimClock;
let ctx: LedgerCtx;

beforeEach(async () => {
  await cleanup(P);
  await db.prepare("DELETE FROM recent_queries").run();
  clock = new SimClock(T0);
  ctx = { db, clock };
});
afterAll(async () => {
  await cleanup(P);
  await restoreFlags();
  await db.prepare("DELETE FROM recent_queries").run();
});

async function rqRow(key: string): Promise<Record<string, unknown> | null> {
  return db.prepare("SELECT * FROM recent_queries WHERE query_key = ?1").bind(key).first<Record<string, unknown>>();
}

describe("markQueryCurated", () => {
  it("inserts a missing row curated, not completed, with the schema counters", async () => {
    const c = countingDb(db);
    const r = await markQueryCurated(c.db, clock, { queryKey: "US|protein bars", marketplace: "US", queryDisplay: "Protein Bars" });
    expect(r).toEqual({ changed: true });
    expect(c.count()).toBe(1);
    expect(await rqRow("US|protein bars")).toMatchObject({
      marketplace: "US", query_display: "Protein Bars", last_requested_at: T0, last_completed_at: null, curated: 1, requests_since_scrape: 0, request_count: 0,
    });
  });

  it("sets curated on an existing row and changes nothing else; a replay writes nothing", async () => {
    await insert("recent_queries", {
      query_key: "US|oat milk", marketplace: "US", query_display: "Original Display", last_requested_at: 1234, last_completed_at: 1300,
      requests_since_scrape: 4, request_count: 9,
    });
    expect(await markQueryCurated(db, clock, { queryKey: "US|oat milk", marketplace: "US", queryDisplay: "Other" })).toEqual({ changed: true });
    const after = await rqRow("US|oat milk");
    expect(after).toMatchObject({
      query_display: "Original Display", last_requested_at: 1234, last_completed_at: 1300, requests_since_scrape: 4, request_count: 9, curated: 1,
    });
    clock.advance(60_000);
    expect(await markQueryCurated(db, clock, { queryKey: "US|oat milk", marketplace: "US", queryDisplay: "Other" })).toEqual({ changed: false });
    expect(await rqRow("US|oat milk")).toEqual(after);
  });

  it("validates its input", async () => {
    await expect(markQueryCurated(db, clock, { queryKey: "GB|x", marketplace: "US", queryDisplay: "X" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(markQueryCurated(db, clock, { queryKey: "US|x", marketplace: "ZZ", queryDisplay: "X" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(markQueryCurated(db, clock, { queryKey: "US|x", marketplace: "US", queryDisplay: "" })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(markQueryCurated(db, clock, { queryKey: "US|", marketplace: "US", queryDisplay: "X" })).rejects.toMatchObject({ code: "invalid_input" });
  });
});

async function mkSearch(status: "queued" | "fetching" | "complete" = "queued"): Promise<string> {
  const id = uid("ad-search");
  await insert("searches", {
    search_id: id, search_key: uid("US|ad|1"), marketplace: "US", query_normalized: "ad query", query_display: "Ad Query", pages_requested: 1,
    status, listing_stage: status === "complete" ? "done" : "pending", nutrition_stage: "pending", requested_at: NOW, updated_at: NOW,
    as_of: status === "complete" ? NOW : null,
  });
  return id;
}
async function mkJob(searchId: string, status: string, snapshotId: string | null = null): Promise<string> {
  const id = uid("ledt-job");
  const done = status === "succeeded" || status === "failed" || status === "canceled";
  await insert("jobs", {
    job_id: id, type: "search_fetch", search_id: searchId, idempotency_key: `search_fetch:${searchId}`, status, stage: "poll", attempts: 1,
    snapshot_id: snapshotId, lease_until: status === "running" ? T0 + 60_000 : null, wake_at: done ? null : T0 + 1000,
    deadline_at: T0 + 3_600_000, created_at: NOW, updated_at: NOW, finished_at: done ? NOW : null,
  });
  return id;
}
const jobRow = (id: string) => db.prepare("SELECT status, last_error_code, last_error_message, finished_at, wake_at, lease_until FROM jobs WHERE job_id = ?1").bind(id).first<Record<string, unknown>>();
const searchRow = (id: string) => db.prepare("SELECT status, failure_code, version FROM searches WHERE search_id = ?1").bind(id).first<Record<string, unknown>>();

describe("adminCancelSearch", () => {
  it("cancels a queued job and fails its queued search with 'canceled'; replay is already_terminal with no writes", async () => {
    const sid = await mkSearch("queued");
    const jid = await mkJob(sid, "queued");
    const c = countingDb(db);
    expect(await adminCancelSearch(c.db, clock, ctx, sid, P)).toEqual({ outcome: "canceled" });
    expect(c.count()).toBeLessThanOrEqual(6);
    expect(await jobRow(jid)).toMatchObject({ status: "failed", last_error_code: "canceled_by_admin", last_error_message: "admin_cancel", wake_at: null, lease_until: null, finished_at: T0 });
    expect(await searchRow(sid)).toMatchObject({ status: "failed", failure_code: "canceled" });
    const before = [await jobRow(jid), await searchRow(sid)];
    clock.advance(10_000);
    const c2 = countingDb(db);
    expect(await adminCancelSearch(c2.db, clock, ctx, sid, P)).toEqual({ outcome: "already_terminal" });
    expect(c2.count()).toBe(1); // the one job read, no writes
    expect([await jobRow(jid), await searchRow(sid)]).toEqual(before);
  });

  it("running job with a reserved entry and a snapshot row: the entry is HELD (uncertain_held), never released", async () => {
    const key = await openReady(ctx, P);
    const sid = await mkSearch("fetching");
    const snap = await mkSnapshot({ provider: P, status: "triggered", triggeredAt: T0 - 1000, delivered: 30 });
    const r = await reserve(ctx, { provider: P, snapshotId: snap, searchId: sid, units: 80, queryClass: "curated", configEnabled: true });
    expect(r.ok).toBe(true);
    const jid = await mkJob(sid, "running", snap);
    expect(await adminCancelSearch(db, clock, ctx, sid, P)).toEqual({ outcome: "canceled" });
    expect(await entry(P, key, snap)).toMatchObject({ state: "uncertain_held", reason: "admin_cancel", units_reserved: 0, units_consumed: 30, units_uncertain: 50 });
    expect(await jobRow(jid)).toMatchObject({ status: "failed", last_error_code: "canceled_by_admin" });
    expect(await searchRow(sid)).toMatchObject({ status: "failed", failure_code: "canceled" });
    // replay: nothing changes
    const e = await entry(P, key, snap);
    clock.advance(1000);
    expect(await adminCancelSearch(db, clock, ctx, sid, P)).toEqual({ outcome: "already_terminal" });
    expect(await entry(P, key, snap)).toEqual(e);
  });

  it("a snapshot row delivered nothing: the whole reservation is held as uncertain", async () => {
    const key = await openReady(ctx, P);
    const sid = await mkSearch("fetching");
    const snap = await mkSnapshot({ provider: P, status: "requested" });
    await reserve(ctx, { provider: P, snapshotId: snap, searchId: sid, units: 80, queryClass: "curated", configEnabled: true });
    await mkJob(sid, "running", snap);
    await adminCancelSearch(db, clock, ctx, sid, P);
    expect(await entry(P, key, snap)).toMatchObject({ state: "uncertain_held", units_uncertain: 80, units_consumed: 0 });
  });

  it("no snapshot row: the reservation is left to the sweeper orphan rule (untouched)", async () => {
    const key = await openReady(ctx, P);
    const sid = await mkSearch("fetching");
    const snap = uid("ledt-nosnap");
    await reserve(ctx, { provider: P, snapshotId: snap, searchId: sid, units: 80, queryClass: "curated", configEnabled: true });
    // the job points at the snapshot id but no fetch_snapshots row exists (FK is deferred in this test)
    await db.prepare("PRAGMA defer_foreign_keys = ON").run();
    const jid = await mkJob(sid, "running", null);
    expect(await adminCancelSearch(db, clock, ctx, sid, P)).toEqual({ outcome: "canceled" });
    expect(await entry(P, key, snap)).toMatchObject({ state: "reserved", units_reserved: 80 });
    expect(await jobRow(jid)).toMatchObject({ status: "failed" });
  });

  it("an already-accepted (reconciled) entry is never touched", async () => {
    const key = await openReady(ctx, P);
    const sid = await mkSearch("fetching");
    const snap = await mkSnapshot({ provider: P, status: "ready", readyAt: T0 - 500, triggeredAt: T0 - 1000, delivered: 40 });
    await reserve(ctx, { provider: P, snapshotId: snap, searchId: sid, units: 80, queryClass: "curated", configEnabled: true });
    await db.prepare("UPDATE budget_ledger SET state = 'reconciled', units_reserved = 0, units_consumed = 40 WHERE provider = ?1 AND entry_id = ?2").bind(P, snap).run();
    await mkJob(sid, "running", snap);
    await adminCancelSearch(db, clock, ctx, sid, P);
    expect(await entry(P, key, snap)).toMatchObject({ state: "reconciled", units_consumed: 40 });
  });

  it("terminal jobs (succeeded/failed/canceled) are already_terminal with no writes", async () => {
    for (const st of ["succeeded", "failed", "canceled"]) {
      const sid = await mkSearch("complete");
      const jid = await mkJob(sid, st);
      const before = [await jobRow(jid), await searchRow(sid)];
      const c = countingDb(db);
      expect(await adminCancelSearch(c.db, clock, ctx, sid, P)).toEqual({ outcome: "already_terminal" });
      expect(c.count()).toBe(1);
      expect([await jobRow(jid), await searchRow(sid)]).toEqual(before);
    }
  });

  it("a finalized (enriching/complete) search is not rewritten when its job is canceled", async () => {
    const sid = await mkSearch("complete");
    const jid = await mkJob(sid, "running");
    expect(await adminCancelSearch(db, clock, ctx, sid, P)).toEqual({ outcome: "canceled" });
    expect(await jobRow(jid)).toMatchObject({ status: "failed" });
    expect(await searchRow(sid)).toMatchObject({ status: "complete", failure_code: null });
  });

  it("unknown search is not_found with one read and no writes; invalid id rejected", async () => {
    const c = countingDb(db);
    expect(await adminCancelSearch(c.db, clock, ctx, "ad-missing", P)).toEqual({ outcome: "not_found" });
    expect(c.count()).toBe(1);
    await expect(adminCancelSearch(db, clock, ctx, "", P)).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("setScrapingFlag", () => {
  const flag = async (f: string) => db.prepare("SELECT value, reason, updated_at FROM runtime_flags WHERE flag = ?1").bind(f).first<Record<string, unknown>>();

  it("enables then disables; a same-value replay reports changed:false and writes nothing; external_trip is untouched", async () => {
    await restoreFlags();
    await db.prepare("UPDATE runtime_flags SET value = 1, reason = 'x', updated_at = 5 WHERE flag = 'external_trip'").run();
    const trip = await flag("external_trip");
    const c = countingDb(db);
    expect(await setScrapingFlag(c.db, clock, true)).toEqual({ changed: true });
    expect(c.count()).toBe(1);
    expect(await flag("scraping_enabled")).toEqual({ value: 1, reason: "admin", updated_at: T0 });
    clock.advance(60_000);
    expect(await setScrapingFlag(db, clock, true)).toEqual({ changed: false });
    expect(await flag("scraping_enabled")).toEqual({ value: 1, reason: "admin", updated_at: T0 });
    expect(await setScrapingFlag(db, clock, false)).toEqual({ changed: true });
    expect(await flag("scraping_enabled")).toMatchObject({ value: 0, updated_at: T0 + 60_000 });
    expect(await flag("external_trip")).toEqual(trip);
    await restoreFlags();
  });

  it("rejects a non-boolean, fails closed when the row is missing", async () => {
    await expect(setScrapingFlag(db, clock, "yes" as unknown as boolean)).rejects.toMatchObject({ code: "invalid_input" });
    const saved = await flag("scraping_enabled");
    await db.prepare("DELETE FROM runtime_flags WHERE flag = 'scraping_enabled'").run();
    try {
      await expect(setScrapingFlag(db, clock, true)).rejects.toMatchObject({ code: "corrupt_state" });
    } finally {
      await db.prepare("INSERT INTO runtime_flags (flag, value, reason, updated_at) VALUES ('scraping_enabled', ?1, ?2, ?3)").bind(saved!.value, saved!.reason, saved!.updated_at).run();
    }
  });
});
