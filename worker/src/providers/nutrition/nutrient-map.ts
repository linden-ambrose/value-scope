// M14: pure USDA / Open Food Facts -> NutrientRow[] mappers (frozen contract internal/nutrient-rows.ts). No I/O, no clock.
// Identity is the provider nutrient ID (USDA nutrientId) or key (OFF), NEVER the display name. Unit logic reuses M13
// normalizeDatum/convertAmount with an explicit `nutrient`. Absent/null => no row (missing); 0 => 'zero'; trace => 'trace';
// bad value/unit => 'invalid' (reason in note). IU is never converted. Salt is never sodium. Never throws.
import type { EpochMs } from "@valuescope/contracts";
import { NUTRIENT_IDS, NUTRIENT_REGISTRY, normalizeDatum } from "../../domain/measures";
import type { DatumSource, DatumState, MeasurementBasis, NutrientDatum, NutrientId, Verification } from "../../domain/measures";
import type { CanonicalUnit, NutrientKey, NutrientRow } from "../../internal/nutrient-rows";

export const MAX_SCANNED_ENTRIES = 400;
export const MAX_EMITTED_ROWS = 64;

export interface NutrientMapContext {
  readonly nutritionId: string;
}

type Source = "usda_fdc" | "open_food_facts";

// ---------------------------------------------------------------- provider id tables

interface MapTarget {
  readonly nutrient: NutrientId;
  /** Lower wins when several provider ids feed one registry id (e.g. 1008 kcal before Atwater 2047/2048 before 1062 kJ). */
  readonly rank: number;
}
const t = (nutrient: NutrientId, rank = 0): MapTarget => ({ nutrient, rank });

/** USDA FDC nutrientId -> registry id. Evidence: worker/test/fixtures/m14-provider-evidence.json (Branded, Foundation, SR Legacy). */
export const USDA_NUTRIENT_IDS: ReadonlyMap<number, MapTarget> = new Map<number, MapTarget>([
  [1008, t("energy", 0)], [2047, t("energy", 1)], [2048, t("energy", 2)], [1062, t("energy", 3)],
  [1003, t("protein")], [1004, t("fat")], [1005, t("carbohydrate")],
  [2000, t("sugar", 0)], [1063, t("sugar", 1)], [1235, t("added_sugar")], [1079, t("fiber")],
  [1087, t("calcium")], [1089, t("iron")], [1090, t("magnesium")], [1091, t("phosphorus")], [1092, t("potassium")],
  [1093, t("sodium")], [1095, t("zinc")], [1162, t("vitamin_c")],
  [1114, t("vitamin_d", 0)], [1110, t("vitamin_d", 1)], // 1110 is IU: always 'invalid' (never converted)
  [1106, t("vitamin_a", 0)], [1104, t("vitamin_a", 1)], // 1104 is IU: always 'invalid'
  [1190, t("folate")], [1178, t("vitamin_b12")], [1253, t("cholesterol")], [1257, t("trans_fat")], [1258, t("saturated_fat")],
  [1057, t("caffeine")],
]);

/** USDA ids that are DIFFERENT measures from a registry id: kept as 'unmapped' rows, never conflated. */
const USDA_DISTINCT: ReadonlyMap<number, string> = new Map([
  [1177, "distinct_measure:folate_total_not_dfe"],
  [1187, "distinct_measure:folate_food_not_dfe"],
  [1186, "distinct_measure:folic_acid_not_dfe"],
]);

type OffUnitRule = "grams" | "kcal" | "kj_key" | "kj_generic";
interface OffTarget extends MapTarget {
  readonly key: string;
  readonly rule: OffUnitRule;
}
const o = (key: string, nutrient: NutrientId, rule: OffUnitRule = "grams", rank = 0): OffTarget => ({ key, nutrient, rank, rule });

/**
 * OFF nutriment keys -> registry ids. Only keys whose OFF meaning equals the registry measure. Not mapped: 'salt' (salt is
 * not sodium; kept as unmapped), 'vitamin-a' and 'folates' (OFF does not say RAE / DFE; kept as unmapped). Unknown keys: no row.
 */
