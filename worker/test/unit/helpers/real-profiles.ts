// M16 shared test helper: the four real-source foods (public-domain USDA ids/units/values from m14/m16 evidence) parsed with the
// real USDA parsers. No network, no prices (none exist in the evidence).
import type { NutritionFacts } from "@valuescope/contracts";
import evidence14 from "../../fixtures/m14-provider-evidence.json";
import evidence16 from "../../fixtures/m16-provider-evidence.json";
import { parseUsdaFood, parseUsdaReferenceFood } from "../../../src/providers/nutrition/usda";

export interface RealFood {
  readonly demoId: string;
  readonly title: string;
  readonly basisNote: string;
  readonly raw: Record<string, unknown>;
  readonly reference: boolean;
}

const e14 = evidence14.usda as Array<Record<string, unknown>>;
const e16 = evidence16.usda as Array<Record<string, unknown>>;

export const REAL_FOODS: readonly RealFood[] = [
  { demoId: "demo-spinach", title: "Spinach, raw", basisNote: "Per 100 g (reference food)", reference: true,
    raw: { ...(e14.find((r) => r["dataType"] === "Foundation") as Record<string, unknown>), description: "Spinach, raw" } },
  { demoId: "demo-almonds", title: "Almonds (branded)", basisNote: "Per 100 g (branded label data)", reference: false,
    raw: { ...(e14.find((r) => r["dataType"] === "Branded") as Record<string, unknown>), description: "Almonds (branded)" } },
  { demoId: "demo-orange-juice", title: "Orange juice (branded beverage)", basisNote: "Per 100 ml (branded beverage)", reference: false,
    raw: { ...(e16.find((r) => r["fdcId"] === 2133897) as Record<string, unknown>), description: "Orange juice (branded beverage)" } },
  { demoId: "demo-pumpkin-seeds", title: "Pumpkin and squash seed kernels, dried", basisNote: "Per 100 g (reference food)", reference: true,
    raw: { ...(e16.find((r) => r["fdcId"] === 170556) as Record<string, unknown>), description: "Pumpkin and squash seed kernels, dried" } },
];

export function realFacts(f: RealFood): NutritionFacts {
  const p = f.reference ? parseUsdaReferenceFood(f.raw) : parseUsdaFood(f.raw);
  if (p === null) throw new Error(`real food not parsed: ${f.demoId}`);
  return { ...p.facts, fetchedAt: 1_760_000_000_000 as NutritionFacts["fetchedAt"], expiresAt: 1_770_000_000_000 as NutritionFacts["expiresAt"] };
}

// ---------------------------------------------------------------- RankingInputItem builder (no price, no packaging)
import type {
  Asin, EpochMs, Field, IsoTimestamp, NutritionLookupStatus, ProductId, ProductNutritionMatch, ProductSummary, SearchId, CurrencyCode,
  MetricRankingResponse, NutrientObservation,
} from "@valuescope/contracts";
import type { NutrientRow } from "../../../src/internal/nutrient-rows";
import type { RankingInputItem } from "../../../src/domain/ranking";
import { buildMetricRanking } from "../../../src/domain/metric-ranking";
import type { MetricRankingItemInput } from "../../../src/domain/metric-ranking";

const FIXED = 1_760_000_000_000 as EpochMs;
const miss = { state: "missing", reason: null } as const;
const priceMissing: Field<{ amountMinor: number; currency: CurrencyCode }> = { state: "missing", reason: null };

export function demoItem(demoId: string, title: string, facts: NutritionFacts | null, lookup: NutritionLookupStatus | null, pos: number): MetricRankingItemInput {
  const productId = demoId as ProductId;
  const item: RankingInputItem = {
    product: {
      identity: { productId, marketplace: "US", kind: "asin", confidence: "high", asin: `B0${String(pos).padStart(8, "0")}` as Asin, asinSource: "record_field", gtins: [] },
      title, brand: null, productUrl: null, imageUrl: null, metadataFetchedAt: FIXED,
    },
    membership: { position: pos, page: 1, attribution: "provider_page_field" },
    packaging: { packCount: miss, unitNetQuantity: miss, totalNetQuantity: miss, servingsPerPackage: miss, pieceCount: miss, cues: [] },
    price: priceMissing, availability: "unknown", priceObservedAt: null,
    match: facts === null ? null : ({
      productId, nutritionId: facts.nutritionId, source: facts.source, method: "barcode_exact", score: 100, confidence: "verified", verified: true,
      matchedName: title, matchedBrand: null, matcherVersion: "m16-demo", matchedAt: FIXED, expiresAt: facts.expiresAt,
    } satisfies ProductNutritionMatch),
    facts, lookup,
  };
  const rows: NutrientRow[] = (facts?.nutrients ?? []).map((o: NutrientObservation) => ({ nutritionId: facts?.nutritionId ?? "", ...o, nutrientKey: o.nutrientKey as NutrientRow["nutrientKey"] }));
  return { item, rows: facts === null ? null : { rows } };
}

export const demoSummarize = (i: RankingInputItem): ProductSummary => ({
  productId: i.product.identity.productId, marketplace: "US", asin: null, identityConfidence: "high", title: i.product.title,
  brand: null, imageUrl: null, productUrl: null, page: 1, position: i.membership.position,
});

export function rankDemo(numerator: string, denominator: string, direction: "higher_is_better" | "lower_is_better", items: readonly MetricRankingItemInput[]): MetricRankingResponse {
  return buildMetricRanking({
    numerator, denominator, direction, limit: 25, searchId: "srch_demo" as SearchId, computedAt: "2026-10-13T00:00:00.000Z" as IsoTimestamp,
    items, expectedCurrency: "USD" as CurrencyCode, summarize: demoSummarize,
  });
}

export function realItems(): MetricRankingItemInput[] {
  return REAL_FOODS.map((f, i) => demoItem(f.demoId, f.title, realFacts(f), "matched", i + 1));
}
