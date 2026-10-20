import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CreateSearchResponse, GetSearchResponse } from "@valuescope/contracts";
import { validateQueueMessage } from "../../../src/internal/validate-queue";
import type { Db } from "../../../src/db/core";
import { BASE, DAY, harness, openPeriod, rawDb, resetDb, rows, seedSearch, setFlags, T0 } from "./http-fixtures";

type ErrBody = { error: { code: string; retryable: boolean; requestId: string; retry: { nextRetryAt: string | null } | null; capacity?: { reason: string; resetsAt: string | null; suggestions: unknown[] }; details?: { field: string; problem: string }[] } };

beforeEach(async () => {
  await resetDb();
  await openPeriod();
});

const jobs = async () => rows<{ job_id: string; search_id: string; status: string; enqueued_at: number | null }>("SELECT job_id, search_id, status, enqueued_at FROM jobs");

describe("POST /api/searches validation", () => {
  it("rejects a wrong content type, invalid JSON, unknown keys, bad query, bad marketplace, bad pages", async () => {
    const h = harness();
    const cases: [Response, number, string][] = [
      [await h.call("/api/searches", { method: "POST", headers: { "Content-Type": "text/plain" }, body: '{"query":"protein bars"}' }), 400, "invalid_request"],
      [await h.post("{not json"), 400, "invalid_request"],
      [await h.post({ query: "protein bars", extra: 1 }), 400, "invalid_request"],
      [await h.post({ query: "a" }), 400, "invalid_query"],
      [await h.post({ query: "https://x.com/a" }), 400, "invalid_query"],
      [await h.post({ query: "protein bars", marketplace: "DE" }), 400, "unsupported_marketplace"],
      [await h.post({ query: "protein bars", pages: 9 }), 400, "invalid_request"],
    ];
    for (const [res, status, code] of cases) {
      expect(res.status).toBe(status);
      expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
      const b = (await res.json()) as ErrBody;
      expect(b.error.code).toBe(code);
      expect(b.error.details?.length).toBeGreaterThan(0);
    }
    expect(await jobs()).toEqual([]);
    expect(h.producer.sent).toEqual([]);
  });

  it("2 KB cap is enforced on the stream: false Content-Length and no Content-Length both give 413", async () => {
    const h = harness();
    const big = JSON.stringify({ query: "protein bars", pad: "x".repeat(3000) });
    // a declared length that lies (smaller than the real body)
    const lying = await h.call("/api/searches", { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": "20" }, body: big });
    expect(lying.status).toBe(413);
    // a streamed body without Content-Length
    const enc = new TextEncoder().encode(big);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        for (let i = 0; i < enc.length; i += 500) c.enqueue(enc.slice(i, i + 500));
        c.close();
      },
    });
    const req = new Request(`${BASE}/api/searches`, { method: "POST", headers: { "Content-Type": "application/json" }, body: stream });
    expect(req.headers.get("Content-Length")).toBeNull();
    const { handleRequest } = await import("../../../src/http/index");
    const streamed = await handleRequest(req, h.deps);
    expect(streamed.status).toBe(413);
    expect(((await streamed.json()) as ErrBody).error.code).toBe("payload_too_large");
    // exactly 2,048 bytes is accepted by the reader (and then validated)
    const base = JSON.stringify({ query: "protein bars" });
    const exact = base.slice(0, -1) + " ".repeat(2048 - base.length) + "}";
    expect(new TextEncoder().encode(exact).length).toBe(2048);
    expect((await h.post(exact)).status).toBe(202);
    expect(await jobs()).toHaveLength(1);
  });
});