export const OFF_NUTRIENT_KEYS: readonly OffTarget[] = [
  o("energy-kcal", "energy", "kcal", 0), o("energy-kj", "energy", "kj_key", 1), o("energy", "energy", "kj_generic", 2),
  o("proteins", "protein"), o("carbohydrates", "carbohydrate"), o("fat", "fat"), o("saturated-fat", "saturated_fat"),
  o("trans-fat", "trans_fat"), o("sugars", "sugar"), o("added-sugars", "added_sugar"), o("fiber", "fiber"),
  o("sodium", "sodium"), o("potassium", "potassium"), o("magnesium", "magnesium"), o("calcium", "calcium"),
  o("iron", "iron"), o("zinc", "zinc"), o("phosphorus", "phosphorus"), o("cholesterol", "cholesterol"),
  o("vitamin-c", "vitamin_c"), o("vitamin-d", "vitamin_d"), o("vitamin-b12", "vitamin_b12"), o("caffeine", "caffeine"),
];
const OFF_DISTINCT: ReadonlyMap<string, string> = new Map([
  ["salt", "salt_is_not_sodium"],
  ["vitamin-a", "measure_unspecified:not_rae"],
  ["folates", "measure_unspecified:not_dfe"],
]);

// ---------------------------------------------------------------- small helpers

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const own = (x: Record<string, unknown>, k: string): unknown => (Object.prototype.hasOwnProperty.call(x, k) ? x[k] : undefined);
/** DB bounds: text columns are 1..max chars or null. */
const clip = (s: unknown, max: number): string | null => (typeof s !== "string" || s === "" ? null : s.length > max ? s.slice(0, max) : s);
const okCtx = (ctx: unknown): ctx is NutrientMapContext => isObj(ctx) && typeof ctx["nutritionId"] === "string" && ctx["nutritionId"] !== "";

interface ValueReading {
  readonly name: string | null;
  readonly value: unknown;
  readonly unit: string | null;
  readonly qualifier: "approximate" | null;
  /** Provider says the value is an upper bound ('<'): trace, value not used. */
  readonly bound: boolean;
  /** A non-null note forces 'invalid' (when the value itself is not missing). */
  readonly forceInvalid: string | null;
  /** Unit handed to normalizeDatum (may differ from the original unit text, e.g. OFF key-implied 'kcal'). */
  readonly convertUnit: string | null;
}

/** Map one reading to a registry row, or null when the value is absent (missing => no row). */
function mappedRow(ctx: NutrientMapContext, nutrient: NutrientId, sourceId: string, r: ValueReading): NutrientRow | null {
  // Non number/string values reach normalizeDatum as is; it classifies them 'invalid' (unsupported_value_type).
  let value = r.value as number | string | null | undefined;
  let ambiguous: string | null = null;
  if (typeof value === "string") {
    // Strings are NOT handed to the M13 parser as is: it reads "1,250" as 1250 (thousands). Provider strings must be a
    // plain decimal ('.' only, no grouping) or a trace/upper-bound marker; anything with a separator ambiguity fails closed.
    const text = value.trim();
    if (/^[0-9]+(?:\.[0-9]+)?$/.test(text)) value = Number(text);
    else if (/^(?:trace|traces|tr|<.*)$/i.test(text) || !/[0-9]/.test(text)) value = text;
    else if (/[,\s]/.test(text) || (text.match(/\./g) ?? []).length > 1) ambiguous = "ambiguous_separator";
    else ambiguous = "value_not_plain_decimal";
  }
  // name = the registry id: identity comes from the provider id, the display name never feeds unit or nutrient logic.
  const d = normalizeDatum({
    name: nutrient, nutrient, value, unit: r.convertUnit,
    basis: { kind: "unknown" }, source: "usda_fdc", observedAt: 0 as EpochMs, verification: "unverified",
  });
  if (d === null || d.state === "missing") return null;
  if (ambiguous !== null) {
    return {
      nutritionId: ctx.nutritionId, nutrientKey: nutrient, state: "invalid", amount: null, unit: null,
      sourceNutrientId: clip(sourceId, 80), originalName: clip(r.name, 200), originalValue: null,
      originalUnit: clip(r.unit, 40), qualifier: r.qualifier, note: ambiguous,
    };
  }
  const unit: CanonicalUnit = NUTRIENT_REGISTRY[nutrient].canonicalUnit;
  let state: DatumState = d.state;
  let amount: number | null = d.state === "present" || d.state === "zero" ? d.value : null;
  let note: string | null = d.note ?? null;
  if (r.bound && (state === "present" || state === "zero")) {
    state = "trace";
    amount = null;
    note = "provider_upper_bound";
  }
  if (r.forceInvalid !== null && state !== "invalid" && state !== "trace") {
    state = "invalid";
    amount = null;
    note = r.forceInvalid;
  }
  if (state === "invalid" && note !== null && note.startsWith("unit_mismatch:iu")) note = "unit_not_convertible:iu";
  if (state === "present" && !(typeof amount === "number" && Number.isFinite(amount) && amount > 0 && amount < 1e300)) {
    state = "invalid";
    amount = null;
    note = "not_representable";
  }
  if (state === "zero") amount = 0;
  const ov = d.original.value;
  return {
    nutritionId: ctx.nutritionId, nutrientKey: nutrient, state,
    amount: state === "present" || state === "zero" ? amount : null,
    unit: state === "present" || state === "zero" ? unit : null,
    sourceNutrientId: clip(sourceId, 80), originalName: clip(r.name, 200),
    originalValue: typeof ov === "number" && Number.isFinite(ov) && Math.abs(ov) < 1e300 && (ov >= 0 || state === "invalid") ? ov : null,
    originalUnit: clip(r.unit, 40), qualifier: r.qualifier, note: clip(note, 200),
  };
}

