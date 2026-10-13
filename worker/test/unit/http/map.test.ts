import { describe, expect, it } from "vitest";
import { SEARCH_STATUSES } from "@valuescope/contracts";
import type { CapacityReason, EpochMs, FreshnessState, IsoTimestamp, SearchSummary } from "@valuescope/contracts";
import { JOB_FAILURE_CODES } from "../../../src/internal/enums";
import type { SearchView } from "../../../src/db/search";
import type { CapacityView, PublicJobFacts, SummaryInput } from "../../../src/http/contracts";
import { capacityNotice, createPublicMapper, failureFor, toSearchSummary } from "../../../src/http/map";
import { DEFAULT_FRESHNESS_POLICY } from "../../../src/domain/freshness";

const ms = (s: string) => Date.parse(s) as EpochMs;
const NOW = ms("2026-10-12T12:00:00.000Z");
const CANARY = "CANARY_LEAK_9f3a";
const mapper = createPublicMapper();
const NO_CAP: CapacityView = { reason: null, resetsAt: null, etagClass: "0" };

function view(over: Record<string, unknown> = {}): SearchView {
  return {
    searchId: "srch_abc", status: "complete", failureCode: null, listingStage: "done", nutritionStage: "done",
    productsTotal: 12, nutritionResolved: 12, pageCoverage: "full", version: 7, asOf: ms("2026-10-10T00:00:00.000Z"),
    requestedAt: ms("2026-10-10T00:00:00.000Z"), completedAt: ms("2026-10-10T00:05:00.000Z"), rankingVersion: "rv1",
    previousSearchId: null, payloadJson: "{}", resultComputedAt: ms("2026-10-10T00:05:00.000Z"), previous: null, pages: null,
    queryNormalized: "whey protein", marketplace: "US", pagesRequested: 2, capacityReason: null,
    ...over,
  } as unknown as SearchView;
}
function job(over: Partial<PublicJobFacts> = {}): PublicJobFacts {
  return { status: "succeeded", attempts: 1, maxAttempts: 4, lastErrorCode: null, lastErrorAt: null, nextAttemptAt: null, deadlineAt: ms("2026-10-12T12:30:00.000Z"), ...over };
}
function input(over: Partial<SummaryInput> = {}): SummaryInput {
  return { view: view(), job: null, now: NOW, freshness: "fresh", capacity: NO_CAP, suggestions: [], servedFrom: "this_search", ...over };
}
const sug = [{ query: "greek yogurt", marketplace: "US" as const, lastRequestedAt: "2026-10-11T00:00:00.000Z" as IsoTimestamp, requestCount: 4 }];
const codes = (s: SearchSummary) => s.notices.map((n) => n.code);

