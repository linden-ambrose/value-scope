// M14 generalized metric engine over the M13 primitives (measures.ts / metrics.ts, unchanged).
// A metric is a constrained, typed expression tree validated from untrusted JSON (no eval, no Function, no SQL, no regex-as-code).
// Pure and synchronous. Values are UNROUNDED; rounding happens only in displayValue. Verification is per operand.
import type { EpochMs } from "@valuescope/contracts";
import { amountForPackage, convertAmount, isValidPrice, NUTRIENT_IDS, NUTRIENT_REGISTRY, offerPriceMinor } from "./measures";
import type { AmountUnit, DatumSource, DatumState, MeasurementBasis, NutrientDatum, NutrientId, PackageFormula, PackagingInput, PriceDatum, ServingCount, Verification } from "./measures";
import { weakest } from "./metrics";
import type { Operand } from "./metrics";
import { roundHalfUp } from "./number";

// ---------------------------------------------------------------- AST and spec

export type Expr =
  | { readonly op: "nutrient"; readonly id: NutrientId }
  | { readonly op: "price" }
  | { readonly op: "net_mass" }
  | { readonly op: "net_volume" }
  | { readonly op: "const"; readonly value: number }
  | { readonly op: "sum"; readonly terms: readonly Expr[] }
  | { readonly op: "scale"; readonly factor: number; readonly expr: Expr };

export type ExprDimension = "mass" | "energy" | "money" | "volume" | "dimensionless";

export interface EngineMetricSpec {
  readonly id: string;
  readonly label: string;
  readonly numerator: Expr;
  readonly denominator: Expr;
  readonly direction: "higher_is_better" | "lower_is_better";
  /**
   * per_package_total: every operand is a whole-offer total (nutrients via amountForPackage, price via offerPriceMinor).
   * A ratio of nutrient-only sides on ONE common basis needs no package data (the package factor cancels exactly).
   * same_basis: nutrient-only sides on one common basis, no package conversion at all; otherwise incompatible_basis.
   */
  readonly basisPolicy: "per_package_total" | "same_basis";
  /** Explicit; a price in any other currency is incomparable_currency (no FX). */
  readonly currency: string;
  readonly requires: { readonly verification: "verified" | "any" };
}
export type MetricSpec = EngineMetricSpec;

export const SPEC_LIMITS = { maxDepth: 4, maxNodes: 16, maxSumTerms: 4, maxLabel: 120, minFactor: 1e-9, maxFactor: 1e9 } as const;

export type SpecRejection =
  | "not_object" | "unknown_field" | "missing_field" | "invalid_id" | "invalid_label" | "invalid_direction"
  | "invalid_basis_policy" | "invalid_currency" | "invalid_requires" | "invalid_node" | "unknown_op" | "unknown_nutrient"
  | "invalid_const" | "invalid_scale" | "invalid_sum" | "too_deep" | "too_many_nodes" | "dimension_mismatch"
  | "constant_side" | "numerator_equals_denominator" | "mass_volume_mismatch" | "basis_policy_conflict";

export type ParseSpecResult =
  | { readonly ok: true; readonly spec: EngineMetricSpec }
  | { readonly ok: false; readonly reason: SpecRejection; readonly at: string };

// ---------------------------------------------------------------- validation (untrusted JSON)

const NUTRIENT_SET: ReadonlySet<string> = new Set<string>(NUTRIENT_IDS);
const SPEC_FIELDS: ReadonlySet<string> = new Set(["id", "label", "numerator", "denominator", "direction", "basisPolicy", "currency", "requires"]);
const OP_FIELDS: Readonly<Record<string, readonly string[]>> = {
  nutrient: ["op", "id"], price: ["op"], net_mass: ["op"], net_volume: ["op"], const: ["op", "value"], sum: ["op", "terms"], scale: ["op", "factor", "expr"],
};

const isPlain = (x: unknown): x is Record<string, unknown> => {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return false;
  const p: unknown = Object.getPrototypeOf(x);
  return p === Object.prototype || p === null;
};
const own = (x: Record<string, unknown>, k: string): unknown => (Object.prototype.hasOwnProperty.call(x, k) ? x[k] : undefined);

class Reject {
  constructor(readonly reason: SpecRejection, readonly at: string) {}
}

