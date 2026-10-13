// Generic ratio metrics over nutrient / energy / price / quantity operands with typed outcomes.
// Pure and synchronous. Values are UNROUNDED; round only for display, after comparison (roundForDisplay).
// Never: missing/unavailable/trace/invalid -> 0, division by zero -> Infinity, per-serving -> package without servings evidence,
// mass <-> volume mixing, FX conversion.
import type { EpochMs } from "@valuescope/contracts";
import { amountForPackage, isValidPrice, NUTRIENT_REGISTRY, offerPriceMinor } from "./measures";
import type { DatumSource, DatumState, MeasurementBasis, NutrientDatum, NutrientId, PackagingInput, PriceDatum, Verification } from "./measures";
import { roundHalfUp } from "./number";

export type Operand =
  | { readonly kind: "nutrient"; readonly nutrient: NutrientId }
  | { readonly kind: "price" }
  | { readonly kind: "mass" }
  | { readonly kind: "volume" };

export interface MetricSpec {
  readonly id: string;
  readonly label: string;
  readonly numerator: Operand;
  readonly denominator: Operand;
  readonly direction: "higher_is_better" | "lower_is_better";
  /** Power-of-ten display scale only (e.g. 100 for 'per 100 g'). The value is multiplied by it. */
  readonly scale?: number;
  readonly requireVerified?: boolean;
}

export interface MetricInputs {
  readonly data: readonly NutrientDatum[];
  readonly packaging: PackagingInput;
  readonly price: PriceDatum | null;
}

export interface UnitDescriptor {
  readonly numerator: string; // 'g' | 'mg' | 'ug' | 'kcal' | 'currency_major' | 'ml'
  readonly denominator: string;
  readonly scale: number;
}

export interface OperandTrace {
  readonly operand: Operand;
  readonly state: DatumState;
  readonly verification: Verification;
  /** null when the source is unknown (never an invented provenance). */
  readonly source: DatumSource | null;
  /** null when the source carries no observation time (never a fake epoch 0). */
  readonly observedAt: EpochMs | null;
}

export type MetricOutcome =
  | {
      readonly status: "computable";
      readonly metricId: string;
      readonly value: number;
      readonly unit: UnitDescriptor;
      readonly currency: string | null;
      readonly operands: readonly OperandTrace[];
      readonly verification: Verification;
    }
  | { readonly status: "insufficient_data"; readonly metricId: string; readonly missing: readonly Operand[]; readonly reasons: readonly string[] }
  | { readonly status: "zero_denominator"; readonly metricId: string; readonly operand: Operand }
  | { readonly status: "incompatible_basis"; readonly metricId: string; readonly detail: string }
  | { readonly status: "unverifiable"; readonly metricId: string; readonly operands: readonly OperandTrace[] }
  | { readonly status: "invalid_input"; readonly metricId: string; readonly detail: string };

export type ComputableOutcome = Extract<MetricOutcome, { status: "computable" }>;

// Judgement call (L5/L7, comment only): "estimated" ranks BELOW "unverified" because an estimate is a guess; requireVerified accepts
// only "verified". Refusal precedence is invalid_input > incompatible_basis > insufficient_data > zero_denominator > unverifiable.
const VERIFICATION_RANK: Readonly<Record<Verification, number>> = { verified: 2, unverified: 1, estimated: 0 };

/** Weakest of the given levels (verified > unverified > estimated). Empty => 'verified' is NOT assumed: callers pass >= 1. */
export function weakest(levels: readonly Verification[]): Verification {
  let w: Verification = "verified";
  for (const l of levels) if (VERIFICATION_RANK[l] < VERIFICATION_RANK[w]) w = l;
  return w;
}

// ---------------------------------------------------------------- operand resolution

interface Resolved {
  readonly kind: "ok";
  readonly value: number;
  readonly unit: string;
  readonly trace: OperandTrace;
  readonly price: { readonly minor: number; readonly exponent: number; readonly currency: string } | null;
}
type Refusal =
  | { readonly kind: "missing"; readonly operand: Operand; readonly reason: string }
  | { readonly kind: "incompatible"; readonly detail: string }
  | { readonly kind: "invalid"; readonly detail: string };
