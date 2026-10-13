// Sample data for demo mode (`?demo=1`) and tests. Entirely fictional; never presented as live listings.
import type {
  AnyRankedItem, CreateSearchResponse, GetSearchResponse, RankedItem, RankedSearchResult, RankedUnverifiedItem,
  RecentQuery, SearchSummary, UnrankableItem,
} from "@valuescope/contracts";
import type { ApiClient, ApiOutcome, GetSearchOptions } from "../types";

type Loose = Record<string, unknown>;
const cast = <T>(v: unknown): T => v as T;
const iso = (ms: number): string => new Date(ms).toISOString();

function base(id: string, title: string, over: Loose = {}): Loose {
  const t = Date.now();
  return {
    productId: id,
    product: {
      productId: id, marketplace: "US", asin: null, identityConfidence: "high",
      title, brand: "Sample Brand", imageUrl: null, productUrl: null, page: 1, position: 1,
    },
    price: { amountMinor: 2999, currency: "USD", listPriceMinor: null, availability: "in_stock", state: "verified", observedAt: iso(t - 3_600_000), freshness: "fresh" },
    nutrition: {
      source: "usda_fdc", sourceRef: null, method: "barcode_exact", matchConfidence: "verified", matchScore: 1, verified: true,
      matchedName: "Whey protein isolate", basis: "per_serving", proteinGPerBasis: 25, servingSizeText: "1 scoop (30 g)", freshness: "fresh",
    },
    warnings: [],
    ...over,
  };
}
const metrics = (total: number, ppd: number): Loose => ({
  totalProteinG: total, proteinPerDollar: ppd, costPerGramProteinMinor: 100 / ppd, productGramsPerDollar: 40,
});
const comp = (over: Loose = {}): Loose => ({
  formula: "per_serving_x_servings", proteinGPerBasis: 25, netQuantityG: 900, netQuantityMl: null, servingsTotal: 30,
  packCount: 1, packCountState: "verified", quantityState: "verified", notes: [], ...over,
});
const allOk = { nutrition: true, quantities: true, price: true, ranking: true, allVerified: true };

export function sampleRanked(n: number, id = `rk${n}`): RankedItem {
  return cast<RankedItem>({
    ...base(id, `Sample whey protein ${n}`),
    rankStatus: "ranked", rank: n, metrics: metrics(750, 30 - n), computation: comp(), verification: allOk,
  });
}
export function sampleEstimate(n: number, id = `ru${n}`): RankedUnverifiedItem {
  return cast<RankedUnverifiedItem>({
    ...base(id, `Sample plant protein ${n}`, { warnings: ["price_stale"] }),
    rankStatus: "ranked_unverified", rank: n, metrics: metrics(600, 20 - n),
    computation: comp({ packCountState: "unverified", servingsTotal: 24 }),
    unverifiedReasons: ["pack_count_inferred", "quantity_inferred"],
    verification: { nutrition: true, quantities: false, price: true, ranking: false, allVerified: false },
  });
}
export function sampleUnrankable(n: number, id = `ur${n}`): UnrankableItem {
  return cast<UnrankableItem>({
    ...base(id, `Sample snack bar ${n}`, { nutrition: null }),
    rankStatus: "unrankable",
    reasons: [{ code: "nutrition_not_found", message: "No nutrition data was found for this product." }],
    verification: { nutrition: false, quantities: false, price: true, ranking: false, allVerified: false },
  });
}

/** Fixed at module load so every materialisation of one sample list has the SAME computedAt (stable result-set identity). */
const SAMPLE_COMPUTED_AT = Date.now();

export function sampleResults(searchId: string, over: Loose = {}): RankedSearchResult {
  const t = SAMPLE_COMPUTED_AT;
  const ranked = [sampleRanked(1), sampleRanked(2)];
  const rankedUnverified = [sampleEstimate(1)];
  const unrankable = [sampleUnrankable(1)];
  return cast<RankedSearchResult>({
    searchId, sourceSearchId: searchId, servedFrom: "this_search", staleReason: null, rankingVersion: "sample",
    computedAt: iso(t), asOf: iso(t - 600_000),
    freshness: { state: "fresh", asOf: iso(t - 600_000), staleAt: iso(t + 3_600_000), expiresAt: iso(t + 86_400_000) },
    counts: { ranked: 4, rankedUnverified: 1, unrankable: 1, total: 6 },
    ranked, rankedUnverified, unrankable, ...over,
  });
}

export function sampleSummary(searchId: string, query: string, over: Loose = {}): SearchSummary {
  const t = Date.now();
  return cast<SearchSummary>({
    searchId, query, marketplace: "US", pagesRequested: 1, status: "complete",
    progress: { listing: "done", nutrition: "done", productsTotal: 6, nutritionResolved: 6 },
    failure: null, retry: null, pageCoverage: "full", notices: [], pages: [], asOf: iso(t - 600_000),
    freshness: { state: "fresh", asOf: iso(t - 600_000), staleAt: iso(t + 3_600_000), expiresAt: iso(t + 86_400_000) },
    capacity: null, requestedAt: iso(t - 5000), completedAt: iso(t), version: 3, ...over,
  });
}

/** Offline ApiClient for `?demo=1`: first poll is "enriching", the next is complete; no network. */
export function createDemoClient(): ApiClient {
  const ok = <T>(body: T): ApiOutcome<T> => ({ kind: "ok", status: 200, body, etag: null, retryAfterMs: null });
  const polls = new Map<string, number>();
  const recent = cast<RecentQuery[]>([
    { query: "whey protein powder", marketplace: "US", lastRequestedAt: iso(Date.now() - 86_400_000), requestCount: 3 },
    { query: "greek yogurt", marketplace: "US", lastRequestedAt: iso(Date.now() - 172_800_000), requestCount: 1 },
  ]);
  const extra = (section: string): AnyRankedItem[] =>
    section === "ranked" ? [sampleRanked(3), sampleRanked(4)] : [];
  return {
    async createSearch(body) {
      const id = `demo_${polls.size + 1}`;
      polls.set(id, 0);
      const search = sampleSummary(id, body.query, {
        status: "enriching", completedAt: null, pageCoverage: null,
        progress: { listing: "done", nutrition: "running", productsTotal: 6, nutritionResolved: 2 },
      });
      const poll = cast<CreateSearchResponse["poll"]>({ intervalMs: 1500, nextPollAfter: iso(Date.now() + 1500), giveUpAfter: iso(Date.now() + 120_000) });
      return ok<CreateSearchResponse>({ search, results: null, poll });
    },
    async getSearch(searchId, opts: GetSearchOptions = {}) {
      const n = (polls.get(searchId) ?? 0) + 1;
      polls.set(searchId, n);
      const search = sampleSummary(searchId, "sample search");
      const results = sampleResults(searchId);
      if (opts.section !== undefined) {
        const key = opts.section;
        const items = opts.cursor === undefined ? [...results[key], ...extra(key)] : extra(key);
        const body = { search, results: { ...results, [key]: items }, nextCursor: null, poll: null };
        return ok<GetSearchResponse>(cast<GetSearchResponse>(body));
      }
      return ok<GetSearchResponse>({ search, results, nextCursor: null, poll: null });
    },
    async getProduct() {
      return { kind: "network_error", reason: "offline" };
    },
    async recentQueries() {
      return ok({ queries: recent });
    },
  };
}
