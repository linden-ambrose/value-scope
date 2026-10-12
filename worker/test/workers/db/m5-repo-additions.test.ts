import { describe, expect, it } from "vitest";
import type { EpochMs, ProductId } from "@valuescope/contracts";
import { failSearchForTerminalJob } from "../../../src/db/ingest";
import {
  FANOUT_WITH_ROUND_SQL, RELEASE_STALE_LEASES_SQL, releaseStaleNutritionLeases, selectNutritionFanOut, selectNutritionFanOutWithRound,
} from "../../../src/db/nutrition";
import { markSearchCompleted } from "../../../src/db/search";
import { DbError } from "../../../src/db/core";
import { db, insert, NOW, uid } from "./schema-helpers";

const clockAt = (t: number) => ({ now: () => t as EpochMs });
const clock = clockAt(NOW + 1000);

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "no error";
  } catch (e) {
    return e instanceof DbError ? e.code : `other: ${String(e)}`;
  }
}

async function plan(sql: string, ...binds: (string | number)[]): Promise<string[]> {
  const r = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
  return r.results.map((x) => x.detail);
}

async function mkSearch(status: string, query = uid("q"), over: Record<string, string | number | null> = {}): Promise<{ id: string; query: string }> {
  const id = uid("search");
  const terminal = status === "failed";
  await insert("searches", {
    search_id: id, search_key: `US|${query}|1`, marketplace: "US", query_normalized: query, query_display: query, pages_requested: 1,
    status, failure_code: terminal ? "upstream_failed" : null, listing_stage: terminal ? "failed" : "done", nutrition_stage: "running",
    requested_at: NOW, updated_at: NOW, as_of: status === "queued" || status === "fetching" || terminal ? null : NOW, ...over,
  });
  return { id, query };
}

async function mkJob(searchId: string, status: string): Promise<string> {
  const id = uid("job");
  const done = status === "succeeded" || status === "failed" || status === "canceled";
  await insert("jobs", {
    job_id: id, type: "search_fetch", search_id: searchId, idempotency_key: `k:${id}`, status, stage: "ingest", deadline_at: NOW + 100_000,
    wake_at: done ? null : NOW, created_at: NOW, updated_at: NOW, finished_at: done ? NOW : null,
  });
  return id;
}

async function recent(query: string, completed: number | null = null): Promise<string> {
  const key = `US|${query}`;
  await insert("recent_queries", { query_key: key, marketplace: "US", query_display: query, last_requested_at: NOW, last_completed_at: completed });
  return key;
}

const completedAt = async (key: string) =>
  (await db.prepare("SELECT last_completed_at AS t FROM recent_queries WHERE query_key = ?").bind(key).first<{ t: number | null }>())?.t;

