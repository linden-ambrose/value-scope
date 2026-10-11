import { describe, expect, it } from "vitest";
import type { EpochMs } from "@valuescope/contracts";
import {
  anyPageFetchedEmpty, armFailureCooldown, createSearchAndJob, getFailureCooldown, getSearch, incrementRateCounter,
  lookupCache, markJobEnqueued, recordCacheHit, type CreateSearchParams,
} from "../../../src/db/search";
import { DbError, type Db } from "../../../src/db/core";
import { count, db, insert, NOW, uid } from "./schema-helpers";

const t = (n: number) => n as EpochMs;

function params(over: Partial<CreateSearchParams> = {}): CreateSearchParams {
  const q = uid("whey");
  return {
    searchId: uid("srch"), jobId: uid("job"), searchKey: `US|${q}|1`, queryKey: `US|${q}`, marketplace: "US",
    queryNormalized: q, queryDisplay: q, pagesRequested: 1, previousSearchId: null, now: t(NOW), deadlineAt: t(NOW + 3_600_000),
    ...over,
  };
}

async function finishedSearch(searchKey: string, over: Record<string, string | number | null> = {}): Promise<string> {
  const id = uid("done");
  await insert("searches", {
    search_id: id, search_key: searchKey, marketplace: "US", query_normalized: "protein bars", query_display: "Protein Bars",
    pages_requested: 1, status: "complete", listing_stage: "done", nutrition_stage: "done", requested_at: NOW,
    updated_at: NOW, as_of: NOW, products_total: 3, page_coverage: "full", ranking_version: "r1", version: 4, ...over,
  });
  return id;
}

