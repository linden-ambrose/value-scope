// Package quantity normalisation: pack count (M1-M6), net quantity (Q1-Q9), servings per unit (S1-S4).
// docs/nutrition-normalization.md sections 4.2 and 6. Pure over already-parsed fields; cue extraction (regex grammar) is NOT here.
import type { AmbiguityReason, Quantity, ServingSize, UnrankableReason, UnverifiedReason, UnverifiedWhy } from "@valuescope/contracts";
import type { QuantityCue } from "../internal/records";
import { gramsOf, millilitresOf, toBase } from "./units";

export const QUANTITY_TOLERANCE = 0.02; // M4/Q3/N_t agreement: 2 percent

/** An already-resolved input with its trust level (the pure subset of Field<T>). */
export type Stated<T> =
  | { readonly value: T; readonly level: "verified" }
  | { readonly value: T; readonly level: "unverified"; readonly why: UnverifiedWhy };

export interface Resolution<T> {
  readonly state: "verified" | "unverified";
  readonly value: T;
  readonly why: UnverifiedWhy | null;
  /** Public unverified reason this input contributes; null when verified or when exempt (single-unit default). */
  readonly reason: UnverifiedReason | null;
  readonly rule: string; // which documented rule fired (M1.., Q1.., S1..)
  readonly notes: readonly string[];
}
export interface Unresolved {
  readonly state: "ambiguous" | "missing";
  readonly ambiguity: AmbiguityReason | null;
  readonly unrankable: readonly UnrankableReason[]; // primary first, non-empty
  readonly rule: string;
}
export type Resolved<T> = ({ readonly ok: true } & Resolution<T>) | ({ readonly ok: false } & Unresolved);

function good<T>(value: T, stated: "verified" | { why: UnverifiedWhy; reason: UnverifiedReason | null }, rule: string, notes: readonly string[] = []): Resolved<T> {
  return stated === "verified"
    ? { ok: true, state: "verified", value, why: null, reason: null, rule, notes }
    : { ok: true, state: "unverified", value, why: stated.why, reason: stated.reason, rule, notes };
}
function bad(state: "ambiguous" | "missing", ambiguity: AmbiguityReason | null, unrankable: readonly UnrankableReason[], rule: string): Resolved<never> {
  return { ok: false, state, ambiguity, unrankable, rule };
}

/** Map a quantity-level UnverifiedWhy to the public reason (data-contracts mapping, quantity inputs only). */
export function reasonForWhy(why: UnverifiedWhy): UnverifiedReason {
  switch (why) {
    case "text_parse":
    case "assumed_default":
      return "quantity_inferred";
    case "approximate":
      return "quantity_approximate";
    case "unconfirmed_unit_scope":
      return "unit_scope_unconfirmed";
    case "low_match_confidence":
      return "match_confidence_medium";
    case "extracted_from_image":
      return "label_extracted";
  }
}

function approxEqual(value: number, reference: number): boolean {
  return Math.abs(value - reference) <= QUANTITY_TOLERANCE * Math.abs(reference);
}

function isCountInt(n: number): boolean {
  return Number.isInteger(n) && n >= 1;
}

// ---------------------------------------------------------------- pack count (M1-M6)

export interface PackCountInput {
  /** M1: structured pack-count field. An invalid value (non-integer or < 1) is ignored, not trusted. */
  readonly structured: number | null;
  /** All title/bullet cues (only pack_count and piece_count kinds are read). */
  readonly cues: readonly QuantityCue[];
  /** M4: an `N x qty` cue was found; `structuredNetAgrees` = a structured net quantity agrees within 2 percent. */
  readonly multiplyForm: { readonly structuredNetAgrees: boolean } | null;
  /** M6: cue words (pack, bundle, case, set, variety, x <n>) present but no number extractable. */
  readonly cueWordWithoutNumber: boolean;
}

/** The single-unit default (M5) is the only unverified pack count that does not downgrade `ranked`; flagged by rule === 'M5'. */
export function resolvePackCount(input: PackCountInput): Resolved<number> {
  if (input.structured !== null && isCountInt(input.structured)) return good(input.structured, "verified", "M1");

  const packs = distinct(input.cues.filter((c) => c.kind === "pack_count" && isCountInt(c.value)).map((c) => c.value));
  const pieces = distinct(input.cues.filter((c) => c.kind === "piece_count").map((c) => c.value));

  // M3 (checked before M2 because M2 requires "no conflicting piece_count"): pack_count and piece_count values differ.
  if (packs.length >= 1 && pieces.length >= 1 && pieces.some((p) => !packs.includes(p))) {
    return bad("ambiguous", "multiple_cues", ["multipack_ambiguous"], "M3");
  }
  if (packs.length > 1) return bad("ambiguous", "multiple_cues", ["multipack_ambiguous"], "M3");

  const only = packs[0];
  if (only !== undefined) {
    if (input.multiplyForm !== null) {
      // M4
      return input.multiplyForm.structuredNetAgrees
        ? good(only, "verified", "M4")
        : good(only, { why: "text_parse", reason: "pack_count_inferred" }, "M4");
    }
    // M2
    return good(only, { why: "text_parse", reason: "pack_count_inferred" }, "M2");
  }
  if (input.cueWordWithoutNumber) return bad("ambiguous", "multiple_cues", ["multipack_ambiguous"], "M6");
  // M5: single-unit default, exempt from downgrading (reason null).
  return good(1, { why: "assumed_default", reason: null }, "M5");
}

