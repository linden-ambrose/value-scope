// R1/R2/R3: verification and rank presentation. Nothing here derives "verified" from anything but the API flags.
import type {
  AnyRankedItem, ProteinComputationView, RankWarning, UnrankableReasonDetail, UnrankableReason, UnverifiedReason,
} from "@valuescope/contracts";

export type VerificationAspectKey = "nutrition" | "quantities" | "price" | "ranking";
export interface VerificationAspect {
  readonly key: VerificationAspectKey;
  readonly label: string;
  readonly verified: boolean;
}
export type StatusLabel = "Nutrition, quantity and price inputs verified" | "Estimate" | "Not rankable";
export interface VerificationView {
  readonly generic: boolean;
  readonly aspects: readonly VerificationAspect[];
  readonly statusLabel: StatusLabel;
  readonly note?: string;
}

export function verificationView(item: AnyRankedItem): VerificationView {
  const v = item.verification;
  const aspects: VerificationAspect[] = [
    { key: "nutrition", label: "Nutrition match", verified: v.nutrition === true },
    { key: "quantities", label: "Quantities", verified: v.quantities === true },
    { key: "price", label: "Price", verified: v.price === true },
    { key: "ranking", label: "Ranking", verified: v.ranking === true },
  ];
  const generic = item.rankStatus === "ranked" && v.allVerified === true;
  if (generic) return { generic, aspects, statusLabel: "Nutrition, quantity and price inputs verified" };
  const missing = aspects.filter((a) => !a.verified).map((a) => a.label.toLowerCase());
  const detail = missing.length > 0 ? `Not verified: ${missing.join(", ")}.` : "Product identity is not confirmed by ASIN.";
  switch (item.rankStatus) {
    case "unrankable":
      return { generic, aspects, statusLabel: "Not rankable", note: "Not rankable. " + detail };
    case "ranked_unverified":
      return { generic, aspects, statusLabel: "Estimate", note: "Estimate, not comparable to verified ranks. " + detail };
    case "ranked":
      return { generic, aspects, statusLabel: "Estimate", note: detail };
    default: {
      const _never: never = item;
      void _never;
      return { generic, aspects, statusLabel: "Not rankable" };
    }
  }
}

export type RankSection = "ranked" | "rankedUnverified" | "unrankable";
export function rankStatusPresentation(item: AnyRankedItem): { section: RankSection; rankText: string | null } {
  switch (item.rankStatus) {
    case "ranked": return { section: "ranked", rankText: `Rank ${item.rank}` };
    case "ranked_unverified": return { section: "rankedUnverified", rankText: `Estimated #${item.rank}` };
    case "unrankable": return { section: "unrankable", rankText: null };
    default: {
      const _never: never = item;
      void _never;
      return { section: "unrankable", rankText: null };
    }
  }
}

export const PACK_COUNT_ASSUMED = "pack count assumed";
export function packCountNote(c: Pick<ProteinComputationView, "packCountState"> | null | undefined): string | null {
  if (c === null || c === undefined) return null;
  return c.packCountState === "verified" ? null : PACK_COUNT_ASSUMED;
}

export function unverifiedReasonText(reason: UnverifiedReason): string {
  switch (reason) {
    case "match_confidence_medium": return "Nutrition match is only medium confidence";
    case "quantity_inferred": return "Package quantity was inferred from the title";
    case "quantity_approximate": return "Package quantity is approximate";
    case "pack_count_inferred": return "Pack count was inferred";
    case "servings_inferred": return "Number of servings was inferred";
    case "currency_assumed": return "Currency was assumed";
    case "price_unverified": return "Price is not verified";
    case "identity_not_asin": return "Product identity is not confirmed by an ASIN";
    case "unit_scope_unconfirmed": return "Nutrition unit scope is not confirmed";
    case "label_extracted": return "Nutrition was read from a label image";
    default: {
      const _never: never = reason;
      void _never;
      return "Some inputs are unverified";
    }
  }
}

function unrankableFallback(code: UnrankableReason): string {
  switch (code) {
    case "price_missing": return "Price is missing";
    case "price_invalid": return "Price is invalid";
    case "price_expired": return "Price is too old to use";
    case "currency_mismatch": return "Currency does not match";
    case "unavailable": return "Product is unavailable";
    case "identity_unreliable": return "Product identity is unreliable";
    case "nutrition_pending": return "Nutrition lookup is still pending";
    case "nutrition_not_found": return "No nutrition data was found";
    case "nutrition_lookup_failed": return "Nutrition lookup failed";
    case "low_confidence_match": return "Nutrition match confidence is too low";
    case "protein_missing": return "Protein amount is missing";
    case "protein_zero": return "Product has no protein";
    case "basis_unknown": return "Nutrition basis is unknown";
    case "basis_mixed": return "Nutrition basis is mixed";
    case "serving_size_missing": return "Serving size is missing";
    case "servings_per_package_missing": return "Servings per package is missing";
    case "servings_count_conflict": return "Servings count conflicts between sources";
    case "net_quantity_missing": return "Package quantity is missing";
    case "net_quantity_ambiguous": return "Package quantity is ambiguous";
    case "unit_unsupported": return "Unit is not supported";
    case "volume_density_required": return "Volume cannot be converted to mass";
    case "multipack_ambiguous": return "Multipack size is ambiguous";
    case "implausible_value": return "Value is implausible";
    default: {
      const _never: never = code;
      void _never;
      return "Cannot be ranked";
    }
  }
}

/** Prefers the API message (plain text node); falls back to code text when empty. */
export function unrankableReasonText(detail: UnrankableReasonDetail): string {
  const m = typeof detail.message === "string" ? detail.message.trim() : "";
  return m.length > 0 ? m : unrankableFallback(detail.code);
}

export function warningText(w: RankWarning): string {
  switch (w) {
    case "price_stale": return "Price may be out of date";
    case "nutrition_stale": return "Nutrition data may be out of date";
    case "page_attribution_unknown": return "Search page for this product is unknown";
    default: {
      const _never: never = w;
      void _never;
      return "Data may be out of date";
    }
  }
}
