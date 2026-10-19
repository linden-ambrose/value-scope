// Nutrient-agnostic measures: nutrient registry, unit conversion, typed data states, measurement bases,
// package-total derivation and price helpers. Pure and synchronous; no clock, no randomness, no I/O.
// Semantic reference: docs/nutrition-normalization.md sections 5-8 (F1-F4) and domain/nutrition.ts (left untouched).
// Missing is never zero; mass and volume are never mixed; a per-serving value is never a package total without servings evidence.
import type { EpochMs } from "@valuescope/contracts";
import { parseDecimalString, US_HINT } from "./number";

// ---------------------------------------------------------------- units

export type AmountUnit = "g" | "mg" | "ug" | "kcal" | "kj" | "iu";
export type Dimension = "mass" | "energy";

/** Thermochemical calorie: 1 kcal = 4.184 kJ (the label convention). The only energy factor in this module. */
export const KJ_PER_KCAL = 4.184;

// Integer micrograms per unit, so mass conversions are a single multiply and a single divide of exact integers.
const UG_PER_UNIT = { g: 1_000_000, mg: 1_000, ug: 1 } as const;

const UNIT_DIMENSION: Readonly<Record<AmountUnit, Dimension | "none">> = {
  g: "mass", mg: "mass", ug: "mass", kcal: "energy", kj: "energy", iu: "none",
};

export type ConvertAmountResult =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly reason: "invalid" | "incompatible_unit" };

/**
 * Convert between units of one dimension. Never mass <-> energy. `iu` has no universal factor (it is substance specific),
 * so it is only accepted as an identity (iu -> iu) and is otherwise `incompatible_unit`. Non-finite or negative => invalid.
 */
export function convertAmount(value: number, from: AmountUnit, to: AmountUnit): ConvertAmountResult {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return { ok: false, reason: "invalid" };
  if (from === to) return { ok: true, value };
  if (from === "iu" || to === "iu") return { ok: false, reason: "incompatible_unit" };
  const df = UNIT_DIMENSION[from];
  const dt = UNIT_DIMENSION[to];
  if (df !== dt) return { ok: false, reason: "incompatible_unit" };
  let out: number;
  if (df === "mass") {
    out = (value * UG_PER_UNIT[from as "g" | "mg" | "ug"]) / UG_PER_UNIT[to as "g" | "mg" | "ug"];
  } else {
    out = from === "kj" ? value / KJ_PER_KCAL : value * KJ_PER_KCAL; // kj -> kcal or kcal -> kj
  }
  return Number.isFinite(out) ? { ok: true, value: out } : { ok: false, reason: "invalid" };
}

const UNIT_WORDS: Readonly<Record<string, AmountUnit>> = {
  g: "g", gram: "g", grams: "g", gm: "g",
  mg: "mg", milligram: "mg", milligrams: "mg",
  ug: "ug", mcg: "ug", microgram: "ug", micrograms: "ug",
  kcal: "kcal", kilocalorie: "kcal", kilocalories: "kcal", calorie: "kcal", calories: "kcal",
  kj: "kj", kilojoule: "kj", kilojoules: "kj",
  iu: "iu",
};

/** Parse a label unit word. Unknown words (oz, ml, 'cal', ...) => null; never guessed. */
export function parseAmountUnit(text: string): AmountUnit | null {
  const t = text.trim().toLowerCase().replace(/[µμ]/g, "u").replace(/\./g, "");
  return Object.prototype.hasOwnProperty.call(UNIT_WORDS, t) ? (UNIT_WORDS[t] ?? null) : null;
}

// ---------------------------------------------------------------- nutrient registry

export const NUTRIENT_IDS = [
  "energy", "protein", "fat", "saturated_fat", "trans_fat", "carbohydrate", "sugar", "added_sugar", "fiber", "sodium",
  "potassium", "magnesium", "calcium", "iron", "zinc", "phosphorus", "cholesterol", "vitamin_a", "vitamin_c", "vitamin_d",
  "vitamin_b12", "folate", "caffeine",
  // M29 (additive): label-first vitamins, minerals and fat / fiber / sugar-alcohol sub-measures. Distinct identities only.
  "vitamin_e", "vitamin_k", "thiamin", "riboflavin", "niacin", "vitamin_b6", "pantothenic_acid", "biotin", "iodine", "selenium",
  "chromium", "molybdenum", "copper", "manganese", "choline", "chloride", "polyunsaturated_fat", "monounsaturated_fat",
  "soluble_fiber", "insoluble_fiber", "sugar_alcohol", "epa", "dha",
] as const;
export type NutrientId = (typeof NUTRIENT_IDS)[number];

