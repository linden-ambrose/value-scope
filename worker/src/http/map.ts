// M6 public mapper (data-contracts.md section 14). Pure and total: every field is copied by name (never spread), nothing
// from a row, job or provider shape reaches the output except the allowlisted values below. `now` is injected.
// Totality: every epoch -> ISO conversion goes through isoOrNull (null outside [0, 9999-12-31T23:59:59.999Z], NaN, or a
// non-number), so no RangeError and no extended-year string can escape; the only non-nullable time, requestedAt, uses
// the documented REQUESTED_AT_UNKNOWN sentinel (see requestedAtIso).
import type {
  CapacityNotice, CapacityReason, EpochMs, FreshnessInfo, IsoTimestamp, Marketplace, PageSummary, PagesRequested, RecentQueriesResponse,
  RetryMetadata, SearchFailure, SearchFailureCode, SearchNotice, SearchSummary,
} from "@valuescope/contracts";
import { deriveCapacityResetsAt } from "../domain/budget";
import { DEFAULT_FRESHNESS_POLICY, classifyFreshness, effectiveSearchWindow } from "../domain/freshness";
import type { FreshnessPolicy } from "../internal/freshness";
import type { CapacityView, PublicJobFacts, PublicMapper, SummaryInput } from "./contracts";

/** Largest epoch ms that still renders as a 4-digit-year ISO string (9999-12-31T23:59:59.999Z). */
const MAX_ISO_MS = 253_402_300_799_999;

function isoOrNull(ms: unknown): IsoTimestamp | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || ms > MAX_ISO_MS) return null;
  try {
    return new Date(ms).toISOString() as IsoTimestamp;
  } catch {
    return null;
  }
}

/**
 * requestedAt is non-null in SearchSummary. The repository validates it as an integer, so this only matters for a
 * corrupt row: an unrepresentable value (NaN, non-number, negative, above 9999-12-31) maps to the Unix-epoch sentinel.
 * DECISION: the sentinel is chosen over `now`, completedAt or a clamp to year 9999 because it is self-evidently not a
 * real request time, whereas any of those would be a plausible-looking but invented time. A valid value is never
 * altered (so a real request time never becomes 1970).
 */
const REQUESTED_AT_UNKNOWN = "1970-01-01T00:00:00.000Z" as IsoTimestamp;
function requestedAtIso(ms: unknown): IsoTimestamp {
  return isoOrNull(ms) ?? REQUESTED_AT_UNKNOWN;
}

// ---------------------------------------------------------------- failure table

type FailureRow = { readonly code: SearchFailureCode; readonly message: string };
const UPSTREAM_FAILED: FailureRow = { code: "upstream_failed", message: "The product search service could not complete this search. Please try again later." };
const UPSTREAM_TIMEOUT: FailureRow = { code: "upstream_timeout", message: "The product search took too long and was stopped. Please try again later." };
const CANCELED: FailureRow = { code: "canceled", message: "This search was canceled." };
const INTERNAL: FailureRow = { code: "internal_error", message: "Something went wrong while processing this search. Please try again later." };

/** JobFailureCode (and the SearchFailureCode aliases a listing stores) -> public failure. Unknown codes are NOT in this map. */
const FAILURE_TABLE: Readonly<Record<string, FailureRow>> = Object.freeze({
  trigger_rejected: UPSTREAM_FAILED,
  trigger_retries_exhausted: UPSTREAM_FAILED,
  snapshot_failed: UPSTREAM_FAILED,
  download_failed: UPSTREAM_FAILED,
  payload_invalid: UPSTREAM_FAILED,
  ingest_failed: UPSTREAM_FAILED,
  trigger_outcome_unknown: UPSTREAM_FAILED,
  upstream_failed: UPSTREAM_FAILED,
  snapshot_deadline_exceeded: UPSTREAM_TIMEOUT,
  upstream_timeout: UPSTREAM_TIMEOUT,
  snapshot_canceled: CANCELED,
  canceled_by_admin: CANCELED,
  canceled: CANCELED,
  internal_error: INTERNAL,
});

// Failure messages (a failed search: no claim about earlier results being shown). The failure is stored and outlives the
// condition that caused it, so every message is past tense and tied to when this search ran, never to CURRENT state.
const CAPACITY_MESSAGES: Readonly<Record<Exclude<CapacityReason, "low_demand">, string>> = {
  allowance_exhausted: "The monthly live product search allowance had been used up when this search ran.",
  headroom_reserved: "Live product searches were limited when this search ran, to protect capacity for popular queries.",
  scraping_disabled: "Live product searches were switched off when this search ran.",
  period_boundary: "Live product searches were paused briefly around the monthly reset when this search ran.",
};
// D-provider_disabled (docs/m6-plan.md "Decisions recorded"): the stored failure outlives a later re-enable, so the text
// must not assert the CURRENT switch state.
const PROVIDER_DISABLED_MESSAGE = "This search was paused while live searches were switched off; start a new search to try again.";
const CAPACITY_REASONS_BUDGET = ["allowance_exhausted", "headroom_reserved", "scraping_disabled", "period_boundary"] as const;