type Res = Resolved | Refusal;

const sameOperand = (a: Operand, b: Operand): boolean => a.kind === b.kind && (a.kind !== "nutrient" || (b.kind === "nutrient" && a.nutrient === b.nutrient));

function sameBasis(a: MeasurementBasis, b: MeasurementBasis): boolean {
  if (a.kind !== b.kind || a.kind === "unknown") return false;
  if (a.kind === "per_serving" && b.kind === "per_serving") {
    const g = a.servingG ?? null;
    const ml = a.servingMl ?? null;
    return (g !== null || ml !== null) && g === (b.servingG ?? null) && ml === (b.servingMl ?? null);
  }
  return true; // per_100g, per_100ml, per_package
}

const posG = (b: Extract<MeasurementBasis, { kind: "per_serving" }>): boolean => typeof b.servingG === "number" && b.servingG > 0;
const usable = (d: NutrientDatum): boolean => (d.state === "present" || d.state === "zero") && d.value !== null;

/** Candidates for a nutrient, best first: usable before unusable, then stronger verification, then input order (stable). */
function candidates(data: readonly NutrientDatum[], nutrient: NutrientId): NutrientDatum[] {
  return data
    .map((d, i) => ({ d, i }))
    .filter((x) => x.d.nutrient === nutrient)
    .sort((x, y) => {
      const u = Number(usable(y.d)) - Number(usable(x.d));
      if (u !== 0) return u;
      const v = VERIFICATION_RANK[y.d.verification] - VERIFICATION_RANK[x.d.verification];
      return v !== 0 ? v : x.i - y.i;
    })
    .map((x) => x.d);
}

function nutrientTrace(d: NutrientDatum, operand: Operand, extra: Verification | null): OperandTrace {
  return {
    operand, state: d.state,
    verification: extra === null ? d.verification : weakest([d.verification, extra]),
    source: d.source, observedAt: d.observedAt,
  };
}

function datumMissing(operand: Operand, d: NutrientDatum | undefined): Refusal {
  return { kind: "missing", operand, reason: d === undefined ? "no_datum" : `datum_${d.state}` };
}

function resolveNutrientOperand(operand: Operand & { kind: "nutrient" }, d: NutrientDatum | undefined, packaging: PackagingInput): Res {
  if (d === undefined || !usable(d)) return datumMissing(operand, d);
  const t = amountForPackage(d, packaging);
  if (!t.ok) {
    if (t.reason === "basis_unknown" || t.reason === "mass_volume_mismatch") return { kind: "incompatible", detail: `${operand.nutrient}:${t.reason}` };
    return { kind: "missing", operand, reason: t.reason };
  }
  return {
    kind: "ok", value: t.value, unit: NUTRIENT_REGISTRY[operand.nutrient].canonicalUnit,
    trace: nutrientTrace(d, operand, t.usedNetQuantity ? packaging.netVerification : null), price: null,
  };
}

/**
 * Candidates are already ordered (usable, stronger verification, input order). The FIRST ONE THAT COMPUTES wins, so a better
 * ranked datum that cannot convert (e.g. per-serving without servings evidence) never hides one that can. If none computes,
 * the refusal of the best-ranked candidate is reported.
 */
function resolveFirstComputable(operand: Operand & { kind: "nutrient" }, cands: readonly NutrientDatum[], packaging: PackagingInput): Res {
  let first: Res | null = null;
  for (const c of cands) {
    const r = resolveNutrientOperand(operand, c, packaging);
    if (r.kind === "ok") return r;
    first ??= r;
  }
  return first ?? datumMissing(operand, undefined);
}

