// M16: an unsettled nutrition lookup is 'nutrition_pending' (not a zero-coverage claim); a settled no_match stays no_nutrition_match.
import { describe, expect, it } from "vitest";
import type { NutritionLookupStatus } from "@valuescope/contracts";
import { demoItem, rankDemo, REAL_FOODS, realFacts } from "../helpers/real-profiles";

const facts = realFacts(REAL_FOODS[0]!);
const codes = (r: ReturnType<typeof rankDemo>, id: string): string[] => r.unrankable.find((u) => u.productId === id)?.reasons.map((x) => x.code) ?? [];

describe("nutrition_pending vs no_nutrition_match", () => {
  const run = (lookup: NutritionLookupStatus | null, num = "magnesium", den = "sodium") =>
    rankDemo(num, den, "higher_is_better", [demoItem("demo-spinach", "Spinach, raw", facts, "matched", 1), demoItem("demo-x", "Unresolved", null, lookup, 2)]);

  it.each([[null], ["in_progress"], ["retry_wait"]] as const)("lookup %s => nutrition_pending only, with a clear message", (lookup) => {
    const r = run(lookup);
    expect(codes(r, "demo-x")).toEqual(["nutrition_pending"]);
    expect(r.unrankable.find((u) => u.productId === "demo-x")?.reasons[0]?.message).toMatch(/still being looked up/i);
    expect(r.unrankable.find((u) => u.productId === "demo-x")?.value).toBeNull();
    expect(r.ranked.map((x) => x.productId)).toEqual(["demo-spinach"]);
    expect(r.ranked[0]?.value).toBeCloseTo(92.9 / 111, 9);
  });
  it.each([["no_match"], ["failed"]] as const)("settled lookup %s stays no_nutrition_match (+ partial_nutrition notice)", (lookup) => {
    const r = run(lookup);
    expect(codes(r, "demo-x")).toEqual(["no_nutrition_match"]);
    expect(r.notices.map((n) => n.code)).toContain("partial_nutrition");
  });
  it.each([[null], ["in_progress"], ["retry_wait"]] as const)("only pending items lacking nutrition (%s) still get the partial_nutrition notice", (lookup) => {
    const r = run(lookup);
    expect(codes(r, "demo-x")).toEqual(["nutrition_pending"]);
    expect(r.notices.map((n) => n.code)).toContain("partial_nutrition");
  });
  it("pending is not reported for a price-only metric (no nutrient needed)", () => {
    const r = run(null, "net_mass_g", "price");
    expect(codes(r, "demo-x")).not.toContain("nutrition_pending");
  });
  it("ranking math unchanged: same value with and without the pending item", () => {
    const alone = rankDemo("magnesium", "sodium", "higher_is_better", [demoItem("demo-spinach", "Spinach, raw", facts, "matched", 1)]);
    expect(alone.ranked[0]?.value).toBe(run(null).ranked[0]?.value);
  });
});
