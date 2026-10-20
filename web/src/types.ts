// M7 frozen seam types (Overseer-owned). Public API shapes come from @valuescope/contracts (type-only imports).
import type {
  ApiError, ContactAcceptedResponse, ContactRequest, ContactStatusResponse, CreateSearchResponse, GetProductResponse,
  GetSearchResponse, MetricRankingQuery, MetricRankingResponse, MetricRegistryResponse, SearchNutrientsResponse,
} from "@valuescope/contracts";

export type {
  ApiError, ContactAcceptedResponse, ContactRequest, ContactStatusResponse, CreateSearchResponse, GetProductResponse, GetSearchResponse, MetricRankingQuery, MetricRankingResponse,
  MetricRegistryResponse, SearchNutrientsResponse,
};

/** Every client call resolves (never throws) to one of these. */
export type ApiOutcome<T> =
  | { readonly kind: "ok"; readonly status: number; readonly body: T; readonly etag: string | null; readonly retryAfterMs: number | null }
  /** Emitted ONLY when a 304 arrives for an If-None-Match sent from a valid in-memory cache entry (same URL + ETag); body is that cached body. */
  | { readonly kind: "not_modified"; readonly body: T; readonly etag: string; readonly retryAfterMs: number | null }
  | { readonly kind: "api_error"; readonly status: number; readonly error: ApiError["error"]; readonly retryAfterMs: number | null }
  | { readonly kind: "network_error"; readonly reason: "offline" | "timeout" | "aborted" | "bad_response" };

export interface GetSearchOptions {
  readonly limit?: number;
  readonly section?: "ranked" | "rankedUnverified" | "unrankable";
  readonly cursor?: string;
}

export interface ApiClient {
  createSearch(body: { query: string; marketplace?: "US"; pages?: 1 | 2 | 3 | 4 | 5 }, signal?: AbortSignal): Promise<ApiOutcome<CreateSearchResponse>>;
  getSearch(searchId: string, opts?: GetSearchOptions, signal?: AbortSignal): Promise<ApiOutcome<GetSearchResponse>>;
  getProduct(productId: string, signal?: AbortSignal): Promise<ApiOutcome<GetProductResponse>>;
  /** M15 metric ranking. Optional so clients that predate it keep working; the metric panel is hidden when absent. */
  getMetricRegistry?(signal?: AbortSignal): Promise<ApiOutcome<MetricRegistryResponse>>;
  getMetricRanking?(searchId: string, query: MetricRankingQuery, signal?: AbortSignal): Promise<ApiOutcome<MetricRankingResponse>>;
  /** M33 (additive): label-gated nutrient availability for a search; a selector hint only, never a ranking. */
  getSearchNutrients?(searchId: string, signal?: AbortSignal): Promise<ApiOutcome<SearchNutrientsResponse>>;
  /** M36 (additive): whether the contact form can deliver. Absent or failing means unavailable. */
  getContactStatus?(signal?: AbortSignal): Promise<ApiOutcome<ContactStatusResponse>>;
  /** M36 (additive): send a contact message. Only a 202 with accepted:true means it was sent. */
  sendContact?(body: ContactRequest, signal?: AbortSignal): Promise<ApiOutcome<ContactAcceptedResponse>>;
}
