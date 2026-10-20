// M33 label-first wording. Label values are read by OCR from a label image: always "unverified (read from label image)",
// never "Verified". Missing stays distinct from zero.
import type { MetricOperandView, ProductLabelView, ProductNutrientView } from "@valuescope/contracts";
import { basisText, formatMetricNumber } from "./metric-copy";

export const LABEL_UNVERIFIED = "Unverified (read from label image)";

export const LABEL_STATE_TEXT: Readonly<Record<ProductLabelView["state"], string>> = {
  label_usable: "A Nutrition Facts label was read for this product.",
  label_unusable: "A label image exists but could not be read reliably, so this product is not ranked.",
  no_label: "No Nutrition Facts label image is available for this product, so it is not ranked.",
  extraction_unavailable: "Label reading was not available for this product, so it is not ranked.",
};

const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

const REASON_TEXT: Readonly<Record<string, string>> = {
  ocr_low_confidence: "The label text was read with low confidence.",
  no_nutrition_panel: "No Nutrition Facts panel was found in the images.",
  basis_unknown: "The label's serving basis could not be determined.",
  no_label_image: "No label image was available.",
  no_safe_nutrients: "No nutrient on the label could be read safely.",
  panel_ambiguity: "More than one nutrition panel was found and they could not be told apart.",
};
export function labelReasonText(code: string): string {
  return has(REASON_TEXT, code) ? (REASON_TEXT[code] as string) : "The label did not pass the reading checks.";
}

/** e.g. "variant_discrepancy:flavor" -> non-blocking variant note. */
export function labelWarningText(w: string): string {
  const [kind, detail] = w.split(":", 2);
  if (kind === "variant_discrepancy") {
    const what = detail !== undefined && /^[a-z_]{1,32}$/.test(detail) ? detail.replace(/_/g, " ") : "variant";
    return `The label may belong to a different ${what} than the one listed. The values are still shown, but check the product you buy.`;
  }
  return "The label reading produced a warning. Treat these values with extra care.";
}

/** Nutrient cell text: amount with unit, or an explicit state. Never a default number for missing data. */
export function nutrientValueText(n: Pick<ProductNutrientView, "state" | "amount" | "unit" | "approximate">): string {
  switch (n.state) {
    case "present":
    case "zero":
      if (typeof n.amount === "number" && Number.isFinite(n.amount)) {
        return `${n.approximate ? "about " : ""}${formatMetricNumber(n.amount)}${n.unit !== null ? ` ${n.unit}` : ""}`;
      }
      return "not available";
    case "trace": return "trace (less than a measurable amount)";
    case "unavailable": return "not on the label";
    case "invalid": return "unreadable (not used)";
    case "unmapped": return "listed, but not a tracked nutrient";
    default: return "not available";
  }
}

export function operandAmountText(op: MetricOperandView, label: string): string {
  if (op.amount === null) return `${label}: not available`;
  const b = basisText(op.basis);
  return `${label}: ${formatMetricNumber(op.amount)} ${op.unit}${b !== null ? ` ${b}` : ""}`;
}

/** Provenance of one operand. Label data is never presented as verified. */
export function operandProvenance(op: MetricOperandView): string {
  if (op.source === "label_extraction") return LABEL_UNVERIFIED;
  if (op.verification === null) return "No figure";
  return op.verification === "verified" ? "Confirmed by source" : op.verification === "estimated" ? "Estimated" : "Unverified";
}

export function servingText(l: ProductLabelView): string | null {
  const s = l.serving;
  if (s === null) return null;
  const parts: string[] = [];
  if (s.householdText !== null && s.householdText.trim() !== "") parts.push(s.householdText.trim());
  if (s.amount !== null && s.unit !== null) parts.push(`${formatMetricNumber(s.amount)} ${s.unit}`);
  return parts.length === 0 ? null : parts.join(", ");
}