interface Typed {
  readonly expr: Expr;
  readonly dim: ExprDimension;
  /** Static unit: 'g'|'mg'|'ug'|'kcal'|'ml'|<currency>|'1'. */
  readonly unit: string;
}

function dimOfUnit(nutrient: NutrientId): { dim: ExprDimension; unit: string } {
  const info = NUTRIENT_REGISTRY[nutrient];
  return { dim: info.dimension, unit: info.canonicalUnit };
}

function parseExpr(x: unknown, depth: number, budget: { nodes: number }, currency: string, at: string): Typed {
  if (depth > SPEC_LIMITS.maxDepth) throw new Reject("too_deep", at);
  budget.nodes += 1;
  if (budget.nodes > SPEC_LIMITS.maxNodes) throw new Reject("too_many_nodes", at);
  if (!isPlain(x)) throw new Reject("invalid_node", at);
  const op = own(x, "op");
  if (typeof op !== "string" || !Object.prototype.hasOwnProperty.call(OP_FIELDS, op)) throw new Reject("unknown_op", at);
  const allowed = OP_FIELDS[op] as readonly string[];
  const keys = Object.keys(x);
  if (keys.length > allowed.length || keys.some((k) => !allowed.includes(k))) throw new Reject("unknown_field", at);
  switch (op) {
    case "nutrient": {
      const id = own(x, "id");
      if (typeof id !== "string" || !NUTRIENT_SET.has(id)) throw new Reject("unknown_nutrient", at);
      return { expr: { op: "nutrient", id: id as NutrientId }, ...dimOfUnit(id as NutrientId) };
    }
    case "price":
      return { expr: { op: "price" }, dim: "money", unit: currency };
    case "net_mass":
      return { expr: { op: "net_mass" }, dim: "mass", unit: "g" };
    case "net_volume":
      return { expr: { op: "net_volume" }, dim: "volume", unit: "ml" };
    case "const": {
      const v = own(x, "value");
      if (typeof v !== "number" || !Number.isFinite(v) || v < SPEC_LIMITS.minFactor || v > SPEC_LIMITS.maxFactor) throw new Reject("invalid_const", at);
      return { expr: { op: "const", value: v }, dim: "dimensionless", unit: "1" };
    }
    case "scale": {
      const f = own(x, "factor");
      if (typeof f !== "number" || !Number.isFinite(f) || f < SPEC_LIMITS.minFactor || f > SPEC_LIMITS.maxFactor) throw new Reject("invalid_scale", at);
      const inner = parseExpr(own(x, "expr"), depth + 1, budget, currency, `${at}.expr`);
      return { expr: { op: "scale", factor: f, expr: inner.expr }, dim: inner.dim, unit: inner.unit };
    }
    default: {
      // sum: length is checked BEFORE any iteration (huge arrays are rejected in O(1)).
      const terms = own(x, "terms");
      if (!Array.isArray(terms) || terms.length < 2 || terms.length > SPEC_LIMITS.maxSumTerms) throw new Reject("invalid_sum", at);
      const typed: Typed[] = [];
      for (let i = 0; i < terms.length; i++) typed.push(parseExpr(terms[i], depth + 1, budget, currency, `${at}.terms[${i}]`));
      const first = typed[0] as Typed;
      if (typed.some((tt) => tt.dim !== first.dim)) throw new Reject("dimension_mismatch", at);
      return { expr: { op: "sum", terms: typed.map((tt) => tt.expr) }, dim: first.dim, unit: first.unit };
    }
  }
}

function leaves(e: Expr, out: Expr[] = []): Expr[] {
  switch (e.op) {
    case "sum": for (const t of e.terms) leaves(t, out); break;
    case "scale": leaves(e.expr, out); break;
    default: out.push(e);
  }
  return out;
}

function sameExpr(a: Expr, b: Expr): boolean {
  if (a.op !== b.op) return false;
  switch (a.op) {
    case "nutrient": return a.id === (b as typeof a).id;
    case "const": return a.value === (b as typeof a).value;
    case "scale": return a.factor === (b as typeof a).factor && sameExpr(a.expr, (b as typeof a).expr);
    case "sum": {
      const bt = (b as typeof a).terms;
      return a.terms.length === bt.length && a.terms.every((t, i) => sameExpr(t, bt[i] as Expr));
    }
    default: return true;
  }
}

