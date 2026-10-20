// M33 pure helpers for the label routes. The eligibility verdict is the EXISTING M29 labelGate (nutrient-only spec, so only the
// label state decides); nothing here relaxes it. A malformed stored row fails closed (eligible false).
import type { NutrientBasis, NutritionFacts, ProductLabelView, ProductNutrientView } from "@valuescope/contracts";
import { labelGate, LABEL_STATES } from "../domain/label-eligibility";
import type { LabelState } from "../domain/label-eligibility";
import { measurementBasis, plausible, recordRows } from "../domain/metric-ranking";
import { gramsOf } from "../domain/units";
import { rowsToDatums } from "../providers/nutrition/nutrient-map";
import type { ProductLabelRead } from "../db/label-view-read";
import type { ReadNutrientRows } from "../db/nutrient-rows";

const NUTRIENT_ONLY_SPEC = { numerator: { op: "nutrient", id: "protein" }, denominator: { op: "nutrient", id: "energy" } } as const;

/** The metrics-route gate verdict for an untrusted eligibility candidate (no price / package operand). */
export const labelEligible = (eligibility: unknown): boolean => labelGate(eligibility, NUTRIENT_ONLY_SPEC).allowed;

const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : []);

/**
 * Registry nutrient ids with a trusted present/zero value on the label record, via the metric path's own helpers
 * (measurementBasis, recordRows, rowsToDatums, plausible). A per_serving basis needs a g/ml serving or a count identity,
 * as the same-basis ratio does; unknown / per_package bases never count.
 */
export function trustedNutrientKeys(facts: NutritionFacts, read: ReadNutrientRows | null): Set<string> {
  const out = new Set<string>();
  if (read === null) return out;
  const mb = measurementBasis(facts, null, false);
  if (mb.kind === "per_serving") {
    if (mb.servingG == null && mb.servingMl == null && mb.servingCount == null) return out;
  } else if (mb.kind !== "per_100g" && mb.kind !== "per_100ml") return out;
  const q = facts.basisIssue === null && facts.basis?.kind === "per_serving" ? facts.basis.serving?.quantity ?? null : null;
  const sb = q === null ? null : gramsOf(q);
  const datums = rowsToDatums(recordRows(facts, read), mb, "label_extraction", facts.fetchedAt, "unverified").map((d) => plausible(d, sb));
  for (const d of datums) if (d.state === "present" || d.state === "zero") out.add(d.nutrient);
  return out;
}

const isState = (x: unknown): x is LabelState => typeof x === "string" && (LABEL_STATES as readonly string[]).includes(x);

/** Product label view from a stored row; values come only from the row and its own label record (never fabricated). */
export function toProductLabelView(r: ProductLabelRead): ProductLabelView {
  const eligibility = r.reasons === null ? null : { state: r.state, reasons: r.reasons };
  const eligible = labelEligible(eligibility);
  const state: LabelState = isState(r.state) ? r.state : "label_unusable";
  const f = r.facts;
  const b = f !== null && f.basisIssue === null ? f.basis : null;
  let serving: ProductLabelView["serving"] = null;
  if (f !== null && b !== null && b.kind === "per_serving") {
    const q = b.serving?.quantity ?? null;
    serving = {
      amount: q === null ? null : q.value, unit: q === null ? null : q.unit,
      householdText: b.serving?.householdText ?? null, servingsPerContainer: f.servingsPerPackage,
    };
  }
  const basis = b === null || b.kind === "per_package" ? null : b.kind;
  const nutrients: ProductNutrientView[] = r.rows !== null && r.rows.source !== "legacy_columns"
    ? r.rows.rows.map((n): ProductNutrientView => ({
        key: n.nutrientKey.replace(/^unmapped:label_extraction:/, "unmapped:"), state: n.state, amount: n.amount, unit: n.unit, originalName: n.originalName, originalValue: n.originalValue,
        originalUnit: n.originalUnit, approximate: n.qualifier === "approximate", reason: n.note,
      }))
    : [];
  return {
    state, eligible, reasons: strings(r.reasons), warnings: strings(r.warnings), verified: false, offerLink: "not_linked",
    serving, basis, nutrients,
  };
}
