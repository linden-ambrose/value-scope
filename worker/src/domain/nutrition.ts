// Total package protein (formulas F1-F4), plausibility, metrics and one-basis OFF selection.
// docs/nutrition-normalization.md sections 5.2, 6, 8. Pure and synchronous. Missing is never zero; bases are never mixed (I1, I2, I5).
import type {
  ComputationFormula, FieldState, NutrientAmounts, NutrientBasis, ProteinComputationView, ProteinMetrics, Quantity,
  UnrankableReason, UnverifiedReason,
} from "@valuescope/contracts";
import { parseAmount, roundHalfUp, US_HINT } from "./number";
import type { NetQuantities, Resolved, Stated } from "./packaging";
import { resolveServings } from "./packaging";
import { gramsOf, millilitresOf } from "./units";

export const PROTEIN_PER_100_MAX = 100; // P > 100 per 100 g/ml is implausible
export const PROTEIN_VS_MASS_TOLERANCE = 1.05; // protein cannot outweigh the product (5 percent for label rounding)
export const PROTEIN_PER_DOLLAR_CEILING = 100; // heuristic ceiling (UNVERIFIED tuning in the doc)

export interface TotalProteinInput {
  /** NutritionFacts.basis / basisIssue / amounts.proteinG, as stored. */
  readonly basis: NutrientBasis | null;
  readonly basisIssue: "mixed" | "unknown" | null;
  readonly proteinG: number | null;
  /** C and N_t/N_u from packaging.ts. */
  readonly packCount: Resolved<number>;
  readonly net: Resolved<NetQuantities>;
  /** S1: explicit servings per container (NutritionFacts.servingsPerPackage or a structured field). */
  readonly servingsPerPackage: number | null;
  /** m: pieces per retail unit (S3). */
  readonly pieceCount: Stated<number> | null;
}

export type TotalProteinResult =
  | {
      readonly status: "computed";
      readonly totalProteinG: number; // UNROUNDED; use displayTotalProteinG for presentation
      readonly formula: ComputationFormula;
      readonly computation: ProteinComputationView;
      /** Quantity-input reasons only (identity, price, match confidence are gated elsewhere). Empty if all verified or exempt. */
      readonly unverifiedReasons: readonly UnverifiedReason[];
    }
  | { readonly status: "unrankable"; readonly reasons: readonly UnrankableReason[] }; // non-empty, primary first

const toFieldState = (r: Resolved<unknown>): FieldState => (r.ok ? r.state : r.state);

function push(list: UnrankableReason[], ...add: readonly UnrankableReason[]): void {
  for (const r of add) if (!list.includes(r)) list.push(r);
}

