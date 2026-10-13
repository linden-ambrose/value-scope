import { describe, expect, it } from "vitest";
import type { EpochMs } from "@valuescope/contracts";
import { DEFAULT_BUDGET_CONFIG, reservationUnits } from "../../../src/domain/budget";
import { computeCapacityOutcome, computeCapacityView } from "../../../src/http/capacity-view";
import type { CapacityViewInput } from "../../../src/http/capacity-view";
import type { CapacityState } from "../../../src/http/contracts";

const ms = (s: string) => Date.parse(s) as EpochMs;
const NOW = ms("2026-10-12T12:00:00.000Z");
const OCT = { periodKey: "2026-10", startsAt: ms("2026-10-01T00:00:00.000Z"), endsAt: ms("2026-11-01T00:00:00.000Z"), ceiling: 4500 };

function state(over: Partial<CapacityState> = {}): CapacityState {
  return { ...OCT, used: 100, tripped: false, shadowsDone: true, scrapingEnabled: true, externalTrip: false, ...over };
}
function input(over: Partial<CapacityViewInput> = {}): CapacityViewInput {
  return { freshness: "stale", capacity: state(), configScrapingEnabled: true, now: NOW, curated: false, requestsSinceScrape: 0,
    units: reservationUnits(1, DEFAULT_BUDGET_CONFIG.recordsPerPageEstimate), refreshInFlight: false, ...over };
}

describe("computeCapacityView: fresh / unknown age", () => {
  it.each(["fresh", null] as const)("F=%s => no reason, etag 0, regardless of state", (f) => {
    for (const cap of [state(), null, state({ scrapingEnabled: null, used: null })]) {
      const o = computeCapacityOutcome(input({ freshness: f, capacity: cap, configScrapingEnabled: false }));
      expect(o.view).toEqual({ reason: null, resetsAt: null, etagClass: "0" });
      expect(o.staleReason).toBeNull();
    }
  });
});

