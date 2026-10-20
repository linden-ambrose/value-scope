// Public API (data-contracts.md section 14). PUBLIC. Mutable members exactly as documented.
import type {
  AvailabilityState, CapacityReason, CurrencyCode, FreshnessState, IsoTimestamp, Marketplace, NutrientBasisKind,
  NutritionLookupStatus, PageCoverage, PageEvidenceKind, PageState, PagesRequested, PublicField, SearchFailureCode,
  SearchId, SearchStatus, ServingSize, StageStatus, UsageUnit,
} from "../shared/index";
import type { ApiErrorCode, SearchNoticeCode } from "./enums";
import type { FreshnessInfo, NutritionView, PriceView, ProductSummary, RankedSearchResult } from "./ranking";
import type { ProductLabelView, ProductNutrientView } from "./metrics";

export interface CreateSearchRequest {
  query: string; // 2..100 chars after normalisation
  marketplace?: Marketplace; // default 'US'
  pages?: PagesRequested; // default 1
}

export interface PollHint {
  intervalMs: number; // recommended delay before next GET
  nextPollAfter: IsoTimestamp;
  giveUpAfter: IsoTimestamp; // the search deadline
}

export interface PageSummary {
  page: number;
  state: PageState;
  recordCount: number;
  evidence: PageEvidenceKind;
  fetchedAt: IsoTimestamp | null;
  freshness: FreshnessState | null;
}

export interface SearchProgress {
  listing: StageStatus;
  nutrition: StageStatus;
  productsTotal: number;
  nutritionResolved: number; // products whose lookup is matched or no_match (or failed-for-now)
}

export interface RetryMetadata {
  attempt: number; // 1-based attempt currently running or last run
  maxAttempts: number;
  nextRetryAt: IsoTimestamp | null; // null when no retry is scheduled
  lastError: { code: string; message: string; at: IsoTimestamp } | null; // sanitised
}

export interface SearchFailure {
  code: SearchFailureCode;
  capacityReason: CapacityReason | null; // set when code === 'search_capacity_reached'
  message: string;
  retryable: boolean; // whether a NEW POST /api/searches may succeed later
  retryAfter: IsoTimestamp | null;
}

export interface SearchNotice {
  code: SearchNoticeCode;
  message: string;
}

export interface RecentQuery {
  query: string;
  marketplace: Marketplace;
  lastRequestedAt: IsoTimestamp;
  requestCount: number;
}

export interface CapacityNotice {
  reason: Exclude<CapacityReason, 'low_demand'>; // budget reasons only: a demand-only stale serve sets staleReason but never a notice
  resetsAt: IsoTimestamp | null; // start of the next budget period when reason is allowance_exhausted | period_boundary
  /** M34: ALWAYS an empty array. Other visitors' query texts are never exposed (field kept for shape compatibility). */
  suggestions: RecentQuery[];
}

export interface SearchSummary {
  searchId: SearchId;
  query: string; // normalised, as searched
  marketplace: Marketplace;
  pagesRequested: PagesRequested;
  status: SearchStatus;
  progress: SearchProgress;
  failure: SearchFailure | null; // non-null only when status === 'failed'
  retry: RetryMetadata | null;
  pageCoverage: PageCoverage | null;
  notices: SearchNotice[];
  pages: PageSummary[]; // empty until the listing is persisted
  asOf: IsoTimestamp | null;
  freshness: FreshnessInfo | null;
  /** Set at READ time only when a stale/expired list is served instead of refreshed for a BUDGET reason; null whenever results are fresh. */
  capacity: CapacityNotice | null;
  requestedAt: IsoTimestamp;
  completedAt: IsoTimestamp | null;
  version: number; // increments on every change; used for ETag
}

export interface CreateSearchResponse {
  search: SearchSummary;
  results: RankedSearchResult | null; // best available: this search's, or a stale previous search's, or null
  poll: PollHint | null; // null when the search is terminal
}

export interface GetSearchQuery {
  limit?: number; // per section, default 25, max 100
  section?: "ranked" | "rankedUnverified" | "unrankable"; // omit = top `limit` of each
  cursor?: string; // opaque, valid only together with `section`
}