function unmappedRow(ctx: NutrientMapContext, source: Source, sourceId: string, r: ValueReading, note: string): NutrientRow {
  const v = r.value;
  return {
    nutritionId: ctx.nutritionId, nutrientKey: `unmapped:${source}:${sourceId}` as NutrientKey, state: "unmapped",
    amount: null, unit: null, sourceNutrientId: clip(sourceId, 80), originalName: clip(r.name, 200),
    originalValue: typeof v === "number" && Number.isFinite(v) && v >= 0 && v < 1e300 ? v : null,
    originalUnit: clip(r.unit, 40), qualifier: r.qualifier, note: clip(note, 200),
  };
}

interface Cand {
  readonly target: MapTarget;
  readonly order: number;
  readonly sourceId: string;
  readonly reading: ValueReading;
  readonly row: NutrientRow;
}
const STATE_SCORE: Readonly<Record<string, number>> = { present: 0, zero: 0, trace: 1, unavailable: 2, invalid: 3 };

/**
 * One row per registry id. Winner: usable state first, then provider rank, then first occurrence. Losers are kept as
 * 'unmapped' rows (original evidence, note superseded_by) so they are never double counted. Registry order, then unmapped.
 */
interface Ordered {
  readonly order: number;
  readonly row: NutrientRow;
}

function assemble(ctx: NutrientMapContext, source: Source, cands: readonly Cand[], distinct: readonly Ordered[]): NutrientRow[] {
  const winners = new Map<NutrientId, Cand>();
  for (const c of cands) {
    const w = winners.get(c.target.nutrient);
    const better =
      w === undefined ||
      (STATE_SCORE[c.row.state] ?? 9) - (STATE_SCORE[w.row.state] ?? 9) < 0 ||
      ((STATE_SCORE[c.row.state] ?? 9) === (STATE_SCORE[w.row.state] ?? 9) &&
        (c.target.rank < w.target.rank || (c.target.rank === w.target.rank && c.order < w.order)));
    if (better) winners.set(c.target.nutrient, c);
  }
  const out: NutrientRow[] = [];
  for (const id of NUTRIENT_IDS) {
    const w = winners.get(id);
    if (w !== undefined) out.push(w.row);
  }
  const rest: Ordered[] = [...distinct];
  for (const c of cands) {
    const w = winners.get(c.target.nutrient);
    if (w !== undefined && w !== c) rest.push({ order: c.order, row: unmappedRow(ctx, source, c.sourceId, c.reading, `superseded_by:${w.sourceId}`) });
  }
  rest.sort((a, b) => a.order - b.order);
  for (const r of rest) out.push(r.row);
  return out.slice(0, MAX_EMITTED_ROWS);
}

