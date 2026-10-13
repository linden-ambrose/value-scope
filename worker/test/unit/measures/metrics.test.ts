import { describe, expect, it } from "vitest";
import {
  BUILT_IN_METRICS, compareOutcomes, evaluateMetric, proteinPerDollarSpec, rankOutcomes, roundForDisplay, weakest,
} from "../../../src/domain/measures-index";
import type { MetricOutcome, MetricSpec } from "../../../src/domain/measures-index";
import { dat, pack, price, P100 } from "./helpers";

const ppd = (protein: number, minor: number): MetricOutcome =>
  evaluateMetric(proteinPerDollarSpec, { data: [dat("protein", protein, { kind: "per_package" })], packaging: pack({ perPackageScope: "whole_offer" }), price: price({ amountMinor: minor }) });

describe("spec validation", () => {
  const base = { data: [], packaging: pack(), price: null };
  it("scale must be a power of ten; numerator may not equal denominator", () => {
    const s: MetricSpec = { ...proteinPerDollarSpec, scale: 50 };
    expect(evaluateMetric(s, base)).toMatchObject({ status: "invalid_input", detail: "scale_not_power_of_ten" });
    expect(evaluateMetric({ ...proteinPerDollarSpec, scale: 0.01 }, { ...base, data: [dat("protein", 1, P100)], packaging: pack({ netMassG: 100 }), price: price() })).toMatchObject({ status: "computable" });
    expect(evaluateMetric({ ...proteinPerDollarSpec, denominator: proteinPerDollarSpec.numerator }, base)).toMatchObject({ status: "invalid_input" });
  });
  it("built-ins have unique ids", () => {
    expect(new Set(BUILT_IN_METRICS.map((m) => m.id)).size).toBe(BUILT_IN_METRICS.length);
  });
  it("scale multiplies the value", () => {
    const s: MetricSpec = { ...proteinPerDollarSpec, scale: 100 };
    const o = evaluateMetric(s, { data: [dat("protein", 20, P100)], packaging: pack({ netMassG: 500 }), price: price({ amountMinor: 2000 }) });
    expect(o).toMatchObject({ status: "computable", value: 500 });
  });
});

describe("weakest", () => {
  it("verified > unverified > estimated", () => {
    expect(weakest(["verified", "verified"])).toBe("verified");
    expect(weakest(["verified", "unverified"])).toBe("unverified");
    expect(weakest(["unverified", "estimated", "verified"])).toBe("estimated");
  });
  it("estimated operand makes requireVerified fail", () => {
    const o = evaluateMetric({ ...proteinPerDollarSpec, requireVerified: true }, { data: [dat("protein", 20, P100, "estimated")], packaging: pack({ netMassG: 500 }), price: price() });
    expect(o.status).toBe("unverifiable");
  });
});

describe("comparison and ordering", () => {
  it("only computable outcomes order; others sort last with id tie-break; stable under permutation", () => {
    const items = [
      { id: "d", outcome: ppd(10, 1000) }, // 10 / $10 = 1
      { id: "a", outcome: ppd(30, 1000) }, // 3
      { id: "z", outcome: evaluateMetric(proteinPerDollarSpec, { data: [], packaging: pack(), price: price() }) },
      { id: "b", outcome: ppd(30, 1000) }, // 3 (tie with a)
      { id: "c", outcome: evaluateMetric(proteinPerDollarSpec, { data: [dat("protein", 1, P100)], packaging: pack(), price: null }) },
    ];
    const expected = ["a", "b", "d", "c", "z"];
    const orders = [items, [...items].reverse(), [items[2], items[0], items[4], items[3], items[1]]] as typeof items[];
    for (const o of orders) expect(rankOutcomes(o, "higher_is_better").map((x) => x.id)).toEqual(expected);
    expect(rankOutcomes(items, "lower_is_better").map((x) => x.id)).toEqual(["d", "a", "b", "c", "z"]);
  });
  it("L3: duplicate ids with equal outcomes keep input-index order (second stable key), whatever the sort engine does", () => {
    const o = ppd(10, 1000);
    const items = [
      { id: "x", tag: 1, outcome: o }, { id: "x", tag: 2, outcome: o }, { id: "a", tag: 3, outcome: o }, { id: "x", tag: 4, outcome: o },
    ];
    expect(rankOutcomes(items, "higher_is_better").map((i) => i.tag)).toEqual([3, 1, 2, 4]);
    expect(rankOutcomes([...items].reverse(), "higher_is_better").map((i) => i.tag)).toEqual([3, 4, 2, 1]);
  });
  it("compare uses UNROUNDED values; rounding happens after (equal at 3 dp, ordered by raw)", () => {
    const hi = ppd(1.2344, 100); // 1.2344
    const lo = ppd(1.2341, 100); // 1.2341
    expect(roundForDisplay(hi, 3)).toBe(1.234);
    expect(roundForDisplay(lo, 3)).toBe(1.234);
    expect(compareOutcomes(hi, lo, "higher_is_better")).toBe(-1);
    expect(compareOutcomes(lo, hi, "lower_is_better")).toBe(-1);
    expect(rankOutcomes([{ id: "a", outcome: lo }, { id: "b", outcome: hi }], "higher_is_better").map((x) => x.id)).toEqual(["b", "a"]);
  });
  it("roundForDisplay is half up and null for non-computable", () => {
    expect(roundForDisplay(ppd(1.0005, 100), 3)).toBe(1.001);
    expect(roundForDisplay(evaluateMetric(proteinPerDollarSpec, { data: [], packaging: pack(), price: null }), 3)).toBeNull();
  });
});