function resolveQuantity(operand: Operand & { kind: "mass" | "volume" }, packaging: PackagingInput): Res {
  const v = operand.kind === "mass" ? packaging.netMassG : packaging.netVolumeMl;
  if (v === null || v === undefined) return { kind: "missing", operand, reason: "net_quantity_missing" };
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return { kind: "invalid", detail: `${operand.kind}_net_quantity_invalid` };
  return {
    kind: "ok", value: v, unit: operand.kind === "mass" ? "g" : "ml",
    trace: { operand, state: "present", verification: packaging.netVerification, source: packaging.netSource ?? null, observedAt: packaging.netObservedAt ?? null },
    price: null,
  };
}

function resolvePrice(operand: Operand, price: PriceDatum | null, packaging: PackagingInput): Res {
  if (price === null) return { kind: "missing", operand, reason: "price_missing" };
  if (!isValidPrice(price)) return { kind: "invalid", detail: "price_invalid" };
  const o = offerPriceMinor(price, packaging);
  if (!o.ok) {
    if (o.reason === "price_invalid") return { kind: "invalid", detail: "price_invalid" };
    if (o.reason === "pack_count_mismatch") return { kind: "incompatible", detail: "pack_count_mismatch" };
    return { kind: "missing", operand, reason: o.reason };
  }
  return {
    kind: "ok", value: o.minor / 10 ** price.exponent, unit: "currency_major",
    trace: { operand, state: "present", verification: price.verification, source: price.source, observedAt: price.observedAt },
    price: { minor: o.minor, exponent: price.exponent, currency: price.currency },
  };
}

function resolveOperand(operand: Operand, inputs: MetricInputs): Res {
  switch (operand.kind) {
    case "nutrient":
      return resolveFirstComputable(operand, candidates(inputs.data, operand.nutrient), inputs.packaging);
    case "price":
      return resolvePrice(operand, inputs.price, inputs.packaging);
    case "mass":
    case "volume":
      return resolveQuantity(operand, inputs.packaging);
  }
}

function isPowerOfTen(x: number): boolean {
  if (!Number.isFinite(x) || x <= 0) return false;
  const e = Math.round(Math.log10(x));
  return 10 ** e === x;
}

function unitFor(operand: Operand): string {
  switch (operand.kind) {
    case "nutrient": return NUTRIENT_REGISTRY[operand.nutrient].canonicalUnit;
    case "price": return "currency_major";
    case "mass": return "g";
    case "volume": return "ml";
  }
}

// ---------------------------------------------------------------- evaluation

