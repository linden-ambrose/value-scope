import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { EpochMs } from "@valuescope/contracts";
import { NUTRITION_LOOKUP_STATUSES, SEARCH_STATUSES } from "@valuescope/contracts";
import { DbError } from "../../../src/db/core";
import { reserve, setExternalTrip, type LedgerCtx } from "../../../src/db/ledger";
import { createReadRepo, RECENT_QUERIES_MAX, RECENT_QUERIES_SQL } from "../../../src/db/read";
import { countingDb } from "../../../src/stages/statements";
import { at, cleanup, db, openReady, restoreFlags, SimClock, uid } from "./ledger-helpers";
import { insert, NOW } from "./schema-helpers";

const P = "fake" as const;
const T0 = at("2033-04-10T12:30:00Z");

let clock: SimClock;
let ctx: LedgerCtx;

async function corruptly(sql: string, ...binds: (string | number | null)[]): Promise<void> {
  await db.prepare("PRAGMA ignore_check_constraints = ON").run();
  try {
    await db.prepare(sql).bind(...binds).run();
  } finally {
    await db.prepare("PRAGMA ignore_check_constraints = OFF").run();
  }
}

async function mkSearch(status = "queued"): Promise<string> {
  const id = uid("rd-search");
  const terminal = status === "failed";
  await insert("searches", {
    search_id: id, search_key: uid("US|rd|1"), marketplace: "US", query_normalized: "rd query", query_display: "Rd Query",
    pages_requested: 1, status, failure_code: terminal ? "upstream_failed" : null, listing_stage: terminal ? "failed" : "done",
    nutrition_stage: "pending", requested_at: NOW, updated_at: NOW, as_of: status === "queued" || status === "fetching" || terminal ? null : NOW,
  });
  return id;
}

async function mkJobFor(searchId: string, over: Record<string, string | number | null> = {}): Promise<string> {
  const id = uid("rd-job");
  await insert("jobs", {
    job_id: id, type: "search_fetch", search_id: searchId, idempotency_key: `search_fetch:${searchId}`, status: "running", stage: "poll",
    attempts: 2, max_attempts: 60, wake_at: NOW, deadline_at: NOW + 1_000_000, created_at: NOW, updated_at: NOW, ...over,
  });
  return id;
}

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

