// Freshness policy shapes (data-contracts.md section 12). INTERNAL. Policy values and classifier functions are not part of M0.
import type { FreshnessWindow } from "@valuescope/contracts";

export interface NegativeLookupPolicy {
  readonly baseRetryMs: number; // first retry delay after no_match
  readonly backoffFactor: number;
  readonly maxRetryMs: number;
}
export interface FreshnessPolicy {
  readonly searchList: FreshnessWindow;
  readonly offerPrice: FreshnessWindow;
  readonly productMetadata: FreshnessWindow;
  readonly nutritionMatched: FreshnessWindow;
  readonly nutritionNoMatch: NegativeLookupPolicy;
  readonly nutritionFailedRetryMs: number;
  readonly maxLookupRounds: number;
  readonly emptyPageFreshMs: number;
}
