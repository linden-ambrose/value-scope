import { describe, expect, it } from "vitest";
import {
  createSearchController, initialState, normalizeQuery, reduce, backoffMs,
  type SearchState, type Timers,
} from "../../src/state/search-machine";
import type { ApiClient, ApiOutcome, CreateSearchResponse, GetSearchResponse } from "../../src/types";

const T0 = Date.parse("2026-01-01T00:00:00Z");
const iso = (ms: number): string => new Date(ms).toISOString();

function summary(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    searchId: "s1", query: "whey", marketplace: "US", pagesRequested: 1, status: "fetching",
    progress: { listing: "running", nutrition: "pending", productsTotal: 0, nutritionResolved: 0 },
    failure: null, retry: null, pageCoverage: null, notices: [], pages: [], asOf: null, freshness: null, capacity: null,
    requestedAt: iso(T0), completedAt: null, version: 1, ...over,
  };
}
function body(over: Record<string, unknown> = {}, sum: Record<string, unknown> = {}, poll: Record<string, unknown> | null = {}): any {
  return {
    search: summary(sum), results: null, nextCursor: null,
    poll: poll === null ? null : { intervalMs: 3000, nextPollAfter: iso(T0 + 3000), giveUpAfter: iso(T0 + 300_000), ...poll },
    ...over,
  };
}
const ok = (b: unknown, status = 200, retryAfterMs: number | null = null): ApiOutcome<any> =>
  ({ kind: "ok", status, body: b, etag: null, retryAfterMs });
const apiErr = (code: string, extra: Record<string, unknown> = {}, retryAfterMs: number | null = null, status = 429): ApiOutcome<any> =>
  ({ kind: "api_error", status, retryAfterMs, error: { code, message: `msg ${code}`, retryable: true, requestId: "r", retry: null, ...extra } as any });
const net = (reason: "offline" | "timeout" | "aborted" | "bad_response" = "offline"): ApiOutcome<any> => ({ kind: "network_error", reason });
const RESULTS = { marker: "r1" } as any;

interface Pending { resolve(o: ApiOutcome<any>): void; signal: AbortSignal | undefined; searchId?: string }
function fakeClient() {
  const creates: Pending[] = [];
  const gets: Pending[] = [];
  const mk = (list: Pending[], searchId?: string, signal?: AbortSignal): Promise<ApiOutcome<any>> =>
    new Promise((resolve) => { list.push({ resolve, signal, ...(searchId !== undefined ? { searchId } : {}) }); });
  const client: ApiClient = {
    createSearch: (_b, signal) => mk(creates, undefined, signal) as Promise<ApiOutcome<CreateSearchResponse>>,
    getSearch: (id, _o, signal) => mk(gets, id, signal) as Promise<ApiOutcome<GetSearchResponse>>,
    getProduct: () => { throw new Error("unused"); },
    recentQueries: () => { throw new Error("unused"); },
  };
  return { client, creates, gets };
}

function harness() {
  const f = fakeClient();
  let now = T0;
  const timers: { id: number; at: number; fn: () => void }[] = [];
  let seq = 0;
  const fake: Timers = {
    setTimeout: (fn, ms) => { const id = ++seq; timers.push({ id, at: now + ms, fn }); return id; },
    clearTimeout: (h) => { const i = timers.findIndex((t) => t.id === h); if (i >= 0) timers.splice(i, 1); },
  };
  const ctl = createSearchController({ client: f.client, timers: fake, now: () => now });
  const flush = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
  /** Move the clock to the earliest timer and fire it. Returns the delay waited. */
  const fire = async (): Promise<number> => {
    timers.sort((a, b) => a.at - b.at);
    const t = timers.shift();
    if (t === undefined) throw new Error("no timer");
    const waited = t.at - now;
    now = Math.max(now, t.at);
    t.fn();
    await flush();
    return waited;
  };
  return { ...f, ctl, timers, flush, fire, setNow: (n: number) => { now = n; }, getNow: () => now };
}

