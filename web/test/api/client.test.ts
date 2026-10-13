import { describe, expect, it, vi } from "vitest";
import { createApiClient, ETAG_CACHE_LIMIT } from "../../src/api/client";

function summary(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    searchId: SID, query: "whey", marketplace: "US", pagesRequested: 1, status: "fetching",
    progress: { listing: "running", nutrition: "pending", productsTotal: 0, nutritionResolved: 0 },
    failure: null, retry: null, pageCoverage: null, notices: [], pages: [], asOf: null, freshness: null, capacity: null,
    requestedAt: "2026-01-01T00:00:00.000Z", completedAt: null, version: 1, ...over,
  };
}
function searchBody(over: Record<string, unknown> = {}, sum: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    search: summary(sum), results: null, nextCursor: null,
    poll: { intervalMs: 3000, nextPollAfter: "2026-01-01T00:00:03.000Z", giveUpAfter: "2026-01-01T00:05:00.000Z" }, ...over,
  };
}
const SID = "srch_AAAAAAAAAAAAAAAAAAAA";
const sid = (i: number): string => `srch_${String(i).padStart(20, "B")}`;
const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const errBody = (code: string, extra: Record<string, unknown> = {}): unknown => ({
  error: { code, message: "m", retryable: true, requestId: "r", retry: null, ...extra },
});

function setup(responses: (Response | Error | ((init: RequestInit) => Promise<Response>))[], now = () => Date.parse("2026-01-01T00:00:00Z")) {
  const calls: { url: string; init: RequestInit }[] = [];
  const queue = [...responses];
  const fetchFn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    const next = queue.shift();
    if (next === undefined) throw new Error("no response queued");
    if (next instanceof Error) throw next;
    if (typeof next === "function") return next(init ?? {});
    return next;
  });
  const client = createApiClient({ baseUrl: "https://api.test", fetch: fetchFn as unknown as typeof fetch, now });
  return { client, calls, fetchFn };
}

