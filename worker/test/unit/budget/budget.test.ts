import { describe, expect, it } from "vitest";
import type { CapacityReason } from "@valuescope/contracts";
import {
  boundaryGuard, ceiling, classLimit, classShareLimit, coldSearchesPerMonth, decideCapacity, decideRefresh,
  DEFAULT_BUDGET_CONFIG, evaluateAutoTrip, headroomTier, inGuardWindow, isCloseOutDue,
  isShadowCandidate, isShadowExpired, isUnderEstimate, meanAbsoluteDriftPct, periodBounds, periodKey,
  proposeRecordsPerPageEstimate, publicResetsAt, deriveCapacityResetsAt, reservationUnits, validateBudgetConfig, shadowExpiryCutoff, shadowWindowStart, usedFraction,
} from "../../../src/domain/budget";
import { DEFAULT_FRESHNESS_POLICY, effectiveSearchWindow } from "../../../src/domain/freshness";
import type { CapacityInput, CapacitySwitches, DriftSample } from "../../../src/domain/budget";

const MIN = 60_000, H = 3_600_000, D = 86_400_000;
const utc = (y: number, m: number, d = 1, h = 0, mi = 0, s = 0, ms = 0): number => Date.UTC(y, m - 1, d, h, mi, s, ms);

describe("capacity arithmetic (section 3)", () => {
  it("ceiling", () => {
    expect(ceiling(5000, 10)).toBe(4500);
    expect(ceiling(5000, 0)).toBe(5000);
    expect(ceiling(5000, 100)).toBe(0);
    expect(ceiling(999, 10)).toBe(899); // floor(899.1)
    expect(ceiling(5000, 101)).toBe(0);
    expect(ceiling(-1, 10)).toBe(0);
    expect(ceiling(5000.5, 10)).toBe(0);
    expect(ceiling(Number.NaN, 10)).toBe(0);
  });

  const table: Array<[number, number, number, number]> = [
    // ceiling, pages, recordsPerPage, expected cold searches
    [4500, 1, 62, 72], [4500, 2, 62, 36], [4500, 3, 62, 24], [4500, 5, 62, 14],
    [4500, 1, 69, 65], [4500, 2, 69, 32], [4500, 3, 69, 21], [4500, 5, 69, 13],
    [4500, 1, 80, 56], [4500, 2, 80, 28], [4500, 3, 80, 18], [4500, 5, 80, 11],
    [5000, 1, 69, 72], [5000, 2, 69, 36], [5000, 3, 69, 24], [5000, 5, 69, 14],
    [4500, 1, 193, 23], [5000, 1, 193, 25],
  ];
  it.each(table)("floor(%i / (%i x %i)) = %i", (c, pages, rpp, expected) => {
    expect(coldSearchesPerMonth(c, pages, rpp)).toBe(expected);
  });
  it("cold searches invalid input is 0", () => {
    expect(coldSearchesPerMonth(4500, 0, 80)).toBe(0);
    expect(coldSearchesPerMonth(4500, 1, 0)).toBe(0);
  });

  it("class share limits 70/90/100 percent of 4,500", () => {
    expect(classShareLimit(4500, 70)).toBe(3150);
    expect(classShareLimit(4500, 90)).toBe(4050);
    expect(classShareLimit(4500, 100)).toBe(4500);
    expect(classShareLimit(4501, 70)).toBe(3150); // floor(3150.7)
    expect(classShareLimit(4500, 101)).toBe(0);
    expect(classShareLimit(4500, 70.5)).toBe(0);
    expect(classLimit(4500, "public_new")).toBe(3150);
    expect(classLimit(4500, "repeat")).toBe(4050);
    expect(classLimit(4500, "curated")).toBe(4500);
    expect(classLimit(4500, "bogus" as never)).toBe(0);
    expect(classLimit(4500, "public_new", { openShareNewPct: 50, openShareRepeatPct: 80 })).toBe(2250);
    // headroom reserved for repeat + curated: at least 1,350
    expect(4500 - classLimit(4500, "public_new")).toBe(1350);
  });

  it("reservation = pages x 80 for 1..5 pages", () => {
    expect([1, 2, 3, 4, 5].map((p) => reservationUnits(p))).toEqual([80, 160, 240, 320, 400]);
    expect(reservationUnits(3, 100)).toBe(300);
  });
  it("reservation honours a provider cap (min) and rejects bad input", () => {
    expect(reservationUnits(3, 80, 100)).toBe(100);
    expect(reservationUnits(1, 80, 100)).toBe(80);
    expect(reservationUnits(1, 80, null)).toBe(80);
    expect(() => reservationUnits(0)).toThrow(RangeError);
    expect(() => reservationUnits(6)).toThrow(RangeError);
    expect(() => reservationUnits(1.5)).toThrow(RangeError);
    expect(() => reservationUnits(1, 0)).toThrow(RangeError);
    expect(() => reservationUnits(1, 80, 0)).toThrow(RangeError);
  });
});

describe("period key and rollover (section 11)", () => {
  it("UTC month key and bounds, last/first millisecond", () => {
    expect(periodKey(utc(2026, 10, 9, 12))).toBe("2026-10");
    expect(periodKey(utc(2026, 11, 1) - 1)).toBe("2026-10");
    expect(periodKey(utc(2026, 11, 1))).toBe("2026-11");
    expect(periodBounds(utc(2026, 10, 31, 23, 59, 59, 999))).toEqual({ periodKey: "2026-10", startsAt: utc(2026, 10), endsAt: utc(2026, 11) });
  });
  it("December rolls to January of the next year", () => {
    expect(periodBounds(utc(2026, 12, 31, 23, 59, 59, 999))).toEqual({ periodKey: "2026-12", startsAt: utc(2026, 12), endsAt: utc(2027, 1) });
    expect(periodKey(utc(2027, 1, 1))).toBe("2027-01");
  });
  it("leap February", () => {
    expect(periodBounds(utc(2028, 2, 29, 12)).endsAt).toBe(utc(2028, 3));
    expect(periodKey(utc(2028, 3, 1) - 1)).toBe("2028-02");
    expect(periodBounds(utc(2027, 2, 28, 12)).endsAt).toBe(utc(2027, 3));
    expect((periodBounds(utc(2028, 2, 10)).endsAt - periodBounds(utc(2028, 2, 10)).startsAt) / D).toBe(29);
    expect((periodBounds(utc(2027, 2, 10)).endsAt - periodBounds(utc(2027, 2, 10)).startsAt) / D).toBe(28);
  });
  it("rejects non-finite input", () => {
    expect(() => periodKey(Number.NaN)).toThrow(RangeError);
    expect(() => periodKey(8.64e15 + 1)).toThrow(RangeError);
  });
});

