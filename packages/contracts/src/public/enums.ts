// PUBLIC enums (data-contracts.md sections 11 and 14).
export const SEARCH_NOTICE_CODES = ["pages_incomplete", "pages_unattributed", "nutrition_deadline_passed", "results_refreshing"] as const;
export type SearchNoticeCode = (typeof SEARCH_NOTICE_CODES)[number];

export const API_ERROR_CODES = [
  "invalid_request", "invalid_query", "unsupported_marketplace", "not_found",
  "rate_limited", "search_capacity_reached",
  "unauthorized", "forbidden", "method_not_allowed", "payload_too_large",
  "internal_error", "service_unavailable",
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export const RANK_STATUSES = ["ranked", "ranked_unverified", "unrankable"] as const;
export type RankStatus = (typeof RANK_STATUSES)[number];

export const UNRANKABLE_REASONS = [
  "price_missing", "price_invalid", "price_expired", "currency_mismatch", "unavailable",
  "identity_unreliable",
  "nutrition_pending", "nutrition_not_found", "nutrition_lookup_failed", "low_confidence_match",
  "protein_missing", "protein_zero",
  "basis_unknown", "basis_mixed",
  "serving_size_missing", "servings_per_package_missing", "servings_count_conflict",
  "net_quantity_missing", "net_quantity_ambiguous", "unit_unsupported", "volume_density_required",
  "multipack_ambiguous", "implausible_value",
] as const;
export type UnrankableReason = (typeof UNRANKABLE_REASONS)[number];

export const UNVERIFIED_REASONS = [
  "match_confidence_medium", "quantity_inferred", "quantity_approximate", "pack_count_inferred",
  "servings_inferred", "currency_assumed", "price_unverified", "identity_not_asin", "unit_scope_unconfirmed", "label_extracted",
] as const;
export type UnverifiedReason = (typeof UNVERIFIED_REASONS)[number];

export const RANK_WARNINGS = ["price_stale", "nutrition_stale", "page_attribution_unknown"] as const;
export type RankWarning = (typeof RANK_WARNINGS)[number];

export const COMPUTATION_FORMULAS = ["per_100g_x_net_mass", "per_100ml_x_net_volume", "per_serving_x_servings", "per_package_x_units"] as const;
export type ComputationFormula = (typeof COMPUTATION_FORMULAS)[number];
