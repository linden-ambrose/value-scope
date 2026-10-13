// M14 shared contract (Overseer-owned): one canonical per-nutrient row, persisted in D1 table nutrition_nutrients.
// Absent row = not reported (missing). 'zero' = verified zero. 'invalid' = rejected/incompatible (reason in `note`).
// 'unmapped' = provider nutrient with no registry id (identity and original value kept, no canonical amount).
import type { NutrientId } from "../domain/measures";

export type NutrientRowState = "present" | "zero" | "trace" | "unavailable" | "invalid" | "unmapped";
export type CanonicalUnit = "g" | "mg" | "ug" | "kcal";
/** Registry id, or `unmapped:<source>:<sourceNutrientId>` for a provider nutrient without a registry id. */
export type NutrientKey = NutrientId | `unmapped:${string}`;

export interface NutrientRow {
  readonly nutritionId: string;
  readonly nutrientKey: NutrientKey;
  readonly state: NutrientRowState;
  /** Canonical unit amount. Non-null ONLY for 'present' (>0) and 'zero' (=0). */
  readonly amount: number | null;
  readonly unit: CanonicalUnit | null;
  readonly sourceNutrientId: string | null;
  readonly originalName: string | null;
  readonly originalValue: number | null;
  readonly originalUnit: string | null;
  /** 'approximate' = provider modifier '~'. */
  readonly qualifier: "approximate" | null;
  readonly note: string | null;
}