describe("boundary guard +-30 min", () => {
  const b = utc(2026, 11);
  const cases: Array<[string, number, boolean, number | null]> = [
    ["31 min before", b - 31 * MIN, false, null],
    ["30 min before exactly (blocked)", b - 30 * MIN, true, b + 30 * MIN],
    ["29:59.999 before", b - 30 * MIN + 1, true, b + 30 * MIN],
    ["at boundary", b, true, b + 30 * MIN],
    ["29:59.999 after", b + 30 * MIN - 1, true, b + 30 * MIN],
    ["30 min after exactly (allowed)", b + 30 * MIN, false, null],
  ];
  it.each(cases)("%s", (_n, now, blocked, retryAt) => {
    expect(boundaryGuard(now)).toEqual({ blocked, retryAt });
  });
  it("applies at the start of the month, the year boundary and with a custom guard", () => {
    expect(boundaryGuard(utc(2027, 1, 1, 0, 10)).blocked).toBe(true);
    expect(boundaryGuard(utc(2026, 12, 31, 23, 45)).retryAt).toBe(utc(2027, 1, 1, 0, 30));
    expect(boundaryGuard(utc(2026, 10, 15)).blocked).toBe(false);
    expect(boundaryGuard(b - 45 * MIN, 60).blocked).toBe(true);
  });
  it("fails closed for invalid input", () => {
    expect(boundaryGuard(Number.NaN).blocked).toBe(true);
    expect(boundaryGuard(1e20)).toEqual({ blocked: true, retryAt: null });
    expect(boundaryGuard(-1e20).blocked).toBe(true);
    expect(boundaryGuard(Number.POSITIVE_INFINITY).blocked).toBe(true);
    expect(boundaryGuard(utc(2026, 10, 15), -1).blocked).toBe(true);
  });
  it("inGuardWindow edges", () => {
    expect(inGuardWindow(100 - 5 * MIN, 100, 5)).toBe(true);
    expect(inGuardWindow(100 - 5 * MIN - 1, 100, 5)).toBe(false);
    expect(inGuardWindow(100 + 5 * MIN, 100, 5)).toBe(false);
  });
});