function budgetReasonOrNull(r: CapacityReason | null): (typeof CAPACITY_REASONS_BUDGET)[number] | null {
  return CAPACITY_REASONS_BUDGET.find((x) => x === r) ?? null;
}

/**
 * Single failure mapping table (data-contracts.md section 14).
 * DECISIONS: provider_disabled (a held run, F1) is surfaced as search_capacity_reached / scraping_disabled / retryable, not as a
 * generic internal error; its message follows D-provider_disabled (docs/m6-plan.md). search_capacity_reached with no (or
 * only a demand) reason falls back to headroom_reserved with retryAfter null: the public contract requires a reason and
 * that value makes the least specific claim. Unknown/absent codes -> internal_error.
 */
export function failureFor(
  code: string | null,
  capacityReason: CapacityReason | null,
  resetsAt: IsoTimestamp | null,
): { code: SearchFailureCode; capacityReason: CapacityReason | null; message: string; retryable: boolean; retryAfter: IsoTimestamp | null } {
  if (code === "provider_disabled") {
    return { code: "search_capacity_reached", capacityReason: "scraping_disabled", message: PROVIDER_DISABLED_MESSAGE, retryable: true, retryAfter: null };
  }
  if (code === "search_capacity_reached") {
    const specific = budgetReasonOrNull(capacityReason);
    const reason = specific ?? "headroom_reserved";
    return { code: "search_capacity_reached", capacityReason: reason, message: CAPACITY_MESSAGES[reason], retryable: true, retryAfter: specific === null ? null : resetsAt };
  }
  const row = typeof code === "string" && Object.prototype.hasOwnProperty.call(FAILURE_TABLE, code) ? (FAILURE_TABLE[code] as FailureRow) : INTERNAL;
  return { code: row.code, capacityReason: null, message: row.message, retryable: true, retryAfter: null };
}

// ---------------------------------------------------------------- capacity notice

export function capacityNotice(view: CapacityView, suggestions: RecentQueriesResponse["queries"]): CapacityNotice | null {
  const reason = budgetReasonOrNull(view.reason);
  if (reason === null) return null;
  const list = Array.isArray(suggestions) ? suggestions.slice(0, 10) : [];
  return {
    reason,
    resetsAt: view.resetsAt,
    suggestions: list.map((q) => ({
      query: q.query,
      marketplace: q.marketplace,
      lastRequestedAt: q.lastRequestedAt,
      requestCount: q.requestCount,
    })),
  };
}

// ---------------------------------------------------------------- summary

function isActiveJob(j: PublicJobFacts): boolean {
  return j.status === "queued" || j.status === "running" || j.status === "waiting";
}

function retryOf(job: PublicJobFacts | null): RetryMetadata | null {
  if (job === null || !isActiveJob(job)) return null;
  const nextRetryAt = isoOrNull(job.nextAttemptAt);
  const at = isoOrNull(job.lastErrorAt);
  const hasError = typeof job.lastErrorCode === "string" && job.lastErrorCode !== "" && at !== null;
  if (nextRetryAt === null && !hasError) return null;
  let lastError: RetryMetadata["lastError"] = null;
  if (hasError && at !== null) {
    const f = failureFor(job.lastErrorCode, null, null);
    lastError = { code: f.code, message: f.message, at };
  }
  return {
    attempt: Number.isInteger(job.attempts) && job.attempts >= 1 ? job.attempts : 1,
    maxAttempts: Number.isInteger(job.maxAttempts) && job.maxAttempts >= 1 ? job.maxAttempts : 1,
    nextRetryAt,
    lastError,
  };
}

const KNOWN_JOB_CODES = new Set<string>([...Object.keys(FAILURE_TABLE), "provider_disabled", "search_capacity_reached"]);

function failureOf(i: SummaryInput): SearchFailure | null {
  if (i.view.status !== "failed") return null;
  const job = i.job;
  const jobCode = job !== null && (job.status === "failed" || job.status === "canceled") ? job.lastErrorCode : null;
  const code = jobCode !== null && KNOWN_JOB_CODES.has(jobCode) ? jobCode : i.view.failureCode;
  // D-persisted-reason (docs/m6-plan.md): the PERSISTED searches.capacity_reason, never the read-time class, with a reset
  // derived from when the search ended (deriveCapacityResetsAt applies publicResetsAt: null unless strictly in the future).
  const persisted = i.view.capacityReason ?? null;
  const refusedAt = (i.view.completedAt ?? i.view.requestedAt) as number;
  const retryAfter = deriveCapacityResetsAt(persisted, refusedAt, i.now as number);
  const f = failureFor(code, persisted, retryAfter);
  return { code: f.code, capacityReason: f.capacityReason, message: f.message, retryable: f.retryable, retryAfter: f.retryAfter };
}

