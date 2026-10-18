import { beforeEach, describe, expect, it } from "vitest";
import type { GetSearchResponse } from "@valuescope/contracts";
import { buildEtag, ifNoneMatchMatches, labelGateEtagToken } from "../../../src/http/etag";
import { DAY, harness, openPeriod, resetDb, rows, seedJob, seedSearch, setFlags, T0 } from "./http-fixtures";

beforeEach(async () => {
  await resetDb();
  await openPeriod();
});

// M29: every served blob carries the label-gate G token; no label_usable product in these searches => digest of [].
const G0 = labelGateEtagToken([]);

const get = async (h: ReturnType<typeof harness>, id: string, qs = "", inm?: string) =>
  h.call(`/api/searches/${id}${qs}`, inm === undefined ? {} : { headers: { "If-None-Match": inm } });

describe("ETag helpers", () => {
  it("format and C forced to 0 unless F is stale/expired", () => {
    expect(buildEtag({ searchId: "srch_x", version: 4, limit: 25, section: undefined, f: "fresh", c: "allowance_exhausted" })).toBe('"srch_x-v4-25-all-fresh-0"');
    expect(buildEtag({ searchId: "srch_x", version: 4, limit: 10, section: "ranked", f: "stale", c: "scraping_disabled" })).toBe('"srch_x-v4-10-ranked-stale-scraping_disabled"');
    expect(buildEtag({ searchId: "srch_x", version: 1, limit: 25, section: undefined, f: "none", c: "x" })).toBe('"srch_x-v1-25-all-none-0"');
    expect(buildEtag({ searchId: "srch_x", version: 4, limit: 2, section: "ranked", f: "fresh", c: "0", cursorOffset: 2 })).toBe('"srch_x-v4-2-ranked@o2-fresh-0"');
    expect(buildEtag({ searchId: "srch_x", version: 4, limit: 2, section: "ranked", f: "fresh", c: "0", cursorOffset: 0 })).toBe('"srch_x-v4-2-ranked@o0-fresh-0"');
    expect(buildEtag({ searchId: "srch_x", version: 4, limit: 25, section: undefined, f: "stale", c: "0", lowDemand: true })).toBe('"srch_x-v4-25-all-stale-0~ld"');
    expect(buildEtag({ searchId: "srch_x", version: 4, limit: 25, section: undefined, f: "fresh", c: "0", lowDemand: true })).toBe('"srch_x-v4-25-all-fresh-0"');
  });
  it("If-None-Match: weak comparison, lists, *, malformed => no match", () => {
    const e = '"a-v1"';
    expect(ifNoneMatchMatches('"a-v1"', e)).toBe(true);
    expect(ifNoneMatchMatches('W/"a-v1"', e)).toBe(true);
    expect(ifNoneMatchMatches('"zz", W/"a-v1" , "q"', e)).toBe(true);
    expect(ifNoneMatchMatches("*", e)).toBe(true);
    expect(ifNoneMatchMatches('"a-v2", "b"', e)).toBe(false);
    expect(ifNoneMatchMatches('a-v1', e)).toBe(false);
    expect(ifNoneMatchMatches('"a-v1', e)).toBe(false);
    expect(ifNoneMatchMatches(null, e)).toBe(false);
  });
});

