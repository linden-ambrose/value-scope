// CreateSearchResponse and GetSearchResponse fixtures for every status and notice shape.
import type { CapacityNotice, CreateSearchResponse, GetSearchResponse, PollHint, SearchSummary } from "@valuescope/contracts";
import { FRESH, RECENT, SEARCH_A, SEARCH_PREV, STALE, iso } from "./common";
import { freshResults, previousResults, staleBudgetResults } from "./items";

const base: SearchSummary = {
  searchId: SEARCH_A,
  query: "protein bars",
  marketplace: "US",
  pagesRequested: 1,
  status: "queued",
  progress: { listing: "pending", nutrition: "pending", productsTotal: 0, nutritionResolved: 0 },
  failure: null,
  retry: null,
  pageCoverage: null,
  notices: [],
  pages: [],
  asOf: null,
  freshness: null,
  capacity: null,
  requestedAt: iso("2026-10-10T08:00:00.000Z"),
  completedAt: null,
  version: 1,
};

const poll: PollHint = {
  intervalMs: 3000,
  nextPollAfter: iso("2026-10-10T08:00:03.000Z"),
  giveUpAfter: iso("2026-10-10T08:30:00.000Z"),
};

const page1 = {
  page: 1,
  state: "fetched_with_results" as const,
  recordCount: 48,
  evidence: "single_page_request" as const,
  fetchedAt: iso("2026-10-09T12:00:00.000Z"),
  freshness: "fresh" as const,
};

const done: SearchSummary = {
  ...base,
  status: "complete",
  progress: { listing: "done", nutrition: "done", productsTotal: 48, nutritionResolved: 48 },
  pageCoverage: "full",
  pages: [page1],
  asOf: FRESH.asOf,
  freshness: FRESH,
  completedAt: iso("2026-10-09T12:05:00.000Z"),
  version: 9,
};

export const capacityNotice: CapacityNotice = {
  reason: "allowance_exhausted",
  resetsAt: iso("2026-11-01T00:00:00.000Z"),
  suggestions: RECENT,
};

export const createCacheHit200: CreateSearchResponse = { search: done, results: freshResults, poll: null };
export const createAccepted202: CreateSearchResponse = { search: base, results: null, poll };
export const createStaleRefreshing202: CreateSearchResponse = {
  search: {
    ...base,
    status: "queued",
    asOf: STALE.asOf,
    freshness: STALE,
    notices: [{ code: "results_refreshing", message: "Showing earlier results while this search refreshes." }],
  },
  results: previousResults,
  poll,
};
export const createStaleCapacity200: CreateSearchResponse = {
  search: { ...done, searchId: SEARCH_PREV, asOf: STALE.asOf, freshness: STALE, capacity: capacityNotice },
  results: staleBudgetResults,
  poll: null,
};

export const getQueued: GetSearchResponse = { search: base, results: null, nextCursor: null, poll };
export const getFetching: GetSearchResponse = {
  search: {
    ...base,
    status: "fetching",
    progress: { listing: "running", nutrition: "pending", productsTotal: 0, nutritionResolved: 0 },
    retry: {
      attempt: 2,
      maxAttempts: 4,
      nextRetryAt: iso("2026-10-10T08:01:00.000Z"),
      lastError: { code: "upstream_failed", message: "The listing source did not respond in time.", at: iso("2026-10-10T08:00:30.000Z") },
    },
    version: 3,
  },
  results: null,
  nextCursor: null,
  poll,
};
export const getFetchingRefreshing: GetSearchResponse = {
  search: { ...createStaleRefreshing202.search, status: "fetching", version: 3 },
  results: previousResults,
  nextCursor: null,
  poll,
};
export const getEnriching: GetSearchResponse = {
  search: {
    ...base,
    status: "enriching",
    progress: { listing: "done", nutrition: "running", productsTotal: 48, nutritionResolved: 20 },
    pageCoverage: "full",
    pages: [page1],
    asOf: FRESH.asOf,
    freshness: FRESH,
    version: 6,
  },
  results: null,
  nextCursor: null,
  poll,
};
export const getComplete: GetSearchResponse = { search: done, results: freshResults, nextCursor: "eyJvIjoyNX0", poll: null };
export const getPartial: GetSearchResponse = {
  search: {
    ...done,
    status: "partial",
    pageCoverage: "partial",
    pagesRequested: 2,
    pages: [page1, { page: 2, state: "incomplete", recordCount: 10, evidence: "provider_page_field", fetchedAt: null, freshness: null }],
    progress: { listing: "done", nutrition: "failed", productsTotal: 58, nutritionResolved: 40 },
    notices: [
      { code: "pages_incomplete", message: "Some result pages could not be confirmed, so the list may be missing products." },
      { code: "nutrition_deadline_passed", message: "Nutrition data for some products is still being looked up." },
    ],
    version: 12,
  },
  results: freshResults,
  nextCursor: null,
  poll: null,
};
export const getUnattributed: GetSearchResponse = {
  search: {
    ...done,
    pageCoverage: "unattributed",
    notices: [{ code: "pages_unattributed", message: "Page numbers are unavailable for this search. Products are shown as returned, without per-page grouping." }],
  },
  results: freshResults,
  nextCursor: null,
  poll: null,
};
export const getFailed: GetSearchResponse = {
  search: {
    ...base,
    status: "failed",
    progress: { listing: "failed", nutrition: "skipped", productsTotal: 0, nutritionResolved: 0 },
    failure: {
      code: "upstream_timeout",
      capacityReason: null,
      message: "The listing source took too long. Please try again later.",
      retryable: true,
      retryAfter: null,
    },
    completedAt: iso("2026-10-10T08:30:00.000Z"),
    version: 8,
  },
  results: null,
  nextCursor: null,
  poll: null,
};
export const getFailedCapacity: GetSearchResponse = {
  search: {
    ...getFailed.search,
    failure: {
      code: "search_capacity_reached",
      capacityReason: "headroom_reserved",
      message: "New searches are temporarily unavailable.",
      retryable: true,
      retryAfter: iso("2026-11-01T00:00:00.000Z"),
    },
  },
  results: null,
  nextCursor: null,
  poll: null,
};
export const getStaleWithCapacity: GetSearchResponse = {
  search: createStaleCapacity200.search,
  results: staleBudgetResults,
  nextCursor: null,
  poll: null,
};