describe("toSearchSummary: base mapping", () => {
  it("maps a complete search field by field with stable key order", () => {
    const s = toSearchSummary(input());
    expect(Object.keys(s)).toEqual([
      "searchId", "query", "marketplace", "pagesRequested", "status", "progress", "failure", "retry", "pageCoverage", "notices",
      "pages", "asOf", "freshness", "capacity", "requestedAt", "completedAt", "version",
    ]);
    expect(s.query).toBe("whey protein");
    expect(s.pagesRequested).toBe(2);
    expect(s.progress).toEqual({ listing: "done", nutrition: "done", productsTotal: 12, nutritionResolved: 12 });
    expect(s.asOf).toBe("2026-10-10T00:00:00.000Z");
    expect(s.freshness).toEqual({ state: "fresh", asOf: "2026-10-10T00:00:00.000Z", staleAt: "2026-10-17T00:00:00.000Z", expiresAt: "2027-01-08T00:00:00.000Z" });
    expect(s.requestedAt).toBe("2026-10-10T00:00:00.000Z");
    expect(s.completedAt).toBe("2026-10-10T00:05:00.000Z");
    expect(s.version).toBe(7);
    expect(s.failure).toBeNull();
    expect(s.retry).toBeNull();
    expect(s.capacity).toBeNull();
    expect(s.notices).toEqual([]);
    expect(s.pages).toEqual([]);
    expect(Object.keys(toSearchSummary(input())).join()).toBe(Object.keys(s).join());
  });

  it.each(SEARCH_STATUSES)("status %s maps without throwing and failure only when failed", (status) => {
    const s = toSearchSummary(input({ view: view({ status, failureCode: status === "failed" ? "upstream_failed" : null, asOf: null, completedAt: null }), freshness: null, servedFrom: null }));
    expect(s.status).toBe(status);
    expect(s.failure !== null).toBe(status === "failed");
    expect(s.asOf).toBeNull();
    expect(s.freshness).toBeNull();
    expect(s.completedAt).toBeNull();
  });

  it("pages come from the view with ISO times and per-page freshness", () => {
    const pages = [
      { page: 1, state: "fetched_with_results", recordCount: 40, evidenceKind: "provider_page_field", fetchedAt: ms("2026-10-11T00:00:00.000Z"), expiresAt: ms("2026-10-18T00:00:00.000Z"), snapshotId: CANARY },
      { page: 2, state: "never_fetched", recordCount: 0, evidenceKind: "none", fetchedAt: null, expiresAt: null },
    ];
    const s = toSearchSummary(input({ view: view({ pages }) }));
    expect(s.pages).toEqual([
      { page: 1, state: "fetched_with_results", recordCount: 40, evidence: "provider_page_field", fetchedAt: "2026-10-11T00:00:00.000Z", freshness: "fresh" },
      { page: 2, state: "never_fetched", recordCount: 0, evidence: "none", fetchedAt: null, freshness: null },
    ]);
    expect(JSON.stringify(s)).not.toContain(CANARY);
  });

  it("served-from-previous with no own asOf uses the previous list's asOf", () => {
    const previous = { searchId: "srch_prev", asOf: ms("2026-09-20T00:00:00.000Z"), pageCoverage: "full", productsTotal: 9, payloadJson: "{}" };
    const s = toSearchSummary(input({ view: view({ status: "queued", asOf: null, completedAt: null, previous }), freshness: "stale", servedFrom: "previous_search" }));
    expect(s.asOf).toBe("2026-09-20T00:00:00.000Z");
    expect(s.freshness?.state).toBe("stale");
    expect(s.freshness?.staleAt).toBe("2026-09-27T00:00:00.000Z");
  });
});

describe("toSearchSummary: notices", () => {
  it("pages_incomplete / pages_unattributed", () => {
    expect(codes(toSearchSummary(input({ view: view({ pageCoverage: "partial" }) })))).toEqual(["pages_incomplete"]);
    expect(codes(toSearchSummary(input({ view: view({ pageCoverage: "unattributed" }) })))).toEqual(["pages_unattributed"]);
    expect(codes(toSearchSummary(input({ view: view({ pageCoverage: "full" }) })))).toEqual([]);
  });
  it("nutrition_deadline_passed only for partial", () => {
    expect(codes(toSearchSummary(input({ view: view({ status: "partial" }) })))).toEqual(["nutrition_deadline_passed"]);
    expect(codes(toSearchSummary(input({ view: view({ status: "enriching" }) })))).toEqual([]);
  });
  it("results_refreshing only for queued|fetching AND previous_search", () => {
    for (const status of ["queued", "fetching"] as const) {
      expect(codes(toSearchSummary(input({ view: view({ status }), servedFrom: "previous_search" })))).toEqual(["results_refreshing"]);
      expect(codes(toSearchSummary(input({ view: view({ status }), servedFrom: "this_search" })))).toEqual([]);
      expect(codes(toSearchSummary(input({ view: view({ status }), servedFrom: null })))).toEqual([]);
    }
    for (const status of ["enriching", "complete", "partial", "failed"] as const) {
      expect(codes(toSearchSummary(input({ view: view({ status, failureCode: "internal_error" }), servedFrom: "previous_search" })))).not.toContain("results_refreshing");
    }
  });
  it("refused-refresh stale serve emits capacity but no results_refreshing", () => {
    const cap: CapacityView = { reason: "allowance_exhausted", resetsAt: "2026-11-01T00:00:00.000Z" as IsoTimestamp, etagClass: "allowance_exhausted" };
    const s = toSearchSummary(input({ freshness: "stale", capacity: cap, suggestions: sug }));
    expect(codes(s)).toEqual([]);
    expect(s.capacity).toEqual({ reason: "allowance_exhausted", resetsAt: "2026-11-01T00:00:00.000Z", suggestions: sug });
  });
});

