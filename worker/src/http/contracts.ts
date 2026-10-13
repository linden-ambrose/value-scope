// M6 seam contracts (Overseer-owned, FROZEN before parallel work). Types only: no runtime code, no imports of providers.
// Three modules meet here:
//   data-developer     -> worker/src/db/read.ts          (implements ReadRepo, plain D1 reads/writes, no HTTP)
//   product-developer  -> worker/src/http/map.ts and capacity-view.ts (pure functions, implements PublicMapper)
//   platform-developer -> worker/src/http/{router,handlers,etag,headers,admin,index}.ts and worker/src/index.ts (consumes both)
// Nothing here may expose a provider name/id, snapshot id, ledger entry id or raw payload to a public response type.
import type {
  ApiErrorCode, CapacityNotice, CapacityReason, CreateSearchResponse, FreshnessState, GetProductResponse, GetSearchResponse,
  IsoTimestamp, Marketplace, RecentQueriesResponse, SearchFailureCode, SearchStatus, SearchSummary,
} from "@valuescope/contracts";
import type { EpochMs } from "@valuescope/contracts";
import type { SearchView } from "../db/search";

// ------------------------------------------------------------------ data-developer: ReadRepo (db/read.ts)

/** Job facts the public SearchSummary.retry / failure may use. Never a snapshot or provider field. */
export interface PublicJobFacts {
  readonly status: "queued" | "running" | "waiting" | "succeeded" | "failed" | "canceled";
  readonly attempts: number;
  readonly maxAttempts: number;
  /** jobs.last_error_code (JOB_FAILURE_CODES, includes provider_disabled) or null. */
  readonly lastErrorCode: string | null;
  readonly lastErrorAt: EpochMs | null;
  readonly nextAttemptAt: EpochMs | null;
  readonly deadlineAt: EpochMs;
}

/** The two small rows the ETag/capacity class needs when F is not `fresh` (budget_periods + runtime_flags). */
export interface CapacityState {
  readonly periodKey: string;
  readonly startsAt: EpochMs;
  readonly endsAt: EpochMs;
  readonly ceiling: number;
  readonly used: number | null;       // null when unreadable => UNKNOWN (period_boundary class, no reset time; never 'exhausted')
  readonly tripped: boolean;
  readonly shadowsDone: boolean;
  readonly scrapingEnabled: boolean | null; // runtime flag; null/unreadable => off
  readonly externalTrip: boolean | null;    // null/unreadable => treated as tripped (scraping_disabled)
}

export interface RecentQueryRow { readonly query: string; readonly marketplace: Marketplace; readonly lastRequestedAt: EpochMs; readonly requestCount: number }

export interface AdminCounters {
  readonly searchesByStatus: Readonly<Record<SearchStatus, number>>;
  readonly nutritionLookupsByStatus: Readonly<Record<string, number>>;
  readonly usdaCallsThisHour: number;
}

export interface ReadRepo {
  /** One bounded read; null when the search has no job (never throws for that). */
  readPublicJob(searchId: string): Promise<PublicJobFacts | null>;
  /** Only queries with recent_queries.last_completed_at set, ordered by recency/popularity, <= limit (max 20). */
  listRecentQueries(limit: number): Promise<RecentQueryRow[]>;
  /** Current-period capacity rows; null when the period row is not open (=> fail closed by the caller). */
  readCapacityState(nowMs: EpochMs): Promise<CapacityState | null>;
  readAdminCounters(nowMs: EpochMs): Promise<AdminCounters>;
}

// ------------------------------------------------------------------ product-developer: PublicMapper (http/map.ts, capacity-view.ts)

/** Read-time capacity class for one response: the SAME value feeds SearchSummary.capacity, results.staleReason and the ETag C. */
export interface CapacityView {
  /** null whenever results are fresh or the stale serve is demand-only (low_demand). */
  readonly reason: Exclude<CapacityReason, "low_demand"> | null;
  /** Derived (deriveCapacityResetsAt / publicResetsAt); null when unknowable. Never persisted. */
  readonly resetsAt: IsoTimestamp | null;
  /** The ETag C token: "0", or the reason; when a reset time is shown it is suffixed `@<resetEpochSeconds>` so a changed
   *  or vanished reset time can never be hidden behind a 304 (same reason, different public body => different ETag). */
  readonly etagClass: string;
}

export interface SummaryInput {
  readonly view: SearchView;
  readonly job: PublicJobFacts | null;
  readonly now: EpochMs;
  readonly freshness: FreshnessState | null;     // F (null while asOf is null)
  readonly capacity: CapacityView;
  /** Up to 10 completed searches for CapacityNotice.suggestions (already public-safe RecentQuery shapes). */
  readonly suggestions: RecentQueriesResponse["queries"];
  readonly servedFrom: "this_search" | "previous_search" | null;
  /** The freshness policy the caller classified F with (defaults to DEFAULT_FRESHNESS_POLICY); staleAt/expiresAt use the SAME one. */
  readonly policy?: import("../internal/freshness").FreshnessPolicy;
}

export interface PublicMapper {
  toSearchSummary(i: SummaryInput): SearchSummary;
  /** Failure mapping table of data-contracts.md section 14 (provider_disabled never becomes a generic internal failure text). */
  failureFor(code: string | null, capacityReason: CapacityReason | null, resetsAt: IsoTimestamp | null): { code: SearchFailureCode; capacityReason: CapacityReason | null; message: string; retryable: boolean; retryAfter: IsoTimestamp | null };
  capacityNotice(view: CapacityView, suggestions: RecentQueriesResponse["queries"]): CapacityNotice | null;
}

// ------------------------------------------------------------------ platform-developer: what handlers return

export interface HandlerResult {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown | null; // JSON-serialisable public type; null for 204/304
}

/** The public response union the handlers may serialise (compile-time allowlist of public types). */
export type PublicBody = CreateSearchResponse | GetSearchResponse | GetProductResponse | RecentQueriesResponse | { ok: true; time: IsoTimestamp; version: string } | { error: { code: ApiErrorCode } };
