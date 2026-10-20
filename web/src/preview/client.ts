// PRIVATE PREVIEW ONLY. A fixture ApiClient over the SYNTHETIC products in ./data.ts. Rankings are produced by the worker's
// real, pure domain engine (buildLabelGatedMetricRanking + buildMetricRegistry): this file does no ratio maths of its own.
import type {
  CurrencyCode, EpochMs, GetProductResponse, IsoTimestamp, MetricRankingResponse, NutrientAmounts, NutritionFacts, NutritionId,
  ProductId, ProductLabelView, ProductNutrientView, ProductSummary, SearchId, SearchNutrientsResponse, SearchSummary,
} from "@valuescope/contracts";
import { buildLabelGatedMetricRanking, buildMetricRegistry, METRIC_LIMIT_DEFAULT } from "../../../worker/src/domain/metric-ranking";
import type { LabelGateItemInput, MetricRankingItemInput } from "../../../worker/src/domain/metric-ranking";
import type { NutrientRow } from "../../../worker/src/internal/nutrient-rows";
import type { RankingInputItem } from "../../../worker/src/domain/ranking";
import type { ApiClient, ApiOutcome } from "../types";
import { canonicalUnit, PREVIEW_BRAND, PREVIEW_PRODUCTS, PREVIEW_SEARCH_ID, previewProductId, type PreviewProduct } from "./data";

const USD = "USD" as CurrencyCode;
const DAY = 86_400_000;
const NO_AMOUNTS: NutrientAmounts = { proteinG: null, caloriesKcal: null, fatG: null, carbsG: null, fiberG: null, sugarG: null, sodiumMg: null };
const missing = { state: "missing", reason: null } as const;

const ok = <T>(body: T): ApiOutcome<T> => ({ kind: "ok", status: 200, body, etag: null, retryAfterMs: null });
const notFound = (): ApiOutcome<never> => ({
  kind: "api_error", status: 404, retryAfterMs: null,
  error: { code: "not_found", message: "Not found in the synthetic preview data.", retryable: false, requestId: "preview", retry: null },
});

function rowsOf(p: PreviewProduct, nid: string): NutrientRow[] {
  if (p.label.kind !== "usable") return [];
  return Object.entries(p.label.rows).map(([key, v]) => {
    const unit = canonicalUnit(key);
    const num = typeof v === "number" ? v : null;
    return {
      nutritionId: nid, nutrientKey: key as NutrientRow["nutrientKey"],
      state: num === null ? (v as "unavailable" | "invalid") : num === 0 ? "zero" : "present",
      amount: num, unit: num === null ? null : unit, sourceNutrientId: null, originalName: null,
      originalValue: num, originalUnit: unit, qualifier: null, note: null,
    } as NutrientRow;
  });
}

function summaryOf(p: PreviewProduct, position: number): ProductSummary {
  return {
    productId: previewProductId(p) as ProductId, marketplace: "US", asin: null, identityConfidence: "high",
    title: p.title, brand: PREVIEW_BRAND, imageUrl: null, productUrl: null, page: 1, position,
  };
}

interface Built { readonly items: MetricRankingItemInput[]; readonly labels: Map<string, LabelGateItemInput> }

function buildInputs(now: number): Built {
  const items: MetricRankingItemInput[] = [];
  const labels = new Map<string, LabelGateItemInput>();
  PREVIEW_PRODUCTS.forEach((p, i) => {
    const pid = previewProductId(p) as ProductId;
    const base = {
      fetchedAt: now as EpochMs, expiresAt: (now + 90 * DAY) as EpochMs, name: null, brand: null, gtin: null, servingsPerPackage: null,
    };
    let dbFacts: NutritionFacts | null = null;
    if (p.label.kind === "database_only") {
      dbFacts = { ...base, nutritionId: `usda_fdc:${p.code}` as NutritionId, source: "usda_fdc", sourceRef: `ref-${p.code}`, basisIssue: null,
        basis: { kind: "per_100g" }, amounts: { ...NO_AMOUNTS, ...p.label.amounts } };
    }
    const item: RankingInputItem = {
      product: { identity: { productId: pid, marketplace: "US", kind: "asin", confidence: "high", asin: null, asinSource: null, gtins: [] } as unknown as RankingInputItem["product"]["identity"],
        title: p.title, brand: PREVIEW_BRAND, productUrl: null, imageUrl: null, metadataFetchedAt: now as EpochMs },
      membership: { position: i + 1, page: 1, attribution: "provider_page_field" },
      packaging: { packCount: missing, unitNetQuantity: missing, totalNetQuantity: missing, servingsPerPackage: missing, pieceCount: missing, cues: [] },
      price: missing, availability: "unknown", priceObservedAt: null,
      match: dbFacts === null ? null : { productId: pid, nutritionId: dbFacts.nutritionId, source: "usda_fdc", method: "fuzzy_title_brand", score: 90,
        confidence: "high", verified: false, matchedName: "m", matchedBrand: null, matcherVersion: "preview", matchedAt: now as EpochMs, expiresAt: (now + 90 * DAY) as EpochMs },
      facts: dbFacts, lookup: dbFacts === null ? "no_match" : "matched",
    };
    items.push({ item, rows: null });
    if (p.label.kind === "usable") {
      const nid = `label_extraction:${p.code}` as NutritionId;
      const facts: NutritionFacts = { ...base, nutritionId: nid, source: "label_extraction", sourceRef: pid, basisIssue: null, basis: p.label.basis, amounts: NO_AMOUNTS };
      labels.set(pid, { eligibility: { state: "label_usable", reasons: [] }, facts, rows: { rows: rowsOf(p, nid) } });
    } else if (p.label.kind === "unusable") {
      labels.set(pid, { eligibility: { state: "label_unusable", reasons: [...p.label.reasons] }, facts: null, rows: null });
    }
  });
  return { items, labels };
}