export interface NutrientInfo {
  readonly id: NutrientId;
  readonly canonicalUnit: "g" | "mg" | "ug" | "kcal";
  readonly dimension: Dimension;
  /** Natural-language label names (USDA / OFF / label); normalised by resolveNutrient before lookup. */
  readonly aliases: readonly string[];
}

const n = (id: NutrientId, canonicalUnit: NutrientInfo["canonicalUnit"], aliases: readonly string[]): NutrientInfo => ({
  id, canonicalUnit, dimension: canonicalUnit === "kcal" ? "energy" : "mass", aliases,
});

export const NUTRIENT_REGISTRY: Readonly<Record<NutrientId, NutrientInfo>> = {
  energy: n("energy", "kcal", ["Energy", "Calories", "Energy (kcal)", "Energy-kcal", "Energy-kj", "Energy kJ", "Energy (Atwater General Factors)", "Energy (Atwater Specific Factors)"]),
  protein: n("protein", "g", ["Protein", "Proteins"]),
  fat: n("fat", "g", ["Fat", "Total lipid (fat)", "Total fat", "Fat, total", "Fat (total lipid)", "Lipid", "Fats"]),
  saturated_fat: n("saturated_fat", "g", ["Saturated fat", "Saturated fats", "Saturated-fat", "Fatty acids, total saturated", "Saturates", "Fat (saturated)", "Saturated fatty acids"]),
  trans_fat: n("trans_fat", "g", ["Trans fat", "Trans-fat", "Trans fats", "Fatty acids, total trans", "Fat (trans)", "Trans fatty acids"]),
  carbohydrate: n("carbohydrate", "g", ["Carbohydrate", "Carbohydrates", "Carbohydrate, by difference", "Total carbohydrate", "Carbs"]),
  sugar: n("sugar", "g", ["Sugar", "Sugars", "Sugars, total", "Sugars, total including NLEA", "Total sugars"]),
  added_sugar: n("added_sugar", "g", ["Added sugars", "Added sugar", "Sugars, added", "Sugars (added)", "Includes added sugars"]),
  fiber: n("fiber", "g", ["Fiber", "Fibre", "Dietary fiber", "Fiber, total dietary", "Dietary fibre", "Fiber (dietary)"]),
  sodium: n("sodium", "mg", ["Sodium", "Sodium, Na", "Sodium (Na)"]),
  potassium: n("potassium", "mg", ["Potassium", "Potassium, K", "Potassium (K)"]),
  magnesium: n("magnesium", "mg", ["Magnesium", "Magnesium, Mg", "Magnesium (Mg)"]),
  calcium: n("calcium", "mg", ["Calcium", "Calcium, Ca", "Calcium (Ca)"]),
  iron: n("iron", "mg", ["Iron", "Iron, Fe", "Iron (Fe)"]),
  zinc: n("zinc", "mg", ["Zinc", "Zinc, Zn", "Zinc (Zn)"]),
  phosphorus: n("phosphorus", "mg", ["Phosphorus", "Phosphorus, P", "Phosphorus (P)", "Phosphorous"]),
  cholesterol: n("cholesterol", "mg", ["Cholesterol"]),
  vitamin_a: n("vitamin_a", "ug", ["Vitamin A, RAE", "Vitamin A (RAE)", "Vitamin A, IU", "Retinol activity equivalents"]),
  vitamin_c: n("vitamin_c", "mg", ["Vitamin C", "Vitamin C, total ascorbic acid", "Ascorbic acid", "Vitamin C (ascorbic acid)"]),
  vitamin_d: n("vitamin_d", "ug", ["Vitamin D", "Vitamin D (D2 + D3)", "Vitamin D (D2 + D3), International Units", "Vitamin D, IU", "Vitamin D3", "Vitamin D (cholecalciferol)"]),
  vitamin_b12: n("vitamin_b12", "ug", ["Vitamin B12", "Vitamin B-12", "Vitamin B 12", "Cobalamin", "B12"]),
  folate: n("folate", "ug", ["Folate, DFE", "Folate (DFE)", "Folate, total DFE"]),
  caffeine: n("caffeine", "mg", ["Caffeine"]),
  // M29. Printed label names plus USDA FDC names where the measure is identical. No cross-aliases: soluble / insoluble fiber
  // are not 'fiber', EPA / DHA are not omega-3 (nor each other), B6 is not B12. IU forms resolve but never convert (normalizeDatum).
  vitamin_e: n("vitamin_e", "mg", ["Vitamin E", "Vitamin E (alpha-tocopherol)"]),
  vitamin_k: n("vitamin_k", "ug", ["Vitamin K", "Vitamin K (phylloquinone)"]),
  thiamin: n("thiamin", "mg", ["Thiamin", "Thiamine", "Vitamin B1", "Vitamin B-1", "Vitamin B 1"]),
  riboflavin: n("riboflavin", "mg", ["Riboflavin", "Vitamin B2", "Vitamin B-2", "Vitamin B 2"]),
  niacin: n("niacin", "mg", ["Niacin", "Vitamin B3", "Vitamin B-3", "Vitamin B 3"]),
  vitamin_b6: n("vitamin_b6", "mg", ["Vitamin B6", "Vitamin B-6", "Vitamin B 6", "B6"]),
  pantothenic_acid: n("pantothenic_acid", "mg", ["Pantothenic acid", "Vitamin B5", "Vitamin B-5", "Vitamin B 5"]),
  biotin: n("biotin", "ug", ["Biotin", "Vitamin B7", "Vitamin B-7", "Vitamin B 7"]),
  iodine: n("iodine", "ug", ["Iodine", "Iodine, I"]),
  selenium: n("selenium", "ug", ["Selenium", "Selenium, Se"]),
  chromium: n("chromium", "ug", ["Chromium", "Chromium, Cr"]),
  molybdenum: n("molybdenum", "ug", ["Molybdenum", "Molybdenum, Mo"]),
  copper: n("copper", "mg", ["Copper", "Copper, Cu"]),
  manganese: n("manganese", "mg", ["Manganese", "Manganese, Mn"]),
  choline: n("choline", "mg", ["Choline", "Choline, total"]),
  chloride: n("chloride", "mg", ["Chloride"]),
  polyunsaturated_fat: n("polyunsaturated_fat", "g", ["Polyunsaturated fat", "Polyunsaturated fats", "Polyunsaturated fatty acids", "Fatty acids, total polyunsaturated", "Polyunsaturates"]),
  monounsaturated_fat: n("monounsaturated_fat", "g", ["Monounsaturated fat", "Monounsaturated fats", "Monounsaturated fatty acids", "Fatty acids, total monounsaturated", "Monounsaturates"]),
  soluble_fiber: n("soluble_fiber", "g", ["Soluble fiber", "Soluble fibre", "Soluble dietary fiber", "Fiber, soluble"]),
  insoluble_fiber: n("insoluble_fiber", "g", ["Insoluble fiber", "Insoluble fibre", "Insoluble dietary fiber", "Fiber, insoluble"]),
  sugar_alcohol: n("sugar_alcohol", "g", ["Sugar alcohol", "Sugar alcohols", "Polyols"]),
  epa: n("epa", "mg", ["EPA", "Eicosapentaenoic acid", "PUFA 20:5 n-3 (EPA)"]),
  dha: n("dha", "mg", ["DHA", "Docosahexaenoic acid", "PUFA 22:6 n-3 (DHA)"]),
};