// ---------------------------------------------------------------- USDA

function usdaId(x: unknown): number | null {
  if (typeof x === "number" && Number.isSafeInteger(x) && x > 0) return x;
  if (typeof x === "string" && /^[0-9]{1,9}$/.test(x)) return Number(x);
  return null;
}

/**
 * USDA FDC foodNutrients (search shape {nutrientId, nutrientName, unitName, value} or detail shape {nutrient:{id,name,unitName}, amount})
 * -> rows. unitName case varies ('G','MG','UG','KCAL','kJ','IU'). kJ (1062) converts to kcal (original kept); IU is 'invalid'.
 */
export function mapUsdaNutrients(foodNutrients: unknown, ctx: NutrientMapContext): NutrientRow[] {
  try {
    if (!okCtx(ctx) || !Array.isArray(foodNutrients)) return [];
    const seen = new Set<number>();
    const cands: Cand[] = [];
    const distinct: Ordered[] = [];
    const n = Math.min(foodNutrients.length, MAX_SCANNED_ENTRIES);
    for (let i = 0; i < n; i++) {
      const e: unknown = foodNutrients[i];
      if (!isObj(e)) continue;
      const nested = isObj(own(e, "nutrient")) ? (own(e, "nutrient") as Record<string, unknown>) : null;
      const id = usdaId(own(e, "nutrientId") ?? (nested === null ? undefined : own(nested, "id")));
      if (id === null || seen.has(id)) continue; // first occurrence of a duplicate id wins
      seen.add(id);
      const target = USDA_NUTRIENT_IDS.get(id);
      const distinctNote = USDA_DISTINCT.get(id);
      if (target === undefined && distinctNote === undefined) continue;
      const unitRaw = own(e, "unitName") ?? (nested === null ? undefined : own(nested, "unitName"));
      const unit = typeof unitRaw === "string" ? unitRaw : null;
      const valueRaw = own(e, "value") ?? own(e, "amount");
      const reading: ValueReading = {
        name: clip(own(e, "nutrientName") ?? (nested === null ? undefined : own(nested, "name")), 200),
        value: valueRaw, unit, qualifier: null, bound: false, forceInvalid: null, convertUnit: unit,
      };
      const sourceId = String(id);
      if (target === undefined) {
        if (valueRaw !== undefined && valueRaw !== null) distinct.push({ order: i, row: unmappedRow(ctx, "usda_fdc", sourceId, reading, distinctNote as string) });
        continue;
      }
      const row = mappedRow(ctx, target.nutrient, sourceId, reading);
      if (row !== null) cands.push({ target, order: i, sourceId, reading, row });
    }
    return assemble(ctx, "usda_fdc", cands, distinct);
  } catch {
    return []; // hostile input (throwing getters, proxies): nothing is emitted rather than a partial guess
  }
}

// ---------------------------------------------------------------- USDA branded labelNutrients (per SERVING)

/**
 * USDA detail-endpoint `labelNutrients` carry NO unit field. The units below are the documented label units, cross-checked on
 * the real record (almonds fdc 2642417: 30 g serving, per-100 g potassium 467 mg x 0.3 = 140 mg label). A key outside this
 * table is NEVER given a guessed unit: it becomes an 'unmapped' row.
 */
const USDA_LABEL_KEYS: ReadonlyMap<string, { readonly nutrient: NutrientId; readonly unit: string; readonly convertUnit: string }> = new Map([
  ["calories", { nutrient: "energy", unit: "kcal", convertUnit: "kcal" }],
  ["fat", { nutrient: "fat", unit: "g", convertUnit: "g" }],
  ["saturatedFat", { nutrient: "saturated_fat", unit: "g", convertUnit: "g" }],
  ["transFat", { nutrient: "trans_fat", unit: "g", convertUnit: "g" }],
  ["carbohydrates", { nutrient: "carbohydrate", unit: "g", convertUnit: "g" }],
  ["fiber", { nutrient: "fiber", unit: "g", convertUnit: "g" }],
  ["sugars", { nutrient: "sugar", unit: "g", convertUnit: "g" }],
  ["addedSugar", { nutrient: "added_sugar", unit: "g", convertUnit: "g" }],
  ["protein", { nutrient: "protein", unit: "g", convertUnit: "g" }],
  ["cholesterol", { nutrient: "cholesterol", unit: "mg", convertUnit: "mg" }],
  ["sodium", { nutrient: "sodium", unit: "mg", convertUnit: "mg" }],
  ["calcium", { nutrient: "calcium", unit: "mg", convertUnit: "mg" }],
  ["iron", { nutrient: "iron", unit: "mg", convertUnit: "mg" }],
  ["potassium", { nutrient: "potassium", unit: "mg", convertUnit: "mg" }],
  ["vitaminD", { nutrient: "vitamin_d", unit: "mcg", convertUnit: "ug" }],
]);