export function evaluateMetric(spec: MetricSpec, inputs: MetricInputs): MetricOutcome {
  const id = spec.id;
  const invalid = (detail: string): MetricOutcome => ({ status: "invalid_input", metricId: id, detail });
  const scale = spec.scale ?? 1;
  if (!isPowerOfTen(scale)) return invalid("scale_not_power_of_ten");
  const { numerator: N, denominator: D } = spec;
  if (sameOperand(N, D)) return invalid("numerator_equals_denominator");
  if ((N.kind === "mass" && D.kind === "volume") || (N.kind === "volume" && D.kind === "mass")) {
    return { status: "incompatible_basis", metricId: id, detail: "mass_volume_mismatch" };
  }

  let rn: Res;
  let rd: Res;
  if (N.kind === "nutrient" && D.kind === "nutrient") {
    // Same basis => the ratio needs no package data. Otherwise both must convert to whole-offer totals.
    const cn = candidates(inputs.data, N.nutrient);
    const cd = candidates(inputs.data, D.nutrient);
    let pn = cn[0];
    let pd = cd[0];
    outer: for (const a of cn) {
      if (!usable(a)) continue;
      for (const b of cd) {
        if (usable(b) && sameBasis(a.basis, b.basis)) {
          pn = a;
          pd = b;
          break outer;
        }
      }
    }
    if (pn !== undefined && pd !== undefined && usable(pn) && usable(pd) && sameBasis(pn.basis, pd.basis)) {
      rn = { kind: "ok", value: pn.value as number, unit: NUTRIENT_REGISTRY[N.nutrient].canonicalUnit, trace: nutrientTrace(pn, N, null), price: null };
      rd = { kind: "ok", value: pd.value as number, unit: NUTRIENT_REGISTRY[D.nutrient].canonicalUnit, trace: nutrientTrace(pd, D, null), price: null };
    } else if (pn === undefined || pd === undefined || !usable(pn) || !usable(pd)) {
      // At least one side has no usable value: report only those sides (no package conversion is attempted).
      rn = pn !== undefined && usable(pn) ? { kind: "ok", value: pn.value as number, unit: "", trace: nutrientTrace(pn, N, null), price: null } : datumMissing(N, pn);
      rd = pd !== undefined && usable(pd) ? { kind: "ok", value: pd.value as number, unit: "", trace: nutrientTrace(pd, D, null), price: null } : datumMissing(D, pd);
    } else {
      // Different bases: first pair (in candidate order) where BOTH convert to whole-offer totals; else report the best-ranked pair.
      rn = resolveNutrientOperand(N, pn, inputs.packaging);
      rd = resolveNutrientOperand(D, pd, inputs.packaging);
      if (rn.kind !== "ok" || rd.kind !== "ok") {
        search: for (const a of cn) {
          if (!usable(a)) continue;
          const ra = resolveNutrientOperand(N, a, inputs.packaging);
          if (ra.kind !== "ok") continue;
          for (const b of cd) {
            if (!usable(b)) continue;
            const rb = resolveNutrientOperand(D, b, inputs.packaging);
            if (rb.kind === "ok") {
              rn = ra;
              rd = rb;
              break search;
            }
          }
        }
      }
      // A missing whole-offer net quantity is missing data about the PACKAGE, not a basis conflict.
      const asNet = (r: Res, d: NutrientDatum): Res =>
        r.kind === "missing" && (r.reason === "net_quantity_missing" || r.reason === "servings_per_package_missing")
          ? { ...r, operand: d.basis.kind === "per_100ml" || (d.basis.kind === "per_serving" && !posG(d.basis)) ? { kind: "volume" } : { kind: "mass" } }
          : r;
      rn = asNet(rn, pn);
      rd = asNet(rd, pd);
    }
  } else {
    rn = resolveOperand(N, inputs);
    rd = resolveOperand(D, inputs);
  }

  const refusals = [rn, rd].filter((r): r is Refusal => r.kind !== "ok");
  const inv = refusals.find((r) => r.kind === "invalid");
  if (inv !== undefined && inv.kind === "invalid") return invalid(inv.detail);
  const inc = refusals.filter((r) => r.kind === "incompatible");
  if (inc.length > 0) return { status: "incompatible_basis", metricId: id, detail: inc.map((r) => (r.kind === "incompatible" ? r.detail : "")).join(";") };
  const miss = refusals.filter((r): r is Extract<Refusal, { kind: "missing" }> => r.kind === "missing");
  if (miss.length > 0) {
    return { status: "insufficient_data", metricId: id, missing: miss.map((m) => m.operand), reasons: miss.map((m) => m.reason) };
  }
  if (rn.kind !== "ok" || rd.kind !== "ok") return invalid("unresolved_operand");

  if (rd.value === 0) return { status: "zero_denominator", metricId: id, operand: D };
  if (!Number.isFinite(rd.value) || rd.value < 0 || !Number.isFinite(rn.value) || rn.value < 0) return invalid("operand_not_non_negative_finite");

  // Price keeps integer minor units until the single division (matches proteinPerDollar bit for bit).
  let value: number;
  if (rd.price !== null) value = (rn.value * 10 ** rd.price.exponent) / rd.price.minor;
  else if (rn.price !== null) value = rn.price.minor / (rd.value * 10 ** rn.price.exponent);
  else value = rn.value / rd.value;
  value *= scale;
  if (!Number.isFinite(value)) return invalid("non_finite_result");

  const traces = [rn.trace, rd.trace];
  const verification = weakest(traces.map((t) => t.verification));
  if (spec.requireVerified === true && verification !== "verified") return { status: "unverifiable", metricId: id, operands: traces };

  const priced = rn.price ?? rd.price;
  return {
    status: "computable", metricId: id, value,
    unit: { numerator: unitFor(N), denominator: unitFor(D), scale },
    currency: priced === null ? null : priced.currency,
    operands: traces, verification,
  };
}