export interface GetSearchResponse {
  search: SearchSummary;
  results: RankedSearchResult | null;
  nextCursor: string | null;
  poll: PollHint | null;
}

/** ETag part F: freshness class; 'none' while asOf is null. */
export type EtagFreshnessClass = FreshnessState | "none";
/** ETag part C: the CapacityNotice reason or `0`. */
export type EtagCapacityPart = CapacityNotice["reason"] | "0";

export interface PriceHistoryPoint {
  observedAt: IsoTimestamp;
  amountMinor: number | null;
  currency: CurrencyCode | null;
  availability: AvailabilityState;
}
export interface GetProductResponse {
  product: ProductSummary;
  price: PriceView;
  nutrition: NutritionView | null;
  nutritionFacts: {
    basis: NutrientBasisKind | null;
    serving: ServingSize | null;
    proteinG: PublicField<number>;
    caloriesKcal: PublicField<number>;
    fatG: PublicField<number>;
    carbsG: PublicField<number>;
    fiberG: PublicField<number>;
    sugarG: PublicField<number>;
    sodiumMg: PublicField<number>;
  } | null;
  priceHistory: PriceHistoryPoint[]; // newest first, max 30
  /** M15 (additive, optional): all observed nutrients on the record's basis; absent for legacy records. */
  nutrients?: ProductNutrientView[];
  /** M33 (additive, optional): label evidence; see ProductLabelView. */
  label?: ProductLabelView;
}

/** @deprecated M34: GET /api/recent-queries is no longer served publicly (404). Type kept for compatibility. */
export interface RecentQueriesResponse { queries: RecentQuery[] } // max 20
export interface HealthResponse { ok: true; time: IsoTimestamp; version: string }

// Admin
export interface CancelSearchResponse { search: SearchSummary }
export interface AdminBudgetSummary {
  periodKey: string; unit: UsageUnit; allowance: number; ceiling: number;
  reserved: number; consumed: number; uncertain: number; adjust: number; used: number; usedFraction: number;
  tripped: boolean; externalTrip: boolean; scrapingEnabled: boolean; proposedRecordsPerPageEstimate: number | null;
}
export interface AdminStatsResponse {
  day: string; // YYYY-MM-DD UTC
  budget: AdminBudgetSummary; // admin-only, never public
  searchesByStatus: Record<SearchStatus, number>;
  nutritionLookupsByStatus: Record<NutritionLookupStatus, number>;
  usdaCallsThisHour: number; usdaHourlyBudget: number;
}

export interface ApiError {
  error: {
    code: ApiErrorCode;
    message: string; // human, no provider names, no secrets, no stack traces
    retryable: boolean;
    requestId: string;
    retry: RetryMetadata | null; // set for rate_limited / search_capacity_reached / service_unavailable
    capacity?: CapacityNotice; // set for search_capacity_reached
    details?: { field: string; problem: string }[]; // validation errors only
  };
}

/** M36. POST /api/contact (application/json, body <= 8 KiB). Delivered by email to the operator; never stored or shown publicly. */
export interface ContactRequest {
  name?: string; // optional, <= 100 chars after trim
  email: string; // required (for replies), <= 254 chars, single address, no whitespace or CR/LF
  subject: string; // required, 1..150 chars after trim, no CR/LF
  message: string; // required, 10..5000 chars after trim
  /** Honeypot: must be absent or empty. A filled value is rejected (400 invalid_request). */
  website?: string;
  /** Client-measured ms between form render and submit; < 3000 is rejected (400 invalid_request). Low-cost bot filter only. */
  elapsedMs?: number;
}
/** 202 response: sent ONLY after the delivery transport confirmed acceptance. Errors use ApiError:
 *  400 invalid_request (details: field/problem), 413 payload_too_large, 405 method_not_allowed,
 *  503 service_unavailable (no transport configured, or the transport refused or failed: nothing was delivered). */
export interface ContactAcceptedResponse {
  accepted: true;
  requestId: string;
}
/** GET /api/contact: whether a delivery transport is configured. No other detail is exposed. */
export interface ContactStatusResponse {
  available: boolean;
}
