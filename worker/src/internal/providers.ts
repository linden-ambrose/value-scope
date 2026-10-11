// Provider interfaces (data-contracts.md section 13). INTERNAL.
import type {
  BudgetPeriodKind, Gtin14, IdempotencyKey, Marketplace, NutritionFacts, NutritionSource, PageEvidenceKind, ProductId, UsageUnit,
} from "@valuescope/contracts";
import type { SearchProviderId, FetchStatus, ProviderErrorKind } from "./enums";
import type { AmazonProductRecord } from "./records";
import type { PaginationEvidence } from "./pages";

/**
 * The runtime AbortSignal where the global exists (Workers); structural fallback where it does not (the node unit-test
 * tsconfig has no DOM/runtime lib). Documented as `AbortSignal` in data-contracts.md section 13.
 */
export type ProviderSignal = typeof globalThis extends { AbortSignal: { prototype: infer S } } ? S : { readonly aborted: boolean };

export interface ProviderError {
  readonly kind: ProviderErrorKind;
  readonly code: string; // short stable code, no secrets, no URLs
  readonly retryAfterMs: number | null;
  readonly httpStatus: number | null;
}
export type ProviderResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: ProviderError };

export interface ProviderRunRef { readonly provider: SearchProviderId; readonly ref: string }

export interface SearchRunRequest {
  readonly marketplace: Marketplace;
  readonly query: string; // normalised
  readonly pagesRequested: number; // 1..5
  readonly idempotencyKey: IdempotencyKey;
}

export type StartResult =
  | { readonly kind: "async"; readonly run: ProviderRunRef }
  | { readonly kind: "sync"; readonly records: readonly AmazonProductRecord[]; readonly evidence: Omit<PaginationEvidence, "snapshotRef" | "fetchedAt"> };

export interface PollResult {
  readonly status: FetchStatus;
  readonly providerMessage: string | null; /* sanitised, logs only */
  /** false when the provider returned a status string the adapter did not recognise (it is mapped to `running`); absent = true.
   * The stage bounds the number of consecutive unrecognised polls (data-contracts.md section 7). */
  readonly statusRecognised?: boolean;
}

export interface FetchPartRequest { readonly run: ProviderRunRef; readonly offset: number; readonly limit: number | null /* null = rest of the snapshot */ }
export interface FetchPartResult {
  readonly records: readonly AmazonProductRecord[];
  readonly rawCount: number; // ALL array entries returned (the provider's billing unit)
  readonly dropped: number; // non-object / unusable entries
  readonly hasMore: boolean;
  readonly emptyPages: readonly number[];
}

export interface ProviderBudgetPolicy {
  readonly unit: UsageUnit;
  readonly periodKind: BudgetPeriodKind;
  readonly allowance: number | null; // null = no quota known; the ledger then only counts
  readonly enforcement: "ledger_hard_stop" | "rate_limit_only";
  readonly estimate: (req: SearchRunRequest) => number; // units to reserve for one run
  readonly maxRequestsPerSecond: number | null;
}
export type CapabilitySupport = "yes" | "no" | "unknown";
export interface ProviderCapabilities {
  readonly providerId: SearchProviderId;
  readonly mode: "async_snapshot" | "synchronous";
  readonly pagination: "page_count_prefix" | "page_parameter" | "cursor" | "none";
  readonly pageEvidence: readonly PageEvidenceKind[];
  readonly supplies: {
    readonly price: CapabilitySupport;
    readonly availability: CapabilitySupport;
    readonly images: CapabilitySupport;
    readonly gtin: CapabilitySupport;
    readonly nutritionLabels: CapabilitySupport; // never assumed 'yes'
  };
  readonly budget: ProviderBudgetPolicy;
}

export interface SearchProvider {
  readonly id: SearchProviderId;
  readonly capabilities: ProviderCapabilities;
  start(req: SearchRunRequest, signal: ProviderSignal): Promise<ProviderResult<StartResult>>;
  poll(run: ProviderRunRef, signal: ProviderSignal): Promise<ProviderResult<PollResult>>;
  fetchPart(req: FetchPartRequest, signal: ProviderSignal): Promise<ProviderResult<FetchPartResult>>;
}

export interface NutritionQuery {
  readonly productId: ProductId;
  readonly title: string | null;
  readonly brand: string | null;
  readonly gtins: readonly Gtin14[];
}
export interface NutritionCandidate {
  readonly facts: NutritionFacts; // already basis-normalised by the adapter
  readonly candidateName: string | null;
  readonly candidateBrand: string | null;
  readonly gtinMatch: boolean;
}
export interface CallBudget { readonly maxCalls: number; reserve(n: number): Promise<boolean> }
export interface NutritionProvider {
  readonly source: NutritionSource;
  /** One logical lookup; candidates are unscored; scoring/confidence is domain logic. */
  lookup(query: NutritionQuery, budget: CallBudget, signal: ProviderSignal): Promise<ProviderResult<readonly NutritionCandidate[]>>;
}