describe("H1 incrementRateCounter", () => {
  it("increments up to the limit, then refuses and writes nothing", async () => {
    const key = uid("ip");
    const call = () => incrementRateCounter(db, { counterKey: key, increment: 1, windowEnd: t(NOW + 1000), limit: 2 });
    expect(await call()).toEqual({ allowed: true, count: 1 });
    expect(await call()).toEqual({ allowed: true, count: 2 });
    expect(await call()).toEqual({ allowed: false });
    const row = await db.prepare("SELECT count FROM rate_limit_counters WHERE counter_key = ?").bind(key).first<{ count: number }>();
    expect(row?.count).toBe(2);
  });

  it("multi-unit increments respect the limit and an over-limit first increment inserts nothing", async () => {
    const key = uid("usda");
    expect(await incrementRateCounter(db, { counterKey: key, increment: 3, windowEnd: t(NOW), limit: 5 })).toEqual({ allowed: true, count: 3 });
    expect(await incrementRateCounter(db, { counterKey: key, increment: 3, windowEnd: t(NOW), limit: 5 })).toEqual({ allowed: false });
    const big = uid("usda");
    expect(await incrementRateCounter(db, { counterKey: big, increment: 9, windowEnd: t(NOW), limit: 5 })).toEqual({ allowed: false });
    expect(await count("rate_limit_counters", "counter_key = ?", big)).toBe(0);
  });

  it("rejects invalid input with DbError invalid_input", async () => {
    await expect(incrementRateCounter(db, { counterKey: "k", increment: 0, windowEnd: t(1), limit: 1 })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(incrementRateCounter(db, { counterKey: "fail:US|x|1", increment: 1, windowEnd: t(1), limit: 1 })).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("H1b failure cooldown", () => {
  it("arm then test; expires at window_end; re-arm extends", async () => {
    const key = uid("US|x|1");
    expect(await getFailureCooldown(db, key, t(NOW))).toBeNull();
    const end = await armFailureCooldown(db, key, t(NOW));
    expect(end).toBe(NOW + 600_000);
    expect(await getFailureCooldown(db, key, t(NOW + 1))).toBe(end);
    expect(await getFailureCooldown(db, key, end)).toBeNull();
    await armFailureCooldown(db, key, t(NOW + 1000));
    expect(await getFailureCooldown(db, key, end)).toBe(NOW + 601_000);
    const row = await db.prepare("SELECT count FROM rate_limit_counters WHERE counter_key = ?").bind(`fail:${key}`).first<{ count: number }>();
    expect(row?.count).toBe(2);
  });
});

describe("H2 lookupCache", () => {
  it("empty, then finished, then active + cooldown", async () => {
    const key = uid("US|cache|1");
    expect(await lookupCache(db, key, t(NOW))).toEqual({ active: null, latestFinished: null, cooldownUntil: null });
    const older = await finishedSearch(key, { as_of: NOW - 10_000 });
    const newer = await finishedSearch(key, { as_of: NOW - 1000, status: "partial", page_coverage: "partial" });
    const r1 = await lookupCache(db, key, t(NOW));
    expect(r1.latestFinished).toMatchObject({ searchId: newer, status: "partial", asOf: NOW - 1000, productsTotal: 3, pageCoverage: "partial", version: 4 });
    expect(r1.latestFinished?.searchId).not.toBe(older);

    const p = params({ searchKey: key, previousSearchId: newer });
    const c = await createSearchAndJob(db, p);
    expect(c.created).toBe(true);
    await armFailureCooldown(db, key, t(NOW));
    const r2 = await lookupCache(db, key, t(NOW + 1));
    expect(r2.active).toMatchObject({ searchId: p.searchId, status: "queued", version: 1, asOf: null });
    expect(r2.cooldownUntil).toBe(NOW + 600_000);
  });

  it("EXPLAIN QUERY PLAN: all three reads use an index, no table scan", async () => {
    const plans = [
      ["SELECT search_id, status, version, as_of FROM searches WHERE search_key = ?1 AND status IN ('queued','fetching','enriching') LIMIT 1", "uq_searches_active"],
      ["SELECT search_id, status, version, as_of, products_total, page_coverage FROM searches WHERE search_key = ?1 AND status IN ('complete','partial') ORDER BY as_of DESC LIMIT 1", "idx_searches_key_done"],
      ["SELECT window_end FROM rate_limit_counters WHERE counter_key = 'fail:' || ?1 AND window_end > ?2", "PRIMARY KEY"],
    ] as const;
    for (const [sql, idx] of plans) {
      const n = sql.includes("?2") ? 2 : 1;
      const r = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...Array(n).fill("k")).all<{ detail: string }>();
      const details = r.results.map((x) => x.detail).join(" | ");
      expect(details, details).toMatch(/SEARCH/);
      expect(details, details).not.toMatch(/SCAN/);
      expect(details, details).toContain(idx);
      expect(details, details).not.toMatch(/USE TEMP B-TREE/);
    }
  });
});

describe("H3 createSearchAndJob", () => {
  it("creates one search, one job, one recent_queries row; markJobEnqueued stamps the job", async () => {
    const p = params();
    const r = await createSearchAndJob(db, p);
    expect(r).toEqual({ created: true, searchId: p.searchId, jobId: p.jobId });
    const s = await db.prepare("SELECT status, listing_stage, nutrition_stage, requested_at, previous_search_id FROM searches WHERE search_id = ?").bind(p.searchId).first();
    expect(s).toEqual({ status: "queued", listing_stage: "pending", nutrition_stage: "pending", requested_at: NOW, previous_search_id: null });
    const j = await db.prepare("SELECT type, search_id, idempotency_key, status, stage, max_attempts, wake_at, deadline_at, enqueued_at FROM jobs WHERE job_id = ?").bind(p.jobId).first();
    expect(j).toEqual({
      type: "search_fetch", search_id: p.searchId, idempotency_key: `search_fetch:${p.searchId}`, status: "queued",
      stage: "trigger", max_attempts: 60, wake_at: NOW + 120_000, deadline_at: NOW + 3_600_000, enqueued_at: null,
    });
    expect(await count("recent_queries", "query_key = ?", p.queryKey)).toBe(1);
    expect(await markJobEnqueued(db, p.jobId, t(NOW + 5))).toBe(true);
    const j2 = await db.prepare("SELECT enqueued_at, wake_at FROM jobs WHERE job_id = ?").bind(p.jobId).first();
    expect(j2).toEqual({ enqueued_at: NOW + 5, wake_at: NOW + 5 + 120_000 });
  });

  it("stores previous_search_id", async () => {
    const key = uid("US|prev|1");
    const prev = await finishedSearch(key);
    const p = params({ searchKey: key, previousSearchId: prev });
    await createSearchAndJob(db, p);
    const s = await db.prepare("SELECT previous_search_id FROM searches WHERE search_id = ?").bind(p.searchId).first<{ previous_search_id: string }>();
    expect(s?.previous_search_id).toBe(prev);
  });

  it("replay of the same request leaves identical row counts and returns the existing run", async () => {
    const p = params();
    await createSearchAndJob(db, p);
    const before = [await count("searches", "search_key = ?", p.searchKey), await count("jobs", "search_id = ?", p.searchId)];
    const again = await createSearchAndJob(db, p);
    const third = await createSearchAndJob(db, p);
    expect(again).toMatchObject({ created: false, active: { searchId: p.searchId, status: "queued" } });
    expect(third).toEqual(again);
    expect([await count("searches", "search_key = ?", p.searchKey), await count("jobs", "search_id = ?", p.searchId)]).toEqual(before);
    expect(before).toEqual([1, 1]);
  });

  it("a second creator with different ids attaches to the active search and creates no job", async () => {
    const a = params();
    const b = params({ searchKey: a.searchKey, queryKey: a.queryKey });
    expect((await createSearchAndJob(db, a)).created).toBe(true);
    const r = await createSearchAndJob(db, b);
    expect(r).toMatchObject({ created: false, active: { searchId: a.searchId } });
    expect(await count("searches", "search_id = ?", b.searchId)).toBe(0);
    expect(await count("jobs", "job_id = ?", b.jobId)).toBe(0);
    expect(await count("jobs", "search_id IN (?, ?)", a.searchId, b.searchId)).toBe(1);
  });

  it("concurrent creators for the same key produce ONE active search and ONE job", async () => {
    // Local D1 (workerd/SQLite) serialises writes per database, so this exercises the ON CONFLICT path under
    // interleaved awaits; it does not prove behaviour of remote D1 under true parallelism (the unique partial index does).
    const base = params();
    const ps = Array.from({ length: 6 }, () => params({ searchKey: base.searchKey, queryKey: base.queryKey }));
    const results = await Promise.all(ps.map((p) => createSearchAndJob(db, p)));
    const winners = results.filter((r) => r.created);
    expect(winners).toHaveLength(1);
    const winnerId = (winners[0] as { searchId: string }).searchId;
    for (const r of results) if (!r.created) expect(r.active.searchId).toBe(winnerId);
    expect(await count("searches", "search_key = ?", base.searchKey)).toBe(1);
    const jobs = await db.prepare(`SELECT COUNT(*) AS n FROM jobs WHERE search_id IN (${ps.map(() => "?").join(",")})`).bind(...ps.map((p) => p.searchId)).first<{ n: number }>();
    expect(jobs?.n).toBe(1);
  });

  it("after the active run finishes, a new search for the same key is created", async () => {
    const a = params();
    await createSearchAndJob(db, a);
    await db.prepare("UPDATE searches SET status='complete', as_of=?, listing_stage='done', nutrition_stage='done' WHERE search_id=?").bind(NOW, a.searchId).run();
    const b = params({ searchKey: a.searchKey, queryKey: a.queryKey, previousSearchId: a.searchId });
    expect((await createSearchAndJob(db, b)).created).toBe(true);
    expect(await count("searches", "search_key = ?", a.searchKey)).toBe(2);
  });

  it("a job_id collision rolls the batch back: no search is left without a job", async () => {
    const first = params();
    await createSearchAndJob(db, first);
    const clash = params({ jobId: first.jobId });
    const err = await createSearchAndJob(db, clash).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DbError);
    expect((err as DbError).code).toBe("constraint");
    expect(await count("searches", "search_id = ?", clash.searchId)).toBe(0);
    expect(await count("jobs", "job_id = ?", first.jobId)).toBe(1);
  });

  it("constraint violations surface DbError constraint", async () => {
    const bad = params({ queryNormalized: "x" }); // CHECK length(query_normalized) BETWEEN 2 AND 100
    const err = await createSearchAndJob(db, bad).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DbError);
    expect((err as DbError).code).toBe("constraint");
    expect(await count("searches", "search_id = ?", bad.searchId)).toBe(0);
    expect(await count("jobs", "job_id = ?", bad.jobId)).toBe(0);
    await expect(createSearchAndJob(db, params({ deadlineAt: t(NOW) }))).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("H4 recordCacheHit", () => {
  it("first hit inserts, later hits inside 10 minutes do not write, after the window they do", async () => {
    const queryKey = uid("US|hit");
    const p = { queryKey, marketplace: "US" as const, queryDisplay: "Hit", now: t(NOW) };
    expect(await recordCacheHit(db, p)).toEqual({ counted: true });
    expect(await recordCacheHit(db, { ...p, now: t(NOW + 599_999) })).toEqual({ counted: false });
    const row = () => db.prepare("SELECT request_count, requests_since_scrape, last_requested_at FROM recent_queries WHERE query_key = ?").bind(queryKey).first();
    expect(await row()).toEqual({ request_count: 1, requests_since_scrape: 0, last_requested_at: NOW });
    expect(await recordCacheHit(db, { ...p, now: t(NOW + 600_001) })).toEqual({ counted: true });
    expect(await row()).toEqual({ request_count: 2, requests_since_scrape: 1, last_requested_at: NOW + 600_001 });
  });
});

describe("H5 getSearch", () => {
  it("unknown id returns null", async () => {
    expect(await getSearch(db, "srch_missing")).toBeNull();
  });

  it("queued search with no previous: no blob, no previous", async () => {
    const p = params();
    await createSearchAndJob(db, p);
    const v = await getSearch(db, p.searchId, { includePages: true });
    expect(v).toMatchObject({
      searchId: p.searchId, status: "queued", failureCode: null, listingStage: "pending", nutritionStage: "pending",
      productsTotal: 0, version: 1, asOf: null, payloadJson: null, resultComputedAt: null, previous: null, pages: [],
    });
    expect(Object.keys(v!)).not.toContain("providerRef");
  });

  it("finished search returns its blob at ranking_version and ordered pages", async () => {
    const key = uid("US|fin|2");
    const id = await finishedSearch(key, { completed_at: NOW });
    await insert("search_results", { search_id: id, ranking_version: "r1", input_version: 4, computed_at: NOW, ranked_count: 1, unverified_count: 0, unrankable_count: 0, payload_json: '{"a":1}' });
    await insert("search_results", { search_id: id, ranking_version: "r0", input_version: 3, computed_at: NOW - 5, ranked_count: 1, unverified_count: 0, unrankable_count: 0, payload_json: '{"old":1}' });
    await insert("page_fetch_state", { search_id: id, page: 2, state: "fetched_empty", evidence_kind: "single_page_request", fetched_at: NOW, expires_at: NOW + 1 });
    await insert("page_fetch_state", { search_id: id, page: 1, state: "fetched_with_results", record_count: 3, evidence_kind: "provider_page_field", fetched_at: NOW, expires_at: NOW + 1 });
    const v = await getSearch(db, id, { includePages: true });
    expect(v).toMatchObject({ status: "complete", pageCoverage: "full", asOf: NOW, completedAt: NOW, rankingVersion: "r1", payloadJson: '{"a":1}', resultComputedAt: NOW, previous: null });
    expect(v!.pages!.map((p) => [p.page, p.state, p.recordCount, p.evidenceKind])).toEqual([[1, "fetched_with_results", 3, "provider_page_field"], [2, "fetched_empty", 0, "single_page_request"]]);
    expect((await getSearch(db, id))!.pages).toBeNull();
    expect(await anyPageFetchedEmpty(db, id)).toBe(true);
    expect(await anyPageFetchedEmpty(db, "srch_none")).toBe(false);
  });

  it("queued refresh serves the previous blob; a pruned previous yields null; terminal states never load previous", async () => {
    const key = uid("US|ref|1");
    const prev = await finishedSearch(key);
    await insert("search_results", { search_id: prev, ranking_version: "r1", input_version: 4, computed_at: NOW, ranked_count: 1, unverified_count: 0, unrankable_count: 0, payload_json: '{"prev":1}' });
    const p = params({ searchKey: key, previousSearchId: prev });
    await createSearchAndJob(db, p);
    const v = await getSearch(db, p.searchId);
    expect(v!.previous).toEqual({ searchId: prev, asOf: NOW, pageCoverage: "full", productsTotal: 3, payloadJson: '{"prev":1}' });

    const orphan = params({ previousSearchId: "srch_pruned" });
    await createSearchAndJob(db, orphan);
    expect((await getSearch(db, orphan.searchId))!.previous).toBeNull();

    await db.prepare("UPDATE searches SET status='failed', failure_code='upstream_failed' WHERE search_id = ?").bind(p.searchId).run();
    const f = await getSearch(db, p.searchId);
    expect(f).toMatchObject({ status: "failed", failureCode: "upstream_failed", previous: null });
  });

  it("EXPLAIN QUERY PLAN: PK point lookups, no table scan", async () => {
    const sqls = [
      `SELECT s.search_id, s.status, s.failure_code, s.listing_stage, s.nutrition_stage, s.products_total,
              s.nutrition_resolved, s.page_coverage, s.version, s.as_of, s.requested_at, s.completed_at,
              s.ranking_version, s.previous_search_id, r.payload_json, r.computed_at
       FROM searches s LEFT JOIN search_results r ON r.search_id = s.search_id AND r.ranking_version = s.ranking_version
       WHERE s.search_id = ?1`,
      `SELECT p.search_id, p.as_of, p.page_coverage, p.products_total, r.payload_json
       FROM searches p JOIN search_results r ON r.search_id = p.search_id AND r.ranking_version = p.ranking_version
       WHERE p.search_id = ?1`,
      `SELECT page, state, record_count, evidence_kind, fetched_at, expires_at FROM page_fetch_state WHERE search_id = ?1 ORDER BY page`,
    ];
    for (const sql of sqls) {
      const r = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind("k").all<{ detail: string }>();
      const details = r.results.map((x) => x.detail).join(" | ");
      expect(details, details).toMatch(/SEARCH/);
      expect(details, details).not.toMatch(/SCAN/);
      expect(details, details).not.toMatch(/USE TEMP B-TREE/);
    }
  });
});

describe("corrupt rows", () => {
  it("an unknown enum value in the database throws corrupt_state (never a default)", async () => {
    const p = params();
    await createSearchAndJob(db, p);
    // CHECK constraints make this unreachable through normal writes; bypass them to simulate corruption.
    const s = db.prepare("PRAGMA ignore_check_constraints = ON");
    await s.run();
    try {
      await db.prepare("UPDATE searches SET status = 'zombie' WHERE search_id = ?").bind(p.searchId).run();
    } finally {
      await db.prepare("PRAGMA ignore_check_constraints = OFF").run();
    }
    const err = await getSearch(db, p.searchId).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DbError);
    expect((err as DbError).code).toBe("corrupt_state");
  });

  it("lookupCache and getSearch reject bad rows from a faked Db (enum, missing as_of)", async () => {
    const fake = (rowsByCall: Record<string, unknown>[][]): Db => ({
      prepare: () => ({ bind() { return this; }, first: async () => null, run: async () => ({ meta: {} }), all: async () => ({ results: [] }) }),
      batch: async () => rowsByCall.map((results) => ({ results, meta: {}, success: true })),
    }) as unknown as Db;

    await expect(lookupCache(fake([[], [{ search_id: "a", status: "complete", version: 1, as_of: null, products_total: 0, page_coverage: "full" }], []]), "k", t(1)))
      .rejects.toMatchObject({ code: "corrupt_state" });
    await expect(lookupCache(fake([[], [{ search_id: "a", status: "complete", version: 1, as_of: 1, products_total: 0, page_coverage: "bogus" }], []]), "k", t(1)))
      .rejects.toMatchObject({ code: "corrupt_state" });
    await expect(lookupCache(fake([[{ search_id: "a", status: "complete", version: 1, as_of: 1 }], [], []]), "k", t(1)))
      .rejects.toMatchObject({ code: "corrupt_state" });
  });
});