/** Words dropped from a label before lookup. Only 'total' (it never changes the nutrient). */
const NOISE_WORDS = new Set(["total"]);
/**
 * Parentheticals that may be dropped in pass 2 (squashed form, ALLOW-LIST). Each is either a unit token (valid for any
 * nutrient; it must agree with the supplied unit, see normalizeDatum) or BOUND to exactly one nutrient: 'Sodium (K)' or
 * 'Energy (fat)' stay unresolved. Anything else ('salt equivalent', 'omega-3', 'soluble', 'of which sugars', 'heme',
 * 'as salt', ...) changes the meaning, so the whole label stays unresolved.
 */
const PAREN_UNIT_TOKENS: ReadonlySet<string> = new Set(["g", "mg", "ug", "mcg", "kcal", "kj", "iu"]);
const PAREN_BOUND: ReadonlyMap<string, NutrientId> = new Map<string, NutrientId>([
  ["na", "sodium"], ["k", "potassium"], ["mg", "magnesium"], ["ca", "calcium"], ["fe", "iron"], ["zn", "zinc"], ["p", "phosphorus"],
  ["d2 d3", "vitamin_d"], ["rae", "vitamin_a"], ["dfe", "folate"], ["ascorbic acid", "vitamin_c"],
  ["atwater general factors", "energy"], ["atwater specific factors", "energy"],
  // M29 element symbols, each bound to exactly one nutrient ('Copper (Mn)' stays unresolved).
  ["i", "iodine"], ["se", "selenium"], ["cr", "chromium"], ["mo", "molybdenum"], ["cu", "copper"], ["mn", "manganese"], ["cl", "chloride"],
]);
/**
 * Ids whose bare name is NOT an alias: the bare label does not say which measure it is.
 * folate: DFE = food folate + 1.7 x folic acid, so 'Folate, total' / 'Folate, food' / 'Folic acid' are different measures from
 * 'Folate, DFE' and stay unresolved. vitamin_a: bare 'Vitamin A' may be RAE (ug) or IU; only 'Vitamin A, RAE' (and the IU form,
 * which normalizeDatum rejects as an unconvertible unit) resolve.
 */
