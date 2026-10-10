// A ranked item, an unverified item and an unrankable item, typed against the ranking contract.
import type { RankedItem, RankedSearchResult, RankedUnverifiedItem, UnrankableItem, ProductSummary, PriceView, NutritionView } from "@valuescope/contracts";
import { FRESH, SEARCH_A, SEARCH_PREV, STALE, USD, asin, iso, productId } from "./common";

const product = (id: string, a: string, position: number, title: string): ProductSummary => ({
  productId: productId(id),
  marketplace: "US",
  asin: asin(a),
  identityConfidence: "high",
  title,
  brand: "Example Foods",
  imageUrl: "https://images.example.com/p.jpg",
  productUrl: `https://www.amazon.com/dp/${a}`,
  page: 1,
  position,
});

const price = (amountMinor: number, state: PriceView["state"]): PriceView => ({
  amountMinor,
  currency: USD,
  listPriceMinor: null,
  availability: "in_stock",
  state,
  observedAt: iso("2026-10-09T12:00:00.000Z"),
  freshness: "fresh",
});

const nutrition = (verified: boolean): NutritionView => ({
  source: "usda_fdc",
  sourceRef: "170000",
  method: "fuzzy_title_brand",
  matchConfidence: verified ? "verified" : "medium",
  matchScore: verified ? 0.97 : 0.7,
  verified,
  matchedName: "Protein bar, chocolate",
  basis: "per_serving",
  proteinGPerBasis: 20,
  servingSizeText: "1 bar (60 g)",
  freshness: "fresh",
});

const metrics = { totalProteinG: 240, proteinPerDollar: 8.04, costPerGramProteinMinor: 12.4, productGramsPerDollar: 40.2 };
const computation = {
  formula: "per_serving_x_servings" as const,
  proteinGPerBasis: 20,
  netQuantityG: null,
  netQuantityMl: null,
  servingsTotal: 12,
  packCount: 1,
  packCountState: "verified" as const,
  quantityState: "verified" as const,
  notes: [] as string[],
};

export const rankedItem: RankedItem = {
  productId: productId("asin:US:B0ABC12345"),
  product: product("asin:US:B0ABC12345", "B0ABC12345", 1, "Chocolate Protein Bar 12 Count"),
  price: price(2985, "verified"),
  nutrition: nutrition(true),
  warnings: [],
  verification: { nutrition: true, quantities: true, price: true, ranking: true, allVerified: true },
  rankStatus: "ranked",
  rank: 1,
  metrics,
  computation,
};

export const unverifiedItem: RankedUnverifiedItem = {
  productId: productId("asin:US:B0ABC12346"),
  product: product("asin:US:B0ABC12346", "B0ABC12346", 2, "Vanilla Protein Bar 10 Count"),
  price: price(2499, "unverified"),
  nutrition: nutrition(false),
  warnings: ["price_stale"],
  verification: { nutrition: false, quantities: true, price: false, ranking: false, allVerified: false },
  rankStatus: "ranked_unverified",
  rank: 1,
  metrics,
  computation,
  unverifiedReasons: ["match_confidence_medium", "price_unverified"],
};

export const unrankableItem: UnrankableItem = {
  productId: productId("asin:US:B0ABC12347"),
  product: product("asin:US:B0ABC12347", "B0ABC12347", 3, "Mystery Snack Box"),
  price: { ...price(1999, "verified"), amountMinor: null, currency: null, state: "missing", observedAt: null, freshness: null },
  nutrition: null,
  warnings: [],
  verification: { nutrition: false, quantities: false, price: false, ranking: false, allVerified: false },
  rankStatus: "unrankable",
  reasons: [{ code: "price_missing", message: "No usable price was found for this product." }],
};

export const freshResults: RankedSearchResult = {
  searchId: SEARCH_A,
  sourceSearchId: SEARCH_A,
  servedFrom: "this_search",
  staleReason: null,
  rankingVersion: "rank-v1",
  computedAt: iso("2026-10-09T12:05:00.000Z"),
  asOf: FRESH.asOf,
  freshness: FRESH,
  counts: { ranked: 1, rankedUnverified: 1, unrankable: 1, total: 3 },
  ranked: [rankedItem],
  rankedUnverified: [unverifiedItem],
  unrankable: [unrankableItem],
};

export const previousResults: RankedSearchResult = {
  ...freshResults,
  searchId: SEARCH_A,
  sourceSearchId: SEARCH_PREV,
  servedFrom: "previous_search",
  asOf: STALE.asOf,
  freshness: STALE,
};

export const staleBudgetResults: RankedSearchResult = {
  ...freshResults,
  searchId: SEARCH_PREV,
  sourceSearchId: SEARCH_PREV,
  staleReason: "allowance_exhausted",
  asOf: STALE.asOf,
  freshness: STALE,
};