describe("markSearchCompleted", () => {
  it("stamps for complete and partial, by searchId and by queryKey; replay is a no-op", async () => {
    for (const status of ["complete", "partial"]) {
      const s = await mkSearch(status, undefined, { completed_at: NOW + 5 });
      const key = await recent(s.query);
      expect(await markSearchCompleted(db, clock, { searchId: s.id })).toEqual({ changed: true });
      expect(await completedAt(key)).toBe(NOW + 5);
      expect(await markSearchCompleted(db, clockAt(NOW + 99_999), { searchId: s.id })).toEqual({ changed: false });
      expect(await markSearchCompleted(db, clock, { queryKey: key })).toEqual({ changed: false });
      expect(await completedAt(key)).toBe(NOW + 5);
    }
    const s = await mkSearch("complete");
    const key = await recent(s.query);
    expect(await markSearchCompleted(db, clock, { queryKey: key })).toEqual({ changed: true });
    expect(await completedAt(key)).toBe(NOW + 1000); // completed_at null: falls back to now
  });

  it("refuses non-final statuses, unknown searches/keys and bad input", async () => {
    for (const status of ["queued", "fetching", "enriching", "failed"]) {
      const s = await mkSearch(status);
      const key = await recent(s.query);
      expect(await markSearchCompleted(db, clock, { searchId: s.id })).toEqual({ changed: false });
      expect(await markSearchCompleted(db, clock, { queryKey: key })).toEqual({ changed: false });
      expect(await completedAt(key)).toBeNull();
    }
    expect(await markSearchCompleted(db, clock, { searchId: "nope" })).toEqual({ changed: false });
    expect(await markSearchCompleted(db, clock, { queryKey: "US|unknown-query" })).toEqual({ changed: false });
    expect(await code(markSearchCompleted(db, clock, { queryKey: "nobar" }))).toBe("invalid_input");
    expect(await code(markSearchCompleted(db, clock, {} as never))).toBe("invalid_input");
    expect(await code(markSearchCompleted(db, clock, { searchId: "a", queryKey: "US|b" } as never))).toBe("invalid_input");
  });

  it("only one of two concurrent identical calls changes the row", async () => {
    const s = await mkSearch("complete", undefined, { completed_at: NOW + 7 });
    await recent(s.query);
    const r = await Promise.all([markSearchCompleted(db, clock, { searchId: s.id }), markSearchCompleted(db, clock, { searchId: s.id })]);
    expect(r.filter((x) => x.changed)).toHaveLength(1);
  });
});

async function product(): Promise<ProductId> {
  const id = uid("asin:US:P") as ProductId;
  await insert("products", {
    product_id: id, marketplace: "US", identity_kind: "asin", identity_confidence: "high", asin: "B0ABC12345", asin_source: "record_field",
    title: "Whey", brand: "Acme", first_seen_at: NOW, last_seen_at: NOW, metadata_fetched_at: NOW, latest_price_state: "missing",
  });
  return id;
}

async function lookup(productId: string, row: Record<string, string | number | null>): Promise<void> {
  await insert("nutrition_lookups", { product_id: productId, updated_at: NOW, round: 1, attempts: 1, ...row });
}

const lookupRow = (id: string) =>
  db.prepare("SELECT status, round, attempts, lease_until, next_attempt_at, wake_at, resolved_at FROM nutrition_lookups WHERE product_id = ?").bind(id).first();

describe("selectNutritionFanOutWithRound", () => {
  it("matches selectNutritionFanOut ids/order, reports the observed round and honours limit", async () => {
    const s = await mkSearch("enriching");
    const ids: ProductId[] = [];
    for (let i = 0; i < 4; i++) {
      const p = await product();
      ids.push(p);
      await insert("search_products", { search_id: s.id, position: i + 1, product_id: p, page: 1, position_on_page: i + 1, attribution: "single_page_request", snapshot_id: "snap" });
    }
    await lookup(ids[1]!, { status: "no_match", round: 3, next_attempt_at: NOW - 1, wake_at: NOW - 1 });
    await lookup(ids[2]!, { status: "in_progress", lease_until: NOW + 10_000, wake_at: NOW + 10_000 });
    await lookup(ids[3]!, { status: "failed", round: 2, next_attempt_at: NOW - 1, wake_at: NOW - 1 });
    const plain = await selectNutritionFanOut(db, clockAt(NOW), s.id);
    const withRound = await selectNutritionFanOutWithRound(db, s.id, 10, clockAt(NOW));
    expect(withRound.map((x) => x.productId)).toEqual(plain);
    expect(withRound).toEqual([
      { productId: ids[0], round: 1 }, { productId: ids[1], round: 3 }, { productId: ids[3], round: 2 },
    ]);
    expect(await selectNutritionFanOutWithRound(db, s.id, 2, clockAt(NOW))).toHaveLength(2);
    expect(await code(selectNutritionFanOutWithRound(db, s.id, 0, clockAt(NOW)))).toBe("invalid_input");
  });

  it("is index served (membership by primary key, lookups by primary key)", async () => {
    const p = await plan(FANOUT_WITH_ROUND_SQL, "s", NOW, 5);
    expect(p.join("\n")).not.toMatch(/SCAN (nutrition_lookups|nutrition_matches|products)/);
    expect(p.join("\n")).toMatch(/SEARCH sp USING/);
    expect(p.join("\n")).toMatch(/SEARCH nl USING/);
  });
});