describe("computeCapacityView: stale and expired", () => {
  it.each(["stale", "expired"] as const)("%s: healthy + demand => refresh admitted (no reason)", (f) => {
    const o = computeCapacityOutcome(input({ freshness: f, requestsSinceScrape: 3 }));
    expect(o.view).toEqual({ reason: null, resetsAt: null, etagClass: "0" });
    expect(o.staleReason).toBeNull();
  });

  it.each(["stale", "expired"] as const)("%s: low demand => staleReason low_demand but no notice and etag 0", (f) => {
    const o = computeCapacityOutcome(input({ freshness: f, requestsSinceScrape: 0 }));
    expect(o.view).toEqual({ reason: null, resetsAt: null, etagClass: "0" });
    expect(o.staleReason).toBe("low_demand");
  });

  it("curated refreshes without demand", () => {
    expect(computeCapacityOutcome(input({ curated: true })).staleReason).toBeNull();
  });

  it("config flag off => scraping_disabled, no resetsAt", () => {
    const v = computeCapacityView(input({ configScrapingEnabled: false, requestsSinceScrape: 9 }));
    expect(v).toEqual({ reason: "scraping_disabled", resetsAt: null, etagClass: "scraping_disabled" });
  });

  it.each([
    ["runtime flag off", { scrapingEnabled: false }],
    ["runtime flag unreadable", { scrapingEnabled: null }],
    ["external trip", { externalTrip: true }],
    ["external trip unreadable", { externalTrip: null }],
    ["period tripped", { tripped: true }],
  ] as const)("%s => scraping_disabled", (_n, over) => {
    const o = computeCapacityOutcome(input({ capacity: state(over), requestsSinceScrape: 9 }));
    expect(o.view.reason).toBe("scraping_disabled");
    expect(o.view.etagClass).toBe("scraping_disabled");
    expect(o.view.resetsAt).toBeNull();
    expect(o.staleReason).toBe("scraping_disabled");
  });

  it("used >= ceiling => allowance_exhausted with the next period start", () => {
    const v = computeCapacityView(input({ capacity: state({ used: 4500 }), requestsSinceScrape: 9 }));
    expect(v).toEqual({ reason: "allowance_exhausted", resetsAt: "2026-11-01T00:00:00.000Z", etagClass: "allowance_exhausted@1793491200" });
  });

  it.each([
    ["null", null],
    ["negative", -1],
    ["fractional", 1.5],
    ["NaN", Number.NaN],
  ] as const)("used unreadable (%s) => UNKNOWN: period_boundary, resetsAt null (D-unknown-capacity)", (_n, used) => {
    const o = computeCapacityOutcome(input({ capacity: state({ used: used as number | null }), requestsSinceScrape: 9 }));
    expect(o.view).toEqual({ reason: "period_boundary", resetsAt: null, etagClass: "period_boundary" });
    expect(o.staleReason).toBe("period_boundary");
  });

  it("capacity state missing => UNKNOWN: period_boundary, resetsAt null (never an invented reset)", () => {
    for (const curated of [false, true]) {
      const o = computeCapacityOutcome(input({ capacity: null, curated, requestsSinceScrape: 9 }));
      expect(o.view).toEqual({ reason: "period_boundary", resetsAt: null, etagClass: "period_boundary" });
      expect(o.staleReason).toBe("period_boundary");
    }
  });

  it("invalid units => UNKNOWN, not allowance_exhausted", () => {
    for (const units of [0, -80, 1.5, Number.NaN]) {
      expect(computeCapacityView(input({ units, requestsSinceScrape: 9 }))).toEqual({ reason: "period_boundary", resetsAt: null, etagClass: "period_boundary" });
    }
  });

  it("units are honoured (required input, no hidden default)", () => {
    const s = state({ used: 4450 });
    expect(computeCapacityOutcome(input({ capacity: s, curated: true, units: 40 })).staleReason).toBeNull();
    expect(computeCapacityView(input({ capacity: s, curated: true, units: reservationUnits(1, 80) })).reason).toBe("allowance_exhausted");
  });

  it("refresh in flight => no notice and etag 0 even when the gate would refuse", () => {
    for (const cap of [state({ used: 4500 }), state({ scrapingEnabled: false }), null]) {
      const o = computeCapacityOutcome(input({ capacity: cap, refreshInFlight: true, requestsSinceScrape: 9 }));
      expect(o.view).toEqual({ reason: null, resetsAt: null, etagClass: "0" });
      expect(o.staleReason).toBeNull();
    }
  });

  it("config is passed through to decideCapacity (guard) and decideRefresh (demand)", () => {
    const at = ms("2026-10-31T23:20:00.000Z");
    expect(computeCapacityView(input({ now: at, requestsSinceScrape: 9 })).reason).toBeNull();
    const wide = { ...DEFAULT_BUDGET_CONFIG, boundaryGuardMin: 60 };
    expect(computeCapacityView(input({ now: at, requestsSinceScrape: 9, config: wide }))).toEqual({
      reason: "period_boundary", resetsAt: "2026-11-01T01:00:00.000Z", etagClass: "period_boundary@1793494800",
    });
    const demanding = { ...DEFAULT_BUDGET_CONFIG, refreshMinRequestsNormal: 50 };
    expect(computeCapacityOutcome(input({ requestsSinceScrape: 9, config: demanding })).staleReason).toBe("low_demand");
    const tight = { ...DEFAULT_BUDGET_CONFIG, openShareRepeatPct: 1 };
    expect(computeCapacityView(input({ requestsSinceScrape: 9, config: tight })).reason).toBe("headroom_reserved");
  });

  it("inside the boundary guard (before the edge) => period_boundary with guard end", () => {
    const v = computeCapacityView(input({ now: ms("2026-10-31T23:50:00.000Z"), requestsSinceScrape: 9 }));
    expect(v).toEqual({ reason: "period_boundary", resetsAt: "2026-11-01T00:30:00.000Z", etagClass: "period_boundary@1793493000" });
  });

  it("shadow pass pending mid-period => period_boundary, resetsAt null (unknowable)", () => {
    const v = computeCapacityView(input({ capacity: state({ shadowsDone: false }), requestsSinceScrape: 9 }));
    expect(v).toEqual({ reason: "period_boundary", resetsAt: null, etagClass: "period_boundary" });
  });

  it("month rollover: stale October state read in November", () => {
    const early = computeCapacityView(input({ now: ms("2026-11-01T00:10:00.000Z"), requestsSinceScrape: 9 }));
    expect(early).toEqual({ reason: "period_boundary", resetsAt: "2026-11-01T00:30:00.000Z", etagClass: "period_boundary@1793493000" });
    const late = computeCapacityView(input({ now: ms("2026-11-02T10:00:00.000Z"), requestsSinceScrape: 9 }));
    expect(late).toEqual({ reason: "period_boundary", resetsAt: null, etagClass: "period_boundary" });
  });

  it("exhausted in the past period never carries a stale resetsAt", () => {
    const v = computeCapacityView(input({ capacity: state({ used: 4500 }), now: ms("2026-10-31T00:00:00.000Z") }));
    expect(v.resetsAt).toBe("2026-11-01T00:00:00.000Z");
  });

  it("headroom: non-curated beyond the repeat share => headroom_reserved, curated still admitted", () => {
    const s = state({ used: 4300 });
    const nonCurated = computeCapacityOutcome(input({ capacity: s, requestsSinceScrape: 50 }));
    expect(nonCurated.view).toEqual({ reason: "headroom_reserved", resetsAt: null, etagClass: "headroom_reserved" });
    expect(nonCurated.staleReason).toBe("headroom_reserved");
    expect(computeCapacityOutcome(input({ capacity: s, curated: true })).staleReason).toBeNull();
  });

  it("low tier: below the repeat share needs 10 requests, otherwise low_demand", () => {
    const s = state({ used: 3700 });
    expect(computeCapacityOutcome(input({ capacity: s, requestsSinceScrape: 5 })).staleReason).toBe("low_demand");
    expect(computeCapacityOutcome(input({ capacity: s, requestsSinceScrape: 10 })).staleReason).toBeNull();
  });

  it("never throws on garbage input", () => {
    const bad = input({ now: Number.NaN as EpochMs, capacity: state({ startsAt: Number.NaN as EpochMs, ceiling: -1 }) });
    expect(() => computeCapacityView(bad)).not.toThrow();
    const o = computeCapacityView(bad);
    expect(o.reason).not.toBeNull();
    expect(o.resetsAt).toBeNull();
    expect(() => computeCapacityView({ ...input(), capacity: {} as CapacityState })).not.toThrow();
  });

  it("is deterministic and does not mutate its input", () => {
    const i = input({ capacity: state({ used: 4500 }) });
    const snap = JSON.stringify(i);
    expect(computeCapacityView(i)).toEqual(computeCapacityView(i));
    expect(JSON.stringify(i)).toBe(snap);
  });
});