function summary(query: string, now: number): SearchSummary {
  const iso = (ms: number) => new Date(ms).toISOString() as IsoTimestamp;
  return {
    searchId: PREVIEW_SEARCH_ID as SearchId, query, marketplace: "US", pagesRequested: 1, status: "complete",
    progress: { listing: "done", nutrition: "done", productsTotal: PREVIEW_PRODUCTS.length, nutritionResolved: PREVIEW_PRODUCTS.length },
    failure: null, retry: null, pageCoverage: "full", notices: [], pages: [], asOf: iso(now),
    freshness: { state: "fresh", asOf: iso(now), staleAt: iso(now + DAY), expiresAt: iso(now + 7 * DAY) },
    capacity: null, requestedAt: iso(now), completedAt: iso(now), version: 1,
  } as unknown as SearchSummary;
}

/** Available nutrients: label-eligible products with a present/zero row (the same rule the worker route documents). */
export function previewNutrients(): SearchNutrientsResponse {
  const counts = new Map<string, number>();
  let eligible = 0;
  for (const p of PREVIEW_PRODUCTS) {
    if (p.label.kind !== "usable") continue;
    eligible += 1;
    for (const [k, v] of Object.entries(p.label.rows)) if (typeof v === "number") counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const nutrients = [...counts].map(([key, products]) => ({ key, products }))
    .sort((a, b) => b.products - a.products || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return { searchId: PREVIEW_SEARCH_ID as SearchId, totalProducts: PREVIEW_PRODUCTS.length, eligibleProducts: eligible, nutrients };
}

function labelView(p: PreviewProduct): ProductLabelView | undefined {
  if (p.label.kind === "database_only") return undefined;
  if (p.label.kind === "unusable") {
    return { state: "label_unusable", eligible: false, reasons: [...p.label.reasons], warnings: [], verified: false, offerLink: "not_linked", serving: null, basis: null, nutrients: [] };
  }
  const b = p.label.basis;
  const nutrients: ProductNutrientView[] = rowsOf(p, "").map((r) => ({
    key: r.nutrientKey, state: r.state, amount: r.amount, unit: r.unit as ProductNutrientView["unit"], originalName: null,
    originalValue: r.originalValue, originalUnit: r.originalUnit, approximate: false, reason: r.state === "invalid" ? "implausible_value" : null,
  }));
  return {
    state: "label_usable", eligible: true, reasons: [], warnings: [...(p.label.warnings ?? [])], verified: false, offerLink: "not_linked",
    serving: b.kind === "per_serving"
      ? { amount: b.serving?.quantity?.value ?? null, unit: b.serving?.quantity?.unit ?? null, householdText: b.serving?.householdText ?? null, servingsPerContainer: null }
      : null,
    basis: b.kind === "per_serving" || b.kind === "per_100g" || b.kind === "per_100ml" ? b.kind : null,
    nutrients,
  };
}

export function createPreviewClient(now: () => number = () => Date.now()): ApiClient {
  let lastQuery = "synthetic preview";
  const known = (id: string) => id === PREVIEW_SEARCH_ID;
  return {
    async createSearch(body) {
      lastQuery = body.query.replace(/\s+/g, " ").trim();
      return ok({ search: summary(lastQuery, now()), results: null, poll: null });
    },
    async getSearch(searchId) {
      if (!known(searchId)) return notFound();
      return ok({ search: summary(lastQuery, now()), results: null, nextCursor: null, poll: null });
    },
    async getProduct(productId) {
      const i = PREVIEW_PRODUCTS.findIndex((p) => previewProductId(p) === productId);
      const p = PREVIEW_PRODUCTS[i];
      if (p === undefined) return notFound();
      const label = labelView(p);
      const body: GetProductResponse = {
        product: summaryOf(p, i + 1),
        price: { amountMinor: null, currency: null, listPriceMinor: null, availability: "unknown", state: "missing", observedAt: null, freshness: null },
        nutrition: null, nutritionFacts: null, priceHistory: [],
        ...(label === undefined ? {} : { label }),
      };
      return ok(body);
    },
    async recentQueries() {
      return ok({ queries: [] });
    },
    async getMetricRegistry() {
      return ok(buildMetricRegistry());
    },
    async getMetricRanking(searchId, query) {
      if (!known(searchId)) return notFound();
      const t = now();
      const { items, labels } = buildInputs(t);
      const body: MetricRankingResponse = buildLabelGatedMetricRanking({
        numerator: query.numerator, denominator: query.denominator, direction: query.direction ?? "higher_is_better",
        limit: query.limit ?? METRIC_LIMIT_DEFAULT, searchId: searchId as SearchId, computedAt: new Date(t).toISOString() as IsoTimestamp,
        items, expectedCurrency: USD, labels,
        summarize: (it) => {
          const idx = PREVIEW_PRODUCTS.findIndex((p) => previewProductId(p) === it.product.identity.productId);
          return summaryOf(PREVIEW_PRODUCTS[idx] as PreviewProduct, idx + 1);
        },
      });
      return ok(JSON.parse(JSON.stringify(body)) as MetricRankingResponse);
    },
    async getSearchNutrients(searchId) {
      if (!known(searchId)) return notFound();
      return ok(previewNutrients());
    },
  };
}