describe("releaseStaleNutritionLeases", () => {
  it("releases only expired in_progress leases to retry_wait without attempts/match writes", async () => {
    const stale = await product();
    const live = await product();
    const edge = await product();
    const waiting = await product();
    const matched = await product();
    await lookup(stale, { status: "in_progress", attempts: 2, round: 2, lease_until: NOW - 1, wake_at: NOW - 1 });
    await lookup(live, { status: "in_progress", lease_until: NOW + 60_000, wake_at: NOW + 60_000 });
    await lookup(edge, { status: "in_progress", lease_until: NOW + 1000, wake_at: NOW + 1000 }); // lease_until == now: not expired
    await lookup(waiting, { status: "retry_wait", next_attempt_at: NOW + 5000, wake_at: NOW + 5000 });
    await lookup(matched, { status: "matched", resolved_at: NOW - 5, wake_at: NOW - 100 });
    const verifiedBefore = (await db.prepare("SELECT COUNT(*) AS n FROM nutrition_matches").first<{ n: number }>())!.n;

    const out = await releaseStaleNutritionLeases(db, clock, { limit: 25 });
    expect(out).toEqual([stale]);
    expect(await lookupRow(stale)).toMatchObject({
      status: "retry_wait", attempts: 2, round: 2, lease_until: null, next_attempt_at: NOW + 1000, wake_at: NOW + 1000, resolved_at: null,
    });
    expect(await lookupRow(live)).toMatchObject({ status: "in_progress" });
    expect(await lookupRow(edge)).toMatchObject({ status: "in_progress" });
    expect(await lookupRow(waiting)).toMatchObject({ status: "retry_wait", next_attempt_at: NOW + 5000 });
    expect(await lookupRow(matched)).toMatchObject({ status: "matched" });
    expect((await db.prepare("SELECT COUNT(*) AS n FROM nutrition_matches").first<{ n: number }>())!.n).toBe(verifiedBefore);
    // replay
    expect(await releaseStaleNutritionLeases(db, clock, { limit: 25 })).toEqual([]);
  });

  it("respects the limit, oldest lease first, and validates it", async () => {
    const a = await product();
    const b = await product();
    const c = await product();
    await lookup(a, { status: "in_progress", lease_until: NOW - 30, wake_at: NOW - 30 });
    await lookup(b, { status: "in_progress", lease_until: NOW - 20, wake_at: NOW - 20 });
    await lookup(c, { status: "in_progress", lease_until: NOW - 10, wake_at: NOW - 10 });
    expect(await releaseStaleNutritionLeases(db, clock, { limit: 2 })).toEqual([a, b]);
    expect(await releaseStaleNutritionLeases(db, clock, { limit: 2 })).toEqual([c]);
    for (const limit of [0, 26, 1.5, -1]) expect(await code(releaseStaleNutritionLeases(db, clock, { limit }))).toBe("invalid_input");
  });

  it("uses the partial wake index", async () => {
    const p = (await plan(RELEASE_STALE_LEASES_SQL, NOW, 5)).join("\n");
    expect(p).toMatch(/idx_nutrition_lookups_wake/);
  });
});

const searchRowOf = (id: string) =>
  db.prepare("SELECT status, failure_code, version, as_of, listing_stage, nutrition_stage, completed_at FROM searches WHERE search_id = ?").bind(id).first();