/** Validate untrusted JSON into a spec. Unknown fields/ops/nutrients, NaN, non-positive factors, depth > 4, > 16 nodes: rejected. */
export function parseMetricSpec(input: unknown): ParseSpecResult {
  try {
    return { ok: true, spec: parseSpecOrThrow(input) };
  } catch (e) {
    if (e instanceof Reject) return { ok: false, reason: e.reason, at: e.at };
    return { ok: false, reason: "invalid_node", at: "$" }; // hostile input (throwing getters, proxies)
  }
}

function parseSpecOrThrow(x: unknown): EngineMetricSpec {
  if (!isPlain(x)) throw new Reject("not_object", "$");
  for (const k of Object.keys(x)) if (!SPEC_FIELDS.has(k)) throw new Reject("unknown_field", `$.${k.slice(0, 40)}`);
  const id = own(x, "id");
  if (id === undefined) throw new Reject("missing_field", "$.id");
  if (typeof id !== "string" || !/^[a-z0-9_]{1,64}$/.test(id)) throw new Reject("invalid_id", "$.id");
  const label = own(x, "label");
  if (label === undefined) throw new Reject("missing_field", "$.label");
  // Labels are display data only (never parsed into anything). Control characters are refused.
  if (typeof label !== "string" || label.trim() === "" || label.length > SPEC_LIMITS.maxLabel || /[\u0000-\u001f\u007f]/.test(label)) throw new Reject("invalid_label", "$.label");
  const direction = own(x, "direction");
  if (direction === undefined) throw new Reject("missing_field", "$.direction");
  if (direction !== "higher_is_better" && direction !== "lower_is_better") throw new Reject("invalid_direction", "$.direction");
  const bpRaw = own(x, "basisPolicy"); // only undefined defaults; explicit null is rejected
  const bp = bpRaw === undefined ? "per_package_total" : bpRaw;
  if (bp !== "per_package_total" && bp !== "same_basis") throw new Reject("invalid_basis_policy", "$.basisPolicy");
  const currencyRaw = own(x, "currency");
  const currency = currencyRaw === undefined ? "USD" : currencyRaw;
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) throw new Reject("invalid_currency", "$.currency");
  const req = own(x, "requires");
  let verification: "verified" | "any" = "any";
  if (req !== undefined) {
    if (!isPlain(req) || Object.keys(req).some((k) => k !== "verification")) throw new Reject("invalid_requires", "$.requires");
    const v = own(req, "verification");
    if (v !== "verified" && v !== "any") throw new Reject("invalid_requires", "$.requires.verification");
    verification = v;
  }
  if (own(x, "numerator") === undefined) throw new Reject("missing_field", "$.numerator");
  if (own(x, "denominator") === undefined) throw new Reject("missing_field", "$.denominator");
  const budget = { nodes: 0 };
  const num = parseExpr(own(x, "numerator"), 1, budget, currency, "$.numerator");
  const den = parseExpr(own(x, "denominator"), 1, budget, currency, "$.denominator");
  const ln = leaves(num.expr);
  const ld = leaves(den.expr);
  if (ln.every((l) => l.op === "const")) throw new Reject("constant_side", "$.numerator");
  if (ld.every((l) => l.op === "const")) throw new Reject("constant_side", "$.denominator");
  if (sameExpr(num.expr, den.expr)) throw new Reject("numerator_equals_denominator", "$");
  const all = [...ln, ...ld];
  if (all.some((l) => l.op === "net_mass") && all.some((l) => l.op === "net_volume")) throw new Reject("mass_volume_mismatch", "$");
  if (bp === "same_basis" && !(isNutrientOnly(num.expr) && isNutrientOnly(den.expr))) throw new Reject("basis_policy_conflict", "$.basisPolicy");
  return {
    id, label, numerator: num.expr, denominator: den.expr, direction, basisPolicy: bp, currency, requires: { verification },
  };
}

/** Every leaf is a nutrient (scale factors allowed). Such a ratio is invariant under one common package factor. */
function isNutrientOnly(e: Expr): boolean {
  return leaves(e).every((l) => l.op === "nutrient");
}

function typeOf(e: Expr, currency: string): { dim: ExprDimension; unit: string } {
  switch (e.op) {
    case "nutrient": return dimOfUnit(e.id);
    case "price": return { dim: "money", unit: currency };
    case "net_mass": return { dim: "mass", unit: "g" };
    case "net_volume": return { dim: "volume", unit: "ml" };
    case "const": return { dim: "dimensionless", unit: "1" };
    case "scale": return typeOf(e.expr, currency);
    case "sum": return typeOf(e.terms[0] as Expr, currency);
  }
}

