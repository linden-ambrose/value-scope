// M27 label-first ranking eligibility gate (pure). M29: used by the metric route (E1, domain/metric-ranking.ts
// buildLabelGatedMetricRanking over label_evidence rows) and by the protein-per-dollar read gate (E2, gateMaterialisedResult).
//
// Policy: a product without a usable, product-matched Nutrition/Supplement Facts label image is not eligible for nutrition
// ranking. USDA/OFF nutrient values never satisfy a metric operand, also not for an eligible item: only label-extracted data is
// kept (`labelOnlyItem`). Eligibility does not supply operands: each metric still needs its own (checked by the metric engine).
// Price operands (numerator or denominator) are blocked for label-derived AND non-label data unless an explicit verified offer
// linkage is supplied (none exists today). Package / per-container quantities (net mass/volume, servings-per-package totals) are
// blocked for OCR data: `labelOnlyItem` strips them, and specs that reference them are refused.
//
// Gate reasons are mapped onto EXISTING MetricReasonCode values (no contract change):
//   missing/invalid eligibility, or not label_usable -> "no_nutrition_match"
//   price operand without verified offer linkage     -> "unverifiable"
//   package quantity operand (net_mass / net_volume)  -> "package_quantity_unverified"

import type { MaterialisedItem, MaterialisedResult } from "../internal/materialised";
import type { EngineItem, EngineMetricSpec, Expr } from "./metric-engine";
import type { NutrientDatum } from "./measures-index";
import { UNRANKABLE_MESSAGES } from "./ranking";

export const LABEL_STATES = ["no_label", "label_unusable", "extraction_unavailable", "label_usable"] as const;
export type LabelState = (typeof LABEL_STATES)[number];

export interface LabelEligibility {
  readonly state: LabelState;
  /** Machine-readable codes from the label pipeline (e.g. "no_supported_quantity", "panel_ambiguity", "no_safe_nutrients"). */
  readonly reasons: readonly string[];
}

export type LabelGateCode = "no_nutrition_match" | "unverifiable" | "package_quantity_unverified";

export type LabelGateDecision =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: LabelGateCode; readonly detail: string };

export interface LabelGateOptions {
  /** An explicit, verified link between this item and a purchasable offer (price, currency, package). None exists today. */
  readonly verifiedOfferLinkage?: boolean;
}

const isState = (x: unknown): x is LabelState => typeof x === "string" && (LABEL_STATES as readonly string[]).includes(x);
const isReasons = (x: unknown): x is readonly string[] =>
  Array.isArray(x) && x.length <= 64 && x.every((r) => typeof r === "string" && r.length > 0 && r.length <= 80);

function exprHas(e: Expr, ops: ReadonlySet<string>, depth = 0): boolean {
  if (depth > 16) return true; // malformed / over-deep: treat as containing anything (fail closed)
  if (ops.has(e.op)) return true;
  if (e.op === "sum") return e.terms.some((t) => exprHas(t, ops, depth + 1));
  if (e.op === "scale") return exprHas(e.expr, ops, depth + 1);
  return false;
}

const PRICE = new Set(["price"]);
const PACKAGE = new Set(["net_mass", "net_volume"]);

/** True when the expression tree contains a price operand anywhere. */
export function exprUsesPrice(e: Expr): boolean {
  return exprHas(e, PRICE);
}

export function specUsesPrice(spec: Pick<EngineMetricSpec, "numerator" | "denominator">): boolean {
  return exprUsesPrice(spec.numerator) || exprUsesPrice(spec.denominator);
}

export function specUsesPackageQuantity(spec: Pick<EngineMetricSpec, "numerator" | "denominator">): boolean {
  return exprHas(spec.numerator, PACKAGE) || exprHas(spec.denominator, PACKAGE);
}

/** Validate untrusted eligibility input without throwing. */
export function parseEligibility(x: unknown): LabelEligibility | null {
  if (typeof x !== "object" || x === null) return null;
  const o = x as Record<string, unknown>;
  if (!isState(o["state"]) || !isReasons(o["reasons"])) return null;
  return { state: o["state"], reasons: o["reasons"] };
}

/** Decide whether an item may enter a nutrition metric at all. Never throws; anything unexpected fails closed. */
export function labelGate(eligibility: unknown, spec: Pick<EngineMetricSpec, "numerator" | "denominator">, opts: LabelGateOptions = {}): LabelGateDecision {
  const e = parseEligibility(eligibility);
  if (e === null) return { allowed: false, code: "no_nutrition_match", detail: "label_eligibility_missing_or_invalid" };
  if (e.state !== "label_usable") {
    const why = e.reasons.length > 0 ? `${e.state}:${[...e.reasons].sort().join(",")}` : e.state;
    return { allowed: false, code: "no_nutrition_match", detail: why };
  }
  try {
    if (specUsesPrice(spec) && opts.verifiedOfferLinkage !== true) {
      return { allowed: false, code: "unverifiable", detail: "no_verified_offer_linkage" };
    }
    if (specUsesPackageQuantity(spec)) {
      return { allowed: false, code: "package_quantity_unverified", detail: "label_extraction_package_quantity_blocked" };
    }
  } catch {
    return { allowed: false, code: "no_nutrition_match", detail: "metric_spec_invalid" };
  }
  return { allowed: true };
}

/**
 * The item as the metric engine may see it for an eligible product: ONLY label-extracted nutrient data (USDA/OFF/listing values
 * dropped; per-package/per-container data dropped), per-serving bases without a servings-per-package count (no per-container
 * totals), no net quantity, no pack count, and no price (no offer linkage).
 */
export function labelOnlyItem(item: EngineItem): EngineItem {
  const data: NutrientDatum[] = item.data
    .filter((d) => d.source === "label_extraction" && (d.basis.kind === "per_serving" || d.basis.kind === "per_100g" || d.basis.kind === "per_100ml"))
    .map((d) => (d.basis.kind === "per_serving" ? { ...d, basis: { ...d.basis, servingsPerPackage: null } } : d));
  return {
    id: item.id,
    data,
    packaging: { netMassG: null, netVolumeMl: null, netVerification: "unverified", packCount: null, packCountVerified: false, perPackageScope: "unknown" },
    price: null,
  };
}

// ---------------------------------------------------------------- M29 E2 read gate (protein per dollar)

/**
 * E2 gate (user decision 2026-10-15), applied at READ time to any stored blob (also blobs materialised before M29): protein per
 * dollar needs a package total and a price, both blocked for label data (no OCR package counts, no verified offer linkage), and
 * USDA / OFF data never ranks. So every item becomes unrankable with ONE existing reason:
 *   label_usable product (labelUsable has its id) -> servings_per_package_missing; anything else -> nutrition_not_found.
 * The stored nutrition view (a USDA / OFF / listing match) is dropped (null): it is not the ranking basis and must not read as
 * one. Price, product and attribution are kept. Counts and sections are derived later by toPublicResult, so they stay consistent.
 */
export function gateMaterialisedResult(m: MaterialisedResult, labelUsable: ReadonlySet<string>): MaterialisedResult {
  const items = m.items.map((it): MaterialisedItem => {
    const code = labelUsable.has(it.productId) ? "servings_per_package_missing" : "nutrition_not_found";
    return { ...it, nutrition: null, outcome: { rankStatus: "unrankable", reasons: [{ code, message: UNRANKABLE_MESSAGES[code] }] } };
  });
  return { ...m, items };
}
