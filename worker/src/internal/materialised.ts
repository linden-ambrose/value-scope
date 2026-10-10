// INTERNAL: stored, time-independent ranking output (data-contracts.md section 11.1). Produced by domain/ranking, serialised at read time by domain/freshness.toPublicResult.
import type {
  EpochMs, NutritionView, PriceView, ProductId, ProductSummary, ProteinComputationView, ProteinMetrics,
  UnrankableReasonDetail, UnverifiedReason,
} from "@valuescope/contracts";

export type RankOutcome =
  | { readonly rankStatus: "ranked"; readonly metrics: ProteinMetrics; readonly computation: ProteinComputationView }
  | {
      readonly rankStatus: "ranked_unverified"; readonly metrics: ProteinMetrics; readonly computation: ProteinComputationView;
      readonly unverifiedReasons: readonly UnverifiedReason[];
    }
  | { readonly rankStatus: "unrankable"; readonly reasons: readonly UnrankableReasonDetail[] };

export interface MaterialisedItem {
  readonly productId: ProductId;
  readonly product: ProductSummary;
  readonly price: Omit<PriceView, "observedAt" | "freshness"> & { readonly observedAt: EpochMs | null };
  readonly nutrition: (Omit<NutritionView, "freshness"> & { readonly matchedAt: EpochMs; readonly expiresAt: EpochMs }) | null;
  readonly outcome: RankOutcome;
  readonly pageAttributionUnknown: boolean;
}

export interface MaterialisedResult {
  readonly rankingVersion: string;
  readonly computedAt: EpochMs;
  readonly asOf: EpochMs;
  readonly items: readonly MaterialisedItem[];
}