const NO_BARE_ID_ALIAS: ReadonlySet<NutrientId> = new Set<NutrientId>(["folate", "vitamin_a"]);

/** Unit words (squashed, single tokens or the multi-word phrase) that a label may carry, mapped to the unit they name. */
const NAME_UNIT_WORDS: ReadonlyMap<string, string> = new Map<string, string>([
  ["g", "g"], ["mg", "mg"], ["ug", "ug"], ["mcg", "ug"], ["kcal", "kcal"], ["kj", "kj"], ["iu", "iu"],
  ["gram", "g"], ["grams", "g"], ["milligram", "mg"], ["milligrams", "mg"], ["microgram", "ug"], ["micrograms", "ug"],
  ["kilocalorie", "kcal"], ["kilocalories", "kcal"], ["kilojoule", "kj"], ["kilojoules", "kj"],
]);

function unitWordsIn(text: string, nutrient: NutrientId): AmountUnit[] {
  const out: AmountUnit[] = [];
  const words = squash(text).split(" ");
  for (let i = 0; i < words.length; i++) {
    const w = words[i] as string;
    let t = NAME_UNIT_WORDS.get(w);
    if (w === "international" && (words[i + 1] === "unit" || words[i + 1] === "units")) { t = "iu"; i++; }
    if (t === undefined) continue;
    if (t === "mg" && nutrient === "magnesium") continue; // 'Magnesium, Mg' is the element symbol, not milligrams
    const u = parseAmountUnit(t);
    if (u !== null) out.push(u);
  }
  return out;
}

/** Unit tokens written in parentheses in a label ('(Mg)' on magnesium is the element symbol). Used when no unit is supplied. */
export function parenUnits(name: string, nutrient: NutrientId): AmountUnit[] {
  return (name.normalize("NFKC").match(/[(\[（][^)\]）]*[)\]）]/g) ?? []).flatMap((p) => unitWordsIn(p.slice(1, -1), nutrient));
}

/**
 * Every unit the label implies anywhere (NFKC-normalised, any punctuation: 'Energy-kj', 'Vitamin A, IU', 'Energy （kJ）',
 * 'International Units'). A supplied unit that disagrees is a conflict; an implied unit is never converted (no IU-to-mass).
 */
export function impliedUnits(name: string, nutrient: NutrientId): AmountUnit[] {
  return unitWordsIn(name.normalize("NFKC"), nutrient);
}

function squash(s: string): string {
  const words = s
    .normalize("NFKC")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[µμ]/g, "u")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((w) => w !== "" && !NOISE_WORDS.has(w));
  return words.join(" ");
}

const ALIAS_INDEX: ReadonlyMap<string, NutrientId> = (() => {
  const m = new Map<string, NutrientId>();
  for (const id of NUTRIENT_IDS) {
    for (const alias of [...(NO_BARE_ID_ALIAS.has(id) ? [] : [id.replace(/_/g, " ")]), ...NUTRIENT_REGISTRY[id].aliases]) {
      const key = squash(alias);
      const prev = m.get(key);
      if (prev !== undefined && prev !== id) throw new Error(`nutrient alias collision: "${key}" -> ${prev} and ${id}`);
      m.set(key, id);
    }
  }
  return m;
})();

