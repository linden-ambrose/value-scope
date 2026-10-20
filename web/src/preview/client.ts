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
import { measurementBasis, plausible, recordRows } from "../../../worker/src/domain/metric-ranking";
import { labelGate } from "../../../worker/src/domain/label-eligibility";
import { gramsOf } from "../../../worker/src/domain/units";
import { rowsToDatums } from "../../../worker/src/providers/nutrition/nutrient-map";
import type { ApiClient, ApiOutcome } from "../types";
import { canonicalUnit, PREVIEW_BRAND, PREVIEW_PRODUCTS, PREVIEW_SEARCH_ID, previewProductId, type PreviewProduct } from "./data";

const USD = "USD" as CurrencyCode;
/** Mirrors worker MAX_METRIC_PRODUCTS (worker/src/db/metric-read.ts), which cannot be imported here without pulling D1 types. */
const PREVIEW_PRODUCT_CAP = 100;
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

function buildInputs(now: number, products: readonly PreviewProduct[] = PREVIEW_PRODUCTS): Built {
  const items: MetricRankingItemInput[] = [];
  const labels = new Map<string, LabelGateItemInput>();
  products.forEach((p, i) => {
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

// L5. These two functions compose the worker's OWN exported helpers in exactly the order of worker/src/http/label-view.ts
// (labelEligible / trustedNutrientKeys). That module cannot be imported here: its type-only imports from worker/src/db pull
// Cloudflare D1 types the web tsconfig does not have. test/preview/m34-preview-availability.test.ts loads the real worker
// functions at runtime and asserts identical results, including for an implausible value.
const NUTRIENT_ONLY_SPEC = { numerator: { op: "nutrient", id: "protein" }, denominator: { op: "nutrient", id: "energy" } } as const;
export const previewLabelEligible = (eligibility: unknown): boolean => labelGate(eligibility, NUTRIENT_ONLY_SPEC).allowed;

export function previewTrustedKeys(facts: NutritionFacts, rows: readonly NutrientRow[] | null): Set<string> {
  const out = new Set<string>();
  if (rows === null) return out;
  const mb = measurementBasis(facts, null, false);
  if (mb.kind === "per_serving") {
    if (mb.servingG == null && mb.servingMl == null && mb.servingCount == null) return out;
  } else if (mb.kind !== "per_100g" && mb.kind !== "per_100ml") return out;
  const q = facts.basisIssue === null && facts.basis?.kind === "per_serving" ? facts.basis.serving?.quantity ?? null : null;
  const sb = q === null ? null : gramsOf(q);
  const datums = rowsToDatums(recordRows(facts, { rows }), mb, "label_extraction", facts.fetchedAt, "unverified").map((d) => plausible(d, sb));
  for (const d of datums) if (d.state === "present" || d.state === "zero") out.add(d.nutrient);
  return out;
}

/**
 * L5: available nutrients computed EXACTLY as the production nutrients route (worker/src/http/handlers-metrics.ts): the
 * worker's own labelEligible gate, then trustedNutrientKeys (measurementBasis + recordRows + rowsToDatums + plausible) on each
 * eligible product's own label record. No local re-implementation of those rules.
 */
export function previewNutrients(products: readonly PreviewProduct[] = PREVIEW_PRODUCTS, now: number = Date.now()): SearchNutrientsResponse {
  const { labels } = buildInputs(now, products);
  const counts = new Map<string, number>();
  let eligible = 0;
  for (const [pid, l] of labels) {
    if (!previewLabelEligible(l.eligibility)) continue;
    eligible += 1;
    const f = l.facts;
    if (f === null || f.source !== "label_extraction" || f.sourceRef !== pid) continue;
    for (const k of previewTrustedKeys(f, l.rows?.rows ?? null)) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const nutrients = [...counts].map(([key, products]) => ({ key, products })).filter((n) => n.products > 0)
    .sort((a, b) => b.products - a.products || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const total = products.length;
  return {
    searchId: PREVIEW_SEARCH_ID as SearchId, totalProducts: total, eligibleProducts: eligible,
    consideredProducts: Math.min(total, PREVIEW_PRODUCT_CAP), truncated: total > PREVIEW_PRODUCT_CAP, nutrients,
  };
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
    /** The preview never delivers messages: the contact form shows its unavailable state. */
    async getContactStatus() {
      return ok({ available: false });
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
      return ok(previewNutrients(PREVIEW_PRODUCTS, now()));
    },
  };
}
