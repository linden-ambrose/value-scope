// Ranking types (data-contracts.md sections 11 and 12). PUBLIC.
import type {
  Asin, AvailabilityState, CapacityReason, CurrencyCode, FieldState, FreshnessState, IdentityConfidence,
  IsoTimestamp, MatchConfidence, MatchMethod, Marketplace, NutrientBasisKind, NutritionSource, ProductId, SearchId,
} from "../shared/index";
import type { ComputationFormula, RankWarning, UnrankableReason, UnverifiedReason } from "./enums";

export interface FreshnessInfo {
  readonly state: FreshnessState;
  readonly asOf: IsoTimestamp; // when the data was observed
  readonly staleAt: IsoTimestamp; // asOf + freshMs
  readonly expiresAt: IsoTimestamp; // asOf + staleMs
}

export interface UnrankableReasonDetail {
  readonly code: UnrankableReason;
  readonly message: string; // human text, English, no provider terms
}

export interface ProductSummary {
  readonly productId: ProductId;
  readonly marketplace: Marketplace;
  readonly asin: Asin | null;
  readonly identityConfidence: IdentityConfidence;
  readonly title: string | null;
  readonly brand: string | null;
  readonly imageUrl: string | null;
  readonly productUrl: string | null;
  readonly page: number | null; // null when attribution unknown
  readonly position: number; // 1-based position in the search listing
}

export interface PriceView {
  readonly amountMinor: number | null;
  readonly currency: CurrencyCode | null;
  readonly listPriceMinor: number | null;
  readonly availability: AvailabilityState;
  readonly state: Extract<FieldState, "missing" | "unverified" | "verified">;
  readonly observedAt: IsoTimestamp | null;
  readonly freshness: FreshnessState | null;
}

export interface NutritionView {
  readonly source: NutritionSource;
  readonly sourceRef: string | null;
  readonly method: MatchMethod;
  readonly matchConfidence: MatchConfidence;
  readonly matchScore: number;
  readonly verified: boolean; // only true for matchConfidence === 'verified'
  readonly matchedName: string | null;
  readonly basis: NutrientBasisKind | null;
  readonly proteinGPerBasis: number | null;
  readonly servingSizeText: string | null;
  readonly freshness: FreshnessState;
}

export interface ProteinComputationView {
  readonly formula: ComputationFormula;
  readonly proteinGPerBasis: number;
  readonly netQuantityG: number | null; // total net mass used (formula per_100g_x_net_mass)
  readonly netQuantityMl: number | null; // total net volume used (formula per_100ml_x_net_volume)
  readonly servingsTotal: number | null; // servings per package x pack count
  readonly packCount: number;
  readonly packCountState: FieldState;
  readonly quantityState: FieldState; // weakest of the quantity inputs
  readonly notes: readonly string[];
}

export interface ProteinMetrics {
  readonly totalProteinG: number; // round to 1 decimal for display only
  readonly proteinPerDollar: number; // totalProteinG / (price major units); API rounds to 3 decimals
  readonly costPerGramProteinMinor: number; // minor units per gram of protein; a rate, NOT a Money value (may be fractional)
  readonly productGramsPerDollar: number | null; // net product grams per dollar; null if no net mass
}

/**
 * Verification labels, computed by the serialiser (never by the client). They say what is verified about the inputs;
 * they are NOT a verified ranking on their own.
 * Invariants: allVerified === true implies the other four are true and rankStatus === 'ranked';
 * ranked_unverified and unrankable items always have ranking === false and allVerified === false.
 */
export interface ItemVerification {
  readonly nutrition: boolean; // === NutritionView.verified (match confidence 'verified')
  readonly quantities: boolean; // serving size, servings per package and net package quantity all 'verified'
  readonly price: boolean; // the price observation used is verified
  readonly ranking: boolean; // === (rankStatus === 'ranked')
  readonly allVerified: boolean; // nutrition && quantities && price && ranking && identity is an ASIN
}

export interface RankedItemBase {
  readonly productId: ProductId;
  readonly product: ProductSummary;
  readonly price: PriceView;
  readonly nutrition: NutritionView | null;
  readonly warnings: readonly RankWarning[];
  readonly verification: ItemVerification;
}
export interface RankedItem extends RankedItemBase {
  readonly rankStatus: "ranked";
  readonly rank: number; // 1-based, dense within `ranked`
  readonly metrics: ProteinMetrics;
  readonly computation: ProteinComputationView;
}
export interface RankedUnverifiedItem extends RankedItemBase {
  readonly rankStatus: "ranked_unverified";
  readonly rank: number; // 1-based within `rankedUnverified` ONLY; never comparable with `ranked`
  readonly metrics: ProteinMetrics;
  readonly computation: ProteinComputationView;
  readonly unverifiedReasons: readonly UnverifiedReason[]; // non-empty
}
export interface UnrankableItem extends RankedItemBase {
  readonly rankStatus: "unrankable";
  readonly reasons: readonly UnrankableReasonDetail[]; // non-empty
}
export type AnyRankedItem = RankedItem | RankedUnverifiedItem | UnrankableItem;

export interface RankedSearchResult {
  readonly searchId: SearchId;
  readonly sourceSearchId: SearchId; // equals searchId unless servedFrom === 'previous_search'
  readonly servedFrom: "this_search" | "previous_search";
  readonly staleReason: CapacityReason | null; // why a stale/expired list was served instead of refreshed; null when none
  readonly rankingVersion: string;
  readonly computedAt: IsoTimestamp;
  readonly asOf: IsoTimestamp; // snapshot time of the listing
  readonly freshness: FreshnessInfo;
  readonly counts: { readonly ranked: number; readonly rankedUnverified: number; readonly unrankable: number; readonly total: number };
  readonly ranked: readonly RankedItem[];
  readonly rankedUnverified: readonly RankedUnverifiedItem[];
  readonly unrankable: readonly UnrankableItem[];
}