/**
 * Resolve a label name to a nutrient id. Case, punctuation, diacritics, the word 'total' and symbol suffixes
 * (', K' / '(Mg)') are normalised. Pass 1 keeps parenthetical text; pass 2 drops a parenthetical only when it is on the
 * PAREN_UNIT_TOKENS / PAREN_BOUND allow-list (element symbol, unit token, D2 + D3, RAE, DFE, ...). Anything else is null: unknown labels are never guessed.
 */
export function resolveNutrient(name: string): NutrientId | null {
  if (typeof name !== "string") return null;
  const first = ALIAS_INDEX.get(squash(name));
  if (first !== undefined) return first;
  const parens = name.match(/\([^)]*\)/g);
  if (parens === null) return null;
  const stripped = squash(name.replace(/\([^)]*\)/g, " "));
  const id = stripped === "" ? null : (ALIAS_INDEX.get(stripped) ?? null);
  if (id === null) return null;
  const ok = parens.every((p) => {
    const t = squash(p.slice(1, -1));
    return PAREN_UNIT_TOKENS.has(t) || PAREN_BOUND.get(t) === id;
  });
  return ok ? id : null;
}

// ---------------------------------------------------------------- bases, datums

/** M31 count serving: N discrete units of one dosage form (canonical singular form). */
export interface ServingCount { readonly count: number; readonly form: CountForm }

export const COUNT_FORMS = ["capsule", "tablet", "softgel", "gummy", "caplet", "lozenge", "chewable", "vegcap", "veggie capsule"] as const;
export type CountForm = (typeof COUNT_FORMS)[number];
const COUNT_FORM_ALIASES: Readonly<Record<string, CountForm>> = {
  capsule: "capsule", capsules: "capsule", tablet: "tablet", tablets: "tablet", softgel: "softgel", softgels: "softgel",
  gummy: "gummy", gummies: "gummy", caplet: "caplet", caplets: "caplet", lozenge: "lozenge", lozenges: "lozenge",
  chewable: "chewable", chewables: "chewable", vegcap: "vegcap", vegcaps: "vegcap",
  "veggie capsule": "veggie capsule", "veggie capsules": "veggie capsule",
};
const COUNT_SERVING_RE = /^([0-9]{1,3}(?:\.[0-9]{1,3})?) ([a-z]+(?: [a-z]+)?)$/;

/**
 * Strict household-text count serving: the WHOLE text (trimmed, case-insensitive, single spaces) must be `<number> <form>`, the
 * number an integer or simple decimal with 0 < n <= 100 and the form one of COUNT_FORMS (or its plural). Anything else
 * ("two tablets", "2-3 tablets", "1 scoop", "2 capsules (1.2 g)", "0 capsules") => null.
 */
export function parseCountServing(text: string | null | undefined): ServingCount | null {
  if (typeof text !== "string") return null;
  const m = COUNT_SERVING_RE.exec(text.trim().toLowerCase());
  if (m === null) return null;
  const n = Number(m[1]);
  const form = COUNT_FORM_ALIASES[m[2] as string];
  if (form === undefined || !Number.isFinite(n) || n <= 0 || n > 100) return null;
  return { count: n, form };
}

export type MeasurementBasis =
  | { readonly kind: "per_100g" }
  | { readonly kind: "per_100ml" }
  | {
      readonly kind: "per_serving"; readonly servingG?: number | null; readonly servingMl?: number | null; readonly servingsPerPackage?: number | null;
      /** M31 count identity of the serving ("2 capsules"): ONLY for same-basis nutrient ratios. Never converted to mass / volume,
       * never used for servings, package totals or price. */
      readonly servingCount?: ServingCount | null;
    }
  | { readonly kind: "per_package" }
  | { readonly kind: "unknown" };

export type DatumState = "present" | "zero" | "missing" | "unavailable" | "trace" | "invalid";
export type DatumSource = "listing_embedded" | "usda_fdc" | "open_food_facts" | "label_extraction";
/** Order used for the weakest-of rule: verified > unverified > estimated (an estimate is a guess, weaker than a known-unverified value). */
export type Verification = "verified" | "unverified" | "estimated";