/** Normalised label unit name for the wrapper agreement check (mcg == ug == µg); non-strings never match. */
const labelUnitName = (u: unknown): string | null => {
  if (typeof u !== "string") return null;
  const t = u.trim().toLowerCase();
  return t === "mcg" || t === "µg" || t === "μg" ? "ug" : t;
};

export interface UsdaLabelContext extends NutrientMapContext {
  /** The caller MUST state the label basis; only 'per_serving' with a positive serving size is accepted (label values are per serving). */
  readonly basis: "per_serving";
  /** Serving size (g or ml) the label values refer to; required so the rows can never be read as per-100 g. */
  readonly servingSize: number;
}

/**
 * M16 pure mapper: USDA branded `labelNutrients` (per SERVING, no unit field) -> rows. Rows carry sourceNutrientId
 * 'label:<key>' and originalUnit = the implied unit with note 'implied_unit' (usable rows). Missing/null key => no row,
 * 0 => 'zero' (verified, distinct from missing). Each entry is the real nested `{ value: n }` wrapper (or a bare number/string); only a
 * plain object with an own number/string `value` is unwrapped, a null/missing inner value is a missing key, any other object
 * shape stays invalid (never guessed). Unknown key => 'unmapped' row. Wired by M17 gap-fill in usda.ts (one bounded detail call). Wrong/missing basis or serving size => [].
 */