// ---------------------------------------------------------------- items and outcomes

export interface EngineItem {
  readonly id: string;
  readonly data: readonly NutrientDatum[];
  readonly packaging: PackagingInput;
  readonly price: PriceDatum | null;
}

export interface EngineOperandTrace {
  readonly operand: Operand;
  readonly state: DatumState;
  /** Value actually used, in `unit` (whole-offer total, or the common-basis amount). */
  readonly value: number;
  readonly unit: string;
  /** Basis of the source datum ('offer' for price and net quantity). */
  readonly basis: MeasurementBasis["kind"] | "offer";
  readonly formula: PackageFormula | "same_basis" | null;
  /** Includes the net-quantity verification when the net quantity was used to derive a total. */
  readonly verification: Verification;
  readonly source: DatumSource | null;
  readonly observedAt: EpochMs | null;
}

export interface EngineUnit {
  readonly numerator: string;
  readonly denominator: string;
  readonly label: string;
}

export type EngineOutcome =
  | {
      readonly status: "computable";
      readonly metricId: string;
      readonly value: number;
      readonly unit: EngineUnit;
      readonly currency: string | null;
      readonly basis: "per_package_total" | MeasurementBasis["kind"];
      readonly operands: readonly EngineOperandTrace[];
      /** Weakest of the operands actually used. */
      readonly verification: Verification;
    }
  | { readonly status: "insufficient_data"; readonly metricId: string; readonly missing: readonly Operand[]; readonly reasons: readonly string[] }
  | { readonly status: "zero_denominator"; readonly metricId: string; readonly operands: readonly EngineOperandTrace[] }
  | { readonly status: "incompatible_basis"; readonly metricId: string; readonly detail: string }
  | { readonly status: "incomparable_currency"; readonly metricId: string; readonly expected: string; readonly found: string }
  | { readonly status: "unverifiable"; readonly metricId: string; readonly operands: readonly EngineOperandTrace[] }
  | { readonly status: "invalid_input"; readonly metricId: string; readonly detail: string };

export type EngineOutcomeStatus = EngineOutcome["status"];

// ---------------------------------------------------------------- leaf resolution

type LeafKey = string;
const leafKey = (e: Expr): LeafKey => (e.op === "nutrient" ? `n:${e.id}` : e.op);
const operandOf = (e: Expr): Operand =>
  e.op === "nutrient" ? { kind: "nutrient", nutrient: e.id } : e.op === "price" ? { kind: "price" } : e.op === "net_mass" ? { kind: "mass" } : { kind: "volume" };

type Res =
  | { readonly kind: "ok"; readonly value: number; readonly trace: EngineOperandTrace }
  | { readonly kind: "missing"; readonly operand: Operand; readonly reason: string }
  | { readonly kind: "incompatible"; readonly detail: string }
  | { readonly kind: "currency"; readonly found: string }
  | { readonly kind: "invalid"; readonly detail: string };

const VRANK: Readonly<Record<Verification, number>> = { verified: 2, unverified: 1, estimated: 0 };
const usable = (d: NutrientDatum): boolean =>
  (d.state === "present" || d.state === "zero") && typeof d.value === "number" && Number.isFinite(d.value) && d.value >= 0;

/** Candidates for a nutrient, best first: usable, stronger verification, input order. */
function candidates(data: readonly NutrientDatum[], nutrient: NutrientId): NutrientDatum[] {
  return data
    .map((d, i) => ({ d, i }))
    .filter((x) => x.d.nutrient === nutrient)
    .sort((x, y) => Number(usable(y.d)) - Number(usable(x.d)) || VRANK[y.d.verification] - VRANK[x.d.verification] || x.i - y.i)
    .map((x) => x.d);
}

const sameCount = (a: ServingCount | null, b: ServingCount | null): boolean =>
  a !== null && b !== null && typeof a === "object" && typeof b === "object" && typeof a.count === "number" && Number.isFinite(a.count) &&
  a.count > 0 && a.count === b.count && typeof a.form === "string" && a.form === b.form;