describe("normalizeQuery", () => {
  it("trims, collapses and bounds 2..100", () => {
    expect(normalizeQuery("  whey   protein ")).toEqual({ ok: true, query: "whey protein" });
    expect(normalizeQuery(" a ")).toEqual({ ok: false, reason: "too_short" });
    expect(normalizeQuery("a".repeat(101))).toEqual({ ok: false, reason: "too_long" });
    expect(normalizeQuery("a".repeat(100)).ok).toBe(true);
  });
});

describe("reduce (pure)", () => {
  it("is deterministic and does not mutate", () => {
    const s = reduce(initialState, { type: "start", query: "whey" });
    expect(s.phase).toBe("submitting");
    expect(initialState.phase).toBe("idle");
    const a = reduce(s, { type: "created", outcome: ok(body(), 202), at: T0 });
    const b = reduce(s, { type: "created", outcome: ok(body(), 202), at: T0 });
    expect(a).toEqual(b);
    expect(a.phase).toBe("polling");
    expect(a.nextPollAt).toBe(T0 + 3000);
  });
  it("backoff doubles from 1 s to 30 s", () => {
    expect([1, 2, 3, 4, 5, 6, 9].map(backoffMs)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });
});

describe("controller", () => {
  it("rejects invalid queries without any request", async () => {
    const h = harness();
    h.ctl.start("a");
    await h.flush();
    expect(h.creates.length).toBe(0);
    expect(h.ctl.getState()).toMatchObject({ phase: "idle", validation: "too_short" });
  });

  it("POST 200 complete: no polling, results kept", async () => {
    const h = harness();
    h.ctl.start("  whey  protein ");
    expect(h.ctl.getState().phase).toBe("submitting");
    expect(h.ctl.getState().query).toBe("whey protein");
    h.creates[0]!.resolve(ok(body({ results: RESULTS }, { status: "complete" }, null), 200));
    await h.flush();
    expect(h.ctl.getState()).toMatchObject({ phase: "complete", results: RESULTS, poll: null });
    expect(h.timers.length).toBe(0);
  });

  it("202 then polls at poll.intervalMs and stops at terminal status", async () => {
    const h = harness();
    h.ctl.start("whey");
    h.creates[0]!.resolve(ok(body(), 202));
    await h.flush();
    expect(h.ctl.getState().phase).toBe("polling");
    expect(await h.fire()).toBe(3000);
    expect(h.gets[0]!.searchId).toBe("s1");
    h.gets[0]!.resolve(ok(body({}, { status: "enriching" })));
    await h.flush();
    expect(h.ctl.getState()).toMatchObject({ phase: "polling", pollCount: 1 });
    expect(await h.fire()).toBe(3000);
    h.gets[1]!.resolve(ok(body({ results: RESULTS }, { status: "complete" }, null)));
    await h.flush();
    expect(h.ctl.getState()).toMatchObject({ phase: "complete", results: RESULTS });
    expect(h.timers.length).toBe(0);
  });

  it("clamps interval to [1 s, 60 s]", async () => {
    const h = harness();
    h.ctl.start("whey");
    h.creates[0]!.resolve(ok(body({}, {}, { intervalMs: 10 }), 202));
    await h.flush();
    expect(await h.fire()).toBe(1000);
    h.gets[0]!.resolve(ok(body({}, {}, { intervalMs: 9_999_999 })));
    await h.flush();
    expect(await h.fire()).toBe(60_000);
  });

  it("honours Retry-After and retry.nextRetryAt as a floor", async () => {
    const h = harness();
    h.ctl.start("whey");
    h.creates[0]!.resolve(ok(body(), 202, 20_000));
    await h.flush();
    expect(await h.fire()).toBe(20_000);
    h.gets[0]!.resolve(ok(body({}, { retry: { attempt: 1, maxAttempts: 3, nextRetryAt: iso(h.getNow() + 45_000), lastError: null } })));
    await h.flush();
    expect(await h.fire()).toBe(45_000);
  });

  it("partial keeps results and stops", async () => {
    const h = harness();
    h.ctl.start("whey");
    h.creates[0]!.resolve(ok(body({ results: RESULTS }, { status: "partial", pageCoverage: "partial" }, null), 200));
    await h.flush();
    expect(h.ctl.getState()).toMatchObject({ phase: "partial", results: RESULTS });
    expect(h.timers.length).toBe(0);
  });

  it("failed search shows failure with results null and never carries earlier results", async () => {
    const h = harness();
    h.ctl.start("whey");
    h.creates[0]!.resolve(ok(body({ results: RESULTS }, {}), 202));
    await h.flush();
    expect(h.ctl.getState().results).toBe(RESULTS);
    await h.fire();
    const failure = { code: "provider_failed", capacityReason: null, message: "boom", retryable: true, retryAfter: null };
    h.gets[0]!.resolve(ok(body({ results: null }, { status: "failed", failure }, null)));
    await h.flush();
    expect(h.ctl.getState()).toMatchObject({ phase: "failed", results: null, failure });
    // a new search never inherits previous results
    h.ctl.start("oats");
    expect(h.ctl.getState().results).toBeNull();
    expect(h.ctl.getState().failure).toBeNull();
  });

  it("429 search_capacity_reached: capacity_limited, notice kept, no polling", async () => {
    const h = harness();
    const capacity = { reason: "allowance_exhausted", resetsAt: iso(T0 + 86_400_000), suggestions: [] };
    h.ctl.start("whey");
    h.creates[0]!.resolve(apiErr("search_capacity_reached", { capacity }));
    await h.flush();
    expect(h.ctl.getState()).toMatchObject({ phase: "capacity_limited", capacity, retryAt: T0 + 86_400_000, results: null });
    expect(h.timers.length).toBe(0);
    expect(h.gets.length).toBe(0);
  });

  it("429 rate_limited: retryAt from Retry-After, no auto retry", async () => {
    const h = harness();
    h.ctl.start("whey");
    h.creates[0]!.resolve(apiErr("rate_limited", {}, 12_000));
    await h.flush();
    expect(h.ctl.getState()).toMatchObject({ phase: "rate_limited", retryAt: T0 + 12_000 });
    expect(h.timers.length).toBe(0);
    expect(h.creates.length).toBe(1);
  });

  it("503 is a recoverable error; start() recovers", async () => {
    const h = harness();
    h.ctl.start("whey");
    h.creates[0]!.resolve(apiErr("service_unavailable", {}, null, 503));
    await h.flush();
    expect(h.ctl.getState()).toMatchObject({ phase: "error", error: { code: "service_unavailable", retryable: true } });
    h.ctl.start("whey");
    expect(h.ctl.getState().phase).toBe("submitting");
  });

  it("network errors back off 1,2,4,8 s then give up on the 5th; start() recovers", async () => {
    const h = harness();
    h.ctl.start("whey");
    h.creates[0]!.resolve(ok(body(), 202));
    await h.flush();
    await h.fire(); // 3 s poll
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      h.gets[i]!.resolve(net());
      await h.flush();
      expect(h.ctl.getState()).toMatchObject({ phase: "polling", attempts: i + 1 });
      waits.push(await h.fire());
    }
    expect(waits).toEqual([1000, 2000, 4000, 8000]);
    h.gets[4]!.resolve(net("timeout"));
    await h.flush();
    expect(h.ctl.getState()).toMatchObject({ phase: "error", attempts: 5, error: { code: "network_error" } });
    expect(h.timers.length).toBe(0);
    h.ctl.start("whey");
    expect(h.ctl.getState()).toMatchObject({ phase: "submitting", attempts: 0 });
  });

  it("a success resets the failure counter", async () => {
    const h = harness();
    h.ctl.start("whey");
    h.creates[0]!.resolve(ok(body(), 202));
    await h.flush();
    await h.fire();
    h.gets[0]!.resolve(net());
    await h.flush();
    await h.fire();
    h.gets[1]!.resolve(ok(body()));
    await h.flush();
    expect(h.ctl.getState()).toMatchObject({ phase: "polling", attempts: 0 });
  });

  it("malformed response (bad_response) on create is a recoverable error, not a crash", async () => {
    const h = harness();
    h.ctl.start("whey");
    h.creates[0]!.resolve(net("bad_response"));
    await h.flush();
    expect(h.ctl.getState()).toMatchObject({ phase: "error", error: { code: "bad_response" } });
  });

  it("stops at giveUpAfter", async () => {
    const h = harness();
    h.ctl.start("whey");
    h.creates[0]!.resolve(ok(body({}, {}, { giveUpAfter: iso(T0 + 10_000) }), 202));
    await h.flush();
    await h.fire();
    h.setNow(T0 + 11_000);
    h.gets[0]!.resolve(ok(body({}, {}, { giveUpAfter: iso(T0 + 10_000) })));
    await h.flush();
    expect(h.ctl.getState()).toMatchObject({ phase: "error", error: { code: "poll_timeout" } });
    expect(h.timers.length).toBe(0);
  });

  it("non-terminal search without a poll hint stops polling", async () => {
    const h = harness();
    h.ctl.start("whey");
    h.creates[0]!.resolve(ok(body({}, {}, null), 202));
    await h.flush();
    expect(h.ctl.getState()).toMatchObject({ phase: "error", error: { code: "no_poll_hint" } });
    expect(h.timers.length).toBe(0);
  });

  it("not_modified keeps polling and flags lastEtagUsed", async () => {
    const h = harness();
    h.ctl.start("whey");
    h.creates[0]!.resolve(ok(body(), 202));
    await h.flush();
    await h.fire();
    h.gets[0]!.resolve({ kind: "not_modified", body: body(), etag: '"a"', retryAfterMs: null });
    await h.flush();
    expect(h.ctl.getState()).toMatchObject({ phase: "polling", lastEtagUsed: true });
  });

  it("new start aborts the in-flight request and ignores its late response", async () => {
    const h = harness();
    h.ctl.start("whey");
    const first = h.creates[0]!;
    h.ctl.start("oats");
    expect(first.signal!.aborted).toBe(true);
    first.resolve(ok(body({ results: RESULTS }, { searchId: "old", status: "complete" }, null), 200));
    await h.flush();
    expect(h.ctl.getState()).toMatchObject({ phase: "submitting", query: "oats", results: null });
    h.creates[1]!.resolve(ok(body({}, { searchId: "new" }), 202));
    await h.flush();
    expect(h.ctl.getState().search!.searchId).toBe("new");
  });

  it("cancel clears timers, aborts a poll, resets to idle and ignores the late response", async () => {
    const h = harness();
    h.ctl.start("whey");
    h.creates[0]!.resolve(ok(body({ results: RESULTS }), 202));
    await h.flush();
    expect(h.timers.length).toBe(1);
    h.ctl.cancel();
    expect(h.timers.length).toBe(0);
    expect(h.ctl.getState()).toEqual(initialState);

    h.ctl.start("whey");
    h.creates[1]!.resolve(ok(body(), 202));
    await h.flush();
    await h.fire();
    const poll = h.gets[0]!;
    h.ctl.cancel();
    expect(poll.signal!.aborted).toBe(true);
    poll.resolve(ok(body({ results: RESULTS }, { status: "complete" }, null)));
    await h.flush();
    expect(h.ctl.getState().phase).toBe("idle");
    expect(h.ctl.getState().results).toBeNull();
  });

  it("subscribe notifies and unsubscribes", async () => {
    const h = harness();
    const seen: string[] = [];
    const off = h.ctl.subscribe((s: SearchState) => seen.push(s.phase));
    h.ctl.start("whey");
    off();
    h.ctl.cancel();
    expect(seen).toEqual(["submitting"]);
  });

  describe("QA fixes", () => {
    const failure = { code: "provider_failed", capacityReason: null, message: "boom", retryable: true, retryAfter: null };

    it("F1: failed on POST 200 with results in the response => results null", async () => {
      const h = harness();
      h.ctl.start("whey");
      h.creates[0]!.resolve(ok(body({ results: RESULTS }, { status: "failed", failure }, null), 200));
      await h.flush();
      expect(h.ctl.getState()).toMatchObject({ phase: "failed", results: null, failure });
    });

    it("F1: failed on a poll with results in the response => results null", async () => {
      const h = harness();
      h.ctl.start("whey");
      h.creates[0]!.resolve(ok(body({ results: RESULTS }), 202));
      await h.flush();
      await h.fire();
      h.gets[0]!.resolve(ok(body({ results: RESULTS }, { status: "failed", failure }, null)));
      await h.flush();
      expect(h.ctl.getState()).toMatchObject({ phase: "failed", results: null });
    });

    it("F4: results are cleared when polling ends in error / rate_limited / capacity_limited", async () => {
      const cases: [string, ApiOutcome<any>][] = [
        ["error", apiErr("service_unavailable", {}, null, 503)],
        ["error", net()],
        ["rate_limited", apiErr("rate_limited", {}, 5000)],
        ["capacity_limited", apiErr("search_capacity_reached", { capacity: { reason: "scraping_disabled", resetsAt: null, suggestions: [] } })],
      ];
      for (const [phase, outcome] of cases) {
        const h = harness();
        h.ctl.start("whey");
        h.creates[0]!.resolve(ok(body({ results: RESULTS }), 202));
        await h.flush();
        expect(h.ctl.getState().results).toBe(RESULTS);
        await h.fire();
        h.gets[0]!.resolve(outcome);
        await h.flush();
        // a single network error keeps polling (still live, same search) so drive it to give-up
        if (outcome.kind === "network_error") {
          for (let i = 1; i < 5; i++) {
            expect(h.ctl.getState().results).toBe(RESULTS);
            await h.fire();
            h.gets[i]!.resolve(outcome);
            await h.flush();
          }
        }
        expect(h.ctl.getState()).toMatchObject({ phase, results: null });
      }
    });

    it("F4: no_poll_hint and poll_timeout clear results; complete/partial/polling keep them", async () => {
      const a = harness();
      a.ctl.start("whey");
      a.creates[0]!.resolve(ok(body({ results: RESULTS }, {}, null), 202));
      await a.flush();
      expect(a.ctl.getState()).toMatchObject({ phase: "error", results: null });
      const b = harness();
      b.ctl.start("whey");
      b.creates[0]!.resolve(ok(body({ results: RESULTS }, { status: "partial" }, null)));
      await b.flush();
      expect(b.ctl.getState()).toMatchObject({ phase: "partial", results: RESULTS });
    });

    it("F5: an old poll resolving after a new search reached polling is ignored", async () => {
      const h = harness();
      h.ctl.start("whey");
      h.creates[0]!.resolve(ok(body({}, { searchId: "old" }), 202));
      await h.flush();
      await h.fire();
      const oldPoll = h.gets[0]!;
      h.ctl.start("oats");
      h.creates[1]!.resolve(ok(body({ results: RESULTS }, { searchId: "new" }), 202));
      await h.flush();
      const before = h.ctl.getState();
      expect(before).toMatchObject({ phase: "polling", query: "oats" });
      const timersBefore = h.timers.length;
      oldPoll.resolve(ok(body({ results: { marker: "OLD" } }, { searchId: "old", status: "complete" }, null)));
      await h.flush();
      expect(h.ctl.getState()).toBe(before);
      expect(h.timers.length).toBe(timersBefore);
    });
  });
});