function distinct(values: readonly number[]): number[] {
  return [...new Set(values)];
}

// ---------------------------------------------------------------- net quantity (Q1-Q9)

export interface NetQuantities {
  readonly unit: Quantity; // N_u: net content of ONE retail unit
  readonly total: Quantity; // N_t: net content of the WHOLE offer
}

export interface NetQuantityInput {
  /** C: resolved retail units in the offer (integer >= 1). */
  readonly packCount: number;
  /** Q1: structured fields with an explicit unit ("net weight", "size", "unit size"). */
  readonly structuredUnit: Quantity | null;
  readonly structuredTotal: Quantity | null;
  /** Q2: generic "item weight" (may include packaging). */
  readonly itemWeight: { readonly quantity: Quantity; readonly scope: "unit" | "total" } | null;
  readonly cues: readonly QuantityCue[];
}

function scaled(q: Quantity, factor: number): Quantity {
  return { value: q.value * factor, unit: q.unit };
}

/** Same-kind comparison in base units; false when kinds differ or a side is invalid. */
function sameAmount(a: Quantity, b: Quantity): boolean {
  const x = toBase(a);
  const y = toBase(b);
  if (x === null || y === null || x.kind !== y.kind) return false;
  if (x.kind === "mass" && y.kind === "mass") return approxEqual(x.g, y.g);
  if (x.kind === "volume" && y.kind === "volume") return approxEqual(x.ml, y.ml);
  return false;
}

function baseAmount(q: Quantity): number {
  const b = toBase(q);
  return b === null ? Number.NaN : b.kind === "mass" ? b.g : b.kind === "volume" ? b.ml : b.n;
}

function usable(q: Quantity): boolean {
  const b = toBase(q);
  return b !== null && b.kind !== "count";
}

/** Derive {unit,total} from whichever of the pair is given; both given must agree (N_t rule: > 2 percent => ambiguous). */
function pair(unit: Quantity | null, total: Quantity | null, c: number): NetQuantities | "conflict" | "mixed" | null {
  if (unit !== null && total !== null) {
    const u = toBase(unit);
    const t = toBase(total);
    if (u === null || t === null || u.kind !== t.kind) return "mixed";
    return sameAmount(scaled(unit, c), total) ? { unit, total } : "conflict";
  }
  if (unit !== null) return { unit, total: scaled(unit, c) };
  if (total !== null) return { unit: scaled(total, 1 / c), total };
  return null;
}

export function resolveNetQuantity(input: NetQuantityInput): Resolved<NetQuantities> {
  const c = input.packCount;
  if (!isCountInt(c)) return bad("ambiguous", "multiple_cues", ["multipack_ambiguous"], "C");

  // Q1: structured, explicit unit => verified.
  const q1u = input.structuredUnit !== null && usable(input.structuredUnit) ? input.structuredUnit : null;
  const q1t = input.structuredTotal !== null && usable(input.structuredTotal) ? input.structuredTotal : null;
  if (q1u !== null || q1t !== null) {
    const p = pair(q1u, q1t, c);
    if (p === "conflict" || p === "mixed" || p === null) return bad("ambiguous", "conflicting_sources", ["net_quantity_ambiguous"], "Q1");
    return good(p, "verified", "Q1");
  }

  // Q2: generic item weight => never verified.
  if (input.itemWeight !== null && usable(input.itemWeight.quantity)) {
    const w = input.itemWeight;
    const p = pair(w.scope === "unit" ? w.quantity : null, w.scope === "total" ? w.quantity : null, c);
    if (p !== null && p !== "conflict" && p !== "mixed") {
      return good(p, { why: "unconfirmed_unit_scope", reason: "unit_scope_unconfirmed" }, "Q2");
    }
  }

  // Cues: Q3, Q4, Q6, Q7, Q8, Q9.
  const netCues = input.cues.filter((x) => x.kind === "unit_net" || x.kind === "total_net");
  const unsupported = netCues.filter((x) => x.unit === null || x.unit === "piece");
  const withUnit: { cue: QuantityCue; q: Quantity }[] = [];
  for (const cue of netCues) {
    if (cue.unit !== null && cue.unit !== "piece" && Number.isFinite(cue.value) && cue.value > 0) {
      withUnit.push({ cue, q: { value: cue.value, unit: cue.unit } });
    }
  }
  if (withUnit.length === 0) {
    return unsupported.length > 0 ? bad("missing", null, ["unit_unsupported"], "Q8") : bad("missing", null, ["net_quantity_missing"], "Q9");
  }
  if (withUnit.some((x) => x.cue.isRange)) return bad("ambiguous", "range", ["net_quantity_ambiguous"], "Q6");

  const units = dedupeQuantities(withUnit.filter((x) => x.cue.kind === "unit_net").map((x) => x.q));
  const totals = dedupeQuantities(withUnit.filter((x) => x.cue.kind === "total_net").map((x) => x.q));
  if (totals.length > 1) return bad("ambiguous", "multiple_cues", ["net_quantity_ambiguous"], "Q4");

  let unitQ: Quantity | null = null;
  let totalQ: Quantity | null = totals[0] ?? null;
  const notes: string[] = [];
  if (units.length === 1) {
    unitQ = units[0] ?? null;
  } else if (units.length === 2 && c > 1) {
    // Two cues explained by C (title 16 oz, text 64 oz with C = 4): smaller is per unit, larger is the total.
    const [a, b] = units as [Quantity, Quantity];
    const [small, large] = baseAmount(a) <= baseAmount(b) ? [a, b] : [b, a];
    if (totalQ === null && sameAmount(scaled(small, c), large)) {
      unitQ = small;
      totalQ = large;
      notes.push("two net cues explained by pack count");
    } else {
      return bad("ambiguous", "multiple_cues", ["net_quantity_ambiguous"], "Q4");
    }
  } else if (units.length > 1) {
    return bad("ambiguous", "multiple_cues", ["net_quantity_ambiguous"], "Q4");
  }

  const p = pair(unitQ, totalQ, c);
  if (p === null) return bad("missing", null, ["net_quantity_missing"], "Q9");
  if (p === "conflict" || p === "mixed") return bad("ambiguous", "conflicting_sources", ["net_quantity_ambiguous"], "Q3");
  // Q7 approximate, else Q3 text parse (always unverified: no structured quantity here).
  if (withUnit.some((x) => x.cue.approximate)) {
    return good(p, { why: "approximate", reason: "quantity_approximate" }, "Q7", notes);
  }
  return good(p, { why: "text_parse", reason: "quantity_inferred" }, "Q3", notes);
}