/** Compute total package protein (grams, whole offer) or explain why not. Never falls back across bases. */
export function computeTotalProtein(input: TotalProteinInput): TotalProteinResult {
  const reasons: UnrankableReason[] = [];
  const basis = input.basis;

  // Step 3: basis.
  if (input.basisIssue === "mixed") push(reasons, "basis_mixed");
  else if (input.basisIssue === "unknown" || basis === null) push(reasons, "basis_unknown");

  // Step 4: protein.
  const P = input.proteinG;
  let proteinOk = false;
  if (P === null || !Number.isFinite(P) || P < 0) push(reasons, "protein_missing");
  else if (P === 0) push(reasons, "protein_zero");
  else {
    proteinOk = true;
    if ((basis?.kind === "per_100g" || basis?.kind === "per_100ml") && P > PROTEIN_PER_100_MAX) {
      push(reasons, "implausible_value");
      proteinOk = false;
    }
    if (basis?.kind === "per_serving" && basis.serving.quantity !== null) {
      const gs = gramsOf(basis.serving.quantity);
      if (gs !== null && P > PROTEIN_VS_MASS_TOLERANCE * gs) {
        push(reasons, "implausible_value");
        proteinOk = false;
      }
    }
  }

  if (basis === null || input.basisIssue !== null) return { status: "unrankable", reasons: reasons.length > 0 ? reasons : ["basis_unknown"] };

  // Step 5: quantity inputs for the basis formula.
  let formula: ComputationFormula;
  let total = Number.NaN;
  let netG: number | null = null;
  let netMl: number | null = null;
  let servingsTotal: number | null = null;
  let quantityState: FieldState = "verified";
  const unverified: UnverifiedReason[] = [];
  const notes: string[] = [];
  const addUnverified = (state: FieldState, reason: UnverifiedReason | null): void => {
    if (state === "unverified" && quantityState === "verified") quantityState = "unverified";
    if (reason !== null && !unverified.includes(reason)) unverified.push(reason);
  };
  const pc = input.packCount;
  const C = pc.ok ? pc.value : 1;
  if (pc.ok && pc.state === "unverified") {
    // The single-unit default (reason null) is exempt: it does not downgrade quantityState.
    if (pc.reason !== null) addUnverified("unverified", pc.reason);
  }

  // An unresolved pack count (ambiguous or missing) makes the offer unrankable for EVERY basis; C is never defaulted to 1 here.
  if (!pc.ok) push(reasons, ...pc.unrankable);

  // Gating fields are only the chosen formula's inputs (docs/nutrition-normalization.md section 9 lines 305/307): net is not an input of F3/F4.

  const netMass = input.net.ok ? gramsOf(input.net.value.total) : null;

  switch (basis.kind) {
    case "per_100g": {
      formula = "per_100g_x_net_mass";
      if (!input.net.ok) {
        push(reasons, ...input.net.unrankable);
      } else if (netMass === null) {
        push(reasons, millilitresOf(input.net.value.total) !== null ? "volume_density_required" : "unit_unsupported");
      } else {
        netG = netMass;
        if (proteinOk && P !== null) total = (P * netMass) / 100;
        addUnverified(input.net.state, input.net.state === "unverified" ? input.net.reason : null);
        notes.push(...input.net.notes);
      }
      break;
    }
    case "per_100ml": {
      formula = "per_100ml_x_net_volume";
      if (!input.net.ok) {
        push(reasons, ...input.net.unrankable);
      } else {
        const ml = millilitresOf(input.net.value.total);
        if (ml === null) {
          push(reasons, gramsOf(input.net.value.total) !== null ? "volume_density_required" : "unit_unsupported");
        } else {
          netMl = ml;
          if (proteinOk && P !== null) total = (P * ml) / 100;
          addUnverified(input.net.state, input.net.state === "unverified" ? input.net.reason : null);
          notes.push(...input.net.notes);
        }
      }
      break;
    }
    case "per_serving": {
      formula = "per_serving_x_servings";
      if (!pc.ok) break; // root cause already recorded; servings are not reported on top of it
      const netUnit: Stated<Quantity> | null = input.net.ok
        ? input.net.state === "verified"
          ? { value: input.net.value.unit, level: "verified" }
          : { value: input.net.value.unit, level: "unverified", why: input.net.why ?? "text_parse" }
        : null;
      const s = resolveServings({ explicit: input.servingsPerPackage, serving: basis.serving, netUnit, pieceCount: input.pieceCount });
      if (!s.ok) {
        push(reasons, ...s.unrankable);
        break;
      }
      servingsTotal = s.value * C;
      if (proteinOk && P !== null) total = P * s.value * C;
      addUnverified(s.state, s.state === "unverified" ? s.reason : null);
      notes.push(...s.notes);
      break;
    }
    case "per_package": {
      formula = "per_package_x_units";
      if (!pc.ok) break;
      if (proteinOk && P !== null) total = P * C;
      break;
    }
  }

  // Plausibility on the result: protein cannot outweigh the product (when the whole-offer net is mass).
  if (Number.isFinite(total) && netMass !== null && total > PROTEIN_VS_MASS_TOLERANCE * netMass) push(reasons, "implausible_value");
  if (Number.isFinite(total) && !(total > 0)) push(reasons, "protein_zero");

  if (reasons.length > 0 || !Number.isFinite(total)) {
    return { status: "unrankable", reasons: reasons.length > 0 ? reasons : ["protein_missing"] };
  }

  if (netG === null && netMass !== null) netG = netMass;
  const computation: ProteinComputationView = {
    formula,
    proteinGPerBasis: P ?? 0,
    netQuantityG: netG,
    netQuantityMl: netMl,
    servingsTotal,
    packCount: C,
    packCountState: toFieldState(pc),
    quantityState,
    notes,
  };
  return { status: "computed", totalProteinG: total, formula, computation, unverifiedReasons: unverified };
}

