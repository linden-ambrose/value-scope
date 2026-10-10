// Field state and provenance enums (data-contracts.md section 4).
export const FIELD_STATES = ["missing", "ambiguous", "unverified", "verified"] as const;
export type FieldState = (typeof FIELD_STATES)[number];

export const DATA_SOURCES = ["amazon_listing", "listing_embedded", "usda_fdc", "open_food_facts", "label_extraction", "system"] as const;
export type DataSource = (typeof DATA_SOURCES)[number];

/** label_extraction: future (provider-budget.md section 15). */
export const NUTRITION_SOURCES = ["listing_embedded", "usda_fdc", "open_food_facts", "label_extraction"] as const satisfies readonly DataSource[];
export type NutritionSource = (typeof NUTRITION_SOURCES)[number];

export const EXTRACTION_METHODS = ["structured_field", "text_parse", "barcode_exact", "fuzzy_match", "calculated", "default"] as const;
export type ExtractionMethod = (typeof EXTRACTION_METHODS)[number];

export const MISSING_REASONS = ["not_provided", "not_looked_up_yet", "lookup_failed", "unparseable", "negative_or_invalid"] as const;
export type MissingReason = (typeof MISSING_REASONS)[number];

export const AMBIGUITY_REASONS = ["conflicting_sources", "multiple_cues", "range", "basis_mixed"] as const;
export type AmbiguityReason = (typeof AMBIGUITY_REASONS)[number];

export const UNVERIFIED_WHYS = ["text_parse", "low_match_confidence", "approximate", "assumed_default", "unconfirmed_unit_scope", "extracted_from_image"] as const;
export type UnverifiedWhy = (typeof UNVERIFIED_WHYS)[number];