function noticesOf(i: SummaryInput): SearchNotice[] {
  const out: SearchNotice[] = [];
  const v = i.view;
  if (v.status === "failed") return out; // data-contracts.md section 14: the failure block carries the message
  if (v.pageCoverage === "partial") {
    out.push({ code: "pages_incomplete", message: "Some result pages could not be confirmed, so the list may be missing products." });
  } else if (v.pageCoverage === "unattributed") {
    out.push({ code: "pages_unattributed", message: "Page numbers are unavailable for this search. Products are shown as returned, without per-page grouping." });
  }
  if (v.status === "partial") {
    out.push({ code: "nutrition_deadline_passed", message: "Nutrition data for some products is still being looked up." });
  }
  if (refreshInFlight(i)) {
    out.push({ code: "results_refreshing", message: "Showing earlier results while this search refreshes." });
  }
  return out;
}

/** A refresh of this search is running while a previous list is served (no capacity notice, results_refreshing instead). */
function refreshInFlight(i: SummaryInput): boolean {
  return (i.view.status === "queued" || i.view.status === "fetching") && i.servedFrom === "previous_search";
}

/** The single freshness policy for every window in this summary (the one the caller classified F with). */
function policyOf(i: SummaryInput): FreshnessPolicy {
  return i.policy ?? DEFAULT_FRESHNESS_POLICY;
}

function pagesOf(i: SummaryInput): PageSummary[] {
  const rows = i.view.pages;
  if (!Array.isArray(rows)) return [];
  const policy = policyOf(i);
  return rows.map((p) => {
    const fetchedAt = isoOrNull(p.fetchedAt);
    const w = effectiveSearchWindow(policy, { productsTotal: p.recordCount, anyPageFetchedEmpty: p.state === "fetched_empty" });
    return {
      page: p.page,
      state: p.state,
      recordCount: p.recordCount,
      evidence: p.evidenceKind,
      fetchedAt,
      freshness: fetchedAt === null || !Number.isFinite(i.now as number) ? null : classifyFreshness(p.fetchedAt as EpochMs, i.now, w),
    };
  });
}

function freshnessOf(i: SummaryInput): { asOf: IsoTimestamp | null; info: FreshnessInfo | null } {
  const v = i.view;
  const own = v.asOf;
  // F is computed by the caller from the SERVED list; when this search has no asOf yet the previous list's asOf describes it.
  const asOfMs = own !== null ? (own as number) : i.servedFrom === "previous_search" && i.freshness !== null && v.previous !== null ? (v.previous.asOf as number) : null;
  const asOf = isoOrNull(asOfMs);
  if (asOfMs === null || asOf === null) return { asOf: null, info: null };
  if (i.freshness === null) return { asOf, info: null };
  const productsTotal = own !== null ? v.productsTotal : v.previous !== null ? v.previous.productsTotal : v.productsTotal;
  const anyEmpty = Array.isArray(v.pages) && v.pages.some((p) => p.state === "fetched_empty");
  const w = effectiveSearchWindow(policyOf(i), { productsTotal, anyPageFetchedEmpty: anyEmpty });
  const staleAt = isoOrNull(asOfMs + w.freshMs);
  const expiresAt = isoOrNull(asOfMs + w.staleMs);
  if (staleAt === null || expiresAt === null) return { asOf, info: null };
  return { asOf, info: { state: i.freshness, asOf, staleAt, expiresAt } };
}

export function toSearchSummary(i: SummaryInput): SearchSummary {
  const v = i.view;
  const { asOf, info } = freshnessOf(i);
  const served = i.servedFrom !== null;
  const notFresh = i.freshness !== null && i.freshness !== "fresh";
  return {
    searchId: v.searchId as SearchSummary["searchId"],
    query: v.queryNormalized,
    marketplace: v.marketplace,
    pagesRequested: v.pagesRequested,
    status: v.status,
    progress: {
      listing: v.listingStage,
      nutrition: v.nutritionStage,
      productsTotal: v.productsTotal,
      nutritionResolved: v.nutritionResolved,
    },
    failure: failureOf(i),
    retry: retryOf(i.job),
    pageCoverage: v.pageCoverage,
    notices: noticesOf(i),
    pages: pagesOf(i),
    asOf,
    freshness: info,
    capacity: served && notFresh && !refreshInFlight(i) ? capacityNotice(i.capacity, i.suggestions) : null,
    requestedAt: requestedAtIso(v.requestedAt),
    completedAt: isoOrNull(v.completedAt),
    version: v.version,
  };
}

export function createPublicMapper(): PublicMapper {
  return { toSearchSummary, failureFor, capacityNotice };
}