describe("fix cycle 2", () => {
  it("F3: etagClass carries the reset epoch seconds when resetsAt is shown, and only [A-Za-z0-9_@]", () => {
    const ex = computeCapacityView(input({ capacity: state({ used: 4500 }) }));
    expect(ex).toEqual({ reason: "allowance_exhausted", resetsAt: "2026-11-01T00:00:00.000Z", etagClass: "allowance_exhausted@1793491200" });
    const pb = computeCapacityView(input({ now: ms("2026-10-31T23:45:00.000Z") }));
    expect(pb).toEqual({ reason: "period_boundary", resetsAt: "2026-11-01T00:30:00.000Z", etagClass: "period_boundary@1793493000" });
    // same reason, reset vanished (unknowable) => different ETag token
    const unknown = computeCapacityView(input({ capacity: null }));
    expect(unknown.etagClass).toBe("period_boundary");
    expect(unknown.etagClass).not.toBe(pb.etagClass);
    for (const v of [ex, pb, unknown, computeCapacityView(input({ requestsSinceScrape: 3 }))]) expect(v.etagClass).toMatch(/^[A-Za-z0-9_@]+$/);
  });

  it("F6: an unexpected exception maps to UNKNOWN, not scraping_disabled", () => {
    const throwing = { ...state() } as CapacityState;
    Object.defineProperty(throwing, "used", { get() { throw new Error("boom"); }, enumerable: true });
    const o = computeCapacityOutcome(input({ capacity: throwing }));
    expect(o.view).toEqual({ reason: "period_boundary", resetsAt: null, etagClass: "period_boundary" });
    expect(o.staleReason).toBe("period_boundary");
  });
});