function dedupeQuantities(list: readonly Quantity[]): Quantity[] {
  const out: Quantity[] = [];
  for (const q of list) if (!out.some((o) => sameAmount(o, q) || (o.unit === q.unit && o.value === q.value))) out.push(q);
  return out;
}

// ---------------------------------------------------------------- servings per unit (S1-S4)

export interface ServingsInput {
  /** S1: explicit servings per container (structured). */
  readonly explicit: number | null;
  /** The basis' serving (`s` and `p`); null when the basis is not per_serving. */
  readonly serving: ServingSize | null;
  /** N_u from resolveNetQuantity (used by S2). */
  readonly netUnit: Stated<Quantity> | null;
  /** m: pieces per retail unit (S3). A title cue is `unverified`. */
  readonly pieceCount: Stated<number> | null;
}

export function resolveServings(input: ServingsInput): Resolved<number> {
  const s = input.serving?.quantity ?? null;

  // S2 derived (needs both in the same kind; never mixed).
  let derived: { value: number; level: "verified" | "unverified"; why: UnverifiedWhy | null } | null = null;
  if (s !== null && input.netUnit !== null) {
    const gN = gramsOf(input.netUnit.value);
    const gS = gramsOf(s);
    const mN = millilitresOf(input.netUnit.value);
    const mS = millilitresOf(s);
    let v: number | null = null;
    if (gN !== null && gS !== null) v = gN / gS;
    else if (mN !== null && mS !== null) v = mN / mS;
    if (v !== null && Number.isFinite(v) && v > 0) {
      derived = input.netUnit.level === "verified"
        ? { value: v, level: "verified", why: null }
        : { value: v, level: "unverified", why: input.netUnit.why };
    }
  }

  const explicitOk = input.explicit !== null && Number.isFinite(input.explicit) && input.explicit > 0;
  if (explicitOk && input.explicit !== null) {
    if (derived !== null) {
      const tol = Math.max(1, 0.05 * derived.value);
      if (Math.abs(input.explicit - derived.value) > tol) return bad("ambiguous", "conflicting_sources", ["servings_count_conflict"], "S1");
      return good(input.explicit, "verified", "S1", [`servings cross-checked (${input.explicit} vs ${roundNote(derived.value)})`]);
    }
    return good(input.explicit, "verified", "S1");
  }
  if (derived !== null) {
    return derived.level === "verified" || derived.why === null
      ? good(derived.value, "verified", "S2")
      : good(derived.value, { why: derived.why, reason: reasonForWhy(derived.why) }, "S2");
  }

  // S3 piece path: S = m / p.
  const p = input.serving?.piecesPerServing ?? null;
  const m = input.pieceCount;
  if (p !== null && p > 0 && m !== null && Number.isFinite(m.value) && m.value > 0) {
    const v = m.value / p;
    return m.level === "verified" ? good(v, "verified", "S3") : good(v, { why: m.why, reason: "servings_inferred" }, "S3");
  }

  // S4
  return s === null && input.serving !== null
    ? bad("missing", null, ["servings_per_package_missing", "serving_size_missing"], "S4")
    : bad("missing", null, ["servings_per_package_missing"], "S4");
}

function roundNote(x: number): string {
  return (Math.round(x * 100) / 100).toString();
}