describe("toSearchSummary: capacity gating", () => {
  const cap: CapacityView = { reason: "scraping_disabled", resetsAt: null, etagClass: "scraping_disabled" };
  it("null while a refresh of this search is in flight over a served previous list", () => {
    for (const status of ["queued", "fetching"] as const) {
      expect(toSearchSummary(input({ view: view({ status }), freshness: "stale", capacity: cap, servedFrom: "previous_search" })).capacity).toBeNull();
    }
    expect(toSearchSummary(input({ view: view({ status: "complete" }), freshness: "stale", capacity: cap, servedFrom: "previous_search" })).capacity?.reason).toBe("scraping_disabled");
  });
  it("null when fresh, when nothing is served, or when reason is null", () => {
    expect(toSearchSummary(input({ freshness: "fresh", capacity: cap })).capacity).toBeNull();
    expect(toSearchSummary(input({ freshness: "stale", capacity: cap, servedFrom: null })).capacity).toBeNull();
    expect(toSearchSummary(input({ freshness: "stale", capacity: NO_CAP })).capacity).toBeNull();
    expect(toSearchSummary(input({ freshness: null, capacity: cap })).capacity).toBeNull();
  });
  it("set for stale and expired served lists, suggestions capped at 10", () => {
    const many = Array.from({ length: 14 }, (_v, n) => ({ ...sug[0]!, requestCount: n }));
    for (const f of ["stale", "expired"] as FreshnessState[]) {
      const s = toSearchSummary(input({ freshness: f, capacity: cap, suggestions: many }));
      expect(s.capacity?.reason).toBe("scraping_disabled");
      expect(s.capacity?.suggestions).toHaveLength(10);
    }
  });
  it("capacityNotice is null for no reason", () => {
    expect(capacityNotice(NO_CAP, sug)).toBeNull();
    expect(mapper.capacityNotice(cap, [])).toEqual({ reason: "scraping_disabled", resetsAt: null, suggestions: [] });
  });
});