export interface NutrientDatum {
  readonly nutrient: NutrientId;
  readonly state: DatumState;
  /** Canonical unit. Non-null ONLY for 'present' and 'zero'. */
  readonly value: number | null;
  readonly original: { readonly name: string; readonly value: number | null; readonly unit: string | null };
  readonly basis: MeasurementBasis;
  readonly source: DatumSource;
  readonly observedAt: EpochMs;
  readonly verification: Verification;
  readonly note?: string;
}

export interface RawDatum {
  /** Label name, resolved by resolveNutrient unless `nutrient` is given. */
  readonly name: string;
  readonly nutrient?: NutrientId | undefined;
  readonly value?: number | string | null | undefined;
  readonly unit?: string | null | undefined;
  /** Source explicitly says the value is not available. */
  readonly unavailable?: boolean | undefined;
  readonly basis: MeasurementBasis;
  readonly source: DatumSource;
  readonly observedAt: EpochMs;
  readonly verification: Verification;
}

const TRACE_RE = /^(?:trace|traces|tr|<\s*[0-9.,]+(?:\s*[a-zµμ]+)?)$/i;

/**
 * Normalise a raw nutrient reading into a typed datum. Returns null only when the label does not resolve to a registry
 * nutrient (nothing to attach it to). Rules: undefined/null => missing; unavailable flag => unavailable; NaN/negative/Infinity
 * => invalid; 0 => zero; 'trace' / 'tr' / '<1' => trace; otherwise converted to the canonical unit with the original kept.
 */
export function normalizeDatum(raw: RawDatum): NutrientDatum | null {
  const nutrient = raw.nutrient ?? resolveNutrient(raw.name);
  if (nutrient === null) return null;
  const info = NUTRIENT_REGISTRY[nutrient];
  const unitText = raw.unit === undefined ? null : raw.unit;
  const mk = (state: DatumState, value: number | null, origValue: number | null, note?: string): NutrientDatum => ({
    nutrient, state, value,
    original: { name: raw.name, value: origValue, unit: unitText },
    basis: raw.basis, source: raw.source, observedAt: raw.observedAt, verification: raw.verification,
    ...(note === undefined ? {} : { note }),
  });
  const rv = raw.value;

  if (raw.unavailable === true) return mk("unavailable", null, typeof rv === "number" && Number.isFinite(rv) ? rv : null);
  if (rv === undefined || rv === null) return mk("missing", null, null);

  let num: number;
  if (typeof rv === "number") {
    if (!Number.isFinite(rv)) return mk("invalid", null, null, "not_finite");
    num = rv;
  } else if (typeof rv === "string") {
    const text = rv.trim();
    if (text === "") return mk("missing", null, null);
    if (TRACE_RE.test(text)) return mk("trace", null, null);
    const p = parseDecimalString(text, US_HINT);
    if (!p.ok) return mk("invalid", null, null, `unparseable_${p.reason}`);
    num = p.value;
  } else {
    return mk("invalid", null, null, "unsupported_value_type");
  }
  if (num < 0) return mk("invalid", null, num, "negative");

  const inParens = parenUnits(raw.name, nutrient);
  const implied = impliedUnits(raw.name, nutrient);
  const noUnit = unitText === null || unitText.trim() === "";
  let unit: AmountUnit | null;
  if (noUnit) {
    // A unit written in the label may be used only when no unit is supplied; two different label units are a conflict.
    if (inParens.length === 0) return mk("invalid", null, num, "unit_missing");
    if (implied.some((u) => u !== inParens[0])) return mk("invalid", null, num, "unit_conflict");
    unit = inParens[0] ?? null;
  } else {
    unit = parseAmountUnit(unitText as string);
    if (unit === null) return mk("invalid", null, num, `unit_unknown:${unitText}`);
    if (implied.some((u) => u !== unit)) return mk("invalid", null, num, "unit_conflict");
  }
  if (unit === null) return mk("invalid", null, num, "unit_missing");
  const conv = convertAmount(num, unit, info.canonicalUnit);
  if (!conv.ok) return mk("invalid", null, num, conv.reason === "incompatible_unit" ? `unit_mismatch:${unit}->${info.canonicalUnit}` : "not_convertible");
  return mk(num === 0 ? "zero" : "present", conv.value, num);
}

// ---------------------------------------------------------------- package totals