// ---------------------------------------------------------------- comparison and display

/** Sort comparator on UNROUNDED values: only computable outcomes order; everything else sorts last (and equal among itself). */
export function compareOutcomes(a: MetricOutcome, b: MetricOutcome, direction: MetricSpec["direction"]): number {
  const ac = a.status === "computable";
  const bc = b.status === "computable";
  if (ac && bc) {
    const d = a.value - b.value;
    if (d === 0) return 0;
    return direction === "higher_is_better" ? (d > 0 ? -1 : 1) : (d < 0 ? -1 : 1);
  }
  if (ac) return -1;
  if (bc) return 1;
  return 0;
}

/** Deterministic ranking: outcome order, then id in plain code-unit order, then input index (only for duplicate ids). */
export function rankOutcomes<T extends { readonly id: string; readonly outcome: MetricOutcome }>(items: readonly T[], direction: MetricSpec["direction"]): T[] {
  // Duplicate ids with equal outcomes fall back to the input index: a second, explicit stable key (not engine sort stability).
  return items
    .map((item, index) => ({ item, index }))
    .sort((x, y) => {
      const c = compareOutcomes(x.item.outcome, y.item.outcome, direction);
      if (c !== 0) return c;
      if (x.item.id !== y.item.id) return x.item.id < y.item.id ? -1 : 1;
      return x.index - y.index;
    })
    .map((x) => x.item);
}

/** Display rounding (half up), applied AFTER comparison. null for non-computable outcomes. */
export function roundForDisplay(outcome: MetricOutcome, decimals: number): number | null {
  return outcome.status === "computable" ? roundHalfUp(outcome.value, decimals) : null;
}

// ---------------------------------------------------------------- built-in specs

const nut = (nutrient: NutrientId): Operand => ({ kind: "nutrient", nutrient });

export const caloriesPerProtein: MetricSpec = {
  id: "calories_per_protein", label: "Calories per gram of protein", numerator: nut("energy"), denominator: nut("protein"), direction: "lower_is_better",
};
export const proteinPerDollarSpec: MetricSpec = {
  id: "protein_per_dollar", label: "Protein per currency unit", numerator: nut("protein"), denominator: { kind: "price" }, direction: "higher_is_better",
};
export const magnesiumPerDollar: MetricSpec = {
  id: "magnesium_per_dollar", label: "Magnesium per currency unit", numerator: nut("magnesium"), denominator: { kind: "price" }, direction: "higher_is_better",
};
export const magnesiumPerSodium: MetricSpec = {
  id: "magnesium_per_sodium", label: "Magnesium per sodium", numerator: nut("magnesium"), denominator: nut("sodium"), direction: "higher_is_better",
};
export const fiberPerCalorie: MetricSpec = {
  id: "fiber_per_calorie", label: "Fiber per calorie", numerator: nut("fiber"), denominator: nut("energy"), direction: "higher_is_better",
};
export const potassiumPerSodium: MetricSpec = {
  id: "potassium_per_sodium", label: "Potassium per sodium", numerator: nut("potassium"), denominator: nut("sodium"), direction: "higher_is_better",
};
export const pricePer100g: MetricSpec = {
  id: "price_per_100g", label: "Price per 100 g", numerator: { kind: "price" }, denominator: { kind: "mass" }, direction: "lower_is_better", scale: 100,
};

export const BUILT_IN_METRICS: readonly MetricSpec[] = [
  caloriesPerProtein, proteinPerDollarSpec, magnesiumPerDollar, magnesiumPerSodium, fiberPerCalorie, potassiumPerSodium, pricePer100g,
];