describe("shadow / close-out invalid input (fail closed)", () => {
  const b = utc(2026, 11);
  it("isShadowCandidate shadows on unusable input unless known terminal", () => {
    const bad: Array<[number, number, number]> = [
      [Number.NaN, b, 120], [b, Number.NaN, 120], [b, b, Number.NaN], [b, b, -1], [b, b, 1.5],
      [b, b, Number.POSITIVE_INFINITY], [Number.POSITIVE_INFINITY, b, 120], [Number.NEGATIVE_INFINITY, b, 120],
    ];
    for (const [t, bd, w] of bad) {
      expect(isShadowCandidate(t, bd, true, w)).toBe(true);
      expect(isShadowCandidate(t, bd, undefined as unknown as boolean, w)).toBe(true);
      expect(isShadowCandidate(t, bd, false, w)).toBe(false);
    }
  });
  it("isShadowExpired is false unless TTL is a positive integer and both times are finite", () => {
    const created = utc(2026, 11);
    const now = created + 100 * D;
    expect(isShadowExpired(created, now, 24)).toBe(true);
    for (const ttl of [-1, 0, 1.5, Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) {
      expect(isShadowExpired(created, now, ttl)).toBe(false);
    }
    expect(isShadowExpired(Number.NaN, now)).toBe(false);
    expect(isShadowExpired(created, Number.NaN)).toBe(false);
    expect(isShadowExpired(created, Number.POSITIVE_INFINITY)).toBe(false);
  });
  it("isCloseOutDue is false for invalid input", () => {
    expect(isCloseOutDue(Number.NaN, b)).toBe(false);
    expect(isCloseOutDue(b + D, Number.NaN)).toBe(false);
    expect(isCloseOutDue(b + D, b, -30)).toBe(false);
    expect(isCloseOutDue(b + D, b, Number.NaN)).toBe(false);
    expect(isCloseOutDue(Number.POSITIVE_INFINITY, b)).toBe(false);
    expect(isCloseOutDue(b + D, b)).toBe(true);
  });
  it("SQL-bound cutoffs throw instead of returning garbage", () => {
    expect(() => shadowWindowStart(Number.NaN)).toThrow(RangeError);
    expect(() => shadowWindowStart(b, -1)).toThrow(RangeError);
    expect(() => shadowExpiryCutoff(Number.NaN)).toThrow(RangeError);
    expect(() => shadowExpiryCutoff(b, -24)).toThrow(RangeError);
    expect(() => shadowExpiryCutoff(b, 0)).toThrow(RangeError);
  });
  it("inGuardWindow treats invalid input as inside the guard", () => {
    expect(inGuardWindow(Number.NaN, b, 30)).toBe(true);
    expect(inGuardWindow(b, Number.NaN, 30)).toBe(true);
    expect(inGuardWindow(b - 5 * D, b, -1)).toBe(true);
    expect(inGuardWindow(b - 5 * D, b, 30)).toBe(false);
  });
});

describe("shadow window, TTL and close-out", () => {
  const b = utc(2026, 11);
  it("120 minute window is inclusive and requires a non-terminal snapshot", () => {
    expect(shadowWindowStart(b)).toBe(b - 2 * H);
    expect(isShadowCandidate(b - 2 * H, b, true)).toBe(true);
    expect(isShadowCandidate(b - 2 * H - 1, b, true)).toBe(false);
    expect(isShadowCandidate(b - 2 * H, b, false)).toBe(false);
    expect(isShadowCandidate(b - 31 * MIN, b, true)).toBe(true);
  });
  it("24 h TTL expires at exactly 24 h", () => {
    const created = utc(2026, 11, 1, 0, 0);
    expect(shadowExpiryCutoff(created + 24 * H)).toBe(created);
    expect(isShadowExpired(created, created + 24 * H)).toBe(true);
    expect(isShadowExpired(created, created + 24 * H - 1)).toBe(false);
  });
  it("close-out due at ends_at + guard", () => {
    expect(isCloseOutDue(b + 30 * MIN - 1, b)).toBe(false);
    expect(isCloseOutDue(b + 30 * MIN, b)).toBe(true);
  });
});

describe("decideCapacity (L3 with refusal classification)", () => {
  const now = utc(2026, 10, 15);
  const on: CapacitySwitches = { configEnabled: true, runtimeEnabled: true, externalTrip: false, periodTripped: false, shadowsDone: true };
  const base: CapacityInput = {
    now, units: 80, queryClass: "curated", switches: on, used: 0,
    period: { startsAt: utc(2026, 10), endsAt: utc(2026, 11), ceiling: 4500 },
  };
  const next = utc(2026, 11);
  const reasonOf = (i: CapacityInput): CapacityReason | "ok" => { const d = decideCapacity(i); return d.ok ? "ok" : d.reason; };

  it("doc worked example: used 4,430 refuses a curated 1-page reservation", () => {
    expect(decideCapacity({ ...base, used: 4430 })).toEqual({ ok: false, reason: "allowance_exhausted", resetsAt: next });
  });
  it("doc worked example: used 4,400 admits curated, refuses repeat (4,050) and public_new (3,150)", () => {
    expect(decideCapacity({ ...base, used: 4400 })).toEqual({ ok: true, classLimit: 4500, usedAfter: 4480 });
    expect(reasonOf({ ...base, used: 4400, queryClass: "repeat" })).toBe("headroom_reserved"); // 4,480 <= 4,500 but > 4,050
    expect(reasonOf({ ...base, used: 4400, queryClass: "public_new" })).toBe("headroom_reserved"); // > 3,150
  });
  it("equality at ceiling admits, +1 refuses", () => {
    expect(reasonOf({ ...base, used: 4420 })).toBe("ok"); // 4,500 exactly
    expect(reasonOf({ ...base, used: 4421 })).toBe("allowance_exhausted");
  });
  it.each([
    ["public_new", 3150, 3070, 3071],
    ["repeat", 4050, 3970, 3971],
    ["curated", 4500, 4420, 4421],
  ] as const)("class %s equality at limit %i", (cls, _limit, usedOk, usedNo) => {
    expect(reasonOf({ ...base, queryClass: cls, used: usedOk })).toBe("ok");
    expect(reasonOf({ ...base, queryClass: cls, used: usedNo })).toBe(cls === "curated" ? "allowance_exhausted" : "headroom_reserved");
  });
  it("headroom_reserved when under ceiling but over class share", () => {
    expect(decideCapacity({ ...base, queryClass: "public_new", used: 3100 })).toEqual({ ok: false, reason: "headroom_reserved", resetsAt: next });
  });
  it("mid-month rollover resets are the next period start", () => {
    const d = decideCapacity({ ...base, used: 4500 });
    expect(d.ok).toBe(false);
    if (!d.ok) expect(d.resetsAt).toBe(utc(2026, 11));
  });
  it("unknown or off switches fail closed with scraping_disabled", () => {
    const keys: Array<keyof CapacitySwitches> = ["configEnabled", "runtimeEnabled", "externalTrip", "periodTripped", "shadowsDone"];
    for (const k of keys) {
      if (k !== "shadowsDone") expect(reasonOf({ ...base, switches: { ...on, [k]: null } })).toBe("scraping_disabled");
    }
    expect(reasonOf({ ...base, switches: { ...on, configEnabled: false } })).toBe("scraping_disabled");
    expect(reasonOf({ ...base, switches: { ...on, runtimeEnabled: false } })).toBe("scraping_disabled");
    expect(reasonOf({ ...base, switches: { ...on, externalTrip: true } })).toBe("scraping_disabled");
    expect(reasonOf({ ...base, switches: { ...on, periodTripped: true } })).toBe("scraping_disabled");
  });
  it("shadows not done or unknown -> period_boundary", () => {
    expect(reasonOf({ ...base, switches: { ...on, shadowsDone: false } })).toBe("period_boundary");
    expect(reasonOf({ ...base, switches: { ...on, shadowsDone: null } })).toBe("period_boundary");
  });
  it("inside the guard -> period_boundary with resetsAt = boundary + 30 min", () => {
    const early = utc(2026, 10, 31, 23, 40);
    expect(decideCapacity({ ...base, now: early })).toEqual({ ok: false, reason: "period_boundary", resetsAt: utc(2026, 11, 1, 0, 30) });
    const late = utc(2026, 10, 1, 0, 10);
    expect(decideCapacity({ ...base, now: late })).toEqual({ ok: false, reason: "period_boundary", resetsAt: utc(2026, 10, 1, 0, 30) });
    expect(reasonOf({ ...base, now: utc(2026, 10, 1, 0, 30) })).toBe("ok");
    expect(reasonOf({ ...base, now: utc(2026, 10, 31, 23, 30) })).toBe("period_boundary");
    expect(reasonOf({ ...base, now: utc(2026, 10, 31, 23, 29, 59, 999) })).toBe("ok");
  });
  it("a period row that does not contain now is refused", () => {
    expect(reasonOf({ ...base, now: utc(2026, 11, 20) })).toBe("period_boundary");
  });
  it("unknown usage or invalid units fail closed", () => {
    expect(reasonOf({ ...base, used: null })).toBe("allowance_exhausted");
    expect(reasonOf({ ...base, used: Number.NaN })).toBe("allowance_exhausted");
    expect(reasonOf({ ...base, used: -1 })).toBe("allowance_exhausted");
    expect(reasonOf({ ...base, units: 0 })).toBe("allowance_exhausted");
    expect(reasonOf({ ...base, units: 1.5 })).toBe("allowance_exhausted");
    expect(reasonOf({ ...base, period: { ...base.period, ceiling: Number.NaN } })).toBe("allowance_exhausted");
  });
  it("class limit is computed from the period ceiling and never exceeds it", () => {
    expect(decideCapacity({ ...base, queryClass: "repeat", used: 3970 })).toEqual({ ok: true, classLimit: 4050, usedAfter: 4050 });
    const small = { ...base, period: { ...base.period, ceiling: 100 }, queryClass: "curated" as const };
    expect(reasonOf({ ...small, units: 100 })).toBe("ok");
    expect(reasonOf({ ...small, units: 101 })).toBe("allowance_exhausted");
  });
  it("switch off and inside the guard at once: scraping_disabled wins (L3 classification order)", () => {
    const inGuard = utc(2026, 10, 31, 23, 40);
    expect(reasonOf({ ...base, now: inGuard, switches: { ...on, runtimeEnabled: false } })).toBe("scraping_disabled");
    expect(reasonOf({ ...base, now: inGuard, switches: { ...on, shadowsDone: false } })).toBe("period_boundary");
  });
  it("units Infinity / MAX_SAFE_INTEGER / negative never admit", () => {
    for (const units of [Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER, -80, Number.NEGATIVE_INFINITY, Number.NaN]) {
      expect(reasonOf({ ...base, units })).toBe("allowance_exhausted");
    }
    expect(reasonOf({ ...base, used: Number.POSITIVE_INFINITY })).toBe("allowance_exhausted");
  });
  it("period row with startsAt > now is refused", () => {
    expect(reasonOf({ ...base, period: { ...base.period, startsAt: utc(2026, 11), endsAt: utc(2026, 12) } })).toBe("period_boundary");
  });
  it("refusals never return a non-finite resetsAt", () => {
    const resets = (i: CapacityInput): number => { const d = decideCapacity(i); if (d.ok) throw new Error("admitted"); return d.resetsAt; };
    const nan = Number.NaN;
    const cases: CapacityInput[] = [
      { ...base, now: nan },
      { ...base, now: nan, period: { ...base.period, endsAt: nan } },
      { ...base, period: { ...base.period, startsAt: nan } },
      { ...base, period: { ...base.period, endsAt: nan } },
      { ...base, now: nan, switches: { ...on, runtimeEnabled: null } },
      { ...base, now: nan, period: { ...base.period, startsAt: nan, endsAt: nan } },
      { ...base, now: Number.POSITIVE_INFINITY, period: { ...base.period, endsAt: Number.POSITIVE_INFINITY } },
    ];
    for (const c of cases) expect(Number.isFinite(resets(c))).toBe(true);
    expect(resets({ ...base, now: nan })).toBe(utc(2026, 11)); // endsAt of the row
    expect(resets({ ...base, period: { ...base.period, endsAt: nan }, switches: { ...on, runtimeEnabled: false } })).toBe(utc(2026, 11)); // month after now
    expect(resets({ ...base, now: nan, period: { ...base.period, endsAt: nan } })).toBe(0);
  });
  it("does not mutate inputs", () => {
    const frozen = Object.freeze({ ...base, switches: Object.freeze({ ...on }), period: Object.freeze({ ...base.period }) });
    expect(() => decideCapacity(frozen)).not.toThrow();
  });
});

describe("decideRefresh tier table (section 8.3)", () => {
  const r = (ageState: "fresh" | "stale" | "expired", f: number | null, req: number, curated: boolean, refusal?: CapacityReason | null) =>
    decideRefresh({ ageState, usedFraction: f, requestsSinceScrape: req, curated, ...(refusal === undefined ? {} : { capacityRefusal: refusal }) });
  const REFRESH = { action: "refresh", staleReason: null };

  it("fresh is always served", () => {
    expect(r("fresh", 0, 99, true)).toEqual({ action: "serve_cached", staleReason: null });
  });
  it.each(["stale", "expired"] as const)("normal tier (%s)", (age) => {
    expect(r(age, 0.79, 2, false)).toEqual({ action: "serve_cached", staleReason: "low_demand" });
    expect(r(age, 0.79, 3, false)).toEqual(REFRESH);
    expect(r(age, 0, 0, true)).toEqual(REFRESH);
    expect(r(age, 0.7999, 3, false)).toEqual(REFRESH);
  });
  it.each(["stale", "expired"] as const)("low tier 0.80 .. <0.90 (%s)", (age) => {
    expect(r(age, 0.8, 9, false)).toEqual({ action: "serve_cached", staleReason: "low_demand" });
    expect(r(age, 0.8, 10, false)).toEqual(REFRESH);
    expect(r(age, 0.89, 10, false)).toEqual(REFRESH);
    expect(r(age, 0.89, 3, false)).toEqual({ action: "serve_cached", staleReason: "low_demand" });
    expect(r(age, 0.85, 0, true)).toEqual(REFRESH);
  });
  it.each(["stale", "expired"] as const)("critical tier >= 0.90: curated only (%s)", (age) => {
    expect(r(age, 0.9, 1000, false)).toEqual({ action: "serve_cached", staleReason: "headroom_reserved" });
    expect(r(age, 0.99, 1000, false)).toEqual({ action: "serve_cached", staleReason: "headroom_reserved" });
    expect(r(age, 0.9, 0, true)).toEqual(REFRESH);
  });
  it("capacity refusal (exhausted / tripped / disabled / boundary) is never, even for curated", () => {
    for (const reason of ["allowance_exhausted", "scraping_disabled", "period_boundary", "headroom_reserved"] as const) {
      expect(r("expired", 0.1, 99, true, reason)).toEqual({ action: "serve_cached", staleReason: reason });
    }
  });
  it("unknown usage fails closed", () => {
    expect(r("stale", null, 99, true)).toEqual({ action: "serve_cached", staleReason: "headroom_reserved" });
    expect(r("stale", Number.NaN, 99, true).action).toBe("serve_cached");
    expect(r("stale", -0.1, 99, true).action).toBe("serve_cached");
  });
  it("invalid request counter counts as zero; custom thresholds are honoured", () => {
    expect(r("stale", 0.1, Number.NaN, false).action).toBe("serve_cached");
    expect(decideRefresh({ ageState: "stale", usedFraction: 0.5, requestsSinceScrape: 1, curated: false,
      config: { refreshMinRequestsNormal: 1, refreshMinRequestsLow: 5, lowHeadroomUsedFraction: 0.5 } }).action).toBe("serve_cached");
    expect(decideRefresh({ ageState: "stale", usedFraction: 0.5, requestsSinceScrape: 5, curated: false,
      config: { refreshMinRequestsNormal: 1, refreshMinRequestsLow: 5, lowHeadroomUsedFraction: 0.5 } }).action).toBe("refresh");
  });
  it("only curated === true and known age states refresh", () => {
    for (const curated of [1, "yes", {}, "true"] as unknown as boolean[]) {
      expect(decideRefresh({ ageState: "stale", usedFraction: 0.95, requestsSinceScrape: 0, curated }).action).toBe("serve_cached");
    }
    for (const ageState of (["bogus", undefined, null, ""] as unknown[]) as Array<"stale">) {
      expect(decideRefresh({ ageState, usedFraction: 0.1, requestsSinceScrape: 99, curated: true }).action).toBe("serve_cached");
    }
  });
  it("refresh minimum requests of 0 is invalid (a threshold of 0 would refresh on no demand)", () => {
    const cfg = { refreshMinRequestsNormal: 0, refreshMinRequestsLow: 10, lowHeadroomUsedFraction: 0.8 };
    expect(decideRefresh({ ageState: "stale", usedFraction: 0.1, requestsSinceScrape: 0, curated: false, config: cfg }).action).toBe("serve_cached");
    expect(decideRefresh({ ageState: "stale", usedFraction: 0.85, requestsSinceScrape: 0, curated: false,
      config: { ...cfg, refreshMinRequestsNormal: 3, refreshMinRequestsLow: 0 } }).action).toBe("serve_cached");
  });
  it("headroomTier with an invalid low threshold is null", () => {
    for (const t of [Number.NaN, -1, 0, 0.95, Number.POSITIVE_INFINITY]) expect(headroomTier(0.1, t)).toBeNull();
  });
  it("invalid config numbers fail closed (decideRefresh)", () => {
    const good = { refreshMinRequestsNormal: 3, refreshMinRequestsLow: 10, lowHeadroomUsedFraction: 0.8 };
    const bad = [
      { ...good, refreshMinRequestsNormal: Number.NaN }, { ...good, refreshMinRequestsNormal: -1 },
      { ...good, refreshMinRequestsLow: Number.NaN }, { ...good, refreshMinRequestsLow: -1 },
      { ...good, lowHeadroomUsedFraction: Number.NaN }, { ...good, lowHeadroomUsedFraction: -0.1 },
      { ...good, lowHeadroomUsedFraction: 0 }, { ...good, lowHeadroomUsedFraction: 0.95 },
    ];
    for (const config of bad) {
      expect(decideRefresh({ ageState: "stale", usedFraction: 0.1, requestsSinceScrape: 1000, curated: true, config }).action).toBe("serve_cached");
    }
    expect(decideRefresh({ ageState: "stale", usedFraction: 0.1, requestsSinceScrape: 3, curated: false, config: good }).action).toBe("refresh");
  });
  it("headroomTier and usedFraction", () => {
    expect(headroomTier(0.7999)).toBe("normal");
    expect(headroomTier(0.8)).toBe("low");
    expect(headroomTier(0.9)).toBe("critical");
    expect(headroomTier(null)).toBeNull();
    expect(usedFraction(3600, 4500)).toBe(0.8);
    expect(headroomTier(usedFraction(3600, 4500))).toBe("low");
    expect(headroomTier(usedFraction(4050, 4500))).toBe("critical");
    expect(usedFraction(1, 0)).toBeNull();
    expect(usedFraction(-1, 4500)).toBeNull();
  });
});

describe("effectiveSearchWindow (rule SX)", () => {
  const std = { freshMs: 7 * D, staleMs: 90 * D };
  it("normal search uses 7 d / 90 d", () => {
    expect(effectiveSearchWindow(DEFAULT_FRESHNESS_POLICY, { productsTotal: 10, anyPageFetchedEmpty: false })).toEqual(std);
  });
  it("empty search or a fetched_empty page shortens to 24 h / 48 h", () => {
    expect(effectiveSearchWindow(DEFAULT_FRESHNESS_POLICY, { productsTotal: 0, anyPageFetchedEmpty: false })).toEqual({ freshMs: 24 * H, staleMs: 48 * H });
    expect(effectiveSearchWindow(DEFAULT_FRESHNESS_POLICY, { productsTotal: 5, anyPageFetchedEmpty: true })).toEqual({ freshMs: 24 * H, staleMs: 48 * H });
    expect(effectiveSearchWindow(DEFAULT_FRESHNESS_POLICY, { productsTotal: 0, anyPageFetchedEmpty: true })).toEqual({ freshMs: 24 * H, staleMs: 48 * H });
  });
  it("never lengthens a shorter list window", () => {
    const p = { ...DEFAULT_FRESHNESS_POLICY, searchList: { freshMs: 2 * H, staleMs: 10 * H } };
    expect(effectiveSearchWindow(p, { productsTotal: 0, anyPageFetchedEmpty: false })).toEqual({ freshMs: 2 * H, staleMs: 10 * H });
  });
});

describe("drift and auto-trip (sections 7, 10)", () => {
  const ok = { allowance: 5000, ceiling: 4500, used: 100, uncertain: 0, recentDrift: [] as DriftSample[] };
  const s = (est: number, got: number): DriftSample => ({ unitsEstimated: est, unitsConsumed: got });
  const five = (got: number): DriftSample[] => Array.from({ length: 5 }, () => s(80, got));

  it("drift math and under-estimate", () => {
    expect(meanAbsoluteDriftPct([s(80, 100), s(80, 60)])).toBe(25);
    expect(meanAbsoluteDriftPct([])).toBeNull();
    expect(meanAbsoluteDriftPct([s(0, 5)])).toBeNull();
    expect(isUnderEstimate(s(80, 81))).toBe(true);
    expect(isUnderEstimate(s(80, 80))).toBe(false);
    expect(isUnderEstimate(s(80, 69))).toBe(false);
  });
  it("healthy state does not trip", () => {
    expect(evaluateAutoTrip(ok)).toEqual({ trip: false, reasons: [] });
  });
  it("(a) uncertain strictly above 10 percent of the allowance (500)", () => {
    expect(evaluateAutoTrip({ ...ok, uncertain: 500 }).trip).toBe(false);
    expect(evaluateAutoTrip({ ...ok, uncertain: 501 })).toEqual({ trip: true, reasons: ["uncertain_too_high"] });
  });
  it("(b) mean drift of the last 5 strictly above 25 percent", () => {
    expect(evaluateAutoTrip({ ...ok, recentDrift: five(100) }).trip).toBe(false); // exactly 25
    expect(evaluateAutoTrip({ ...ok, recentDrift: five(101) })).toEqual({ trip: true, reasons: ["drift_too_high"] });
    expect(evaluateAutoTrip({ ...ok, recentDrift: five(59) }).reasons).toEqual(["drift_too_high"]); // 26.25 below
    expect(evaluateAutoTrip({ ...ok, recentDrift: five(60) }).trip).toBe(false); // 25 below, exactly
  });
  it("(b) uses only the newest 5 samples", () => {
    expect(evaluateAutoTrip({ ...ok, recentDrift: [...five(80), s(80, 400)] }).trip).toBe(false); // 6th ignored
    expect(evaluateAutoTrip({ ...ok, recentDrift: [s(80, 400), ...five(80)] }).trip).toBe(true); // newest of 6 counts: 400% / 5 = 80
  });
  it("(b) fewer than 5 samples never trip on drift", () => {
    expect(evaluateAutoTrip({ ...ok, recentDrift: [s(80, 400), s(80, 400), s(80, 400), s(80, 400)] }).trip).toBe(false);
  });
  it("invalid config numbers fail closed (auto-trip)", () => {
    for (const config of [
      { uncertainTripPct: Number.NaN, driftTripPct: 25 }, { uncertainTripPct: -1, driftTripPct: 25 },
      { uncertainTripPct: 101, driftTripPct: 25 }, { uncertainTripPct: 10, driftTripPct: Number.NaN },
      { uncertainTripPct: 10, driftTripPct: -5 }, { uncertainTripPct: 10, driftTripPct: Number.POSITIVE_INFINITY },
    ]) {
      expect(evaluateAutoTrip({ ...ok, config })).toEqual({ trip: true, reasons: ["unknown_state"] });
    }
  });
  it("(c) used >= allowance", () => {
    expect(evaluateAutoTrip({ ...ok, used: 4999 }).trip).toBe(false);
    expect(evaluateAutoTrip({ ...ok, used: 5000 })).toEqual({ trip: true, reasons: ["used_reached_allowance"] });
  });
  it("(d) manual reconcile above the ceiling", () => {
    expect(evaluateAutoTrip({ ...ok, manualReconcileConsumed: 4500 }).trip).toBe(false);
    expect(evaluateAutoTrip({ ...ok, manualReconcileConsumed: 4501 })).toEqual({ trip: true, reasons: ["reconcile_above_ceiling"] });
    expect(evaluateAutoTrip({ ...ok, manualReconcileConsumed: null }).trip).toBe(false);
  });
  it("multiple reasons accumulate; unusable numbers fail closed", () => {
    expect(evaluateAutoTrip({ ...ok, used: 5000, uncertain: 600 }).reasons).toEqual(["uncertain_too_high", "used_reached_allowance"]);
    expect(evaluateAutoTrip({ ...ok, used: Number.NaN })).toEqual({ trip: true, reasons: ["unknown_state"] });
    expect(evaluateAutoTrip({ ...ok, recentDrift: [s(0, 1), s(80, 80), s(80, 80), s(80, 80), s(80, 80)] }).reasons).toEqual(["unknown_state"]);
  });
  it("malformed drift input does not throw and fails closed", () => {
    expect(evaluateAutoTrip({ ...ok, recentDrift: undefined as unknown as DriftSample[] })).toEqual({ trip: true, reasons: ["unknown_state"] });
    expect(evaluateAutoTrip({ ...ok, recentDrift: "abc" as unknown as DriftSample[] })).toEqual({ trip: true, reasons: ["unknown_state"] });
    const withNull = [null, s(80, 80), s(80, 80), s(80, 80), s(80, 80)] as unknown as DriftSample[];
    expect(evaluateAutoTrip({ ...ok, recentDrift: withNull }).reasons).toEqual(["unknown_state"]);
    expect(meanAbsoluteDriftPct(undefined as unknown as DriftSample[])).toBeNull();
  });
  it("isUnderEstimate alerts on unusable numbers", () => {
    expect(isUnderEstimate(s(Number.NaN, 5))).toBe(true);
    expect(isUnderEstimate(s(80, Number.NaN))).toBe(true);
    expect(isUnderEstimate(s(0, 0))).toBe(true);
    expect(isUnderEstimate(null as unknown as DriftSample)).toBe(true);
  });
  it("records-per-page auto-tune proposal", () => {
    expect(proposeRecordsPerPageEstimate(69, 80)).toEqual({ proposed: 76, autoApply: false });
    expect(proposeRecordsPerPageEstimate(80, 80)).toEqual({ proposed: 88, autoApply: true });
    expect(proposeRecordsPerPageEstimate(0, 80)).toBeNull();
  });
});

describe("defaults match section 4", () => {
  it("values", () => {
    expect(DEFAULT_BUDGET_CONFIG).toMatchObject({
      allowance: 5000, safetyMarginPct: 10, recordsPerPageEstimate: 80, maxPages: 3, openShareNewPct: 70, openShareRepeatPct: 90,
      refreshMinRequestsNormal: 3, refreshMinRequestsLow: 10, lowHeadroomUsedFraction: 0.8, boundaryGuardMin: 30,
      uncertainTripPct: 10, boundaryShadowWindowMin: 120, boundaryShadowTtlH: 24, driftTripPct: 25,
    });
    expect(ceiling(DEFAULT_BUDGET_CONFIG.allowance, DEFAULT_BUDGET_CONFIG.safetyMarginPct)).toBe(4500);
  });
});

describe("validateBudgetConfig", () => {
  const D0 = DEFAULT_BUDGET_CONFIG;
  const errs = (c: Partial<typeof D0>, o?: { jobDeadlineMin?: number }): readonly string[] => {
    const r = validateBudgetConfig({ ...D0, ...c }, o);
    return r.ok ? [] : r.errors;
  };
  it("defaults pass and nothing throws on garbage", () => {
    expect(validateBudgetConfig(D0)).toEqual({ ok: true });
    expect(() => validateBudgetConfig(undefined as never)).not.toThrow();
    expect(validateBudgetConfig(null as never).ok).toBe(false);
  });
  const bad: Array<[string, Partial<typeof D0>, string]> = [
    ["allowance 0", { allowance: 0 }, "allowance: must be an integer > 0"],
    ["allowance NaN", { allowance: Number.NaN }, "allowance: must be a finite number"],
    ["allowance fraction", { allowance: 5000.5 }, "allowance: must be an integer > 0"],
    ["margin -1", { safetyMarginPct: -1 }, "safetyMarginPct: must be an integer in [0, 50]"],
    ["margin 51", { safetyMarginPct: 51 }, "safetyMarginPct: must be an integer in [0, 50]"],
    ["margin fraction", { safetyMarginPct: 10.5 }, "safetyMarginPct: must be an integer in [0, 50]"],
    ["ceiling 0", { allowance: 1, safetyMarginPct: 50 }, "ceiling: derived ceiling must be > 0 and <= allowance"],
    ["rpp 0", { recordsPerPageEstimate: 0 }, "recordsPerPageEstimate: must be an integer > 0"],
    ["rpp fraction", { recordsPerPageEstimate: 80.5 }, "recordsPerPageEstimate: must be an integer > 0"],
    ["maxPages 0", { maxPages: 0 }, "maxPages: must be an integer in [1, 5]"],
    ["maxPages 6", { maxPages: 6 }, "maxPages: must be an integer in [1, 5]"],
    ["new share 0", { openShareNewPct: 0 }, "openShareNewPct: must be an integer in (0, 100]"],
    ["new share 101", { openShareNewPct: 101 }, "openShareNewPct: must be an integer in (0, 100]"],
    ["repeat share 0", { openShareRepeatPct: 0 }, "openShareRepeatPct: must be an integer in (0, 100]"],
    ["repeat share 101", { openShareRepeatPct: 101 }, "openShareRepeatPct: must be an integer in (0, 100]"],
    ["shares decreasing", { openShareNewPct: 95, openShareRepeatPct: 90 }, "openShareRepeatPct: must be >= openShareNewPct (shares must not decrease across public_new, repeat, curated=100)"],
    ["min normal 0", { refreshMinRequestsNormal: 0 }, "refreshMinRequestsNormal: must be an integer >= 1"],
    ["min low 0", { refreshMinRequestsLow: 0 }, "refreshMinRequestsLow: must be an integer >= 1"],
    ["min low fraction", { refreshMinRequestsLow: 1.5 }, "refreshMinRequestsLow: must be an integer >= 1"],
    ["low fraction 0", { lowHeadroomUsedFraction: 0 }, "lowHeadroomUsedFraction: must be in (0, 0.9]"],
    ["low fraction 0.91", { lowHeadroomUsedFraction: 0.91 }, "lowHeadroomUsedFraction: must be in (0, 0.9]"],
    ["guard 0", { boundaryGuardMin: 0 }, "boundaryGuardMin: must be an integer > 0"],
    ["window 0", { boundaryShadowWindowMin: 0 }, "boundaryShadowWindowMin: must be an integer > 0"],
    ["ttl 0", { boundaryShadowTtlH: 0 }, "boundaryShadowTtlH: must be an integer > 0"],
    ["uncertain -1", { uncertainTripPct: -1 }, "uncertainTripPct: must be in [0, 100]"],
    ["uncertain 101", { uncertainTripPct: 101 }, "uncertainTripPct: must be in [0, 100]"],
    ["drift -1", { driftTripPct: -1 }, "driftTripPct: must be in [0, 100]"],
    ["drift Infinity", { driftTripPct: Number.POSITIVE_INFINITY }, "driftTripPct: must be a finite number"],
  ];
  it.each(bad)("%s fails", (_n, patch, message) => {
    expect(errs(patch)).toContain(message);
  });
  it("accepts the edges: margin 0 and 50, shares 100, uncertain/drift 0 and 100, fraction 0.9", () => {
    expect(validateBudgetConfig({ ...D0, safetyMarginPct: 0 }).ok).toBe(true);
    expect(validateBudgetConfig({ ...D0, safetyMarginPct: 50 }).ok).toBe(true);
    expect(validateBudgetConfig({ ...D0, openShareNewPct: 100, openShareRepeatPct: 100 }).ok).toBe(true);
    expect(validateBudgetConfig({ ...D0, uncertainTripPct: 0, driftTripPct: 100 }).ok).toBe(true);
    expect(validateBudgetConfig({ ...D0, lowHeadroomUsedFraction: 0.9 }).ok).toBe(true);
  });
  it("shadow window must be >= jobDeadline + 2 x guard (exactly 90 passes, 89 fails; default 120 passes)", () => {
    expect(validateBudgetConfig({ ...D0, boundaryShadowWindowMin: 90 }).ok).toBe(true);
    expect(errs({ boundaryShadowWindowMin: 89 })).toEqual(["boundaryShadowWindowMin: must be >= jobDeadlineMin + 2 * boundaryGuardMin (90)"]);
    expect(validateBudgetConfig({ ...D0, boundaryGuardMin: 45, boundaryShadowWindowMin: 120 }).ok).toBe(true); // 30 + 90
    expect(errs({ boundaryGuardMin: 46, boundaryShadowWindowMin: 120 })).toEqual(["boundaryShadowWindowMin: must be >= jobDeadlineMin + 2 * boundaryGuardMin (122)"]);
    expect(validateBudgetConfig({ ...D0, boundaryShadowWindowMin: 140 }, { jobDeadlineMin: 80 }).ok).toBe(true);
    expect(validateBudgetConfig({ ...D0, boundaryShadowWindowMin: 139 }, { jobDeadlineMin: 80 }).ok).toBe(false);
    expect(errs({}, { jobDeadlineMin: 0 })).toContain("jobDeadlineMin: must be an integer > 0");
  });
  it("integer checks are safe-integer checks", () => {
    expect(errs({ allowance: 2 ** 60 })).toContain("allowance: must be an integer > 0");
    expect(errs({ allowance: 2 ** 53 })).toContain("allowance: must be an integer > 0");
    expect(errs({ boundaryShadowTtlH: 2 ** 60 })).toContain("boundaryShadowTtlH: must be an integer > 0");
    expect(errs({ allowance: 2 ** 53 - 1 })).not.toContain("allowance: must be an integer > 0");
  });
  it("every required field: missing, undefined, wrong type, null and Infinity are rejected", () => {
    for (const k of Object.keys(D0) as Array<keyof typeof D0>) {
      const missing: Record<string, unknown> = { ...D0 };
      delete missing[k];
      for (const patch of [missing, { ...D0, [k]: undefined }, { ...D0, [k]: "5" }, { ...D0, [k]: null }, { ...D0, [k]: Number.POSITIVE_INFINITY }]) {
        const r = validateBudgetConfig(patch as never);
        expect(r.ok, `${String(k)} ${JSON.stringify(patch[k])}`).toBe(false);
        if (!r.ok) expect(r.errors.some((e) => e.startsWith(`${String(k)}:`))).toBe(true);
      }
    }
  });
  it("unknown extra fields are accepted; a misspelt required field is caught as missing", () => {
    expect(validateBudgetConfig({ ...D0, somethingElse: 1 } as never).ok).toBe(true);
    const { allowance, ...rest } = D0;
    const r = validateBudgetConfig({ ...rest, allowence: allowance } as never);
    expect(r).toEqual({ ok: false, errors: expect.arrayContaining(["allowance: must be a finite number"]) });
  });
  it("jobDeadlineMin NaN / null / 0 / negative are rejected", () => {
    for (const v of [Number.NaN, 0, -30, 1.5]) {
      expect(errs({}, { jobDeadlineMin: v })).toContain("jobDeadlineMin: must be an integer > 0");
    }
    expect(errs({}, { jobDeadlineMin: null as unknown as number })).toContain("jobDeadlineMin: must be an integer > 0");
  });
  it("low headroom must need at least as many requests as normal", () => {
    expect(errs({ refreshMinRequestsNormal: 5, refreshMinRequestsLow: 4 })).toEqual([
      "refreshMinRequestsLow: must be >= refreshMinRequestsNormal (low headroom is stricter, section 8.3)",
    ]);
    expect(validateBudgetConfig({ ...D0, refreshMinRequestsNormal: 5, refreshMinRequestsLow: 5 }).ok).toBe(true);
  });
  it("collects several errors at once", () => {
    expect(errs({ allowance: 0, boundaryGuardMin: 0, boundaryShadowTtlH: -1 }).length).toBeGreaterThanOrEqual(3);
  });
});

describe("publicResetsAt", () => {
  const now = utc(2026, 10, 15);
  it("future finite reset becomes an ISO string", () => {
    expect(publicResetsAt(utc(2026, 11), now)).toBe("2026-11-01T00:00:00.000Z");
    expect(publicResetsAt(now + 1, now)).toBe("2026-10-15T00:00:00.001Z");
  });
  it("null for equal, past, 0, NaN and infinities", () => {
    expect(publicResetsAt(now, now)).toBeNull();
    expect(publicResetsAt(now - 1, now)).toBeNull();
    expect(publicResetsAt(0, now)).toBeNull();
    expect(publicResetsAt(Number.NaN, now)).toBeNull();
    expect(publicResetsAt(utc(2026, 11), Number.NaN)).toBeNull();
    expect(publicResetsAt(Number.POSITIVE_INFINITY, now)).toBeNull();
    expect(publicResetsAt(utc(2026, 11), Number.NEGATIVE_INFINITY)).toBeNull();
    expect(publicResetsAt(1e20, now)).toBeNull();
  });
  it("requires now > 0 and a four-digit-year reset", () => {
    expect(publicResetsAt(0, -1)).toBeNull();
    expect(publicResetsAt(5, 0)).toBeNull();
    expect(publicResetsAt(1000, -5)).toBeNull();
    expect(publicResetsAt(8.64e15, 0)).toBeNull();
    expect(publicResetsAt(8.64e15, now)).toBeNull();
    expect(publicResetsAt(253402300799999, now)).toBe("9999-12-31T23:59:59.999Z");
    expect(publicResetsAt(253402300800000, now)).toBeNull();
  });
});

describe("deriveCapacityResetsAt (derived public capacity reset)", () => {
  it("allowance_exhausted resets at the next UTC month start, across year end and leap February", () => {
    expect(deriveCapacityResetsAt("allowance_exhausted", utc(2026, 5, 17), utc(2026, 5, 18))).toBe("2026-06-01T00:00:00.000Z");
    expect(deriveCapacityResetsAt("allowance_exhausted", utc(2026, 12, 31, 23, 59), utc(2026, 12, 31, 23, 59, 30))).toBe("2027-01-01T00:00:00.000Z");
    expect(deriveCapacityResetsAt("allowance_exhausted", utc(2028, 2, 29), utc(2028, 2, 29, 1))).toBe("2028-03-01T00:00:00.000Z");
  });
  it("period_boundary resets at boundary + guard on either side; mid-period (shadow pending) has none", () => {
    const g = 30;
    expect(deriveCapacityResetsAt("period_boundary", utc(2026, 6, 1, 0, 10), utc(2026, 6, 1, 0, 10), g)).toBe("2026-06-01T00:30:00.000Z");
    expect(deriveCapacityResetsAt("period_boundary", utc(2026, 5, 31, 23, 40), utc(2026, 5, 31, 23, 41), g)).toBe("2026-06-01T00:30:00.000Z");
    expect(deriveCapacityResetsAt("period_boundary", utc(2026, 6, 10), utc(2026, 6, 10), g)).toBeNull();
  });
  it("other or unknown reasons, bad clocks and past results yield null (never invented)", () => {
    for (const r of ["scraping_disabled", "headroom_reserved", "low_demand", "bogus", null]) {
      expect(deriveCapacityResetsAt(r, utc(2026, 5, 17), utc(2026, 5, 18))).toBeNull();
    }
    expect(deriveCapacityResetsAt("allowance_exhausted", Number.NaN, utc(2026, 5, 18))).toBeNull();
    expect(deriveCapacityResetsAt("allowance_exhausted", utc(2026, 5, 17), Number.NaN)).toBeNull();
    expect(deriveCapacityResetsAt("allowance_exhausted", utc(2026, 5, 17), 0)).toBeNull();
    expect(deriveCapacityResetsAt("allowance_exhausted", 8.64e15, utc(2026, 5, 18))).toBeNull();
    expect(deriveCapacityResetsAt("allowance_exhausted", utc(2026, 5, 17), utc(2026, 6, 1))).toBeNull(); // reset == now
    expect(deriveCapacityResetsAt("allowance_exhausted", utc(2026, 5, 17), utc(2026, 7, 1))).toBeNull(); // stale
    expect(deriveCapacityResetsAt("period_boundary", utc(2026, 6, 1, 0, 10), utc(2026, 6, 1, 0, 10), -1)).toBeNull();
  });
  it("agrees with decideCapacity's own resetsAt for an exhausted allowance", () => {
    const now = utc(2026, 5, 17);
    const p = periodBounds(now);
    const d = decideCapacity({
      now, period: { startsAt: p.startsAt, endsAt: p.endsAt, ceiling: 4500 }, used: 4500, units: 80, queryClass: "curated",
      switches: { configEnabled: true, runtimeEnabled: true, externalTrip: false, periodTripped: false, shadowsDone: true },
    });
    expect(d).toMatchObject({ ok: false, reason: "allowance_exhausted" });
    expect(deriveCapacityResetsAt("allowance_exhausted", now, now)).toBe(new Date((d as { resetsAt: number }).resetsAt).toISOString());
  });
});
