// M15: plain-language copy for metric rankings. Never claims a whole-item "verified"; wording is per operand.
import type { MetricNoticeCode, MetricOperandView, MetricReasonCode, MetricVerification } from "@valuescope/contracts";

const REASONS: Record<MetricReasonCode, string> = {
  no_nutrition_match: "No matching nutrition record was found.",
  nutrition_pending: "Nutrition data for this product is still being looked up; this is not a zero value.",
  missing_numerator: "The top figure of this ratio is not available for this product.",
  missing_denominator: "The bottom figure of this ratio is not available for this product.",
  zero_denominator: "The bottom figure is zero, so a ratio cannot be calculated (dividing by zero).",
  incompatible_basis: "The nutrition figures are on different bases (for example per serving and per 100 g), so they cannot be compared.",
  incomparable_currency: "Priced in a currency other than USD; not compared (no currency conversion).",
  price_unavailable: "No usable price for this product (missing, unreadable, out of stock or too old).",
  package_quantity_unverified: "The package size is not confirmed, so a whole-package total cannot be calculated.",
  unverifiable: "The inputs could not be checked well enough to rank this product.",
  invalid_input: "A figure for this product was invalid, so it was not ranked.",
};

export function metricReasonText(code: string): string {
  return Object.prototype.hasOwnProperty.call(REASONS, code)
    ? REASONS[code as MetricReasonCode]
    : "This product could not be ranked for this metric.";
}

/**
 * L3: empty-state explanation for one reason code, naming the ratio's nutrients. Every existing MetricReasonCode has its own
 * text (no generic fallback for known codes); unknown future codes get a neutral sentence. Never says "verified".
 */
const cap = (t: string): string => t.charAt(0).toUpperCase() + t.slice(1);
const EMPTY_REASONS: Record<MetricReasonCode, (num: string, den: string) => string> = {
  no_nutrition_match: () => "No usable Nutrition Facts or Supplement Facts label was found, or the label could not be read reliably. Database records do not count.",
  nutrition_pending: () => "Nutrition data for these products is not ready yet. This is not a zero.",
  missing_numerator: (num) => `No usable ${num} value on the label (not printed, unreadable, discarded as implausible, or only a trace such as "less than 1 g"). Missing is not zero.`,
  missing_denominator: (_n, den) => `No usable ${den} value on the label (not printed, unreadable, discarded as implausible, or only a trace such as "less than 1 g"). Missing is not zero.`,
  zero_denominator: (_n, den) => `${cap(den)} is printed as zero, and a ratio cannot divide by zero.`,
  incompatible_basis: () => "The two values are not on one comparable basis (for example, the label does not say what amount they refer to).",
  incomparable_currency: () => "Priced in a different currency, and currencies are not converted.",
  price_unavailable: () => metricReasonText("price_unavailable"),
  package_quantity_unverified: () => "This ratio needs a package size, and package sizes read from label photos are not confirmed.",
  unverifiable: () => "This ratio needs a confirmed link between the label and a purchasable offer, and none exists yet.",
  invalid_input: () => "The stored data for these products could not be used safely.",
};

export function emptyReasonText(code: string, num: string, den: string): string {
  return Object.prototype.hasOwnProperty.call(EMPTY_REASONS, code)
    ? EMPTY_REASONS[code as MetricReasonCode](num, den)
    : "Could not be ranked for this ratio.";
}

const NOTICES: Record<MetricNoticeCode, string> = {
  no_priced_products: "No product in this search had a usable price (in stock, current and in USD), so price-based metrics cannot be ranked.",
  price_metric_needs_package_quantity: "Price-based metrics need a known package quantity; products without one are listed as not rankable.",
  partial_nutrition: "Nutrition data is incomplete for some products, so they may be listed as not rankable.",
  results_truncated: "Only the first 100 products of this search were considered for this ranking.",
};

export function metricNoticeText(code: string, fallback: string): string {
  return Object.prototype.hasOwnProperty.call(NOTICES, code) ? NOTICES[code as MetricNoticeCode] : fallback;
}

/** Shown under a list when the server's per-section limit hid entries, e.g. "Showing 25 of 40 ranked products." */
export function showingText(shown: number, total: number, noun: string): string {
  return `Showing ${shown} of ${total} ${noun}.`;
}

export function verificationWord(v: MetricVerification | null): string {
  return v === null ? "not available" : v;
}

/** "Numerator verified" / "Denominator unverified" / "Numerator not available". */
export function operandChipText(role: MetricOperandView["role"], v: MetricVerification | null): string {
  return `${role === "numerator" ? "Numerator" : "Denominator"} ${verificationWord(v)}`;
}

export function weakestOperandText(v: MetricVerification | null): string {
  return `Weakest operand: ${verificationWord(v)}`;
}

export function operandSourceText(source: string | null, key: string): string | null {
  if (source === null) return null;
  switch (source) {
    case "amazon_listing": return key === "price" ? "Amazon listing price" : "Amazon listing";
    case "usda_fdc": return "Government nutrition database";
    case "open_food_facts": return "Community nutrition database";
    case "listing_embedded": return "Amazon listing";
    case "label_extraction": return "Label extraction";
    default: return "Unknown source";
  }
}

/** Friendly basis text; never a raw enum id. */
export function basisText(basis: string | null): string | null {
  if (basis === null) return null;
  switch (basis) {
    case "per_100g": return "per 100 g";
    case "per_100ml": return "per 100 ml";
    case "per_serving": return "per serving";
    case "package": case "package_total": return "package total";
    default: return "basis not recognised";
  }
}

/** Short explanation of a verification state, shown next to an operand. */
export function verificationExplain(v: MetricVerification | null): string {
  switch (v) {
    case "verified": return "confirmed";
    case "estimated": return "estimated: inferred or approximate, not confirmed";
    case "unverified": return "not confirmed";
    default: return "no figure";
  }
}

export function directionText(d: "higher_is_better" | "lower_is_better"): string {
  return d === "higher_is_better" ? "Higher is better" : "Lower is better";
}

const NUM = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 4 });
const NUM_BIG = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
export function formatMetricNumber(n: number): string {
  if (!Number.isFinite(n)) return "not available";
  return Math.abs(n) >= 10_000 ? NUM_BIG.format(n) : NUM.format(n);
}