describe("readPublicJob", () => {
  it("returns the public job facts in ONE statement and no provider/snapshot fields", async () => {
    const sid = await mkSearch();
    await mkJobFor(sid, { status: "waiting", next_attempt_at: NOW + 5000, last_error_code: "snapshot_failed", last_error_at: NOW + 1, snapshot_id: null });
    const c = countingDb(db);
    const j = await createReadRepo(c.db, P).readPublicJob(sid);
    expect(c.count()).toBe(1);
    expect(j).toEqual({
      status: "waiting", attempts: 2, maxAttempts: 60, lastErrorCode: "snapshot_failed", lastErrorAt: NOW + 1, nextAttemptAt: NOW + 5000, deadlineAt: NOW + 1_000_000,
    });
    expect(Object.keys(j ?? {}).sort()).toEqual(["attempts", "deadlineAt", "lastErrorAt", "lastErrorCode", "maxAttempts", "nextAttemptAt", "status"]);
  });

  it("null error/next-attempt fields stay null; unknown search is null; replay is identical", async () => {
    const sid = await mkSearch();
    await mkJobFor(sid);
    const repo = createReadRepo(db, P);
    const a = await repo.readPublicJob(sid);
    expect(a).toMatchObject({ lastErrorCode: null, lastErrorAt: null, nextAttemptAt: null });
    expect(await repo.readPublicJob(sid)).toEqual(a);
    expect(await repo.readPublicJob("rd-no-such-search")).toBeNull();
  });

  it("a search without a job is null", async () => {
    const sid = await mkSearch();
    expect(await createReadRepo(db, P).readPublicJob(sid)).toBeNull();
  });

  it("an unknown stored status and a corrupt integer throw corrupt_state", async () => {
    const s1 = await mkSearch();
    const j1 = await mkJobFor(s1);
    await corruptly("UPDATE jobs SET status = 'zombie' WHERE job_id = ?1", j1);
    await expect(createReadRepo(db, P).readPublicJob(s1)).rejects.toMatchObject({ code: "corrupt_state" });
    const s2 = await mkSearch();
    const j2 = await mkJobFor(s2);
    await db.prepare("UPDATE jobs SET attempts = 'x' WHERE job_id = ?1").bind(j2).run();
    const e = await createReadRepo(db, P).readPublicJob(s2).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(DbError);
    expect((e as DbError).code).toBe("corrupt_state");
  });

  it("rejects an invalid search id", async () => {
    await expect(createReadRepo(db, P).readPublicJob("")).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("listRecentQueries", () => {
  async function rq(key: string, requested: number, count: number, completed: number | null): Promise<void> {
    await insert("recent_queries", {
      query_key: `US|${key}`, marketplace: "US", query_display: key.toUpperCase(), last_requested_at: requested, last_completed_at: completed, request_count: count,
    });
  }

  it("empty table gives an empty list in one statement", async () => {
    const c = countingDb(db);
    expect(await createReadRepo(c.db, P).listRecentQueries(10)).toEqual([]);
    expect(c.count()).toBe(1);
  });

  it("lists only completed queries, newest first, ties by request_count desc then key asc", async () => {
    await rq("never done", 9000, 99, null);
    await rq("old", 1000, 5, 1000);
    await rq("b tie", 5000, 3, 5000);
    await rq("a tie", 5000, 3, 5000);
    await rq("popular tie", 5000, 8, 5000);
    const r = await createReadRepo(db, P).listRecentQueries(10);
    expect(r.map((x) => x.query)).toEqual(["POPULAR TIE", "A TIE", "B TIE", "OLD"]);
    expect(r[0]).toEqual({ query: "POPULAR TIE", marketplace: "US", lastRequestedAt: 5000, requestCount: 8 });
    expect(Object.keys(r[0] as object).sort()).toEqual(["lastRequestedAt", "marketplace", "query", "requestCount"]);
  });

  it("clamps the limit to 1..20", async () => {
    for (let i = 0; i < 25; i++) await rq(`q${String(i).padStart(2, "0")}`, 1000 + i, 1, 1000 + i);
    const repo = createReadRepo(db, P);
    expect(RECENT_QUERIES_MAX).toBe(20);
    expect((await repo.listRecentQueries(100)).length).toBe(20);
    expect((await repo.listRecentQueries(0)).length).toBe(1);
    expect((await repo.listRecentQueries(-5)).length).toBe(1);
    expect((await repo.listRecentQueries(3.9)).length).toBe(3);
    await expect(repo.listRecentQueries(Number.NaN)).rejects.toMatchObject({ code: "invalid_input" });
  });

  it("uses idx_recent_queries_last for the ordering", async () => {
    const r = await db.prepare(`EXPLAIN QUERY PLAN ${RECENT_QUERIES_SQL}`).bind(5).all<{ detail: string }>();
    expect(r.results.map((x) => x.detail).join(" ")).toContain("idx_recent_queries_last");
  });

  it("a corrupt marketplace throws corrupt_state", async () => {
    await rq("bad", 1000, 1, 1000);
    await corruptly("UPDATE recent_queries SET marketplace = 'XX' WHERE query_key = 'US|bad'");
    await expect(createReadRepo(db, P).listRecentQueries(5)).rejects.toMatchObject({ code: "corrupt_state" });
  });
});

describe("queryStats", () => {
  it("missing row is not curated with 0 requests; one statement", async () => {
    const c = countingDb(db);
    expect(await createReadRepo(c.db, P).queryStats("US|nope")).toEqual({ curated: false, requestsSinceScrape: 0 });
    expect(c.count()).toBe(1);
  });

  it("reads curated and requests_since_scrape; replay identical", async () => {
    await insert("recent_queries", { query_key: "US|qs", marketplace: "US", query_display: "QS", last_requested_at: 1000, curated: 1, requests_since_scrape: 7 });
    const repo = createReadRepo(db, P);
    expect(await repo.queryStats("US|qs")).toEqual({ curated: true, requestsSinceScrape: 7 });
    expect(await repo.queryStats("US|qs")).toEqual({ curated: true, requestsSinceScrape: 7 });
  });

  it("corrupt values throw corrupt_state; invalid key is invalid_input", async () => {
    await insert("recent_queries", { query_key: "US|qbad", marketplace: "US", query_display: "Q", last_requested_at: 1000 });
    await corruptly("UPDATE recent_queries SET curated = 2 WHERE query_key = 'US|qbad'");
    await expect(createReadRepo(db, P).queryStats("US|qbad")).rejects.toMatchObject({ code: "corrupt_state" });
    await corruptly("UPDATE recent_queries SET curated = 0, requests_since_scrape = -3 WHERE query_key = 'US|qbad'");
    await expect(createReadRepo(db, P).queryStats("US|qbad")).rejects.toMatchObject({ code: "corrupt_state" });
    await expect(createReadRepo(db, P).queryStats("")).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("readCapacityState", () => {
  it("null when the current period row does not exist (fail closed), in <= 3 statements", async () => {
    const c = countingDb(db);
    expect(await createReadRepo(c.db, P).readCapacityState(T0 as EpochMs)).toBeNull();
    expect(c.count()).toBeLessThanOrEqual(3);
  });

  it("returns the current period row, used from the ledger summary and the runtime flags", async () => {
    const key = await openReady(ctx, P);
    expect(key).toBe("2033-04");
    const r = await reserve(ctx, { provider: P, snapshotId: "rd-snap-1", searchId: "rd-s", units: 80, queryClass: "curated", configEnabled: true });
    expect(r.ok).toBe(true);
    const c = countingDb(db);
    const s = await createReadRepo(c.db, P).readCapacityState(T0 as EpochMs);
    expect(c.count()).toBeLessThanOrEqual(3);
    expect(s).toEqual({
      periodKey: "2033-04", startsAt: Date.UTC(2033, 3, 1), endsAt: Date.UTC(2033, 4, 1), ceiling: s?.ceiling, used: 80, tripped: false,
      shadowsDone: true, scrapingEnabled: true, externalTrip: false,
    });
    expect(s?.ceiling).toBeGreaterThan(0);
    expect(await createReadRepo(db, P).readCapacityState(T0 as EpochMs)).toEqual(s); // replay
  });

  it("only reads the CURRENT period: a different month is null", async () => {
    await openReady(ctx, P);
    expect(await createReadRepo(db, P).readCapacityState(at("2033-05-02T00:00:00Z") as EpochMs)).toBeNull();
  });

  it("reflects a tripped period and the external trip flag; unreadable flags are null", async () => {
    await openReady(ctx, P);
    await db.prepare("UPDATE budget_periods SET tripped = 1 WHERE provider = ?1 AND period_key = '2033-04'").bind(P).run();
    await setExternalTrip(ctx, "test");
    const s = await createReadRepo(db, P).readCapacityState(T0 as EpochMs);
    expect(s).toMatchObject({ tripped: true, externalTrip: true });
    await corruptly("UPDATE runtime_flags SET value = 7 WHERE flag = 'scraping_enabled'");
    expect(await createReadRepo(db, P).readCapacityState(T0 as EpochMs)).toMatchObject({ scrapingEnabled: null });
    await restoreFlags();
    await db.prepare("DELETE FROM runtime_flags WHERE flag = 'external_trip'").run();
    try {
      expect(await createReadRepo(db, P).readCapacityState(T0 as EpochMs)).toMatchObject({ externalTrip: null });
    } finally {
      await db.prepare("INSERT OR REPLACE INTO runtime_flags (flag, value, updated_at) VALUES ('external_trip', 0, ?1)").bind(NOW).run();
    }
  });

  it("rejects an unusable instant", async () => {
    await expect(createReadRepo(db, P).readCapacityState(0 as EpochMs)).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("readAdminCounters", () => {
  it("zero-fills every status key and reads the counters in <= 4 statements", async () => {
    const c = countingDb(db);
    const repo = createReadRepo(c.db, P);
    const r = await repo.readAdminCounters(T0 as EpochMs);
    expect(c.count()).toBeLessThanOrEqual(4);
    expect(Object.keys(r.searchesByStatus).sort()).toEqual([...SEARCH_STATUSES].sort());
    expect(Object.keys(r.nutritionLookupsByStatus).sort()).toEqual([...NUTRITION_LOOKUP_STATUSES].sort());
    expect(Object.keys(r).sort()).toEqual(["nutritionLookupsByStatus", "searchesByStatus", "usdaCallsThisHour"]);
    expect(r.usdaCallsThisHour).toBe(0);
  });

  it("counts searches, nutrition lookups and this hour's USDA calls (delta over the baseline)", async () => {
    const repo = createReadRepo(db, P);
    const base = await repo.readAdminCounters(T0 as EpochMs);
    await mkSearch("queued");
    await mkSearch("queued");
    await mkSearch("complete");
    await mkSearch("failed");
    const pid = uid("asin:US:RD");
    await insert("products", {
      product_id: pid, marketplace: "US", identity_kind: "asin", identity_confidence: "high", asin: "B0ABC12345", asin_source: "record_field",
      first_seen_at: NOW, last_seen_at: NOW, metadata_fetched_at: NOW,
    });
    await insert("nutrition_lookups", { product_id: pid, status: "retry_wait", updated_at: NOW, next_attempt_at: NOW, wake_at: NOW });
    const hourIdx = Math.floor(T0 / 3_600_000);
    await insert("rate_limit_counters", { counter_key: `usda_fdc:${hourIdx}`, count: 37, window_end: (hourIdx + 1) * 3_600_000 }, "INSERT OR REPLACE");
    await insert("rate_limit_counters", { counter_key: `usda_fdc:${hourIdx - 1}`, count: 500, window_end: hourIdx * 3_600_000 }, "INSERT OR REPLACE");
    const r = await repo.readAdminCounters(T0 as EpochMs);
    expect(r.searchesByStatus.queued - base.searchesByStatus.queued).toBe(2);
    expect(r.searchesByStatus.complete - base.searchesByStatus.complete).toBe(1);
    expect(r.searchesByStatus.failed - base.searchesByStatus.failed).toBe(1);
    expect((r.nutritionLookupsByStatus["retry_wait"] ?? 0) - (base.nutritionLookupsByStatus["retry_wait"] ?? 0)).toBe(1);
    expect(r.usdaCallsThisHour).toBe(37);
    expect(await repo.readAdminCounters(T0 as EpochMs)).toEqual(r); // replay
    expect((await repo.readAdminCounters((T0 + 2 * 3_600_000) as EpochMs)).usdaCallsThisHour).toBe(0);
  });

  it("an unknown stored search status throws corrupt_state", async () => {
    const sid = await mkSearch("queued");
    await corruptly("UPDATE searches SET status = 'zombie' WHERE search_id = ?1", sid);
    try {
      await expect(createReadRepo(db, P).readAdminCounters(T0 as EpochMs)).rejects.toMatchObject({ code: "corrupt_state" });
    } finally {
      await corruptly("UPDATE searches SET status = 'queued' WHERE search_id = ?1", sid);
    }
  });
});