function sameBasis(a: MeasurementBasis, b: MeasurementBasis): boolean {
  if (a.kind !== b.kind || a.kind === "unknown") return false;
  if (a.kind === "per_serving" && b.kind === "per_serving") {
    const g = a.servingG ?? null;
    const ml = a.servingMl ?? null;
    if (g !== null || ml !== null) return g === (b.servingG ?? null) && ml === (b.servingMl ?? null);
    // M31: no g/ml on either side => the same count serving ("2 capsules" and "2 capsules") is the same basis.
    if ((b.servingG ?? null) !== null || (b.servingMl ?? null) !== null) return false;
    return sameCount(a.servingCount ?? null, b.servingCount ?? null);
  }
  return true;
}

function nutrientTrace(d: NutrientDatum, operand: Operand, value: number, formula: EngineOperandTrace["formula"], verification: Verification): EngineOperandTrace {
  return {
    operand, state: d.state, value, unit: NUTRIENT_REGISTRY[d.nutrient].canonicalUnit, basis: d.basis.kind, formula,
    verification, source: d.source, observedAt: d.observedAt,
  };
}

function resolveNutrientTotal(e: Expr & { op: "nutrient" }, data: readonly NutrientDatum[], packaging: PackagingInput): Res {
  const operand = operandOf(e);
  const cands = candidates(data, e.id);
  let first: Res | null = null;
  for (const d of cands) {
    let r: Res;
    if (!usable(d)) {
      r = { kind: "missing", operand, reason: `datum_${d.state}` };
    } else {
      const t = amountForPackage(d, packaging);
      if (t.ok) {
        const v = t.usedNetQuantity ? weakest([d.verification, packaging.netVerification]) : d.verification;
        return { kind: "ok", value: t.value, trace: nutrientTrace(d, operand, t.value, t.formula, v) };
      }
      r = t.reason === "basis_unknown" || t.reason === "mass_volume_mismatch"
        ? { kind: "incompatible", detail: `${e.id}:${t.reason}` }
        : { kind: "missing", operand, reason: t.reason };
    }
    first ??= r;
  }
  return first ?? { kind: "missing", operand, reason: "no_datum" };
}

function resolveQuantity(e: Expr & { op: "net_mass" | "net_volume" }, p: PackagingInput): Res {
  const operand = operandOf(e);
  const v = e.op === "net_mass" ? p.netMassG : p.netVolumeMl;
  if (v === null || v === undefined) return { kind: "missing", operand, reason: "net_quantity_missing" };
  if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) return { kind: "invalid", detail: `${e.op}_invalid` };
  return {
    kind: "ok", value: v,
    trace: {
      operand, state: "present", value: v, unit: e.op === "net_mass" ? "g" : "ml", basis: "offer", formula: null,
      verification: p.netVerification, source: p.netSource ?? null, observedAt: p.netObservedAt ?? null,
    },
  };
}

function resolvePrice(price: PriceDatum | null, p: PackagingInput, currency: string): Res {
  const operand: Operand = { kind: "price" };
  if (price === null || price === undefined) return { kind: "missing", operand, reason: "price_missing" };
  if (!isValidPrice(price)) return { kind: "invalid", detail: "price_invalid" };
  if (price.currency !== currency) return { kind: "currency", found: price.currency };
  const o = offerPriceMinor(price, p);
  if (!o.ok) {
    if (o.reason === "price_invalid") return { kind: "invalid", detail: "price_invalid" };
    if (o.reason === "pack_count_mismatch") return { kind: "incompatible", detail: "pack_count_mismatch" };
    return { kind: "missing", operand, reason: o.reason };
  }
  const major = o.minor / 10 ** price.exponent;
  return {
    kind: "ok", value: major,
    trace: {
      operand, state: "present", value: major, unit: currency, basis: "offer", formula: null,
      verification: price.verification, source: price.source, observedAt: price.observedAt,
    },
  };
}

/**
 * Common-basis selection for nutrient-only ratios: among bases on which EVERY nutrient has a usable datum, the one whose weakest
 * verification is strongest (ties: first in candidate order of the first nutrient); each nutrient takes its best datum there.
 * null when no such basis exists.
 */