// ---------------------------------------------------------------- metrics

export type MetricResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: UnrankableReason };

function validExponent(e: number): boolean {
  return Number.isInteger(e) && e >= 0 && e <= 4;
}

/**
 * proteinPerDollar = totalProteinG * 10^exp / priceMinor (grams per currency unit). Integer minor-unit price only.
 * The caller must pass the package TOTAL (from computeTotalProtein) and a price it has already judged verified/usable;
 * this guard refuses missing, non-integer, zero or negative prices and a ratio above the plausibility ceiling.
 */
export function proteinPerDollar(totalProteinG: number | null, priceMinor: number | null, exponent = 2): MetricResult<number> {
  if (priceMinor === null) return { ok: false, reason: "price_missing" };
  if (!Number.isSafeInteger(priceMinor) || priceMinor <= 0 || !validExponent(exponent)) return { ok: false, reason: "price_invalid" };
  if (totalProteinG === null || !Number.isFinite(totalProteinG) || totalProteinG < 0) return { ok: false, reason: "protein_missing" };
  if (totalProteinG === 0) return { ok: false, reason: "protein_zero" };
  const v = (totalProteinG * 10 ** exponent) / priceMinor;
  if (!Number.isFinite(v)) return { ok: false, reason: "implausible_value" };
  if (v > PROTEIN_PER_DOLLAR_CEILING) return { ok: false, reason: "implausible_value" };
  return { ok: true, value: v };
}

/** All section-8 metrics, unrounded. Only a `computed` result can produce metrics (package-level information required). */
export function computeMetrics(result: TotalProteinResult, priceMinor: number | null, exponent = 2): { readonly ok: true; readonly metrics: ProteinMetrics } | { readonly ok: false; readonly reasons: readonly UnrankableReason[] } {
  if (result.status !== "computed") return { ok: false, reasons: result.reasons };
  const ppd = proteinPerDollar(result.totalProteinG, priceMinor, exponent);
  if (!ppd.ok) return { ok: false, reasons: [ppd.reason] };
  const price = priceMinor as number; // validated non-null positive integer by proteinPerDollar
  const g = result.computation.netQuantityG;
  return {
    ok: true,
    metrics: {
      totalProteinG: result.totalProteinG,
      proteinPerDollar: ppd.value,
      costPerGramProteinMinor: price / result.totalProteinG,
      productGramsPerDollar: g === null ? null : (g * 10 ** exponent) / price,
    },
  };
}

/** Display rounding (section 8): total 1 dp, ppd 3 dp, cost 2 dp, product g/$ 1 dp; half up, applied once at the end. */
export function displayMetrics(m: ProteinMetrics): ProteinMetrics {
  return {
    totalProteinG: roundHalfUp(m.totalProteinG, 1),
    proteinPerDollar: roundHalfUp(m.proteinPerDollar, 3),
    costPerGramProteinMinor: roundHalfUp(m.costPerGramProteinMinor, 2),
    productGramsPerDollar: m.productGramsPerDollar === null ? null : roundHalfUp(m.productGramsPerDollar, 1),
  };
}