describe("createSearch", () => {
  it("POSTs JSON without credentials and maps 202 and 200", async () => {
    const { client, calls } = setup([json(searchBody(), 202, { "Retry-After": "3" }), json(searchBody({ poll: null }, { status: "complete" }), 200)]);
    const a = await client.createSearch({ query: "whey" });
    expect(a).toMatchObject({ kind: "ok", status: 202, retryAfterMs: 3000 });
    const b = await client.createSearch({ query: "whey" });
    expect(b).toMatchObject({ kind: "ok", status: 200 });
    const c = calls[0]!;
    expect(c.url).toBe("https://api.test/api/searches");
    expect(c.init.method).toBe("POST");
    expect(c.init.credentials).toBe("omit");
    expect(JSON.parse(c.init.body as string)).toEqual({ query: "whey" });
    expect(Object.keys(c.init.headers as Record<string, string>).sort()).toEqual(["Accept", "Content-Type"]);
  });

  it("maps api errors with Retry-After seconds, clamped to 1 hour", async () => {
    const cap = { reason: "allowance_exhausted", resetsAt: "2026-02-01T00:00:00.000Z", suggestions: [] };
    const { client } = setup([
      json(errBody("search_capacity_reached", { capacity: cap }), 429, { "Retry-After": "99999" }),
      json(errBody("rate_limited"), 429, { "Retry-After": "7" }),
    ]);
    const a = await client.createSearch({ query: "whey" });
    expect(a).toMatchObject({ kind: "api_error", status: 429, retryAfterMs: 3_600_000 });
    if (a.kind === "api_error") expect(a.error.capacity).toEqual(cap);
    const b = await client.createSearch({ query: "whey" });
    expect(b).toMatchObject({ kind: "api_error", error: { code: "rate_limited" }, retryAfterMs: 7000 });
  });

  it("parses HTTP-date Retry-After relative to now and ignores garbage", async () => {
    const { client } = setup([
      json(errBody("service_unavailable"), 503, { "Retry-After": "Thu, 01 Jan 2026 00:00:10 GMT" }),
      json(errBody("service_unavailable"), 503, { "Retry-After": "soon" }),
      json(errBody("service_unavailable"), 503, { "Retry-After": "Wed, 31 Dec 2025 00:00:00 GMT" }),
    ]);
    expect(await client.createSearch({ query: "ab" })).toMatchObject({ retryAfterMs: 10_000 });
    expect(await client.createSearch({ query: "ab" })).toMatchObject({ retryAfterMs: null });
    expect(await client.createSearch({ query: "ab" })).toMatchObject({ retryAfterMs: 0 });
  });

  it("never throws: fetch rejection is offline, bad JSON / bad shape is bad_response", async () => {
    const { client } = setup([
      new TypeError("fail"),
      new Response("<html>", { status: 200 }),
      json({ search: { searchId: "x" } }),
      json({ nope: true }, 500),
      new Response(null, { status: 304 }),
    ]);
    expect(await client.createSearch({ query: "ab" })).toEqual({ kind: "network_error", reason: "offline" });
    expect(await client.createSearch({ query: "ab" })).toEqual({ kind: "network_error", reason: "bad_response" });
    expect(await client.createSearch({ query: "ab" })).toEqual({ kind: "network_error", reason: "bad_response" });
    expect(await client.createSearch({ query: "ab" })).toEqual({ kind: "network_error", reason: "bad_response" });
    expect(await client.createSearch({ query: "ab" })).toEqual({ kind: "network_error", reason: "bad_response" });
  });

  it("ignores unknown extra fields", async () => {
    const { client } = setup([json({ ...searchBody(), extra: 1 }, 202)]);
    expect((await client.createSearch({ query: "ab" })).kind).toBe("ok");
  });

  it("times out after 15 s and reports aborted for a caller abort", async () => {
    vi.useFakeTimers();
    try {
      const hang = (init: RequestInit): Promise<Response> =>
        new Promise((_res, rej) => init.signal!.addEventListener("abort", () => rej(new DOMException("a", "AbortError"))));
      const { client } = setup([hang, hang]);
      const p = client.createSearch({ query: "ab" });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await p).toEqual({ kind: "network_error", reason: "timeout" });
      const ctl = new AbortController();
      const q = client.createSearch({ query: "ab" }, ctl.signal);
      ctl.abort();
      expect(await q).toEqual({ kind: "network_error", reason: "aborted" });
      const pre = await client.createSearch({ query: "ab" }, ctl.signal);
      expect(pre).toEqual({ kind: "network_error", reason: "aborted" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("getSearch ETag cache", () => {
  it("sends If-None-Match only after a cached 200, and serves the cached body on 304", async () => {
    const body = searchBody({}, { version: 4 });
    const { client, calls } = setup([
      json(body, 200, { ETag: '"s1-v4"' }),
      new Response(null, { status: 304, headers: { ETag: '"s1-v4"', "Retry-After": "5" } }),
    ]);
    const a = await client.getSearch(SID);
    expect(a).toMatchObject({ kind: "ok", etag: '"s1-v4"' });
    expect((calls[0]!.init.headers as Record<string, string>)["If-None-Match"]).toBeUndefined();
    const b = await client.getSearch(SID);
    expect((calls[1]!.init.headers as Record<string, string>)["If-None-Match"]).toBe('"s1-v4"');
    expect(b).toMatchObject({ kind: "not_modified", etag: '"s1-v4"', retryAfterMs: 5000 });
    if (b.kind === "not_modified" && a.kind === "ok") expect(b.body).toEqual(a.body);
  });

  it("treats a 304 without a cache entry as bad_response (never invents a body)", async () => {
    const { client, calls } = setup([new Response(null, { status: 304, headers: { ETag: '"x"' } })]);
    expect(await client.getSearch(SID)).toEqual({ kind: "network_error", reason: "bad_response" });
    expect((calls[0]!.init.headers as Record<string, string>)["If-None-Match"]).toBeUndefined();
  });

  it("treats a 304 with a different ETag as bad_response and drops the entry", async () => {
    const { client, calls } = setup([
      json(searchBody(), 200, { ETag: '"a"' }),
      new Response(null, { status: 304, headers: { ETag: '"b"' } }),
      json(searchBody(), 200),
    ]);
    await client.getSearch(SID);
    expect(await client.getSearch(SID)).toEqual({ kind: "network_error", reason: "bad_response" });
    await client.getSearch(SID);
    expect((calls[2]!.init.headers as Record<string, string>)["If-None-Match"]).toBeUndefined();
  });

  it("keys the cache per exact URL (query string included)", async () => {
    const { client, calls } = setup([
      json(searchBody(), 200, { ETag: '"a"' }),
      json(searchBody(), 200, { ETag: '"b"' }),
      json(searchBody(), 200, { ETag: '"a2"' }),
    ]);
    await client.getSearch(SID, { limit: 25 });
    await client.getSearch(SID, { limit: 50 });
    expect(calls[1]!.url).toBe(`https://api.test/api/searches/${SID}?limit=50`);
    expect((calls[1]!.init.headers as Record<string, string>)["If-None-Match"]).toBeUndefined();
    await client.getSearch(SID, { limit: 25 });
    expect((calls[2]!.init.headers as Record<string, string>)["If-None-Match"]).toBe('"a"');
  });

  it("does not cache error responses or 202 bodies, and drops an entry after an error", async () => {
    const { client, calls } = setup([
      json(errBody("not_found"), 404, { ETag: '"e"' }),
      json(searchBody(), 202, { ETag: '"p"' }),
      json(searchBody(), 200, { ETag: '"ok"' }),
      json(errBody("service_unavailable"), 503),
      json(searchBody(), 200),
    ]);
    await client.getSearch(SID);
    await client.getSearch(SID);
    expect((calls[1]!.init.headers as Record<string, string>)["If-None-Match"]).toBeUndefined();
    await client.getSearch(SID);
    expect((calls[2]!.init.headers as Record<string, string>)["If-None-Match"]).toBeUndefined();
    await client.getSearch(SID); // sends If-None-Match "ok", gets 503
    expect((calls[3]!.init.headers as Record<string, string>)["If-None-Match"]).toBe('"ok"');
    await client.getSearch(SID);
    expect((calls[4]!.init.headers as Record<string, string>)["If-None-Match"]).toBeUndefined();
  });

  it("bounds the cache to 50 entries (oldest evicted)", async () => {
    const n = ETAG_CACHE_LIMIT + 1;
    const queued: Response[] = [];
    for (let i = 0; i < n; i++) queued.push(json(searchBody(), 200, { ETag: `"e${i}"` }));
    queued.push(json(searchBody(), 200), json(searchBody(), 200));
    const { client, calls } = setup(queued);
    for (let i = 0; i < n; i++) await client.getSearch(sid(i));
    await client.getSearch(sid(0)); // evicted -> no header
    expect((calls[n]!.init.headers as Record<string, string>)["If-None-Match"]).toBeUndefined();
    await client.getSearch(sid(50)); // retained
    expect((calls[n + 1]!.init.headers as Record<string, string>)["If-None-Match"]).toBe('"e50"');
  });
});

describe("other endpoints", () => {
  it("getProduct and recentQueries validate shape", async () => {
    const product = { product: {}, price: {}, nutrition: null, nutritionFacts: null, priceHistory: [] };
    const { client, calls } = setup([json(product), json({ queries: [{ query: "whey" }] }), json({ queries: "x" })]);
    expect((await client.getProduct("asin:US:B000000001")).kind).toBe("ok");
    expect(calls[0]!.url).toBe("https://api.test/api/products/asin%3AUS%3AB000000001");
    expect((await client.recentQueries()).kind).toBe("ok");
    expect(await client.recentQueries()).toEqual({ kind: "network_error", reason: "bad_response" });
  });
});

// ---- QA fixes: F2 deep guard, F7 Retry-After, F8 id validation ----
const ver = (o: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ nutrition: true, quantities: true, price: true, ranking: true, allVerified: true, ...o });
function item(status: "ranked" | "ranked_unverified" | "unrankable", o: Record<string, unknown> = {}): Record<string, unknown> {
  const base = { productId: "asin:US:B000000001", product: { productId: "asin:US:B000000001", title: "T" }, price: {}, nutrition: null, warnings: [], verification: ver(), rankStatus: status };
  if (status === "unrankable") return { ...base, reasons: [{ code: "price_missing", message: "m" }], ...o };
  const ranked = { ...base, rank: 1, metrics: {}, computation: {} };
  return status === "ranked" ? { ...ranked, ...o } : { ...ranked, unverifiedReasons: ["quantity_inferred"], ...o };
}
function results(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    searchId: SID, sourceSearchId: SID, servedFrom: "this_search", staleReason: null, rankingVersion: "v1",
    computedAt: "2026-01-01T00:00:00.000Z", asOf: "2026-01-01T00:00:00.000Z", freshness: { state: "fresh" },
    counts: { ranked: 1, rankedUnverified: 1, unrankable: 1, total: 3 },
    ranked: [item("ranked")], rankedUnverified: [item("ranked_unverified")], unrankable: [item("unrankable")], ...over,
  };
}
const kindOf = async (res: unknown, status = 200): Promise<string> => {
  const { client } = setup([json(res, status)]);
  const o = await client.createSearch({ query: "whey" });
  return o.kind === "network_error" ? o.reason : o.kind;
};

describe("deep response guard (F2)", () => {
  it("accepts a well-formed results block", async () => {
    expect(await kindOf(searchBody({ results: results() }, { status: "complete" }))).toBe("ok");
  });
  const bad: [string, Record<string, unknown>][] = [
    ["item without verification", results({ ranked: [{ ...item("ranked"), verification: undefined }] })],
    ["verification with a non-boolean field", results({ ranked: [item("ranked", { verification: ver({ allVerified: "true" }) })] })],
    ["verification missing a field", results({ ranked: [item("ranked", { verification: { nutrition: true, quantities: true, price: true, ranking: true } })] })],
    ["rankStatus not matching section", results({ ranked: [item("unrankable")] })],
    ["unknown rankStatus", results({ ranked: [item("ranked", { rankStatus: "great" })] })],
    ["ranked item without a finite rank", results({ ranked: [item("ranked", { rank: null })] })],
    ["missing product", results({ ranked: [item("ranked", { product: null })] })],
    ["missing price", results({ ranked: [item("ranked", { price: undefined })] })],
    ["unrankable without reasons array", results({ unrankable: [item("unrankable", { reasons: "x" })] })],
    ["ranked_unverified without unverifiedReasons", results({ rankedUnverified: [item("ranked_unverified", { unverifiedReasons: undefined })] })],
    ["section not an array", results({ unrankable: null })],
    ["counts not numbers", results({ counts: { ranked: "1", rankedUnverified: 0, unrankable: 0, total: 1 } })],
  ];
  for (const [name, r] of bad) {
    it(`rejects: ${name}`, async () => {
      expect(await kindOf(searchBody({ results: r }, { status: "complete" }))).toBe("bad_response");
    });
  }
  it("rejects malformed progress, pages and ids", async () => {
    expect(await kindOf(searchBody({}, { progress: { listing: "running" } }))).toBe("bad_response");
    expect(await kindOf(searchBody({}, { pages: [{ page: "1" }] }))).toBe("bad_response");
    expect(await kindOf(searchBody({}, { searchId: "nope" }))).toBe("bad_response");
  });
});

describe("Retry-After parsing (F7)", () => {
  const ra = async (v: string): Promise<number | null> => {
    const { client } = setup([json(errBody("rate_limited"), 429, { "Retry-After": v })]);
    const o = await client.createSearch({ query: "whey" });
    return o.kind === "api_error" ? o.retryAfterMs : -1;
  };
  it("rejects non-integer, negative and garbage values", async () => {
    expect(await ra("1.5")).toBeNull();
    expect(await ra("-5")).toBeNull();
    expect(await ra("1e3")).toBeNull();
    expect(await ra("soon")).toBeNull();
    expect(await ra("2026-01-01")).toBeNull();
  });
  it("huge digit strings are not parsed as seconds", async () => {
    expect(await ra("99999999999999999999")).toBeNull();
  });
  it("accepts up to 10 digits (clamped) and IMF-fixdate", async () => {
    expect(await ra("9999999999")).toBe(3_600_000);
    expect(await ra("30")).toBe(30_000);
    expect(await ra("Thu, 01 Jan 2026 00:00:10 GMT")).toBe(10_000);
  });
});

describe("id validation (F8)", () => {
  it("invalid search/product ids give bad_response and make no request", async () => {
    const { client, fetchFn } = setup([]);
    for (const id of ["s1", "../admin", "srch_short", "srch_AAAAAAAAAAAAAAAAAAAA/x", ""]) {
      expect(await client.getSearch(id)).toEqual({ kind: "network_error", reason: "bad_response" });
    }
    for (const id of ["p/1", "asin:US:short", "../x"]) {
      expect(await client.getProduct(id)).toEqual({ kind: "network_error", reason: "bad_response" });
    }
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