export interface PackagingInput {
  /** Net mass / volume of the WHOLE offer (all retail units), grams / millilitres. null = unknown. */
  readonly netMassG: number | null;
  readonly netVolumeMl: number | null;
  readonly netVerification: Verification;
  readonly netSource?: DatumSource | null;
  readonly netObservedAt?: EpochMs | null;
  /** Retail units in the offer (integer >= 1) or null when unknown. 1 never needs verification. */
  readonly packCount: number | null;
  readonly packCountVerified: boolean;
  /** Whether a per_package datum describes one retail unit (multiplied by packCount) or the whole offer (as is). */
  readonly perPackageScope: "retail_unit" | "whole_offer" | "unknown";
}

export type PackageFormula =
  | "per_100g_x_net_mass"
  | "per_100ml_x_net_volume"
  | "per_serving_x_servings"
  | "per_serving_x_net_over_serving"
  | "per_package_x_units"
  | "per_package_as_is";

export type PackageRefusalReason =
  | "basis_unknown" | "serving_size_missing" | "servings_per_package_missing" | "net_quantity_missing"
  | "pack_count_unverified" | "mass_volume_mismatch" | "datum_not_present";

export type AmountForPackage =
  | { readonly ok: true; readonly value: number; readonly formula: PackageFormula; readonly usedNetQuantity: boolean }
  | { readonly ok: false; readonly reason: PackageRefusalReason };

const posFinite = (x: number | null | undefined): x is number => typeof x === "number" && Number.isFinite(x) && x > 0;

/** pack count usable for multiplication: 1 always; > 1 only when an integer and verified. */
function packMultiplier(p: PackagingInput): number | null {
  const c = p.packCount;
  if (c === null || !Number.isInteger(c) || c < 1) return null;
  if (c === 1) return 1;
  return p.packCountVerified ? c : null;
}

/** Total of the datum's nutrient in the whole offer, in the nutrient's canonical unit, or a typed refusal. */
export function amountForPackage(datum: NutrientDatum, packaging: PackagingInput): AmountForPackage {
  if ((datum.state !== "present" && datum.state !== "zero") || datum.value === null) return { ok: false, reason: "datum_not_present" };
  const v = datum.value;
  const basis = datum.basis;
  switch (basis.kind) {
    case "unknown":
      return { ok: false, reason: "basis_unknown" };
    case "per_100g": {
      if (posFinite(packaging.netMassG)) return { ok: true, value: (v * packaging.netMassG) / 100, formula: "per_100g_x_net_mass", usedNetQuantity: true };
      return { ok: false, reason: posFinite(packaging.netVolumeMl) ? "mass_volume_mismatch" : "net_quantity_missing" };
    }
    case "per_100ml": {
      if (posFinite(packaging.netVolumeMl)) return { ok: true, value: (v * packaging.netVolumeMl) / 100, formula: "per_100ml_x_net_volume", usedNetQuantity: true };
      return { ok: false, reason: posFinite(packaging.netMassG) ? "mass_volume_mismatch" : "net_quantity_missing" };
    }
    case "per_serving": {
      const spp = basis.servingsPerPackage;
      if (posFinite(spp)) {
        const c = packMultiplier(packaging);
        if (c === null) return { ok: false, reason: "pack_count_unverified" };
        return { ok: true, value: v * spp * c, formula: "per_serving_x_servings", usedNetQuantity: false };
      }
      const sg = posFinite(basis.servingG) ? basis.servingG : null;
      const sml = posFinite(basis.servingMl) ? basis.servingMl : null;
      if (sg === null && sml === null) return { ok: false, reason: "serving_size_missing" };
      // Servings derived from net / serving: the net is the whole offer, so no pack count multiplication.
      // Try the mass path, then the volume path; a serving stated in both units uses whichever net is known.
      if (sg !== null && posFinite(packaging.netMassG)) return { ok: true, value: v * (packaging.netMassG / sg), formula: "per_serving_x_net_over_serving", usedNetQuantity: true };
      if (sml !== null && posFinite(packaging.netVolumeMl)) return { ok: true, value: v * (packaging.netVolumeMl / sml), formula: "per_serving_x_net_over_serving", usedNetQuantity: true };
      const otherNetOnly = (sg !== null && sml === null && posFinite(packaging.netVolumeMl)) || (sml !== null && sg === null && posFinite(packaging.netMassG));
      return { ok: false, reason: otherNetOnly ? "mass_volume_mismatch" : "servings_per_package_missing" };
    }
    case "per_package": {
      if (packaging.perPackageScope === "whole_offer") return { ok: true, value: v, formula: "per_package_as_is", usedNetQuantity: false };
      const c = packMultiplier(packaging);
      if (c === null) return { ok: false, reason: "pack_count_unverified" };
      if (packaging.perPackageScope === "retail_unit") return { ok: true, value: v * c, formula: "per_package_x_units", usedNetQuantity: false };
      // scope unknown: only safe when the offer is a single unit
      return c === 1 ? { ok: true, value: v, formula: "per_package_as_is", usedNetQuantity: false } : { ok: false, reason: "pack_count_unverified" };
    }
  }
}