function commonBasis(nutrients: readonly (Expr & { op: "nutrient" })[], data: readonly NutrientDatum[]): Map<LeafKey, Res> | null {
  const lists = nutrients.map((e) => ({ e, c: candidates(data, e.id).filter(usable) }));
  const head = lists[0];
  if (head === undefined || lists.some((l) => l.c.length === 0)) return null;
  let best: { picks: NutrientDatum[]; score: number } | null = null;
  for (const anchor of head.c) {
    const picks = lists.map((l) => l.c.find((d) => sameBasis(d.basis, anchor.basis)));
    if (picks.every((p) => p !== undefined)) {
      const ds = picks as NutrientDatum[];
      const score = Math.min(...ds.map((d) => VRANK[d.verification]));
      if (best === null || score > best.score) best = { picks: ds, score };
    }
  }
  if (best === null) return null;
  const chosen = best.picks;
  const m = new Map<LeafKey, Res>();
  lists.forEach((l, i) => {
    const d = chosen[i] as NutrientDatum;
    m.set(leafKey(l.e), { kind: "ok", value: d.value as number, trace: nutrientTrace(d, operandOf(l.e), d.value as number, "same_basis", d.verification) });
  });
  return m;
}

// ---------------------------------------------------------------- evaluation

function valueOf(e: Expr, vals: ReadonlyMap<LeafKey, number>, currency: string): number {
  switch (e.op) {
    case "const": return e.value;
    case "scale": return e.factor * valueOf(e.expr, vals, currency);
    case "sum": {
      const target = typeOf(e, currency).unit;
      let acc = 0;
      for (const t of e.terms) {
        const v = valueOf(t, vals, currency);
        const u = typeOf(t, currency).unit;
        if (u === target) acc += v;
        else {
          // Only mass units can differ inside a dimension-checked sum (energy is always kcal, money one currency, volume ml).
          const c = convertAmount(v, u as AmountUnit, target as AmountUnit);
          acc += c.ok ? c.value : Number.NaN;
        }
      }
      return acc;
    }
    default: return vals.get(leafKey(e)) ?? Number.NaN;
  }
}

function fmtFactor(x: number): string {
  return String(Number(x.toPrecision(12)));
}
function sideLabel(e: Expr, currency: string): string {
  if (e.op === "scale") {
    const inner = sideLabel(e.expr, currency);
    return `${fmtFactor(1 / e.factor)} ${inner}`;
  }
  return typeOf(e, currency).unit;
}

/** Evaluate one item. Refusal precedence: invalid_input > incomparable_currency > incompatible_basis > insufficient_data > zero_denominator > unverifiable. */
export function evaluate(spec: EngineMetricSpec, item: EngineItem): EngineOutcome {
  // Never throws: everything (including reads of hostile spec/item objects) runs inside one try/catch.
  let metricId = "";
  try {
    const checked = parseMetricSpec(spec);
    if (!checked.ok) return { status: "invalid_input", metricId, detail: `spec_${checked.reason}` };
    metricId = checked.spec.id;
    return evaluateChecked(checked.spec, item, metricId);
  } catch {
    return { status: "invalid_input", metricId, detail: "item_invalid" };
  }
}

const datumShapeOk = (d: unknown): boolean =>
  typeof d === "object" && d !== null && !Array.isArray(d) &&
  typeof (d as { nutrient?: unknown }).nutrient === "string" && typeof (d as { state?: unknown }).state === "string" &&
  typeof (d as { basis?: unknown }).basis === "object" && (d as { basis?: unknown }).basis !== null;