describe("failSearchForTerminalJob", () => {
  it("fails a queued/fetching search whose job failed; version bumps, as_of untouched; replay no-op", async () => {
    for (const status of ["queued", "fetching"]) {
      const s = await mkSearch(status);
      const j = await mkJob(s.id, "failed");
      const before = (await searchRowOf(s.id)) as Record<string, number>;
      expect(await failSearchForTerminalJob(db, clock, { searchId: s.id, jobId: j, failureCode: "upstream_timeout" })).toEqual({ changed: true });
      const after = (await searchRowOf(s.id)) as Record<string, unknown>;
      expect(after).toMatchObject({ status: "failed", failure_code: "upstream_timeout", version: before["version"]! + 1, as_of: before["as_of"], completed_at: NOW + 1000 });
      expect(await failSearchForTerminalJob(db, clockAt(NOW + 9999), { searchId: s.id, jobId: j, failureCode: "internal_error" }))
        .toEqual({ changed: false, reason: "search_not_active" });
      expect(await searchRowOf(s.id)).toEqual(after);
    }
  });

  it("does not touch snapshots, ledger or pages", async () => {
    const s = await mkSearch("fetching");
    const j = await mkJob(s.id, "failed");
    await insert("fetch_snapshots", { snapshot_id: uid("snap"), search_id: s.id, job_id: j, provider: "fake", status: "triggered", pages_requested: 1, requested_at: NOW });
    const snap = async () => JSON.stringify((await db.prepare("SELECT * FROM fetch_snapshots WHERE search_id = ?").bind(s.id).all()).results);
    const before = await snap();
    await failSearchForTerminalJob(db, clock, { searchId: s.id, jobId: j, failureCode: "upstream_failed" });
    expect(await snap()).toBe(before);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM page_fetch_state WHERE search_id = ?").bind(s.id).first<{ n: number }>())!.n).toBe(0);
  });

  it("refuses an active/succeeded job, a foreign job, a finalized search and unknown ids", async () => {
    for (const jobStatus of ["queued", "running", "waiting", "succeeded", "canceled"]) {
      const s = await mkSearch("fetching");
      const j = await mkJob(s.id, jobStatus);
      expect(await failSearchForTerminalJob(db, clock, { searchId: s.id, jobId: j, failureCode: "upstream_failed" }))
        .toEqual({ changed: false, reason: "job_not_failed" });
      expect(await searchRowOf(s.id)).toMatchObject({ status: "fetching", failure_code: null });
    }
    const a = await mkSearch("fetching");
    const other = await mkSearch("failed");
    const foreign = await mkJob(other.id, "failed");
    expect(await failSearchForTerminalJob(db, clock, { searchId: a.id, jobId: foreign, failureCode: "upstream_failed" }))
      .toEqual({ changed: false, reason: "job_not_failed" });
    for (const status of ["enriching", "complete", "partial"]) {
      const s = await mkSearch(status);
      const j = await mkJob(s.id, "failed");
      const verBefore = ((await searchRowOf(s.id)) as Record<string, unknown>)["version"];
      expect(await failSearchForTerminalJob(db, clock, { searchId: s.id, jobId: j, failureCode: "upstream_failed" }))
        .toEqual({ changed: false, reason: "search_not_active" });
      expect(await searchRowOf(s.id)).toMatchObject({ status, failure_code: null, version: verBefore });
    }
    expect(await failSearchForTerminalJob(db, clock, { searchId: "nope", jobId: "nope", failureCode: "upstream_failed" }))
      .toEqual({ changed: false, reason: "not_found" });
    expect(await code(failSearchForTerminalJob(db, clock, { searchId: a.id, jobId: "x", failureCode: "search_capacity_reached" as never }))).toBe("invalid_input");
  });

  it("concurrent replays change the search once", async () => {
    const s = await mkSearch("fetching");
    const j = await mkJob(s.id, "failed");
    const r = await Promise.all([1, 2].map(() => failSearchForTerminalJob(db, clock, { searchId: s.id, jobId: j, failureCode: "internal_error" })));
    expect(r.filter((x) => x.changed)).toHaveLength(1);
    expect(await searchRowOf(s.id)).toMatchObject({ status: "failed", version: 2 });
  });
});