describe("toSearchSummary: failure and retry", () => {
  const failed = (over: Record<string, unknown>) => view({ status: "failed", failureCode: "upstream_failed", ...over });
  it("uses the job code over the stored listing code (provider_disabled)", () => {
    const s = toSearchSummary(input({
      view: failed({ failureCode: "internal_error" }),
      job: job({ status: "failed", lastErrorCode: "provider_disabled", lastErrorAt: ms("2026-10-12T11:00:00.000Z") }),
    }));
    expect(s.failure).toEqual({
      code: "search_capacity_reached", capacityReason: "scraping_disabled", retryable: true, retryAfter: null,
      message: "This search was paused while live searches were switched off; start a new search to try again.",
    });
  });
  it("falls back to the stored listing code when there is no job", () => {
    expect(toSearchSummary(input({ view: failed({ failureCode: "upstream_timeout" }) })).failure?.code).toBe("upstream_timeout");
    expect(toSearchSummary(input({ view: failed({ failureCode: null }) })).failure?.code).toBe("internal_error");
  });
  // Realistic read: a failed search has no served list, so the read-time view is fresh/null; the reason is PERSISTED.
  const capFailed = (over: Record<string, unknown>) =>
    input({ view: failed({ failureCode: "search_capacity_reached", asOf: null, ...over }), freshness: null, capacity: NO_CAP, servedFrom: null });
  it("capacity failure uses the persisted capacityReason with retryAfter derived from completedAt (D-persisted-reason)", () => {
    const s = toSearchSummary(capFailed({ capacityReason: "allowance_exhausted" }));
    expect(s.failure).toEqual({
      code: "search_capacity_reached", capacityReason: "allowance_exhausted", retryAfter: "2026-11-01T00:00:00.000Z", retryable: true,
      message: "The monthly live product search allowance had been used up when this search ran.",
    });
  });
  it("persisted reason wins over a different read-time class", () => {
    const readTime: CapacityView = { reason: "scraping_disabled", resetsAt: null, etagClass: "scraping_disabled" };
    const s = toSearchSummary({ ...capFailed({ capacityReason: "allowance_exhausted" }), capacity: readTime });
    expect(s.failure?.capacityReason).toBe("allowance_exhausted");
  });
  it("retryAfter falls back to requestedAt and is null once the reset has passed", () => {
    expect(toSearchSummary(capFailed({ capacityReason: "allowance_exhausted", completedAt: null })).failure?.retryAfter).toBe("2026-11-01T00:00:00.000Z");
    expect(toSearchSummary({ ...capFailed({ capacityReason: "allowance_exhausted" }), now: ms("2026-11-02T00:00:00.000Z") as EpochMs }).failure?.retryAfter).toBeNull();
  });
  it("period_boundary right after the period start derives the guard end; headroom/disabled carry no retryAfter", () => {
    const pb = toSearchSummary({ ...capFailed({ capacityReason: "period_boundary", completedAt: ms("2026-10-01T00:10:00.000Z") }), now: ms("2026-10-01T00:12:00.000Z") as EpochMs });
    expect(pb.failure).toMatchObject({ capacityReason: "period_boundary", retryAfter: "2026-10-01T00:30:00.000Z" });
    for (const r of ["headroom_reserved", "scraping_disabled"]) {
      expect(toSearchSummary(capFailed({ capacityReason: r })).failure).toMatchObject({ capacityReason: r, retryAfter: null });
    }
  });
  it("null/low_demand persisted reason keeps the least-specific fallback with no retryAfter", () => {
    for (const r of [null, "low_demand"]) {
      expect(toSearchSummary(capFailed({ capacityReason: r })).failure).toMatchObject({ capacityReason: "headroom_reserved", retryAfter: null });
    }
  });
  it("failure messages never claim earlier results are shown", () => {
    for (const r of ["allowance_exhausted", "headroom_reserved", "scraping_disabled", "period_boundary"]) {
      expect(toSearchSummary(capFailed({ capacityReason: r })).failure?.message).not.toMatch(/earlier results/i);
    }
    expect(failureFor("provider_disabled", null, null).message).not.toMatch(/earlier results|right now/i);
  });
  it("a failed search emits no page-coverage notice", () => {
    for (const pageCoverage of ["partial", "unattributed"]) {
      expect(codes(toSearchSummary(capFailed({ pageCoverage })))).toEqual([]);
    }
  });
  it("retry metadata is sanitised and only while a job is active", () => {
    const j = job({ status: "waiting", attempts: 2, lastErrorCode: "download_failed", lastErrorAt: ms("2026-10-12T11:55:00.000Z"), nextAttemptAt: ms("2026-10-12T12:05:00.000Z") });
    const s = toSearchSummary(input({ view: view({ status: "fetching" }), job: { ...j, rawMessage: `snapshot_id ${CANARY}` } as PublicJobFacts }));
    expect(s.retry).toEqual({
      attempt: 2, maxAttempts: 4, nextRetryAt: "2026-10-12T12:05:00.000Z",
      lastError: { code: "upstream_failed", message: "The product search service could not complete this search. Please try again later.", at: "2026-10-12T11:55:00.000Z" },
    });
    expect(JSON.stringify(s)).not.toContain(CANARY);
    expect(toSearchSummary(input({ job: job({ status: "succeeded", lastErrorCode: "download_failed", lastErrorAt: NOW }) })).retry).toBeNull();
    expect(toSearchSummary(input({ job: job({ status: "running" }) })).retry).toBeNull();
    expect(toSearchSummary(input({ job: null })).retry).toBeNull();
  });
});