describe("POST /api/searches create, dedupe, enqueue", () => {
  it("uncached: 202, one job, one exact search.advance message, enqueued_at stamped; summary equals the GET summary", async () => {
    const h = harness();
    const res = await h.post({ query: "  Whey   Isolate " });
    expect(res.status).toBe(202);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const b = (await res.json()) as CreateSearchResponse;
    expect(b.search).toMatchObject({ query: "whey isolate", status: "queued", pagesRequested: 1, asOf: null, capacity: null });
    expect(b.results).toBeNull();
    expect(b.poll).toMatchObject({ intervalMs: 3000 });
    const js = await jobs();
    expect(js).toHaveLength(1);
    expect(js[0]).toMatchObject({ search_id: b.search.searchId, status: "queued", enqueued_at: T0 });
    expect(h.producer.sent).toHaveLength(1);
    const m = h.producer.sent[0]!;
    expect(validateQueueMessage(m).ok).toBe(true);
    expect(m).toEqual({
      v: 1, type: "search.advance", messageId: expect.any(String), idempotencyKey: `search.advance:${js[0]!.job_id}`, enqueuedAt: T0, origin: "api",
      traceId: expect.any(String), resend: 0, jobId: js[0]!.job_id, searchId: b.search.searchId, stage: "trigger",
    });
    const g = await h.call(`/api/searches/${b.search.searchId}`);
    const gb = (await g.json()) as GetSearchResponse;
    expect(gb.search).toEqual(b.search);
    expect(gb.poll).toEqual(b.poll);
    const rq = await rows("SELECT query_display, request_count FROM recent_queries WHERE query_key = 'US|whey isolate'");
    expect(rq).toEqual([{ query_display: "Whey Isolate", request_count: 1 }]);
  });

  it("concurrent identical POSTs: exactly one job and one enqueue; both answer the same searchId", async () => {
    const h = harness();
    const rs = await Promise.all([1, 2, 3].map(() => h.post({ query: "casein" })));
    const ids = new Set<string>();
    for (const r of rs) {
      expect(r.status).toBe(202);
      ids.add(((await r.json()) as CreateSearchResponse).search.searchId);
    }
    expect(ids.size).toBe(1);
    expect(await jobs()).toHaveLength(1);
    expect(h.producer.sent).toHaveLength(1);
  });

  it("attach to an active run: 202, no job, no enqueue, recent_queries written at most once per 10 minutes", async () => {
    const h = harness();
    const first = (await (await h.post({ query: "casein" })).json()) as CreateSearchResponse;
    await rawCount("UPDATE recent_queries SET last_requested_at = ?1 WHERE query_key = 'US|casein'", T0 - 11 * 60_000);
    h.clock.t = T0 + 1000;
    const a = await h.post({ query: "casein" });
    expect(a.status).toBe(202);
    expect(((await a.json()) as CreateSearchResponse).search.searchId).toBe(first.search.searchId);
    h.clock.t = T0 + 2000;
    await h.post({ query: "casein" });
    const rq = await rows<{ request_count: number }>("SELECT request_count FROM recent_queries WHERE query_key = 'US|casein'");
    expect(rq[0]!.request_count).toBe(2); // creation + ONE throttled hit
    expect(await jobs()).toHaveLength(1);
    expect(h.producer.sent).toHaveLength(1);
  });

  it("enqueue failure after the job is stored: the SAME 202 as a normal create (queue-lifecycle.md section 3); job queued, enqueued_at NULL; a retry attaches, no second job", async () => {
    const h = harness();
    h.producer.failures = 1;
    const r = await h.post({ query: "pea protein" });
    expect(r.status).toBe(202);
    expect(r.headers.get("Retry-After")).toBeNull();
    const b = (await r.json()) as CreateSearchResponse;
    expect(b.search.status).toBe("queued");
    const js = await jobs();
    expect(js).toHaveLength(1);
    expect(js[0]).toMatchObject({ search_id: b.search.searchId, status: "queued", enqueued_at: null });
    expect(h.logs).toContain("http_enqueue_failed");
    const again = await h.post({ query: "pea protein" });
    expect(again.status).toBe(202);
    expect(((await again.json()) as CreateSearchResponse).search).toEqual(b.search);
    expect(await jobs()).toHaveLength(1);
    expect(h.producer.sent).toHaveLength(0);
  });

  it("D1 write batch failure: 503 service_unavailable Retry-After 5, nothing created, no enqueue", async () => {
    // Only the H3 write batch (INSERT INTO searches ...) fails; every read works.
    const sqlOf = new WeakMap<object, string>();
    const wrap = (st: D1PreparedStatement, sql: string): D1PreparedStatement => {
      const o = { bind: (...a: unknown[]) => wrap(st.bind(...a), sql), first: (c?: string) => (c === undefined ? st.first() : st.first(c)), run: () => st.run(), all: () => st.all(), raw: (x?: unknown) => st.raw(x as never), inner: st };
      sqlOf.set(o, sql);
      return o as unknown as D1PreparedStatement;
    };
    const failing = {
      prepare: (q: string) => wrap(rawDb.prepare(q), q),
      batch: (sts: D1PreparedStatement[]) =>
        sts.some((x) => /INSERT INTO searches/.test(sqlOf.get(x) ?? "")) ? Promise.reject(new Error("d1 down")) : rawDb.batch(sts.map((x) => (x as unknown as { inner: D1PreparedStatement }).inner)),
      exec: (q: string) => rawDb.exec(q),
      dump: () => rawDb.dump(),
    } as unknown as Db;
    const h = harness({}, failing);
    const r = await h.post({ query: "pea protein" });
    expect(r.status).toBe(503);
    expect(r.headers.get("Retry-After")).toBe("5");
    expect(((await r.json()) as ErrBody).error).toMatchObject({ code: "service_unavailable", retryable: true });
    expect(await jobs()).toHaveLength(0);
    expect(await rows("SELECT search_id FROM searches")).toHaveLength(0);
    expect(h.producer.sent).toHaveLength(0);
  });
});

