// Test-only builders for E1 (GET /api/searches/{id}/metrics) bodies. Values are fixed inputs, never computed here.
import type { MetricItemResult, MetricRankingResponse, ProductId, SearchId, SearchNutrientsResponse, IsoTimestamp } from "@valuescope/contracts";

export const E1_SID = "srch_AAAAAAAAAAAAAAAAAAAA";

export function pid(n: number): string {
  return `asin:US:B${String(n).padStart(9, "0")}`;
}

export function rankedItem(n: number, value: number, over: Partial<MetricItemResult> = {}, amounts: [number | null, number | null] = [10, 5]): MetricItemResult {
  const id = pid(n) as ProductId;
  return {
    productId: id,
    product: { productId: id, marketplace: "US", asin: null, identityConfidence: "high", title: `Test product ${n}`, brand: "Test Brand", imageUrl: null, productUrl: null, page: 1, position: n },
    status: "ranked", rank: n, value, unit: "mg per mg", verification: "unverified",
    operands: [
      { role: "numerator", key: "magnesium", amount: amounts[0], unit: "mg", verification: "unverified", basis: "per_serving", source: "label_extraction" },
      { role: "denominator", key: "sodium", amount: amounts[1], unit: "mg", verification: "unverified", basis: "per_serving", source: "label_extraction" },
    ],
    reasons: [],
    ...over,
  };
}

export function unrankableItem(n: number, codes: MetricItemResult["reasons"][number]["code"][]): MetricItemResult {
  const id = pid(n) as ProductId;
  return {
    productId: id,
    product: { productId: id, marketplace: "US", asin: null, identityConfidence: "high", title: `Unranked product ${n}`, brand: null, imageUrl: null, productUrl: null, page: 1, position: n },
    status: "unrankable", rank: null, value: null, unit: "mg per mg", verification: null,
    operands: [
      { role: "numerator", key: "magnesium", amount: null, unit: "mg", verification: null, basis: null, source: null },
      { role: "denominator", key: "sodium", amount: null, unit: "mg", verification: null, basis: null, source: null },
    ],
    reasons: codes.map((code) => ({ code, message: `server message ${code}` })),
  };
}

export function e1Body(ranked: MetricItemResult[], unrankable: MetricItemResult[] = [], over: Partial<MetricRankingResponse> = {}): MetricRankingResponse {
  return {
    searchId: E1_SID as SearchId,
    metric: { numerator: "magnesium", denominator: "sodium", direction: "higher_is_better", unit: "mg per mg", label: "Magnesium per sodium" },
    computedAt: "2026-06-01T12:00:00.000Z" as IsoTimestamp,
    counts: { ranked: ranked.length, unrankable: unrankable.length, total: ranked.length + unrankable.length },
    ranked, unrankable, notices: [],
    ...over,
  };
}

export function availability(n: [string, number][], total = 10, eligible = 6, cap = 100): SearchNutrientsResponse {
  return {
    searchId: E1_SID as SearchId, totalProducts: total, eligibleProducts: eligible, consideredProducts: Math.min(total, cap), truncated: total > cap,
    nutrients: n.map(([key, products]) => ({ key, products })),
  };
}