describe("failureFor", () => {
  it.each(JOB_FAILURE_CODES)("maps every JobFailureCode: %s", (code) => {
    const f = failureFor(code, "allowance_exhausted", "2026-11-01T00:00:00.000Z" as IsoTimestamp);
    expect(f.retryable).toBe(true);
    expect(f.message.length).toBeGreaterThan(10);
    expect(f.message).not.toMatch(/bright|snapshot|provider|ledger|stack|at \S+\.ts/i);
    expect((f.code === "search_capacity_reached") === (f.capacityReason !== null)).toBe(true);
  });
  it("table", () => {
    for (const c of ["trigger_rejected", "trigger_retries_exhausted", "snapshot_failed", "download_failed", "payload_invalid", "ingest_failed", "trigger_outcome_unknown"]) {
      expect(failureFor(c, null, null).code).toBe("upstream_failed");
    }
    expect(failureFor("snapshot_deadline_exceeded", null, null).code).toBe("upstream_timeout");
    expect(failureFor("snapshot_canceled", null, null).code).toBe("canceled");
    expect(failureFor("canceled_by_admin", null, null).code).toBe("canceled");
    expect(failureFor("internal_error", null, null).code).toBe("internal_error");
  });
  it("search_capacity_reached keeps reason and retryAfter; a missing/demand reason fails to headroom_reserved", () => {
    const at = "2026-11-01T00:00:00.000Z" as IsoTimestamp;
    expect(failureFor("search_capacity_reached", "allowance_exhausted", at)).toMatchObject({ capacityReason: "allowance_exhausted", retryAfter: at });
    for (const r of [null, "low_demand"] as (CapacityReason | null)[]) {
      expect(failureFor("search_capacity_reached", r, at)).toMatchObject({ capacityReason: "headroom_reserved", retryAfter: null });
    }
  });
  it("provider_disabled is a scraping_disabled capacity failure, not internal_error", () => {
    const f = failureFor("provider_disabled", null, "2026-11-01T00:00:00.000Z" as IsoTimestamp);
    expect(f).toEqual({
      code: "search_capacity_reached", capacityReason: "scraping_disabled", retryable: true, retryAfter: null,
      message: "This search was paused while live searches were switched off; start a new search to try again.",
    });
  });
  it.each([null, "", "weird_code", "__proto__", "constructor", "toString"])("unknown/absent code %j => generic internal_error", (c) => {
    const f = failureFor(c, "scraping_disabled", null);
    expect(f.code).toBe("internal_error");
    expect(f.capacityReason).toBeNull();
    expect(f.message).toBe("Something went wrong while processing this search. Please try again later.");
  });
});

describe("leakage and purity", () => {
  it("extra properties on view, pages, job and suggestions never reach the output", () => {
    const evil = { canary: CANARY, provider_ref: CANARY, snapshotId: CANARY, ledgerEntryId: CANARY };
    const v = view({
      ...evil, pageCoverage: "partial",
      pages: [{ page: 1, state: "fetched_with_results", recordCount: 3, evidenceKind: "none", fetchedAt: NOW, expiresAt: NOW, ...evil }],
      previous: { searchId: "p", asOf: NOW, pageCoverage: null, productsTotal: 1, payloadJson: "{}", ...evil },
    });
    const j = { ...job({ status: "waiting", lastErrorCode: CANARY, lastErrorAt: NOW, nextAttemptAt: NOW }), ...evil } as PublicJobFacts;
    const cap: CapacityView = { reason: "headroom_reserved", resetsAt: null, etagClass: "headroom_reserved", ...evil } as CapacityView;
    const sugg = [{ ...sug[0]!, ...evil }];
    const out = JSON.stringify(toSearchSummary(input({ view: v, job: j, freshness: "stale", capacity: cap, suggestions: sugg })));
    expect(out).not.toContain(CANARY);
    expect(out).not.toMatch(/brightdata|bright_data|snapshot|provider_ref|ledger/i);
    const failed = JSON.stringify(toSearchSummary(input({ view: view({ ...evil, status: "failed", failureCode: CANARY }), job: { ...j, status: "failed" } as PublicJobFacts })));
    expect(failed).not.toContain(CANARY);
    expect(failed).not.toMatch(/brightdata|bright_data|snapshot|provider_ref|ledger/i);
  });
  it("does not mutate its inputs", () => {
    const i = input({
      view: view({ status: "partial", pages: [{ page: 1, state: "fetched_empty", recordCount: 0, evidenceKind: "none", fetchedAt: NOW, expiresAt: NOW }] }),
      job: job({ status: "waiting", lastErrorCode: "download_failed", lastErrorAt: NOW, nextAttemptAt: NOW }),
      freshness: "stale", capacity: { reason: "headroom_reserved", resetsAt: null, etagClass: "headroom_reserved" }, suggestions: sug,
    });
    const snap = JSON.stringify(i);
    const a = JSON.stringify(toSearchSummary(i));
    expect(JSON.stringify(i)).toBe(snap);
    expect(JSON.stringify(toSearchSummary(i))).toBe(a);
  });
  it("requestedAt is the view's own requestedAt, never a fabricated 1970", () => {
    expect(toSearchSummary(input({ view: view({ requestedAt: ms("2026-10-11T08:00:00.000Z") }) })).requestedAt).toBe("2026-10-11T08:00:00.000Z");
    expect(JSON.stringify(toSearchSummary(input()))).not.toContain("1970");
  });
  it("identity fields come straight from the view", () => {
    const s = toSearchSummary(input({ view: view() }));
    expect([s.query, s.marketplace, s.pagesRequested]).toEqual(["whey protein", "US", 2]);
  });
});