async function rawCount(sql: string, ...b: number[]): Promise<void> {
  await rows(sql, ...b);
}

describe("POST /api/searches cache paths", () => {
  it("fresh hit: 200 with results, zero queue sends, zero network, read-only except one throttled recent_queries write", async () => {
    const h = harness();
    const id = await seedSearch({ query: "protein bars" });
    const fetchCalls = vi.mocked(globalThis.fetch).mock.calls.length;
    const r = await h.post({ query: "Protein Bars" });
    expect(r.status).toBe(200);
    const b = (await r.json()) as CreateSearchResponse;
    expect(b.search).toMatchObject({ searchId: id, status: "complete", capacity: null });
    expect(b.results?.servedFrom).toBe("this_search");
    expect(b.results?.ranked).toHaveLength(0); // M29 E2 read gate: the 3 stored items are served unrankable (no label evidence)
    expect(b.results?.unrankable).toHaveLength(3);
    expect(b.results?.staleReason).toBeNull();
    expect(b.poll).toBeNull();
    expect(h.producer.sent).toHaveLength(0);
    expect(await jobs()).toHaveLength(0);
    expect(vi.mocked(globalThis.fetch).mock.calls.length).toBe(fetchCalls);
    await h.post({ query: "protein bars" });
    const rq = await rows<{ request_count: number; requests_since_scrape: number }>("SELECT request_count, requests_since_scrape FROM recent_queries WHERE query_key = 'US|protein bars'");
    expect(rq[0]).toEqual({ request_count: 2, requests_since_scrape: 1 });
    expect(await rows("SELECT counter_key FROM rate_limit_counters")).toEqual([]); // cache hits are not counted
  });

  it("stale + low demand: 200 previous list with staleReason low_demand and NO capacity notice; no job", async () => {
    const h = harness();
    await seedSearch({ query: "protein bars", asOf: T0 - 10 * DAY });
    const r = await h.post({ query: "protein bars" });
    expect(r.status).toBe(200);
    const b = (await r.json()) as CreateSearchResponse;
    expect(b.results?.staleReason).toBe("low_demand");
    expect(b.results?.freshness.state).toBe("stale");
    expect(b.search.capacity).toBeNull();
    expect(await jobs()).toHaveLength(0);
  });

  it("stale + budget refusal (runtime flag off): 200, staleReason and SearchSummary.capacity agree, suggestions always empty", async () => {
    const h = harness();
    await setFlags(false, false);
    for (let i = 0; i < 12; i++) await seedSearch({ query: `other query ${i}` });
    await seedSearch({ query: "protein bars", asOf: T0 - 10 * DAY });
    h.stats.set("US|protein bars", { curated: false, requestsSinceScrape: 50 });
    const r = await h.post({ query: "protein bars" });
    expect(r.status).toBe(200);
    const b = (await r.json()) as CreateSearchResponse;
    expect(b.results?.staleReason).toBe("scraping_disabled");
    expect(b.search.capacity?.reason).toBe("scraping_disabled");
    expect(b.search.capacity?.suggestions).toEqual([]);
    expect(await jobs()).toHaveLength(0);
    // the poll of the same search agrees
    const g = (await (await h.call(`/api/searches/${b.search.searchId}`)).json()) as GetSearchResponse;
    expect(g.search).toEqual(b.search);
  });

  it("stale + refresh admitted: 202 new search serving the previous list (results_refreshing), one job, one send", async () => {
    const h = harness();
    const prev = await seedSearch({ query: "protein bars", asOf: T0 - 10 * DAY });
    h.stats.set("US|protein bars", { curated: false, requestsSinceScrape: 5 });
    const r = await h.post({ query: "protein bars" });
    expect(r.status).toBe(202);
    const b = (await r.json()) as CreateSearchResponse;
    expect(b.search.searchId).not.toBe(prev);
    expect(b.search.status).toBe("queued");
    expect(b.search.notices.map((n) => n.code)).toContain("results_refreshing");
    expect(b.search.capacity).toBeNull();
    expect(b.results).toMatchObject({ servedFrom: "previous_search", sourceSearchId: prev, searchId: b.search.searchId, staleReason: null });
    expect(await rows("SELECT previous_search_id FROM searches WHERE search_id = ?1", b.search.searchId)).toEqual([{ previous_search_id: prev }]);
    expect(await jobs()).toHaveLength(1);
    expect(h.producer.sent).toHaveLength(1);
  });

  it("stale + refresh admitted but failure cooldown active: the stale list is served (200), no job", async () => {
    const h = harness();
    await seedSearch({ query: "protein bars", asOf: T0 - 10 * DAY });
    h.stats.set("US|protein bars", { curated: false, requestsSinceScrape: 5 });
    await rows("INSERT INTO rate_limit_counters (counter_key, count, window_end) VALUES ('fail:US|protein bars|1', 1, ?1)", T0 + 60_000);
    const r = await h.post({ query: "protein bars" });
    expect(r.status).toBe(200);
    expect(await jobs()).toHaveLength(0);
    // documented (data-contracts.md SearchSummary.capacity): no fitting CapacityReason exists for a cooldown/H1-refused
    // refresh, so the stale list carries staleReason null and no capacity notice
    const b = (await r.json()) as CreateSearchResponse;
    expect(b.results).toMatchObject({ servedFrom: "this_search", staleReason: null, freshness: { state: "stale" } });
    expect(b.search.capacity).toBeNull();
  });

  it("stale + refresh admitted but the per-client limit (H1) is spent: the stale list is served (200) with staleReason null and no notice", async () => {
    const h = harness({ dailyClientLimit: 1 });
    await seedSearch({ query: "protein bars", asOf: T0 - 10 * DAY });
    h.stats.set("US|protein bars", { curated: false, requestsSinceScrape: 5 });
    expect((await h.post({ query: "other thing" })).status).toBe(202);
    const r = await h.post({ query: "protein bars" });
    expect(r.status).toBe(200);
    const b = (await r.json()) as CreateSearchResponse;
    expect(b.results?.staleReason).toBeNull();
    expect(b.search.capacity).toBeNull();
    expect(await jobs()).toHaveLength(1);
  });

  it("H1 counts creation ATTEMPTS that pass the gates: a 2-way identical POST race consumes 2 units for 1 job (queue-lifecycle.md section 9)", async () => {
    // Deterministic race: the first H3 batch is held until the second request's H3 batch has committed.
    const sqlOf = new WeakMap<object, string>();
    const wrap = (st: D1PreparedStatement, sql: string): D1PreparedStatement => {
      const o = { bind: (...a: unknown[]) => wrap(st.bind(...a), sql), first: (c?: string) => (c === undefined ? st.first() : st.first(c)), run: () => st.run(), all: () => st.all(), raw: (x?: unknown) => st.raw(x as never), inner: st };
      sqlOf.set(o, sql);
      return o as unknown as D1PreparedStatement;
    };
    let h3 = 0;
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    const racing = {
      prepare: (q: string) => wrap(rawDb.prepare(q), q),
      batch: async (sts: D1PreparedStatement[]) => {
        const inner = sts.map((x) => (x as unknown as { inner: D1PreparedStatement }).inner);
        if (!sts.some((x) => /INSERT INTO searches/.test(sqlOf.get(x) ?? ""))) return rawDb.batch(inner);
        h3 += 1;
        if (h3 === 1) {
          await held;
          return rawDb.batch(inner);
        }
        const r = await rawDb.batch(inner);
        release();
        return r;
      },
      exec: (q: string) => rawDb.exec(q),
      dump: () => rawDb.dump(),
    } as unknown as Db;
    const h = harness({}, racing);
    const [a, b] = await Promise.all([h.post({ query: "casein" }), h.post({ query: "casein" })]);
    expect([a.status, b.status]).toEqual([202, 202]);
    expect(((await a.json()) as CreateSearchResponse).search.searchId).toBe(((await b.json()) as CreateSearchResponse).search.searchId);
    expect(h3).toBe(2);
    expect(await jobs()).toHaveLength(1);
    expect(h.producer.sent).toHaveLength(1);
    expect(await rows("SELECT count FROM rate_limit_counters WHERE counter_key LIKE 'ip:%'")).toEqual([{ count: 2 }]);
  });
});

