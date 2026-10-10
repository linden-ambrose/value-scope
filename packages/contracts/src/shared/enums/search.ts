// Search lifecycle and pagination evidence enums (data-contracts.md sections 7, 9, 12).
export const SEARCH_STATUSES = ["queued", "fetching", "enriching", "complete", "partial", "failed"] as const;
export type SearchStatus = (typeof SEARCH_STATUSES)[number];

export const STAGE_STATUSES = ["pending", "running", "done", "failed", "skipped"] as const;
export type StageStatus = (typeof STAGE_STATUSES)[number];

export const SEARCH_FAILURE_CODES = ["upstream_failed", "upstream_timeout", "search_capacity_reached", "canceled", "internal_error"] as const;
export type SearchFailureCode = (typeof SEARCH_FAILURE_CODES)[number];

export const PAGE_STATES = ["never_fetched", "fetched_with_results", "fetched_empty", "failed", "incomplete", "attribution_unknown"] as const;
export type PageState = (typeof PAGE_STATES)[number];

export const PAGE_EVIDENCE_KINDS = ["provider_page_field", "single_page_request", "none"] as const;
export type PageEvidenceKind = (typeof PAGE_EVIDENCE_KINDS)[number];

export const PAGE_COVERAGES = ["full", "partial", "unattributed"] as const;
export type PageCoverage = (typeof PAGE_COVERAGES)[number];

export const PAGES_REQUESTED = [1, 2, 3, 4, 5] as const;
export type PagesRequested = (typeof PAGES_REQUESTED)[number];

export const FRESHNESS_STATES = ["fresh", "stale", "expired"] as const;
export type FreshnessState = (typeof FRESHNESS_STATES)[number];
