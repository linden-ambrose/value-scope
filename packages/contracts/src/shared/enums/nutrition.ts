// Nutrition enums (data-contracts.md section 8).
export const NUTRIENT_BASIS_KINDS = ["per_serving", "per_100g", "per_100ml", "per_package"] as const;
export type NutrientBasisKind = (typeof NUTRIENT_BASIS_KINDS)[number];

export const MATCH_METHODS = ["listing_embedded", "barcode_exact", "fuzzy_title_brand", "label_extraction"] as const;
export type MatchMethod = (typeof MATCH_METHODS)[number];

export const MATCH_CONFIDENCES = ["verified", "high", "medium", "low"] as const;
export type MatchConfidence = (typeof MATCH_CONFIDENCES)[number];

export const NUTRITION_LOOKUP_STATUSES = ["in_progress", "retry_wait", "matched", "no_match", "failed"] as const;
export type NutritionLookupStatus = (typeof NUTRITION_LOOKUP_STATUSES)[number];
