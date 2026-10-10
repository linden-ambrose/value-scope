// Product detail, recent queries, health and admin responses.
import type {
  AdminBudgetSummary, AdminStatsResponse, CancelSearchResponse, GetProductResponse, HealthResponse, RecentQueriesResponse,
} from "@valuescope/contracts";
import { RECENT, iso } from "./common";
import { rankedItem } from "./items";
import { getFailed } from "./search";

const observedAt = iso("2026-10-09T12:00:00.000Z");
const prov = { source: "usda_fdc" as const, method: "fuzzy_match" as const, observedAt, ref: "usda_fdc:170000" };
const nf = (value: number) => ({ state: "unverified" as const, value, provenance: prov, why: "low_match_confidence" as const });

export const productDetail: GetProductResponse = {
  product: rankedItem.product,
  price: rankedItem.price,
  nutrition: rankedItem.nutrition,
  nutritionFacts: {
    basis: "per_serving",
    serving: { quantity: null, householdText: "1 bar (60 g)", piecesPerServing: 1 },
    proteinG: { state: "verified", value: 20, provenance: prov },
    caloriesKcal: nf(210),
    fatG: nf(7),
    carbsG: nf(22),
    fiberG: { state: "missing", reason: "not_provided" },
    sugarG: nf(2),
    sodiumMg: nf(190),
  },
  priceHistory: [
    { observedAt, amountMinor: 2985, currency: rankedItem.price.currency, availability: "in_stock" },
    { observedAt: iso("2026-10-02T12:00:00.000Z"), amountMinor: 3199, currency: rankedItem.price.currency, availability: "limited" },
    { observedAt: iso("2026-09-25T12:00:00.000Z"), amountMinor: null, currency: null, availability: "unknown" },
  ],
};

export const recentQueries: RecentQueriesResponse = { queries: RECENT };
export const health: HealthResponse = { ok: true, time: iso("2026-10-10T08:00:00.000Z"), version: "0.1.0" };

export const adminBudget: AdminBudgetSummary = {
  periodKey: "2026-10", unit: "delivered_record", allowance: 5000, ceiling: 4500,
  reserved: 80, consumed: 1200, uncertain: 0, adjust: 193, used: 1473, usedFraction: 0.3273,
  tripped: false, externalTrip: false, scrapingEnabled: true, proposedRecordsPerPageEstimate: null,
};
export const adminStats: AdminStatsResponse = {
  day: "2026-10-10",
  budget: adminBudget,
  searchesByStatus: { queued: 1, fetching: 0, enriching: 1, complete: 30, partial: 2, failed: 1 },
  nutritionLookupsByStatus: { in_progress: 3, retry_wait: 1, matched: 500, no_match: 40, failed: 2 },
  usdaCallsThisHour: 12,
  usdaHourlyBudget: 900,
};
export const cancelResponse: CancelSearchResponse = { search: { ...getFailed.search, failure: { ...getFailed.search.failure!, code: "canceled", message: "This search was canceled." } } };
