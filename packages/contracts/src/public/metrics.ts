// M15 public metric contracts (additive). PUBLIC. Typed two-operand ratios over registry nutrients and price; no formulas.
import type { CurrencyCode, IsoTimestamp, NutritionSource, ProductId, SearchId } from "../shared/index";
import type { ProductSummary } from "./ranking";

/** An operand key: a registry nutrient id (see MetricRegistryResponse.nutrients), 'price' (offer price) or 'net_mass_g'. */
export type MetricOperandKey = string;
export type MetricDirection = "higher_is_better" | "lower_is_better";
export type MetricVerification = "verified" | "unverified" | "estimated";

export interface MetricRegistryNutrient {
  readonly key: string;
  readonly label: string;
  readonly unit: "g" | "mg" | "ug" | "kcal";
}
export interface MetricPreset {
  readonly id: string;
  readonly label: string;
  readonly numerator: MetricOperandKey;
  readonly denominator: MetricOperandKey;
  readonly direction: MetricDirection;
}
/** GET /api/metrics/registry */
export interface MetricRegistryResponse {
  readonly nutrients: readonly MetricRegistryNutrient[];
  /** Non-nutrient operands: 'price' (money, per offer) and 'net_mass_g'. */
  readonly operands: readonly { readonly key: MetricOperandKey; readonly label: string }[];
  readonly presets: readonly MetricPreset[];
  readonly currencies: readonly CurrencyCode[]; // currencies ratios may be computed in (no FX)
}

/** GET /api/searches/{id}/metrics?numerator=&denominator=&direction=&limit= */
export interface MetricRankingQuery {
  numerator: MetricOperandKey;
  denominator: MetricOperandKey;
  direction?: MetricDirection; // default: the preset's direction, else higher_is_better
  limit?: number; // per section, default 25, max 100
}

export type MetricReasonCode =
  | "no_nutrition_match"
  | "nutrition_pending"
  | "missing_numerator"
  | "missing_denominator"
  | "zero_denominator"
  | "incompatible_basis"
  | "incomparable_currency"
  | "price_unavailable"
  | "package_quantity_unverified"
  | "unverifiable"
  | "invalid_input";

export interface MetricOperandView {
  readonly role: "numerator" | "denominator";
  readonly key: MetricOperandKey;
  /** Whole-offer total in the unit shown (a package total, never a per-serving figure presented as a package). */
  readonly amount: number | null;
  readonly unit: string; // 'g' | 'mg' | 'ug' | 'kcal' | currency code | 'g' for net_mass_g
  readonly verification: MetricVerification | null; // null when the operand was not obtainable
  readonly basis: string | null; // e.g. 'per_100g', 'per_serving', 'package'
  readonly source: NutritionSource | "amazon_listing" | null;
}
export interface MetricItemResult {
  readonly productId: ProductId;
  readonly product: ProductSummary;
  readonly status: "ranked" | "unrankable";
  readonly rank: number | null; // 1-based within `ranked`
  /** Raw ratio (full precision). Present only when status === 'ranked'. */
  readonly value: number | null;
  /** Unit of the ratio, e.g. 'mg per USD', 'mg per mg', 'kcal per g'. */
  readonly unit: string;
  /** Weakest verification among the operands actually used. NOT a whole-item verified flag. */
  readonly verification: MetricVerification | null;
  readonly operands: readonly MetricOperandView[];
  readonly reasons: readonly { readonly code: MetricReasonCode; readonly message: string }[]; // non-empty when unrankable
}
export type MetricNoticeCode = "no_priced_products" | "price_metric_needs_package_quantity" | "partial_nutrition" | "results_truncated";
export interface MetricRankingResponse {
  readonly searchId: SearchId;
  readonly metric: {
    readonly numerator: MetricOperandKey;
    readonly denominator: MetricOperandKey;
    readonly direction: MetricDirection;
    readonly unit: string;
    readonly label: string;
  };
  readonly computedAt: IsoTimestamp;
  readonly counts: { readonly ranked: number; readonly unrankable: number; readonly total: number };
  readonly ranked: readonly MetricItemResult[];
  readonly unrankable: readonly MetricItemResult[];
  readonly notices: readonly { readonly code: MetricNoticeCode; readonly message: string }[];
}

/** Additive field on GetProductResponse: every observed nutrient (legacy seven stay in `nutritionFacts`). */
export interface ProductNutrientView {
  readonly key: string;
  readonly state: "present" | "zero" | "trace" | "unavailable" | "invalid" | "unmapped";
  readonly amount: number | null;
  readonly unit: "g" | "mg" | "ug" | "kcal" | null;
  readonly originalName: string | null;
  readonly originalValue: number | null;
  readonly originalUnit: string | null;
  readonly approximate: boolean;
  readonly reason: string | null;
}