// ---------------------------------------------------------------- price

export interface PriceDatum {
  /** Integer minor units (cents), safe and > 0. */
  readonly amountMinor: number;
  /** ISO-4217 style code. Kept on every result; there is no FX conversion anywhere. */
  readonly currency: string;
  /** Minor-unit digits 0..4 (default 2 when omitted by constructors; required here). */
  readonly exponent: number;
  /**
   * per_package: price of the whole offer. per_item: price of the item as listed (also the whole offer).
   * per_unit: price of ONE retail unit; the offer price is amountMinor x packCount.
   */
  readonly basis: "per_item" | "per_package" | "per_unit";
  readonly packCount: number | null;
  readonly observedAt: EpochMs;
  readonly source: DatumSource;
  readonly verification: Verification;
}

export type PriceRefusalReason = "price_invalid" | "pack_count_unverified" | "pack_count_mismatch";

/** Structural validity only (no clock). */
export function isValidPrice(p: PriceDatum): boolean {
  return (
    Number.isSafeInteger(p.amountMinor) && p.amountMinor > 0 &&
    typeof p.currency === "string" && /^[A-Z]{3}$/.test(p.currency) &&
    Number.isInteger(p.exponent) && p.exponent >= 0 && p.exponent <= 4
  );
}

/**
 * Whole-offer price in minor units. A per_unit price is multiplied by its pack count only when that count is a positive
 * integer, equals the packaging pack count, and the packaging count is 1 or verified. Without packaging evidence a per_unit
 * price is refused (pack_count_unverified); two different counts are pack_count_mismatch.
 */
export function offerPriceMinor(
  p: PriceDatum,
  packaging: Pick<PackagingInput, "packCount" | "packCountVerified"> | null,
): { readonly ok: true; readonly minor: number } | { readonly ok: false; readonly reason: PriceRefusalReason } {
  if (!isValidPrice(p)) return { ok: false, reason: "price_invalid" };
  if (p.basis !== "per_unit") return { ok: true, minor: p.amountMinor };
  const c = p.packCount;
  if (c === null || !Number.isInteger(c) || c < 1) return { ok: false, reason: "pack_count_unverified" };
  if (packaging === null || packaging.packCount === null || !Number.isInteger(packaging.packCount) || packaging.packCount < 1) {
    return { ok: false, reason: "pack_count_unverified" };
  }
  if (packaging.packCount !== c) return { ok: false, reason: "pack_count_mismatch" };
  if (c > 1 && !packaging.packCountVerified) return { ok: false, reason: "pack_count_unverified" };
  const total = p.amountMinor * c;
  return Number.isSafeInteger(total) ? { ok: true, minor: total } : { ok: false, reason: "price_invalid" };
}

export type PricePerMassResult =
  | { readonly ok: true; readonly value: number; readonly currency: string; readonly exponent: number; readonly perMassG: 100 | 1000 }
  | { readonly ok: false; readonly reason: PriceRefusalReason | "net_quantity_missing" | "net_quantity_invalid" };

/** Price in MINOR units (unrounded) per `unitG` grams of product. The currency stays attached; nothing is converted. */
export function pricePerMass(
  price: PriceDatum,
  netMassG: number | null,
  unitG: 100 | 1000,
  packaging: Pick<PackagingInput, "packCount" | "packCountVerified"> | null = null,
): PricePerMassResult {
  const o = offerPriceMinor(price, packaging);
  if (!o.ok) return o;
  if (netMassG === null) return { ok: false, reason: "net_quantity_missing" };
  if (!posFinite(netMassG)) return { ok: false, reason: "net_quantity_invalid" };
  return { ok: true, value: (o.minor * unitG) / netMassG, currency: price.currency, exponent: price.exponent, perMassG: unitG };
}
