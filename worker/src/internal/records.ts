// Listing records and price observations (data-contracts.md sections 5 and 6). INTERNAL.
import type {
  AvailabilityState, EpochMs, Field, FieldState, Money, NutritionFacts, PageEvidenceKind, ProductIdentity, ProductId,
  Quantity, SnapshotId, Unit,
} from "@valuescope/contracts";
import type { SearchProviderId } from "./enums";

/** Opaque provider output. Never leaves the search adapter except into optional debug storage. */
export interface ProviderRawRecord {
  readonly provider: SearchProviderId;
  readonly ordinal: number; // 0-based index in the provider output
  readonly body: unknown; // provider JSON, untyped on purpose
}

export interface PageHint {
  readonly page: number | null; // 1-based, from the provider's explicit page field; null if absent or out of range
  readonly positionOnPage: number | null; // informational
  readonly evidence: PageEvidenceKind; // 'provider_page_field' iff the provider page field gave page; 'single_page_request' when pagesRequested = 1 (data-contracts R1); else 'none'
}

export interface ObservedOffer {
  readonly price: Field<Money>; // price a buyer pays for the whole offer (all packs)
  readonly listPrice: Field<Money>; // strike-through price if present
  readonly unitPrice: Field<{ money: Money; per: Quantity }>; // listing-stated unit price, informational only
  readonly availability: AvailabilityState;
}

export interface QuantityCue {
  readonly kind: "pack_count" | "unit_net" | "total_net" | "servings" | "piece_count";
  readonly value: number;
  readonly unit: Unit | null;
  readonly text: string; // the matched fragment, for audit
  readonly approximate: boolean;
  readonly isRange: boolean;
}

export interface PackagingFacts {
  readonly packCount: Field<number>; // retail units in the offer, integer >= 1
  readonly unitNetQuantity: Field<Quantity>; // net content of ONE retail unit
  readonly totalNetQuantity: Field<Quantity>; // net content of the WHOLE offer when stated as a total
  readonly servingsPerPackage: Field<number>; // servings in ONE retail unit
  readonly pieceCount: Field<number>; // individually wrapped pieces in ONE retail unit
  readonly cues: readonly QuantityCue[];
}

/** Provider-neutral listing. Produced by SearchProvider adapters; consumed by ingest. */
export interface AmazonProductRecord {
  readonly identity: ProductIdentity;
  readonly ordinal: number;
  readonly title: string | null;
  readonly brand: string | null;
  readonly productUrl: string | null; // canonical https storefront URL
  readonly imageUrl: string | null;
  readonly offer: ObservedOffer;
  readonly packaging: PackagingFacts;
  readonly embeddedNutrition: NutritionFacts | null;
  readonly pageHint: PageHint;
}

export interface PriceObservation {
  readonly productId: ProductId;
  readonly observedAt: EpochMs; // == FetchSnapshot.fetchedAt
  readonly snapshotId: SnapshotId;
  readonly price: Money | null;
  readonly listPrice: Money | null;
  readonly unitPrice: { readonly money: Money; readonly per: Quantity } | null;
  readonly availability: AvailabilityState;
  readonly priceState: Extract<FieldState, "missing" | "unverified" | "verified">;
}
