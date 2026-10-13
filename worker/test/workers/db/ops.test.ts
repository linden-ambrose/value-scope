import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { readOpsSnapshot } from "../../../src/db/ops";
import { countingDb } from "../../../src/stages/statements";
import { db, insert, uid } from "./schema-helpers";

const MIN = 60_000;
const NOW = Date.parse("2034-07-10T12:00:00Z");
const PERIOD = "2034-07";

async function wipe(): Promise<void> {
  for (const t of ["fetch_snapshots", "jobs", "budget_ledger", "searches"]) await db.prepare(`DELETE FROM ${t}`).run();
  await db.prepare("DELETE FROM budget_periods WHERE period_key = ?1").bind(PERIOD).run();
  await db.prepare("DELETE FROM runtime_flags").run();
  await insert("runtime_flags", { flag: "scraping_enabled", value: 1, updated_at: NOW });
  await insert("runtime_flags", { flag: "external_trip", value: 0, updated_at: NOW });
}
beforeEach(wipe);
afterAll(async () => {
  await wipe();
  await db.prepare("UPDATE runtime_flags SET value = 0 WHERE flag = 'scraping_enabled'").run();
});

async function search(status: "queued" | "fetching" | "enriching" | "complete", requestedAt: number): Promise<string> {
  const id = uid("search");
  await insert("searches", {
    search_id: id, search_key: uid("US|q|1"), marketplace: "US", query_normalized: "protein bars", query_display: "PRIVATE QUERY TEXT",
    pages_requested: 1, status, listing_stage: "pending", nutrition_stage: "pending",
    as_of: status === "queued" || status === "fetching" ? null : requestedAt, requested_at: requestedAt, updated_at: requestedAt,
  });
  return id;
}
async function job(sid: string, status: "queued" | "running" | "waiting" | "succeeded", wakeAt: number | null): Promise<void> {
  const term = status === "succeeded";
  await insert("jobs", {
    job_id: uid("job"), type: "search_fetch", search_id: sid, idempotency_key: uid("search_fetch"), status, stage: "poll",
    deadline_at: NOW + 1000, wake_at: term ? null : wakeAt, created_at: NOW, updated_at: NOW, finished_at: term ? NOW : null,
  });
}
async function openPeriod(tripped = 0): Promise<void> {
  await insert("budget_periods", {
    provider: "fake", period_key: PERIOD, period_kind: "month", unit: "delivered_record", allowance: 5000,
    safety_margin_pct: 10, ceiling: 4500, tripped, trip_reason: tripped ? "x" : null,
    starts_at: Date.parse("2034-07-01T00:00:00Z"), ends_at: Date.parse("2034-08-01T00:00:00Z"), created_at: NOW,
    shadows_done: 1,
  });
}
async function entry(state: "reserved" | "uncertain_held" | "reconciled", units: number): Promise<void> {
  const id = uid("snap");
  await insert("budget_ledger", {
    provider: "fake", period_key: PERIOD, entry_id: id, kind: "reservation", state, snapshot_id: id, units_estimated: units,
    units_reserved: state === "reserved" ? units : 0, units_uncertain: state === "uncertain_held" ? units : 0,
    units_consumed: state === "reconciled" ? units : 0, created_at: NOW, updated_at: NOW,
  });
}

describe("readOpsSnapshot", () => {
  it("reports counts, age, overdue jobs, ledger holds and flags in <= 4 read statements", async () => {
    await openPeriod();
    const a = await search("queued", NOW - 90 * MIN);
    const b = await search("fetching", NOW - 10 * MIN);
    await search("fetching", NOW - 5 * MIN);
    await search("enriching", NOW - 2 * MIN);
    await search("complete", NOW - 1000 * MIN);
    await job(a, "queued", NOW - 6 * MIN); // overdue
    await job(b, "running", NOW - 5 * MIN - 1); // overdue (strictly more than 5 min)
    await job(await search("complete", NOW - 3 * MIN), "waiting", NOW - 5 * MIN); // exactly 5 min: not overdue
    await job(await search("complete", NOW - 3 * MIN), "succeeded", null); // terminal: never overdue
    await entry("reserved", 30);
    await entry("reserved", 12);
    await entry("uncertain_held", 7);
    await entry("reconciled", 99);

    const c = countingDb(db);
    const s = await readOpsSnapshot(c.db, "fake", NOW);
    expect(c.count()).toBeLessThanOrEqual(4);
    expect(s).toEqual({
      searches: { queued: 1, fetching: 2, enriching: 1, oldestNonTerminalAgeMs: 90 * MIN },
      jobsOverdue: 2,
      ledger: { periodOpen: true, reservedEntries: 2, reservedUnits: 42, uncertainHeldEntries: 1, uncertainHeldUnits: 7 },
      flags: { scrapingEnabled: true, externalTrip: false, periodTripped: false },
    });
  });

  it("an idle system and an unopened period are all zero with unknown period flag", async () => {
    const c = countingDb(db);
    const s = await readOpsSnapshot(c.db, "fake", NOW);
    expect(c.count()).toBeLessThanOrEqual(4);
    expect(s.searches).toEqual({ queued: 0, fetching: 0, enriching: 0, oldestNonTerminalAgeMs: null });
    expect(s.jobsOverdue).toBe(0);
    expect(s.ledger).toEqual({ periodOpen: false, reservedEntries: 0, reservedUnits: 0, uncertainHeldEntries: 0, uncertainHeldUnits: 0 });
    expect(s.flags.periodTripped).toBe("unknown");
  });

  it("tripped period and a missing flag row map to true / unknown", async () => {
    await openPeriod(1);
    await db.prepare("DELETE FROM runtime_flags WHERE flag = 'external_trip'").run();
    await db.prepare("UPDATE runtime_flags SET value = 0 WHERE flag = 'scraping_enabled'").run();
    const s = await readOpsSnapshot(db, "fake", NOW);
    expect(s.flags).toEqual({ scrapingEnabled: false, externalTrip: "unknown", periodTripped: true });
  });

  it("contains only numbers, booleans, null and the 'unknown' enum (no ids, no query text)", async () => {
    await openPeriod();
    await job(await search("queued", NOW - MIN), "queued", NOW - 10 * MIN);
    await entry("reserved", 3);
    const s = await readOpsSnapshot(db, "fake", NOW);
    const walk = (v: unknown): void => {
      if (v !== null && typeof v === "object") return void Object.values(v).forEach(walk);
      expect(["number", "boolean"].includes(typeof v) || v === null || v === "unknown").toBe(true);
    };
    walk(s);
    expect(JSON.stringify(s)).not.toMatch(/search-|PRIVATE|snap-/);
  });

  it("is read-only: row counts are unchanged", async () => {
    await openPeriod();
    await search("queued", NOW - MIN);
    const q = "SELECT (SELECT COUNT(*) FROM searches) a, (SELECT COUNT(*) FROM jobs) b, (SELECT COUNT(*) FROM budget_ledger) c, (SELECT COUNT(*) FROM budget_periods) d, (SELECT COUNT(*) FROM runtime_flags) e";
    const before = await db.prepare(q).first();
    await readOpsSnapshot(db, "fake", NOW);
    expect(await db.prepare(q).first()).toEqual(before);
  });

  it("rejects an unusable clock", async () => {
    await expect(readOpsSnapshot(db, "fake", 0)).rejects.toMatchObject({ code: "invalid_input" });
  });
});