function evaluateChecked(s: EngineMetricSpec, item: EngineItem, metricId: string): EngineOutcome {
  if (item === null || typeof item !== "object" || !Array.isArray(item.data) || item.packaging === null || typeof item.packaging !== "object") {
    return { status: "invalid_input", metricId, detail: "item_invalid" };
  }
  if (!item.data.every(datumShapeOk)) return { status: "invalid_input", metricId, detail: "item_datum_invalid" };

  const all = [...leaves(s.numerator), ...leaves(s.denominator)].filter((l) => l.op !== "const");
  const unique = new Map<LeafKey, Expr>();
  for (const l of all) if (!unique.has(leafKey(l))) unique.set(leafKey(l), l);
  const nutrients = [...unique.values()].filter((l): l is Expr & { op: "nutrient" } => l.op === "nutrient");

  let resolved: Map<LeafKey, Res> | null = null;
  let basis: "per_package_total" | MeasurementBasis["kind"] = "per_package_total";
  const nutrientRatio = isNutrientOnly(s.numerator) && isNutrientOnly(s.denominator);
  if (nutrientRatio) {
    resolved = commonBasis(nutrients, item.data);
    if (resolved !== null) {
      const first = resolved.values().next().value as Res;
      basis = first.kind === "ok" && first.trace.basis !== "offer" ? first.trace.basis : "per_package_total";
    }
  }
  if (resolved === null && nutrientRatio) {
    // A nutrient with no usable value is reported alone (the other side's package conversion is irrelevant then).
    const missing = nutrients
      .map((e) => ({ e, c: candidates(item.data, e.id) }))
      .filter((x) => !x.c.some(usable))
      .map((x) => ({ operand: operandOf(x.e), reason: x.c[0] === undefined ? "no_datum" : `datum_${x.c[0].state}` }));
    if (missing.length > 0) return { status: "insufficient_data", metricId, missing: missing.map((m) => m.operand), reasons: missing.map((m) => m.reason) };
    if (s.basisPolicy === "same_basis") return { status: "incompatible_basis", metricId, detail: "no_common_basis" };
  }
  if (resolved === null) {
    resolved = new Map<LeafKey, Res>();
    for (const [k, l] of unique) {
      const r: Res =
        l.op === "nutrient" ? resolveNutrientTotal(l, item.data, item.packaging)
        : l.op === "price" ? resolvePrice(item.price, item.packaging, s.currency)
        : resolveQuantity(l as Expr & { op: "net_mass" | "net_volume" }, item.packaging);
      resolved.set(k, r);
    }
  }

  const rs = [...resolved.values()];
  const inv = rs.find((r) => r.kind === "invalid");
  if (inv !== undefined && inv.kind === "invalid") return { status: "invalid_input", metricId, detail: inv.detail };
  const cur = rs.find((r) => r.kind === "currency");
  if (cur !== undefined && cur.kind === "currency") return { status: "incomparable_currency", metricId, expected: s.currency, found: cur.found };
  const inc = rs.filter((r): r is Extract<Res, { kind: "incompatible" }> => r.kind === "incompatible");
  if (inc.length > 0) return { status: "incompatible_basis", metricId, detail: inc.map((r) => r.detail).join(";") };
  const miss = rs.filter((r): r is Extract<Res, { kind: "missing" }> => r.kind === "missing");
  if (miss.length > 0) return { status: "insufficient_data", metricId, missing: miss.map((m) => m.operand), reasons: miss.map((m) => m.reason) };

  const vals = new Map<LeafKey, number>();
  const traces: EngineOperandTrace[] = [];
  for (const [k, r] of resolved) {
    if (r.kind !== "ok") return { status: "invalid_input", metricId, detail: "unresolved_operand" };
    vals.set(k, r.value);
    traces.push(r.trace);
  }
  const n = valueOf(s.numerator, vals, s.currency);
  const d = valueOf(s.denominator, vals, s.currency);
  if (!Number.isFinite(n) || !Number.isFinite(d) || n < 0 || d < 0) return { status: "invalid_input", metricId, detail: "operand_not_non_negative_finite" };
  if (d === 0) return { status: "zero_denominator", metricId, operands: traces };
  const value = n / d;
  if (!Number.isFinite(value)) return { status: "invalid_input", metricId, detail: "non_finite_result" };

  const verification = weakest(traces.map((t) => t.verification));
  if (s.requires.verification === "verified" && verification !== "verified") return { status: "unverifiable", metricId, operands: traces };
  const nu = sideLabel(s.numerator, s.currency);
  const du = sideLabel(s.denominator, s.currency);
  return {
    status: "computable", metricId, value,
    unit: { numerator: nu, denominator: du, label: `${nu}/${du}` },
    currency: unique.has("price") ? s.currency : null,
    basis, operands: traces, verification,
  };
}

// ---------------------------------------------------------------- ranking and display

export interface RankedEntry {
  readonly id: string;
  readonly index: number;
  readonly outcome: EngineOutcome;
}
export interface RankResult {
  /** Computable outcomes only, ordered by the UNROUNDED value in the spec direction. */
  readonly ranked: readonly RankedEntry[];
  /** Everything else, never mixed into the ranked order; ordered by outcome kind, then id, then input index. */
  readonly unrankable: readonly RankedEntry[];
}

export const UNRANKABLE_ORDER: readonly Exclude<EngineOutcomeStatus, "computable">[] = [
  "unverifiable", "zero_denominator", "insufficient_data", "incompatible_basis", "incomparable_currency", "invalid_input",
];