export function mapUsdaLabelNutrients(label: unknown, ctx: UsdaLabelContext): NutrientRow[] {
  try {
    if (!okCtx(ctx) || ctx.basis !== "per_serving" || typeof ctx.servingSize !== "number" || !Number.isFinite(ctx.servingSize) || ctx.servingSize <= 0) return [];
    if (!isObj(label)) return [];
    const cands: Cand[] = [];
    const distinct: Ordered[] = [];
    const keys = Object.keys(label).slice(0, MAX_SCANNED_ENTRIES);
    keys.forEach((key, i) => {
      let v = own(label, key);
      let wrapperIssue: string | null = null;
      const target = USDA_LABEL_KEYS.get(key);
      if (isObj(v) && Object.prototype.hasOwnProperty.call(v, "value")) {
        const inner = v["value"]; // real shape: { "protein": { "value": 6.0 } }; only an own number/string/null value is unwrapped
        if (inner === undefined || inner === null) return;
        if (typeof inner === "number" || typeof inner === "string") {
          // M17: extra wrapper keys fail closed. A 'unit' key must agree with the implied unit (mcg == ug), any other key is unknown.
          const extra = Object.keys(v).filter((k) => k !== "value");
          if (extra.some((k) => k !== "unit")) wrapperIssue = "label_wrapper_unrecognized";
          else if (extra.length === 1 && target !== undefined && labelUnitName(v["unit"]) !== labelUnitName(target.unit)) wrapperIssue = "label_unit_conflict";
          else if (extra.length === 1 && target === undefined) wrapperIssue = "label_wrapper_unrecognized";
          v = inner;
        }
      }
      if (v === undefined || v === null) return;
      const sourceId = `label:${key}`;
      if (target === undefined) {
        const r: ValueReading = { name: key, value: v, unit: null, qualifier: null, bound: false, forceInvalid: null, convertUnit: null };
        distinct.push({ order: 1000 + i, row: unmappedRow(ctx, "usda_fdc", sourceId, r, "label_key_unknown_unit") });
        return;
      }
      // M17: vitamin D (IU vs mcg) is not evidenced on the label shape: fail closed whatever the value.
      const forceInvalid = key === "vitaminD" ? "label_unit_ambiguous" : wrapperIssue;
      const reading: ValueReading = { name: key, value: v, unit: target.unit, qualifier: null, bound: false, forceInvalid, convertUnit: target.convertUnit };
      const row = mappedRow(ctx, target.nutrient, sourceId, reading);
      if (row === null) return;
      const marked = row.state === "present" || row.state === "zero" ? { ...row, note: "implied_unit" } : row;
      cands.push({ target: { nutrient: target.nutrient, rank: 0 }, order: i, sourceId, reading, row: marked });
    });
    return assemble(ctx, "usda_fdc", cands, distinct);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- Open Food Facts

export type OffBasisSuffix = "_100g" | "_serving" | "";

const present = (n: Record<string, unknown>, k: string): boolean => {
  const v = own(n, k);
  return v !== undefined && v !== null && v !== "";
};

/**
 * NOTE: the bare '' suffix carries NO basis (OFF does not say what the unsuffixed value is per). Callers must pass basis kind
 * 'unknown' to rowsToDatums for '' rows (or derive the basis from nutrition_data_per); 'unknown' never yields a per_package total.
 * Basis choice for the M14 mapper: '_100g' when ANY mapped key has a *_100g value (e.g. mineral water with only
 * calcium/magnesium/sodium), else '_serving', else ''. This differs from legacy selectOffNutrition, which uses the 7 legacy keys
 * with parseable values and keeps proteins_serving priority before its *_100g fallthrough. Production off.ts derives the suffix
 * from the legacy basis (offNutrientSuffix), so callers must not mix this chooser's suffix with a legacy facts basis.
 */
export function chooseOffBasisSuffix(nutriments: unknown): OffBasisSuffix {
  try {
    if (!isObj(nutriments)) return "";
    const keys = OFF_NUTRIENT_KEYS.map((k) => k.key);
    if (keys.some((k) => present(nutriments, `${k}_100g`))) return "_100g";
    if (keys.some((k) => present(nutriments, `${k}_serving`))) return "_serving";
    return "";
  } catch {
    return "";
  }
}

const normUnit = (u: string): string => u.trim().toLowerCase().replace(/[µμ]/g, "u");

/**
 * OFF *_100g / *_serving / bare values are stored in GRAMS (energy: kcal for energy-kcal, kJ for energy-kj and energy) and
 * `<key>_unit` is the unit the contributor typed. A mass `_unit` of 'g' is accepted. 'mg'/'ug' is AMBIGUOUS (OFF stores grams
 * but the field says otherwise), so it fails closed as 'invalid' (off_unit_not_grams) rather than risk a 1000x error. M16: no real
 * product with an mg/ug unit field was observed (evidence gap), so this stays fail-closed. IU is
 * never converted. A missing unit field is 'invalid' (unit_missing): grams are never assumed.
 */
function offUnitDecision(target: OffTarget, unitField: string | null): { convertUnit: string | null; forceInvalid: string | null } {
  const u = unitField === null ? null : normUnit(unitField);
  switch (target.rule) {
    case "kcal":
      return u === null || u === "" || u === "kcal" ? { convertUnit: "kcal", forceInvalid: null } : { convertUnit: "kcal", forceInvalid: `unit_conflict:${unitField}` };
    case "kj_key":
      return u === null || u === "" || u === "kj" ? { convertUnit: "kj", forceInvalid: null } : { convertUnit: "kj", forceInvalid: `unit_conflict:${unitField}` };
    case "kj_generic":
      // OFF 'energy' is kJ; only trusted when the unit field agrees.
      return u === "kj" ? { convertUnit: "kj", forceInvalid: null } : { convertUnit: "kj", forceInvalid: u === null || u === "" ? "unit_missing" : `off_energy_unit_ambiguous:${unitField}` };
    case "grams":
      if (u === null || u === "") return { convertUnit: "g", forceInvalid: "unit_missing" };
      if (u === "g") return { convertUnit: "g", forceInvalid: null };
      if (u === "iu") return { convertUnit: "g", forceInvalid: "unit_not_convertible:iu" };
      if (u === "mg" || u === "ug" || u === "mcg") return { convertUnit: "g", forceInvalid: `off_unit_not_grams:${unitField}` };
      return { convertUnit: "g", forceInvalid: `unit_unknown:${unitField}` };
  }
}

function offReading(n: Record<string, unknown>, key: string, suffix: OffBasisSuffix): Omit<ValueReading, "forceInvalid" | "convertUnit"> & { modifierNote: string | null } {
  const unitRaw = own(n, `${key}_unit`);
  const mod = own(n, `${key}_modifier`);
  const m = typeof mod === "string" ? mod.trim() : null;
  return {
    name: `${key}${suffix}`, value: own(n, `${key}${suffix}`), unit: typeof unitRaw === "string" ? unitRaw : null,
    qualifier: m === "~" ? "approximate" : null,
    bound: m === "<" || m === "≤" || m === "<=",
    modifierNote: m === null || m === "" || m === "~" || m === "<" || m === "≤" || m === "<=" ? null : `modifier_unsupported:${m}`,
  };
}

/** OFF product.nutriments -> rows for ONE basis suffix (choose it with chooseOffBasisSuffix). Never mixes suffixes. */
export function mapOffNutriments(nutriments: unknown, ctx: NutrientMapContext, basisSuffix: OffBasisSuffix): NutrientRow[] {
  try {
    if (!okCtx(ctx) || !isObj(nutriments)) return [];
    if (basisSuffix !== "_100g" && basisSuffix !== "_serving" && basisSuffix !== "") return [];
    const cands: Cand[] = [];
    OFF_NUTRIENT_KEYS.forEach((target, order) => {
      const base = offReading(nutriments, target.key, basisSuffix);
      const dec = offUnitDecision(target, base.unit);
      const reading: ValueReading = { ...base, convertUnit: dec.convertUnit, forceInvalid: dec.forceInvalid ?? base.modifierNote };
      const row = mappedRow(ctx, target.nutrient, target.key, reading);
      if (row !== null) cands.push({ target, order, sourceId: target.key, reading, row });
    });
    const distinct: Ordered[] = [];
    let order = OFF_NUTRIENT_KEYS.length;
    for (const [key, note] of OFF_DISTINCT) {
      const r = offReading(nutriments, key, basisSuffix);
      if (r.value === undefined || r.value === null || r.value === "") continue;
      distinct.push({ order: order++, row: unmappedRow(ctx, "open_food_facts", key, { ...r, forceInvalid: null, convertUnit: null }, note) });
    }
    return assemble(ctx, "open_food_facts", cands, distinct);
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- rows -> M13 datums

/**
 * The seam between persisted rows and the metric engine. Rows from the bare '' OFF suffix have no basis: pass
 * { kind: 'unknown' } (never per_100g/per_serving by guess). 'unmapped' rows are not datums. Basis, source, observation time and
 * verification are record-level inputs. A provider-approximate value ('~') is never stronger than 'estimated'.
 */
export function rowsToDatums(
  rows: readonly NutrientRow[], basis: MeasurementBasis, source: DatumSource, observedAt: EpochMs, verification: Verification,
): NutrientDatum[] {
  const out: NutrientDatum[] = [];
  for (const r of rows) {
    if (r.state === "unmapped" || !Object.prototype.hasOwnProperty.call(NUTRIENT_REGISTRY, r.nutrientKey)) continue;
    const nutrient = r.nutrientKey as NutrientId;
    const usable = (r.state === "present" && typeof r.amount === "number" && Number.isFinite(r.amount) && r.amount > 0) || (r.state === "zero" && r.amount === 0);
    const state: DatumState = r.state === "present" || r.state === "zero" ? (usable ? r.state : "invalid") : r.state;
    const note = usable || (r.state !== "present" && r.state !== "zero") ? r.note : "row_amount_invalid";
    out.push({
      nutrient, state, value: usable ? r.amount : null,
      original: { name: r.originalName ?? nutrient, value: r.originalValue, unit: r.originalUnit },
      basis, source, observedAt,
      verification: r.qualifier === "approximate" && verification !== "estimated" ? "estimated" : verification,
      ...(note === null ? {} : { note }),
    });
  }
  return out;
}
