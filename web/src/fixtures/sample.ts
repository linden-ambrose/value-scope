// Sample data for demo mode (`?demo=1`) and tests. Entirely fictional; never presented as live listings.
import type {
  AnyRankedItem, CreateSearchResponse, GetSearchResponse, MetricDirection, MetricItemResult, MetricOperandView,
  MetricRankingResponse, MetricRegistryResponse, RankedItem, RankedSearchResult, RankedUnverifiedItem,
  RecentQuery, SearchSummary, UnrankableItem,
} from "@valuescope/contracts";
import type { ApiClient, ApiError, ApiOutcome, GetSearchOptions } from "../types";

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

// ---- Synthetic metric fixtures (M15). Entirely fictional, including prices. ----
export function sampleMetricRegistry(): MetricRegistryResponse {
  return cast<MetricRegistryResponse>({
    nutrients: [
      { key: "magnesium_mg", label: "Magnesium", unit: "mg" },
      { key: "sodium_mg", label: "Sodium", unit: "mg" },
      { key: "potassium_mg", label: "Potassium", unit: "mg" },
      { key: "protein_g", label: "Protein", unit: "g" },
      { key: "energy_kcal", label: "Calories", unit: "kcal" },
    ],
    operands: [{ key: "price", label: "Price" }, { key: "net_mass_g", label: "Net mass (g)" }],
    presets: [
      { id: "magnesium_per_dollar", label: "Magnesium per dollar", numerator: "magnesium_mg", denominator: "price", direction: "higher_is_better" },
      { id: "magnesium_per_sodium", label: "Magnesium per sodium", numerator: "magnesium_mg", denominator: "sodium_mg", direction: "higher_is_better" },
      { id: "calories_per_protein", label: "Calories per protein", numerator: "energy_kcal", denominator: "protein_g", direction: "lower_is_better" },
      { id: "potassium_per_calorie", label: "Potassium per calorie", numerator: "potassium_mg", denominator: "energy_kcal", direction: "higher_is_better" },
    ],
    currencies: ["USD"],
  });
}

type SampleProduct = { id: string; title: string; price: number | null; amounts: Record<string, number | null>; unverified?: string };
const SAMPLE_PRODUCTS: readonly SampleProduct[] = [
  { id: "mt1", title: "Sample magnesium blend A", price: 12.99, amounts: { magnesium_mg: 9000, sodium_mg: 300, potassium_mg: 2000, protein_g: 20, energy_kcal: 400, net_mass_g: 500 } },
  { id: "mt2", title: "Sample magnesium blend B", price: 24.5, amounts: { magnesium_mg: 12000, sodium_mg: 50, potassium_mg: 600, protein_g: 10, energy_kcal: 450, net_mass_g: 450 }, unverified: "estimated" },
  { id: "mt3", title: "Sample electrolyte mix", price: null, amounts: { magnesium_mg: 3000, sodium_mg: 1500, potassium_mg: 3500, protein_g: 0, energy_kcal: 120, net_mass_g: 300 } },
  { id: "mt4", title: "Sample zero-sodium tonic", price: 8.25, amounts: { magnesium_mg: 1200, sodium_mg: 0, potassium_mg: 800, protein_g: 2, energy_kcal: 60, net_mass_g: 250 } },
  { id: "mt5", title: "Sample unlabelled powder", price: 5.0, amounts: { magnesium_mg: null, sodium_mg: null, potassium_mg: null, protein_g: null, energy_kcal: null, net_mass_g: 200 } },
];

const NUTRIENT_UNITS: Record<string, string> = { magnesium_mg: "mg", sodium_mg: "mg", potassium_mg: "mg", protein_g: "g", energy_kcal: "kcal", net_mass_g: "g", price: "USD" };
const NAMES: Record<string, string> = { magnesium_mg: "Magnesium", sodium_mg: "Sodium", potassium_mg: "Potassium", protein_g: "Protein", energy_kcal: "Calories", net_mass_g: "Net mass", price: "Price" };
const nameOf = (k: string): string => NAMES[k] ?? k;
const unitName = (key: string): string => (key === "price" ? "USD" : NUTRIENT_UNITS[key] ?? "");