describe("GET /api/searches/{id}", () => {
  it("terminal fresh: 200, ETag, public max-age=60, no Retry-After, results via the materialised blob", async () => {
    const h = harness();
    const id = await seedSearch();
    const r = await get(h, id);
    expect(r.status).toBe(200);
    expect(r.headers.get("ETag")).toBe(`"${id}-v3-25-all-fresh-0-${G0}"`);
    expect(r.headers.get("Cache-Control")).toBe("public, max-age=60");
    expect(r.headers.get("Retry-After")).toBeNull();
    const b = (await r.json()) as GetSearchResponse;
    expect(b.poll).toBeNull();
    expect(b.nextCursor).toBeNull();
    // M29 E2 gate: the stored blob ranked 3 items; read time makes every item unrankable (no label evidence => nutrition_not_found)
    expect(b.results).toMatchObject({ searchId: id, sourceSearchId: id, servedFrom: "this_search", counts: { ranked: 0, unrankable: 3, total: 3 } });
    expect(b.results?.unrankable.map((x) => x.reasons.map((r) => r.code))).toEqual([["nutrition_not_found"], ["nutrition_not_found"], ["nutrition_not_found"]]);
    expect(Object.keys(b).sort()).toEqual(["nextCursor", "poll", "results", "search"]);
  });

  it("304: only when the computed ETag matches; carries ETag + Cache-Control; fresh path reads ONE row + the M29 label gate row", async () => {
    const h = harness();
    const id = await seedSearch();
    const etag = (await get(h, id)).headers.get("ETag")!;
    for (const inm of [etag, `W/${etag}`, `"nope", ${etag}`, "*"]) {
      const r = await get(h, id, "", inm);
      expect(r.status).toBe(304);
      expect(h.lastCount).toBe(2); // M29: + the label_evidence read (G token) because a blob is served
      expect(r.headers.get("ETag")).toBe(etag);
      expect(r.headers.get("Cache-Control")).toBe("public, max-age=60");
      expect(r.headers.get("X-Request-Id")).toMatch(/^req-/);
      expect(r.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(r.headers.get("Content-Type")).toBeNull();
      expect(await r.text()).toBe("");
    }
    expect((await get(h, id, "", '"other"')).status).toBe(200);
    // the ETag carries limit and section
    expect((await get(h, id, "?limit=10", etag)).status).toBe(200);
  });

  it("304 statement count: a multi-page search with products also runs the empty-page probe (2 statements + the M29 label gate read)", async () => {
    const h = harness();
    const id = await seedSearch({ pages: 2, query: "whey multi" });
    const etag = (await get(h, id)).headers.get("ETag")!;
    const r = await get(h, id, "", etag);
    expect(r.status).toBe(304);
    expect(h.lastCount).toBe(3);
  });

  it("ETag matrix: same stored version, F fresh -> stale -> expired changes the ETag and never yields a stale 304", async () => {
    const h = harness();
    const id = await seedSearch({ asOf: T0 - DAY });
    const fresh = (await get(h, id)).headers.get("ETag")!;
    h.clock.t = T0 + 7 * DAY; // asOf + 8 d
    const r1 = await get(h, id, "", fresh);
    expect(r1.status).toBe(200);
    const stale = r1.headers.get("ETag")!;
    expect(stale).toBe(`"${id}-v3-25-all-stale-0~ld-${G0}"`); // low demand: no budget notice, but staleReason low_demand => ~ld
    expect(r1.headers.get("Cache-Control")).toBe("no-store");
    expect(((await r1.json()) as GetSearchResponse).results?.staleReason).toBe("low_demand");
    h.clock.t = T0 + 95 * DAY;
    const r2 = await get(h, id, "", stale);
    expect(r2.status).toBe(200);
    expect(r2.headers.get("ETag")).toMatch(/-expired-/);
  });

  it("ETag: staleReason null -> low_demand (same version, same F, no capacity reason) changes the ETag and never 304s", async () => {
    const h = harness();
    const id = await seedSearch({ asOf: T0 - 10 * DAY });
    h.stats.set("US|protein bars", { curated: false, requestsSinceScrape: 50 }); // refresh admitted => staleReason null
    const a = await get(h, id);
    const ea = a.headers.get("ETag")!;
    expect(ea).toBe(`"${id}-v3-25-all-stale-0-${G0}"`);
    expect(((await a.json()) as GetSearchResponse).results?.staleReason).toBeNull();
    h.stats.set("US|protein bars", { curated: false, requestsSinceScrape: 0 }); // demand-only decline => low_demand
    const b = await get(h, id, "", ea);
    expect(b.status).toBe(200);
    expect(b.headers.get("ETag")).toBe(`"${id}-v3-25-all-stale-0~ld-${G0}"`);
    expect(((await b.json()) as GetSearchResponse).results?.staleReason).toBe("low_demand");
    expect((await get(h, id, "", b.headers.get("ETag")!)).status).toBe(304);
  });

  it("ETag matrix: a capacity reason change changes C; budget period rollover fails closed", async () => {
    const h = harness();
    const id = await seedSearch({ asOf: T0 - 10 * DAY });
    h.stats.set("US|protein bars", { curated: false, requestsSinceScrape: 50 });
    const a = await get(h, id);
    expect(a.headers.get("ETag")).toBe(`"${id}-v3-25-all-stale-0-${G0}"`); // refresh would be admitted: no notice
    await setFlags(false, false);
    const b = await get(h, id, "", a.headers.get("ETag")!);
    expect(b.status).toBe(200);
    expect(b.headers.get("ETag")).toBe(`"${id}-v3-25-all-stale-scraping_disabled-${G0}"`);
    const bb = (await b.json()) as GetSearchResponse;
    expect(bb.search.capacity?.reason).toBe("scraping_disabled");
    expect(bb.results?.staleReason).toBe("scraping_disabled");
    expect(b.headers.get("Cache-Control")).toBe("no-store");
    expect((await get(h, id, "", b.headers.get("ETag")!)).status).toBe(304);
    // rollover into a month whose period row is not open: unknown state => fail closed (period_boundary), new ETag
    await setFlags(true, false);
    h.clock.t = Date.parse("2033-05-03T00:00:00.000Z");
    const c = await get(h, id);
    expect(c.headers.get("ETag")).toBe(`"${id}-v3-25-all-stale-period_boundary-${G0}"`);
    expect(((await c.json()) as GetSearchResponse).search.capacity).toMatchObject({ reason: "period_boundary", resetsAt: null });
  });

  it("asOf null => F none, C 0; non-terminal: no-store, Retry-After = ceil(intervalMs/1000), poll hint", async () => {
    const h = harness();
    const id = await seedSearch({ status: "queued", asOf: null });
    await seedJob(id);
    await setFlags(false, false);
    h.clock.t = T0 + 60_000; // requested at T0 - 60 s => 120 s old => 5 s interval
    const r = await get(h, id);
    expect(r.headers.get("ETag")).toBe(`"${id}-v3-25-all-none-0"`);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(r.headers.get("Retry-After")).toBe("5");
    const b = (await r.json()) as GetSearchResponse;
    expect(b.results).toBeNull();
    expect(b.poll).toEqual({ intervalMs: 5000, nextPollAfter: new Date(T0 + 65_000).toISOString(), giveUpAfter: new Date(T0 + 30 * 60_000).toISOString() });
    const nm = await get(h, id, "", r.headers.get("ETag")!);
    expect(nm.status).toBe(304);
    expect(nm.headers.get("Retry-After")).toBe("5");
    expect(nm.headers.get("Cache-Control")).toBe("no-store");
  });

  it("refreshing search serves the previous blob (servedFrom previous_search), no capacity notice, results_refreshing", async () => {
    const h = harness();
    await setFlags(false, false);
    const prev = await seedSearch({ asOf: T0 - 10 * DAY });
    const id = await seedSearch({ status: "queued", asOf: null, previous: prev, version: 1 });
    await seedJob(id);
    const r = await get(h, id);
    expect(r.headers.get("ETag")).toBe(`"${id}-v1-25-all-stale-0-${G0}"`);
    const b = (await r.json()) as GetSearchResponse;
    expect(b.results).toMatchObject({ servedFrom: "previous_search", sourceSearchId: prev, searchId: id });
    expect(b.search.capacity).toBeNull();
    expect(b.search.notices.map((n) => n.code)).toEqual(["results_refreshing"]);
  });

  it("provider_disabled (F1 hold) is shown honestly via the mapper; reads never touch ledger rows", async () => {
    const h = harness();
    const id = await seedSearch({ status: "failed", asOf: null, failureCode: "internal_error" });
    await seedJob(id, { status: "failed", last_error_code: "provider_disabled", last_error_at: T0 - 1000 });
    const before = await rows("SELECT * FROM budget_ledger WHERE provider = 'fake' ORDER BY entry_id");
    const per = await rows("SELECT * FROM budget_periods WHERE provider = 'fake'");
    const r = await get(h, id);
    expect(r.status).toBe(200);
    const b = (await r.json()) as GetSearchResponse;
    expect(b.search.failure).toMatchObject({ code: "search_capacity_reached", capacityReason: "scraping_disabled", retryable: true });
    expect(b.poll).toBeNull();
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(await rows("SELECT * FROM budget_ledger WHERE provider = 'fake' ORDER BY entry_id")).toEqual(before);
    expect(await rows("SELECT * FROM budget_periods WHERE provider = 'fake'")).toEqual(per);
  });

  it("validation: limit/section/cursor; pagination by section with an opaque cursor", async () => {
    const h = harness();
    const id = await seedSearch();
    for (const qs of ["?limit=0", "?limit=101", "?section=bogus", "?cursor=o1", "?section=ranked&cursor=zz", "?foo=1", "?limit=1&limit=2"]) {
      const r = await get(h, id, qs);
      expect(r.status, qs).toBe(400);
      expect(((await r.json()) as { error: { code: string } }).error.code).toBe("invalid_request");
    }
    // M29 E2 gate: the 3 stored items are all unrankable at read time, so pagination is exercised on the unrankable section.
    const p1 = (await (await get(h, id, "?section=unrankable&limit=2")).json()) as GetSearchResponse;
    expect(p1.results?.unrankable).toHaveLength(2);
    expect(p1.results?.counts.unrankable).toBe(3);
    expect(p1.results?.ranked).toHaveLength(0);
    expect(p1.nextCursor).toBe("o2");
    const p2r = await get(h, id, `?section=unrankable&limit=2&cursor=${p1.nextCursor}`);
    expect(p2r.headers.get("ETag")).toBe(`"${id}-v3-2-unrankable@o2-fresh-0-${G0}"`); // the cursor offset is part of the section token
    const p1Etag = (await get(h, id, "?section=unrankable&limit=2")).headers.get("ETag")!;
    expect(p1Etag).toBe(`"${id}-v3-2-unrankable-fresh-0-${G0}"`);
    // page 1's ETag never yields a 304 for page 2 (and vice versa); each page's own ETag does
    expect((await get(h, id, "?section=unrankable&limit=2&cursor=o2", p1Etag)).status).toBe(200);
    expect((await get(h, id, "?section=unrankable&limit=2", p2r.headers.get("ETag")!)).status).toBe(200);
    expect((await get(h, id, "?section=unrankable&limit=2&cursor=o2", p2r.headers.get("ETag")!)).status).toBe(304);
    const p2 = (await p2r.json()) as GetSearchResponse;
    expect(p2.results?.unrankable).toHaveLength(1);
    expect([...(p1.results?.unrankable ?? []), ...(p2.results?.unrankable ?? [])].map((x) => x.productId)).toHaveLength(3);
    expect(p2.nextCursor).toBeNull();
    const top = (await (await get(h, id, "?limit=1")).json()) as GetSearchResponse;
    expect(top.results?.unrankable).toHaveLength(1);
    expect(top.nextCursor).toBeNull();
  });

  it("404 for an unknown well-formed id", async () => {
    const h = harness();
    expect((await get(h, "srch_zzzzzzzzzzzzzzzzzzzz")).status).toBe(404);
  });
});