const byIdThenIndex = (a: RankedEntry, b: RankedEntry): number => (a.id === b.id ? a.index - b.index : a.id < b.id ? -1 : 1);

export function rank(spec: EngineMetricSpec, items: readonly EngineItem[]): RankResult {
  if (!Array.isArray(items)) return { ranked: [], unrankable: [] };
  let dir = 1;
  try {
    const checked = parseMetricSpec(spec);
    if (checked.ok && checked.spec.direction === "lower_is_better") dir = -1;
  } catch { /* spec unreadable: every item is invalid_input below */ }
  const safeId = (item: unknown): string => {
    try {
      const id = (item as { id?: unknown } | null)?.id;
      return typeof id === "string" ? id : "";
    } catch {
      return "";
    }
  };
  const out = items.map((item, index) => ({ id: safeId(item), index, outcome: evaluate(spec, item) }));
  const ranked = out
    .filter((e) => e.outcome.status === "computable")
    .sort((a, b) => {
      const av = (a.outcome as Extract<EngineOutcome, { status: "computable" }>).value;
      const bv = (b.outcome as Extract<EngineOutcome, { status: "computable" }>).value;
      if (av !== bv) return av > bv ? -dir : dir;
      return byIdThenIndex(a, b);
    });
  const unrankable = out
    .filter((e) => e.outcome.status !== "computable")
    .sort((a, b) =>
      UNRANKABLE_ORDER.indexOf(a.outcome.status as (typeof UNRANKABLE_ORDER)[number]) - UNRANKABLE_ORDER.indexOf(b.outcome.status as (typeof UNRANKABLE_ORDER)[number]) ||
      byIdThenIndex(a, b));
  return { ranked, unrankable };
}

/** Display rounding only (half up, after ranking). null for non-computable outcomes. */
export function displayValue(outcome: EngineOutcome, decimals: number): number | null {
  return outcome.status === "computable" ? roundHalfUp(outcome.value, decimals) : null;
}

// ---------------------------------------------------------------- built-in specs (M13 re-expressed + M14 examples)

const nut = (id: NutrientId): Expr => ({ op: "nutrient", id });
const base = { basisPolicy: "per_package_total", currency: "USD", requires: { verification: "any" } } as const;

export const ENGINE_BUILT_INS = {
  calories_per_protein: { ...base, id: "calories_per_protein", label: "Calories per gram of protein", numerator: nut("energy"), denominator: nut("protein"), direction: "lower_is_better" },
  protein_per_dollar: { ...base, id: "protein_per_dollar", label: "Protein per currency unit", numerator: nut("protein"), denominator: { op: "price" }, direction: "higher_is_better" },
  magnesium_per_dollar: { ...base, id: "magnesium_per_dollar", label: "Magnesium per currency unit", numerator: nut("magnesium"), denominator: { op: "price" }, direction: "higher_is_better" },
  magnesium_per_sodium: { ...base, id: "magnesium_per_sodium", label: "Magnesium per sodium", numerator: nut("magnesium"), denominator: nut("sodium"), direction: "higher_is_better" },
  fiber_per_calorie: { ...base, id: "fiber_per_calorie", label: "Fiber per calorie", numerator: nut("fiber"), denominator: nut("energy"), direction: "higher_is_better" },
  potassium_per_sodium: { ...base, id: "potassium_per_sodium", label: "Potassium per sodium", numerator: nut("potassium"), denominator: nut("sodium"), direction: "higher_is_better" },
  potassium_per_calorie: { ...base, id: "potassium_per_calorie", label: "Potassium per calorie", numerator: nut("potassium"), denominator: nut("energy"), direction: "higher_is_better" },
  price_per_100g: { ...base, id: "price_per_100g", label: "Price per 100 g", numerator: { op: "price" }, denominator: { op: "scale", factor: 0.01, expr: { op: "net_mass" } }, direction: "lower_is_better" },
  fiber_protein_per_calorie: {
    ...base, id: "fiber_protein_per_calorie", label: "Fiber plus protein per calorie",
    numerator: { op: "sum", terms: [nut("fiber"), nut("protein")] }, denominator: nut("energy"), direction: "higher_is_better",
  },
} as const satisfies Readonly<Record<string, EngineMetricSpec>>;