describe("POST /api/searches limits", () => {
  it("uncached + capacity refused: 429 search_capacity_reached with capacity notice and suggestions; cached queries still served", async () => {
    const h = harness();
    await seedSearch({ query: "protein bars" });
    await rows("UPDATE budget_periods SET ceiling = 10 WHERE provider = 'fake'");
    const r = await h.post({ query: "new thing" });
    expect(r.status).toBe(429);
    expect(Number(r.headers.get("Retry-After"))).toBeGreaterThan(0);
    const e = ((await r.json()) as ErrBody).error;
    expect(e.code).toBe("search_capacity_reached");
    expect(e.retryable).toBe(true);
    expect(e.capacity?.reason).toBe("allowance_exhausted");
    expect(e.capacity?.resetsAt).toBe("2033-05-01T00:00:00.000Z");
    expect(e.retry?.nextRetryAt).toBe("2033-05-01T00:00:00.000Z");
    expect(e.capacity?.suggestions).toEqual([]);
    expect(JSON.stringify(e)).not.toContain("protein bars"); // M34: other visitors' query texts are never public
    expect(await jobs()).toHaveLength(0);
    expect(await rows("SELECT counter_key FROM rate_limit_counters")).toEqual([]); // refused before H1
    const cached = await h.post({ query: "protein bars" });
    expect(cached.status).toBe(200);
    expect(((await cached.json()) as CreateSearchResponse).results?.unrankable.length).toBe(3); // M29 E2 read gate (was ranked)
  });

  it.each([
    ["config gate closed", { scrapingConfigEnabled: false }, async (): Promise<void> => undefined, "scraping_disabled"],
    ["runtime flag off", {}, async () => setFlags(false, false), "scraping_disabled"],
    ["external trip", {}, async () => setFlags(true, true), "scraping_disabled"],
    ["no open period (fail closed)", {}, async (): Promise<void> => void (await rows("DELETE FROM budget_periods WHERE provider = 'fake'")), "period_boundary"],
  ] as const)("uncached + %s => 429 %s, no job, no send", async (_n, over, setup, reason) => {
    const h = harness(over);
    await setup();
    const r = await h.post({ query: "fresh idea" });
    expect(r.status).toBe(429);
    expect(((await r.json()) as ErrBody).error.capacity?.reason).toBe(reason);
    expect(await jobs()).toHaveLength(0);
    expect(h.producer.sent).toHaveLength(0);
  });

  it("public_new accepts only pages = 1; a curated query may ask for more", async () => {
    const h = harness();
    const r = await h.post({ query: "creatine", pages: 2 });
    expect(r.status).toBe(400);
    expect(((await r.json()) as ErrBody).error.details).toEqual([{ field: "pages", problem: "first_query_single_page" }]);
    h.stats.set("US|creatine", { curated: true, requestsSinceScrape: 0 });
    expect((await h.post({ query: "creatine", pages: 2 })).status).toBe(202);
  });

  it("failure cooldown on an uncached key: 429 rate_limited with Retry-After and retry.nextRetryAt = window_end", async () => {
    const h = harness();
    await rows("INSERT INTO rate_limit_counters (counter_key, count, window_end) VALUES ('fail:US|whey|1', 1, ?1)", T0 + 90_500);
    const r = await h.post({ query: "whey" });
    expect(r.status).toBe(429);
    expect(r.headers.get("Retry-After")).toBe("91");
    const e = ((await r.json()) as ErrBody).error;
    expect(e).toMatchObject({ code: "rate_limited", retryable: true });
    expect(e.retry?.nextRetryAt).toBe(new Date(T0 + 90_500).toISOString());
    expect(await jobs()).toHaveLength(0);
  });

  it("per-client limit: 10 creations per UTC day, 11th => 429 rate_limited with Retry-After to midnight; cache hits and attaches not counted; IPv6 /64 shares one bucket", async () => {
    const h = harness();
    const ip = (i: number) => `2001:db8:abcd:12::${i.toString(16)}`;
    for (let i = 0; i < 10; i++) expect((await h.post({ query: `query number ${i}` }, ip(i + 1))).status).toBe(202);
    // an attach (identical active query) is not a creation
    expect((await h.post({ query: "query number 0" }, ip(99))).status).toBe(202);
    const r = await h.post({ query: "query eleven" }, "2001:db8:abcd:0012:ffff::1");
    expect(r.status).toBe(429);
    const midnight = Date.parse("2033-04-11T00:00:00.000Z");
    expect(r.headers.get("Retry-After")).toBe(String(Math.ceil((midnight - T0) / 1000)));
    expect(((await r.json()) as ErrBody).error.code).toBe("rate_limited");
    // another /64 and an IPv4 client are separate buckets
    expect((await h.post({ query: "query eleven" }, "2001:db8:abcd:13::1")).status).toBe(202);
    expect((await h.post({ query: "query twelve" }, "198.51.100.4")).status).toBe(202);
    const keys = (await rows<{ counter_key: string; count: number }>("SELECT counter_key, count FROM rate_limit_counters ORDER BY count DESC"));
    expect(keys[0]!.count).toBe(10);
    for (const k of keys) {
      expect(k.counter_key).toMatch(/^ip:[0-9a-f]{32}:20330410$/);
      expect(k.counter_key).not.toMatch(/2001|db8|198\.51/);
    }
    expect(await jobs()).toHaveLength(12);
  });

  it("without IP_HASH_SALT: per-address UNSALTED buckets (clients do not share a limit) + alert ip_hash_salt_missing; no address => ip:unknown", async () => {
    const alerts: string[] = [];
    const h = harness({ ipHashSalt: null, dailyClientLimit: 2, alerts: { alert: (a) => void alerts.push(JSON.stringify(a)) } });
    expect((await h.post({ query: "aaa one" }, "198.51.100.1")).status).toBe(202);
    expect((await h.post({ query: "aaa two" }, "198.51.100.1")).status).toBe(202);
    expect((await h.post({ query: "aaa three" }, "198.51.100.1")).status).toBe(429);
    expect((await h.post({ query: "aaa four" }, "198.51.100.2")).status).toBe(202);
    const keys = (await rows<{ counter_key: string; count: number }>("SELECT counter_key, count FROM rate_limit_counters ORDER BY count DESC")).map((r) => r.counter_key);
    expect(keys).toHaveLength(2);
    for (const k of keys) expect(k).toMatch(/^ip:u[0-9a-f]{32}:20330410$/);
    expect(alerts.length).toBeGreaterThan(0);
    for (const a of alerts) expect(JSON.parse(a)).toEqual({ code: "ip_hash_salt_missing", fields: { path: "post_searches" } });
    // no client address at all: one shared fail-safe bucket
    const h2 = harness({ ipHashSalt: null, dailyClientLimit: 1 });
    const noIp = (q: string) => h2.call("/api/searches", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: q }) });
    expect((await noIp("bbb one")).status).toBe(202);
    expect((await noIp("bbb two")).status).toBe(429);
    expect(await rows("SELECT count FROM rate_limit_counters WHERE counter_key = 'ip:unknown:20330410'")).toEqual([{ count: 1 }]);
  });
});