/** Per-pack price for display only: round_half_up(priceMinor / C), integer arithmetic. */
export function pricePerPackMinor(priceMinor: number, packCount: number): number | null {
  if (!Number.isSafeInteger(priceMinor) || priceMinor <= 0 || !Number.isInteger(packCount) || packCount < 1) return null;
  return Math.floor((2 * priceMinor + packCount) / (2 * packCount));
}

// ---------------------------------------------------------------- Open Food Facts: ONE basis per product (section 5.2)

export interface OffSelection {
  readonly basis: NutrientBasis | null;
  readonly basisIssue: "unknown" | null;
  readonly amounts: NutrientAmounts;
}
export interface OffOptions {
  /** From OFF product_quantity_unit / quantity: needed to choose per_100g vs per_100ml; 'unknown' => basis_unknown. */
  readonly productState: "solid" | "liquid" | "unknown";
  readonly servingQuantity: unknown;
  readonly servingSizeText: string | null;
}

const OFF_KEYS = {
  caloriesKcal: "energy-kcal", proteinG: "proteins", fatG: "fat", carbsG: "carbohydrates", fiberG: "fiber", sugarG: "sugars", sodiumMg: "sodium",
} as const satisfies Record<keyof NutrientAmounts, string>;

function offAmounts(n: Record<string, unknown>, suffix: "_100g" | "_serving" | ""): NutrientAmounts {
  const read = (field: keyof NutrientAmounts): number | null => {
    const r = parseAmount(n[`${OFF_KEYS[field]}${suffix}`], US_HINT);
    if (!r.ok) return null; // missing, negative, unparseable: missing (never borrowed from another basis)
    return field === "sodiumMg" ? Number((r.value * 1000).toPrecision(12)) : r.value; // OFF sodium is grams
  };
  return {
    proteinG: read("proteinG"), caloriesKcal: read("caloriesKcal"), fatG: read("fatG"),
    carbsG: read("carbsG"), fiberG: read("fiberG"), sugarG: read("sugarG"), sodiumMg: read("sodiumMg"),
  };
}

/**
 * Choose ONE basis for the whole record, in this priority (legacy order preserved, M16 only extends the last fallthrough):
 * 1. proteins_100g present => 100 g/ml basis; 2. proteins_serving + positive serving_quantity => per serving;
 * 3. M16: proteins_100g absent/unreadable and the serving path unusable, but another legacy-mapped *_100g key (real mineral water has no proteins) => 100 g/ml basis;
 * 4. unknown. The 100 g vs 100 ml choice always needs a known productState (solid/liquid), else basis unknown.
 */
export function selectOffNutrition(nutriments: unknown, opts: OffOptions): OffSelection {
  const n: Record<string, unknown> = typeof nutriments === "object" && nutriments !== null && !Array.isArray(nutriments) ? (nutriments as Record<string, unknown>) : {};
  const has = (key: string): boolean => parseAmount(n[key], US_HINT).ok;
  const hundred = (): OffSelection => {
    const amounts = offAmounts(n, "_100g");
    if (opts.productState === "solid") return { basis: { kind: "per_100g" }, basisIssue: null, amounts };
    if (opts.productState === "liquid") return { basis: { kind: "per_100ml" }, basisIssue: null, amounts };
    return { basis: null, basisIssue: "unknown", amounts };
  };

  if (has("proteins_100g")) return hundred();
  const sq = parseAmount(opts.servingQuantity, US_HINT);
  if (has("proteins_serving") && sq.ok && sq.value > 0) {
    const liquid = opts.servingSizeText !== null && /\bml\b/i.test(opts.servingSizeText);
    return {
      basis: { kind: "per_serving", serving: { quantity: { value: sq.value, unit: liquid ? "ml" : "g" }, householdText: opts.servingSizeText, piecesPerServing: null } },
      basisIssue: null,
      amounts: offAmounts(n, "_serving"),
    };
  }
  if (Object.values(OFF_KEYS).some((k) => has(`${k}_100g`))) return hundred();
  return { basis: null, basisIssue: "unknown", amounts: offAmounts(n, "") };
}
