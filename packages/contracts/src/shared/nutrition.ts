// Nutrition facts and matches (data-contracts.md section 8). SHARED shapes.
import type { EpochMs, Gtin14, NutritionId, ProductId } from "./primitives";
import type { MatchConfidence, MatchMethod } from "./enums/nutrition";
import type { NutritionSource } from "./enums/field";
import type { Quantity } from "./quantity";

export interface ServingSize {
  readonly quantity: Quantity | null; // mass or volume of one serving; null if the source gives only household text
  readonly householdText: string | null; // e.g. "1 scoop (31 g)", "1 bar"
  readonly piecesPerServing: number | null; // e.g. 1 for "1 bar"
}

export type NutrientBasis =
  | { readonly kind: "per_100g" }
  | { readonly kind: "per_100ml" }
  | { readonly kind: "per_serving"; readonly serving: ServingSize }
  | { readonly kind: "per_package" }; // ONE retail unit (not the whole multipack)

export interface NutrientAmounts {
  readonly proteinG: number | null; // null = missing (never 0 for missing)
  readonly caloriesKcal: number | null;
  readonly fatG: number | null;
  readonly carbsG: number | null;
  readonly fiberG: number | null;
  readonly sugarG: number | null;
  readonly sodiumMg: number | null;
}

/** M15 (additive): one observed nutrient of a record, any registry nutrient. Canonical unit; original provider evidence kept. */
export type NutrientObservationState = "present" | "zero" | "trace" | "unavailable" | "invalid" | "unmapped";
export interface NutrientObservation {
  /** Registry id (e.g. 'magnesium') or 'unmapped:<source>:<sourceNutrientId>'. */
  readonly nutrientKey: string;
  readonly state: NutrientObservationState;
  /** Canonical-unit amount. Non-null ONLY for 'present' (> 0) and 'zero' (= 0); absence of an observation means 'not reported'. */
  readonly amount: number | null;
  readonly unit: "g" | "mg" | "ug" | "kcal" | null;
  readonly sourceNutrientId: string | null;
  readonly originalName: string | null;
  readonly originalValue: number | null;
  readonly originalUnit: string | null;
  readonly qualifier: "approximate" | null;
  /** Machine-ish reason for invalid / unmapped rows (bounded text, no provider markup). */
  readonly note: string | null;
}

/** All amounts in one NutritionFacts share ONE basis. A source with mixed bases is split or rejected (never merged). */
export interface NutritionFacts {
  readonly nutritionId: NutritionId;
  readonly source: NutritionSource;
  readonly sourceRef: string; // source id string, barcode, or productId for listing_embedded
  readonly basisIssue: "mixed" | "unknown" | null; // non-null => basis is null
  readonly basis: NutrientBasis | null;
  readonly amounts: NutrientAmounts;
  readonly servingsPerPackage: number | null; // only when the source states it (listing panels)
  readonly name: string | null;
  readonly brand: string | null;
  readonly gtin: Gtin14 | null;
  readonly fetchedAt: EpochMs;
  readonly expiresAt: EpochMs;
  /** M15 (additive, optional): every mapped nutrient on the SAME basis as `amounts`. Absent on legacy records. */
  readonly nutrients?: readonly NutrientObservation[];
}

export interface ProductNutritionMatch {
  readonly productId: ProductId;
  readonly nutritionId: NutritionId;
  readonly source: NutritionSource;
  readonly method: MatchMethod;
  readonly score: number; // 0..100; 100 for barcode_exact and listing_embedded
  readonly confidence: MatchConfidence;
  readonly verified: boolean; // === (confidence === 'verified')
  readonly matchedName: string | null;
  readonly matchedBrand: string | null;
  readonly matcherVersion: string; // bump when scoring changes; forces re-evaluation
  readonly matchedAt: EpochMs;
  readonly expiresAt: EpochMs;
}