/** Builds a synthetic ranking for any registry pair; honours direction (server-side ordering stand-in). */
export function sampleMetricRanking(searchId: string, numerator: string, denominator: string, direction: MetricDirection): MetricRankingResponse {
  const unit = `${unitName(numerator)} per ${unitName(denominator)}`;
  const operand = (p: SampleProduct, role: "numerator" | "denominator", key: string): MetricOperandView => {
    const amount = key === "price" ? p.price : p.amounts[key] ?? null;
    const isPrice = key === "price";
    return {
      role, key, amount, unit: unitName(key),
      verification: amount === null ? null : isPrice ? "verified" : p.unverified === "estimated" ? "estimated" : "verified",
      basis: amount === null ? null : isPrice ? "package" : "per_serving",
      source: amount === null ? null : isPrice ? "amazon_listing" : "usda_fdc",
    };
  };
  const ranked: Array<{ p: SampleProduct; value: number; ops: MetricOperandView[] }> = [];
  const unrankable: MetricItemResult[] = [];
  const rank = (v: string | null): number => (v === "unverified" ? 0 : v === "estimated" ? 1 : 2);
  for (const p of SAMPLE_PRODUCTS) {
    const ops = [operand(p, "numerator", numerator), operand(p, "denominator", denominator)];
    const [n, d] = ops as [MetricOperandView, MetricOperandView];
    const reasons: { code: MetricItemResult["reasons"][number]["code"]; message: string }[] = [];
    if (n.amount === null) reasons.push(numerator === "price" ? { code: "price_unavailable", message: "No price available." } : { code: "missing_numerator", message: "Numerator missing." });
    if (d.amount === null) reasons.push(denominator === "price" ? { code: "price_unavailable", message: "No price available." } : { code: "missing_denominator", message: "Denominator missing." });
    if (reasons.length === 0 && d.amount === 0) reasons.push({ code: "zero_denominator", message: "Denominator is zero." });
    if (reasons.length > 0) {
      unrankable.push(cast<MetricItemResult>({
        productId: p.id, product: cast<Loose>(base(p.id, p.title).product), status: "unrankable", rank: null, value: null, unit,
        verification: null, operands: ops, reasons,
      }));
    } else {
      ranked.push({ p, value: (n.amount as number) / (d.amount as number), ops });
    }
  }
  ranked.sort((a, b) => (direction === "higher_is_better" ? b.value - a.value : a.value - b.value));
  const rankedItems = ranked.map((r, i) => {
    const [a, b] = r.ops as [MetricOperandView, MetricOperandView];
    const weakest = rank(a.verification) <= rank(b.verification) ? a.verification : b.verification;
    return cast<MetricItemResult>({
      productId: r.p.id, product: cast<Loose>(base(r.p.id, r.p.title).product), status: "ranked", rank: i + 1, value: r.value, unit,
      verification: weakest, operands: r.ops, reasons: [],
    });
  });
  const involvesPrice = numerator === "price" || denominator === "price";
  const notices: MetricRankingResponse["notices"] =
    involvesPrice && rankedItems.length === 0 ? [{ code: "no_priced_products", message: "No priced products." }] : [];
  return {
    searchId: searchId as MetricRankingResponse["searchId"],
    metric: { numerator, denominator, direction, unit, label: `${nameOf(numerator)} per ${nameOf(denominator).toLowerCase()}` },
    computedAt: iso(SAMPLE_COMPUTED_AT) as MetricRankingResponse["computedAt"],
    counts: { ranked: rankedItems.length, unrankable: unrankable.length, total: rankedItems.length + unrankable.length },
    ranked: rankedItems, unrankable, notices,
  };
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
    async getMetricRegistry() {
      const demo = await import("./real-demo");
      return ok(demo.demoRegistry());
    },
    async getMetricRanking(searchId, query) {
      const demo = await import("./real-demo");
      const body = demo.demoRanking(searchId, query.numerator, query.denominator, query.direction);
      if (body === null) {
        return { kind: "api_error", status: 404, error: cast<ApiError["error"]>({ code: "not_found", message: demo.DEMO_UNAVAILABLE_MESSAGE, retryable: false }), retryAfterMs: null };
      }
      return ok(body);
    },
    async getDemoProfiles() {
      return (await import("./real-demo")).DEMO_PROFILES;
    },
  } as ApiClient & { getDemoProfiles(): Promise<readonly { id: string; title: string; basisNote: string; sourceLabel: string }[]> };
}