describe("fix cycle 2", () => {
  const capFailedInput = (r: string | null) =>
    input({ view: view({ status: "failed", failureCode: "search_capacity_reached", capacityReason: r, asOf: null }), freshness: null, servedFrom: null });

  it("F1: no failure message describes CURRENT state (stored failures outlive the condition)", () => {
    const msgs: string[] = [];
    for (const r of ["allowance_exhausted", "headroom_reserved", "scraping_disabled", "period_boundary", null, "low_demand"]) {
      msgs.push(toSearchSummary(capFailedInput(r)).failure?.message ?? "");
    }
    for (const c of [...JOB_FAILURE_CODES, "provider_disabled", "search_capacity_reached", "upstream_failed", "upstream_timeout", "canceled", "internal_error", "bogus", null]) {
      for (const r of ["allowance_exhausted", "headroom_reserved", "scraping_disabled", "period_boundary", null] as (CapacityReason | null)[]) {
        msgs.push(failureFor(c, r, null).message);
      }
    }
    for (const m of msgs) {
      expect(m.length).toBeGreaterThan(10);
      expect(m).not.toMatch(/right now|this month|currently|still/i);
    }
    expect(failureFor("search_capacity_reached", "allowance_exhausted", null).message).toMatch(/when this search ran/);
  });

  it("F4: a non-default policy drives staleAt/expiresAt and per-page freshness", () => {
    const D = 86_400_000;
    const policy = { ...DEFAULT_FRESHNESS_POLICY, searchList: { freshMs: 1 * D, staleMs: 3 * D } };
    const pages = [{ page: 1, state: "fetched", recordCount: 12, evidenceKind: "provider_page_field", fetchedAt: ms("2026-10-10T00:00:00.000Z") }];
    const s = toSearchSummary(input({ view: view({ pages }), freshness: "stale", policy }));
    expect(s.freshness).toEqual({ state: "stale", asOf: "2026-10-10T00:00:00.000Z", staleAt: "2026-10-11T00:00:00.000Z", expiresAt: "2026-10-13T00:00:00.000Z" });
    expect(s.pages[0]?.freshness).toBe("stale"); // default policy (7d fresh) would say "fresh"
    const d = toSearchSummary(input({ view: view({ pages }), freshness: "fresh" }));
    expect(d.pages[0]?.freshness).toBe("fresh");
    expect(d.freshness?.staleAt).toBe("2026-10-17T00:00:00.000Z");
  });

  it("F5: total on unrepresentable times (no RangeError, no extended-year strings)", () => {
    const bad = [9_000_000_000_000_000, Number.MAX_SAFE_INTEGER, Number.NaN, Infinity, -1, "x", undefined];
    for (const b of bad) {
      const pages = [{ page: 1, state: "fetched", recordCount: 1, evidenceKind: "provider_page_field", fetchedAt: b }];
      const s = toSearchSummary(input({
        view: view({ requestedAt: b, completedAt: b, asOf: b, pages, status: "failed", failureCode: "search_capacity_reached", capacityReason: "allowance_exhausted" }),
        job: job({ status: "running", nextAttemptAt: b as EpochMs, lastErrorAt: b as EpochMs, lastErrorCode: "snapshot_failed" }),
        freshness: "stale",
      }));
      expect(s.requestedAt).toBe("1970-01-01T00:00:00.000Z"); // documented sentinel: self-evidently not a real time
      expect(s.completedAt).toBeNull();
      expect(s.asOf).toBeNull();
      expect(s.freshness).toBeNull();
      expect(s.pages[0]?.fetchedAt).toBeNull();
      expect(s.pages[0]?.freshness).toBeNull();
      expect(s.retry).toBeNull();
      expect(JSON.stringify(s)).not.toMatch(/"[+-]\d{6}-/);
    }
    // a near-limit but valid time is kept verbatim
    expect(toSearchSummary(input({ view: view({ requestedAt: 253_402_300_799_999 }) })).requestedAt).toBe("9999-12-31T23:59:59.999Z");
  });
});
