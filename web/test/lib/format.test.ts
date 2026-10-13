import { describe, expect, it } from "vitest";
import {
  NOT_AVAILABLE, basisLabel, formatAge, formatCostPerGramMinor, formatGrams, formatMoney, formatProteinPerDollar,
  formatQuantity, formatServings, freshnessLabel,
} from "../../src/lib/format";

const NOW = Date.parse("2026-10-12T12:00:00Z");
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const DAY = 86_400_000;

describe("formatMoney", () => {
  it("formats USD minor units", () => {
    expect(formatMoney(1299, "USD")).toBe("$12.99");
    expect(formatMoney(0, "USD")).toBe("$0.00");
  });
  it("uses the currency's own fraction digits", () => {
    expect(formatMoney(500, "JPY")).toBe("¥500");
  });
  it("returns null for missing/invalid", () => {
    expect(formatMoney(null, "USD")).toBeNull();
    expect(formatMoney(100, null)).toBeNull();
    expect(formatMoney(12.5, "USD")).toBeNull();
    expect(formatMoney(NaN, "USD")).toBeNull();
    expect(formatMoney(100, "usd")).toBeNull();
    expect(formatMoney(100, "ZZZZ")).toBeNull();
  });
});

describe("number formatters", () => {
  it("rounds protein per dollar to 2 decimals at display only", () => {
    expect(formatProteinPerDollar(5.126)).toBe("5.13 g/$");
    expect(formatProteinPerDollar(5)).toBe("5.00 g/$");
    expect(formatProteinPerDollar(null)).toBe(NOT_AVAILABLE);
    expect(formatProteinPerDollar(NaN)).toBe(NOT_AVAILABLE);
  });
  it("formats grams", () => {
    expect(formatGrams(25.04)).toBe("25 g");
    expect(formatGrams(1234.56)).toBe("1,234.6 g");
    expect(formatGrams(null)).toBe(NOT_AVAILABLE);
  });
  it("formats cost per gram of protein from a fractional minor rate", () => {
    expect(formatCostPerGramMinor(7.5, "USD")).toBe("$0.075 per g protein");
    expect(formatCostPerGramMinor(null, "USD")).toBe(NOT_AVAILABLE);
    expect(formatCostPerGramMinor(7.5, null)).toBe(NOT_AVAILABLE);
    expect(formatCostPerGramMinor(-1, "USD")).toBe(NOT_AVAILABLE);
  });
  it("formats quantity and servings", () => {
    expect(formatQuantity(907, null)).toBe("907 g");
    expect(formatQuantity(null, 500)).toBe("500 mL");
    expect(formatQuantity(null, null)).toBe(NOT_AVAILABLE);
    expect(formatQuantity(0, null)).toBe(NOT_AVAILABLE);
    expect(formatServings(30)).toBe("30 servings");
    expect(formatServings(1)).toBe("1 serving");
    expect(formatServings(null)).toBe(NOT_AVAILABLE);
    expect(formatServings(0)).toBe(NOT_AVAILABLE);
  });
});

describe("basisLabel", () => {
  it("labels every basis kind explicitly", () => {
    expect(basisLabel("per_serving")).toBe("per serving");
    expect(basisLabel("per_100g")).toBe("per 100 g");
    expect(basisLabel("per_100ml")).toBe("per 100 mL");
    expect(basisLabel("per_package")).toBe("per package");
    expect(basisLabel(null)).toBe(NOT_AVAILABLE);
  });
  it("per-100g and per-serving never share a label", () => {
    expect(basisLabel("per_100g")).not.toBe(basisLabel("per_serving"));
  });
});

describe("formatAge / freshnessLabel", () => {
  it("renders relative ages", () => {
    expect(formatAge(iso(3 * DAY), NOW)).toBe("3 days ago");
    expect(formatAge(iso(DAY), NOW)).toBe("1 day ago");
    expect(formatAge(iso(5 * 3_600_000), NOW)).toBe("5 hours ago");
    expect(formatAge(iso(2 * 60_000), NOW)).toBe("2 minutes ago");
    expect(formatAge(iso(1000), NOW)).toBe("just now");
    expect(formatAge(iso(-1000), NOW)).toBe("just now");
  });
  it("is not available for bad input", () => {
    expect(formatAge("garbage", NOW)).toBe(NOT_AVAILABLE);
    expect(formatAge(null, NOW)).toBe(NOT_AVAILABLE);
  });
  it("labels freshness states with age when time given", () => {
    const asOf = iso(3 * DAY) as never;
    expect(freshnessLabel({ state: "fresh", asOf })).toBe("Fresh");
    expect(freshnessLabel({ state: "stale", asOf }, NOW)).toBe("Stale (price may have changed), updated 3 days ago");
    expect(freshnessLabel({ state: "expired", asOf })).toContain("Expired");
    expect(freshnessLabel(null)).toBe(NOT_AVAILABLE);
  });
});
