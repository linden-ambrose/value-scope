// Unit table and conversions (docs/nutrition-normalization.md section 3). Pure. Mass and volume are NEVER converted into each other (I5).
import { MASS_UNITS, VOLUME_UNITS } from "@valuescope/contracts";
import type { MassUnit, Quantity, Unit, VolumeUnit } from "@valuescope/contracts";

export type UnitKind = "mass" | "volume" | "count";

/** Exact factors to the base unit (grams for mass, millilitres for volume). `piece` has no factor. */
export const UNIT_TABLE = {
  mg: { kind: "mass", factor: 0.001 },
  g: { kind: "mass", factor: 1 },
  kg: { kind: "mass", factor: 1000 },
  oz: { kind: "mass", factor: 28.349523125 },
  lb: { kind: "mass", factor: 453.59237 },
  ml: { kind: "volume", factor: 1 },
  l: { kind: "volume", factor: 1000 },
  fl_oz: { kind: "volume", factor: 29.5735295625 },
  cup: { kind: "volume", factor: 236.5882365 },
  tbsp: { kind: "volume", factor: 14.78676478125 },
  tsp: { kind: "volume", factor: 4.92892159375 },
  pt: { kind: "volume", factor: 473.176473 },
  qt: { kind: "volume", factor: 946.352946 },
  gal: { kind: "volume", factor: 3785.411784 },
  piece: { kind: "count", factor: 1 },
} as const satisfies Readonly<Record<Unit, { readonly kind: UnitKind; readonly factor: number }>>;

export type BaseQuantity =
  | { readonly kind: "mass"; readonly g: number }
  | { readonly kind: "volume"; readonly ml: number }
  | { readonly kind: "count"; readonly n: number };

export function isMassUnit(u: Unit): u is MassUnit {
  return (MASS_UNITS as readonly Unit[]).includes(u);
}
export function isVolumeUnit(u: Unit): u is VolumeUnit {
  return (VOLUME_UNITS as readonly Unit[]).includes(u);
}

/**
 * Convert to base units at full precision (no rounding). Returns null when the quantity is not finite or not > 0
 * (the Quantity contract requires finite and > 0).
 */
export function toBase(q: Quantity): BaseQuantity | null {
  if (!Number.isFinite(q.value) || q.value <= 0) return null;
  const entry = UNIT_TABLE[q.unit];
  const v = q.value * entry.factor;
  if (!Number.isFinite(v)) return null;
  switch (entry.kind) {
    case "mass":
      return { kind: "mass", g: v };
    case "volume":
      return { kind: "volume", ml: v };
    case "count":
      return { kind: "count", n: q.value };
  }
}

/** Grams of a mass quantity, else null (volume, count, invalid). */
export function gramsOf(q: Quantity): number | null {
  const b = toBase(q);
  return b !== null && b.kind === "mass" ? b.g : null;
}
/** Millilitres of a volume quantity, else null (mass, count, invalid). */
export function millilitresOf(q: Quantity): number | null {
  const b = toBase(q);
  return b !== null && b.kind === "volume" ? b.ml : null;
}

export type ConvertResult =
  | { readonly ok: true; readonly quantity: Quantity }
  | { readonly ok: false; readonly reason: "volume_density_required" | "unit_unsupported" };

/** Convert within one kind. mass <-> volume is refused (`volume_density_required`); count or invalid input is `unit_unsupported`. */
export function convertQuantity(q: Quantity, to: Unit): ConvertResult {
  const from = UNIT_TABLE[q.unit];
  const target = UNIT_TABLE[to];
  if (from.kind === "count" || target.kind === "count") {
    if (q.unit === "piece" && to === "piece") return { ok: true, quantity: q };
    return { ok: false, reason: "unit_unsupported" };
  }
  if (from.kind !== target.kind) return { ok: false, reason: "volume_density_required" };
  const base = toBase(q);
  if (base === null) return { ok: false, reason: "unit_unsupported" };
  const amount = base.kind === "mass" ? base.g : base.kind === "volume" ? base.ml : 0;
  return { ok: true, quantity: { value: amount / target.factor, unit: to } };
}

const UNIT_WORDS: Readonly<Record<string, Unit>> = {
  mg: "mg", milligram: "mg", milligrams: "mg",
  g: "g", gm: "g", gram: "g", grams: "g",
  kg: "kg", kilogram: "kg", kilograms: "kg",
  oz: "oz", ounce: "oz", ounces: "oz",
  lb: "lb", lbs: "lb", pound: "lb", pounds: "lb",
  ml: "ml", milliliter: "ml", milliliters: "ml", millilitre: "ml", millilitres: "ml",
  l: "l", liter: "l", liters: "l", litre: "l", litres: "l",
  "fl oz": "fl_oz", floz: "fl_oz", fl_oz: "fl_oz", "fluid ounce": "fl_oz", "fluid ounces": "fl_oz",
  cup: "cup", cups: "cup",
  tbsp: "tbsp", tablespoon: "tbsp", tablespoons: "tbsp",
  tsp: "tsp", teaspoon: "tsp", teaspoons: "tsp",
  pt: "pt", pint: "pt", pints: "pt",
  qt: "qt", quart: "qt", quarts: "qt",
  gal: "gal", gallon: "gal", gallons: "gal",
  piece: "piece", pieces: "piece", pc: "piece", pcs: "piece",
};

/**
 * Parse a unit string: case-insensitive, plurals and the abbreviations in UNIT_WORDS, trailing dots allowed
 * ("lb.", "fl. oz."). `fl oz`, `fl. oz.`, `fluid ounce(s)` are volume; a plain `oz`/`ounce(s)` is MASS here: the caller
 * resolves a liquid context (section 3: oz next to a per_100ml basis is conflicting and ends in `volume_density_required`).
 * Unknown words (including UK imperial) => null (`unit_unsupported`). Words like "count" are intentionally not units.
 */
export function parseUnit(text: string): Unit | null {
  const t = text
    .trim()
    .toLowerCase()
    .replace(/\./g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (t === "") return null;
  return Object.prototype.hasOwnProperty.call(UNIT_WORDS, t) ? (UNIT_WORDS[t] ?? null) : null;
}
