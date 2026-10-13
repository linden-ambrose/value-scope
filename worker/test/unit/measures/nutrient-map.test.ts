// M14 mapper: USDA / OFF -> NutrientRow[] (frozen contract), by provider id/key only. Part 3 uses the captured evidence
// fixture (USDA ids, units and CC0 values; OFF keys/units/modifiers only, with INVENTED numeric values here).
import { describe, expect, it } from "vitest";
import evidence from "../../fixtures/m14-provider-evidence.json";
import {
  chooseOffBasisSuffix, mapOffNutriments, mapUsdaNutrients, MAX_EMITTED_ROWS, rowsToDatums,
} from "../../../src/providers/nutrition/nutrient-map";
import { selectOffNutrition } from "../../../src/domain/nutrition";
import { ENGINE_BUILT_INS, evaluate } from "../../../src/domain/metric-engine";
import { validateNutrientRow } from "../../../src/db/nutrient-rows";
import { KJ_PER_KCAL } from "../../../src/domain/measures-index";
import type { NutrientRow } from "../../../src/internal/nutrient-rows";
import { T } from "./helpers";

const ctx = { nutritionId: "nut_1" };
const byKey = (rows: readonly NutrientRow[], key: string): NutrientRow | undefined => rows.find((r) => r.nutrientKey === key);
const must = (rows: readonly NutrientRow[], key: string): NutrientRow => {
  const r = byKey(rows, key);
  if (r === undefined) throw new Error(`no row ${key}: ${JSON.stringify(rows.map((x) => x.nutrientKey))}`);
  return r;
};
const allValid = (rows: readonly NutrientRow[]): void => {
  for (const r of rows) expect(() => validateNutrientRow(r)).not.toThrow();
  expect(new Set(rows.map((r) => r.nutrientKey)).size).toBe(rows.length); // PK (nutrition_id, nutrient_key)
};
const u = (nutrientId: number, unitName: unknown, value: unknown, nutrientName = `n${nutrientId}`) => ({ nutrientId, nutrientName, unitName, value });

describe("mapUsdaNutrients: value states", () => {
  it.each([
    ["null => no row", null, "G", null, null],
    ["absent => no row", undefined, "G", null, null],
    ["0 => zero", 0, "G", "zero", 0],
    ["'trace' => trace", "trace", "G", "trace", null],
    ["'<0.1' => trace", "<0.1", "G", "trace", null],
    ["numeric string", "12.5", "G", "present", 12.5],
    ["-1 => invalid", -1, "G", "invalid", null],
    ["NaN => invalid", Number.NaN, "G", "invalid", null],
    ["Infinity => invalid", Number.POSITIVE_INFINITY, "G", "invalid", null],
    ["'abc' => invalid", "abc", "G", "invalid", null],
    ["object => invalid", { x: 1 }, "G", "invalid", null],
    ["boolean => invalid", true, "G", "invalid", null],
    ["unknown unit => invalid", 5, "OZ", "invalid", null],
    ["missing unit => invalid", 5, null, "invalid", null],
    ["non-string unit => invalid", 5, 7, "invalid", null],
    ["dimension mismatch (protein in KCAL) => invalid", 5, "KCAL", "invalid", null],
    ["MG => g", 500, "MG", "present", 0.5],
    ["µg => g", 2_000_000, "µg", "present", 2],
  ])("%s", (_l, value, unit, state, amount) => {
    const rows = mapUsdaNutrients([u(1003, unit, value)], ctx);
    if (state === null) {
      expect(rows).toEqual([]);
      return;
    }
    const r = must(rows, "protein");
    expect(r.state).toBe(state);
    expect(r.amount).toBe(amount);
    expect(r.unit).toBe(state === "present" || state === "zero" ? "g" : null);
    if (state === "invalid") expect(r.note).toEqual(expect.any(String));
    allValid(rows);
  });

  it("negative original kept only on invalid; unit case variants all parse", () => {
    const rows = mapUsdaNutrients([u(1003, "G", -2), u(1093, "mg", 5), u(1090, "Mg", 7), u(1114, "UG", 1), u(1008, "kcal", 9)], ctx);
    expect(must(rows, "protein")).toMatchObject({ state: "invalid", originalValue: -2, note: "negative" });
    expect(must(rows, "sodium").amount).toBe(5);
    expect(must(rows, "magnesium").amount).toBe(7);
    expect(must(rows, "vitamin_d").amount).toBe(1);
    expect(must(rows, "energy").amount).toBe(9);
    allValid(rows);
  });

  it("first occurrence of a duplicate id wins (later duplicate ignored entirely)", () => {
    const rows = mapUsdaNutrients([u(1003, "G", 5), u(1003, "G", 50)], ctx);
    expect(rows).toHaveLength(1);
    expect(must(rows, "protein").amount).toBe(5);
  });

  it("detail-endpoint shape {nutrient:{id,name,unitName}, amount} is read too", () => {
    const rows = mapUsdaNutrients([{ nutrient: { id: 1003, name: "Protein", unitName: "g" }, amount: 4 }], ctx);
    expect(must(rows, "protein")).toMatchObject({ amount: 4, sourceNutrientId: "1003", originalName: "Protein" });
  });

  it("scans at most 400 entries; never emits more than 64 rows", () => {
    const filler = Array.from({ length: 450 }, () => u(9999, "G", 1));
    expect(byKey(mapUsdaNutrients([...filler, u(1003, "G", 5)], ctx), "protein")).toBeUndefined();
    const many = [...Array.from({ length: 60 }, (_x, i) => u(i + 1, "G", 1)), ...[...USDA_ALL].map((id) => u(id, "G", 1))];
    expect(mapUsdaNutrients(many, ctx).length).toBeLessThanOrEqual(MAX_EMITTED_ROWS);
  });

  it("hostile input never throws", () => {
    const throwing = Object.defineProperty({}, "nutrientId", { get: () => { throw new Error("boom"); }, enumerable: true });
    const proxy = new Proxy([], { get: () => { throw new Error("boom"); } });
    expect(mapUsdaNutrients([throwing], ctx)).toEqual([]);
    expect(mapUsdaNutrients(proxy, ctx)).toEqual([]);
    for (const bad of [null, undefined, 1, "x", {}, { length: 5 }]) expect(mapUsdaNutrients(bad, ctx)).toEqual([]);
    expect(mapUsdaNutrients([null, "x", [], 5, { nutrientId: "abc" }, { nutrientId: -1 }, { nutrientId: 1.5 }], ctx)).toEqual([]);
    expect(mapUsdaNutrients([u(1003, "G", 1)], { nutritionId: "" })).toEqual([]);
    expect(mapUsdaNutrients([u(1003, "G", 1)], null as never)).toEqual([]);
    const long = mapUsdaNutrients([u(1003, "X".repeat(500), 1, "N".repeat(500))], ctx);
    allValid(long); // name/unit/note are clipped to the DB bounds
  });

  it("adversarial labels: identity is the id, never the display name", () => {
    expect(mapUsdaNutrients([u(424242, "MG", 5, "Sodium (salt equivalent)")], ctx)).toEqual([]);
    expect(mapUsdaNutrients([u(424243, "MG", 5, "Sodium")], ctx)).toEqual([]);
    const r = must(mapUsdaNutrients([u(1093, "MG", 5, "Protein (kJ)")], ctx), "sodium");
    expect(r).toMatchObject({ state: "present", amount: 5, originalName: "Protein (kJ)" });
  });
});
const USDA_ALL = [1008, 2047, 2048, 1062, 1003, 1004, 1005, 2000, 1063, 1235, 1079, 1087, 1089, 1090, 1091, 1092, 1093, 1095, 1162, 1114, 1110, 1106, 1104, 1190, 1178, 1253, 1257, 1258, 1057, 1177, 1187, 1186];

describe("mapOffNutriments: units, modifiers, energy, salt", () => {
  it("grams honoured and converted to the canonical unit (sodium g -> mg); '~' => approximate", () => {
    const rows = mapOffNutriments({ sodium_100g: 0.4, sodium_unit: "g", sodium_modifier: "~", proteins_100g: 0, proteins_unit: "g" }, ctx, "_100g");
    expect(must(rows, "sodium")).toMatchObject({ state: "present", unit: "mg", originalValue: 0.4, originalUnit: "g", qualifier: "approximate", sourceNutrientId: "sodium", originalName: "sodium_100g" });
    expect(must(rows, "sodium").amount).toBeCloseTo(400, 9);
    expect(must(rows, "protein")).toMatchObject({ state: "zero", amount: 0, qualifier: null });
    allValid(rows);
  });
  it("mg/ug/missing/IU/unknown unit fields fail closed as invalid (grams are never assumed)", () => {
    const rows = mapOffNutriments({
      magnesium_100g: 0.01, magnesium_unit: "mg", "vitamin-b12_100g": 1e-6, "vitamin-b12_unit": "µg",
      calcium_100g: 0.1, "vitamin-d_100g": 1e-6, "vitamin-d_unit": "IU", iron_100g: 1, iron_unit: "% DV",
    }, ctx, "_100g");
    expect(must(rows, "magnesium")).toMatchObject({ state: "invalid", note: "off_unit_not_grams:mg", amount: null });
    expect(must(rows, "vitamin_b12")).toMatchObject({ state: "invalid", note: "off_unit_not_grams:µg" });
    expect(must(rows, "calcium")).toMatchObject({ state: "invalid", note: "unit_missing" });
    expect(must(rows, "vitamin_d")).toMatchObject({ state: "invalid", note: "unit_not_convertible:iu" });
    expect(must(rows, "iron")).toMatchObject({ state: "invalid", note: "unit_unknown:% DV" });
    allValid(rows);
  });
  it("energy: kcal key preferred; kJ keys converted by 4.184; 'energy' needs a kJ unit field; losers kept unmapped", () => {
    const both = mapOffNutriments({ "energy-kcal_100g": 100, "energy-kcal_unit": "kcal", "energy-kj_100g": 418.4, "energy-kj_unit": "kJ" }, ctx, "_100g");
    expect(must(both, "energy")).toMatchObject({ amount: 100, sourceNutrientId: "energy-kcal" });
    expect(must(both, "unmapped:open_food_facts:energy-kj")).toMatchObject({ state: "unmapped", note: "superseded_by:energy-kcal", originalValue: 418.4 });
    const kjOnly = mapOffNutriments({ energy_100g: 1000, energy_unit: "kJ" }, ctx, "_100g");
    expect(must(kjOnly, "energy").amount).toBeCloseTo(1000 / KJ_PER_KCAL, 12);
    expect(must(mapOffNutriments({ energy_100g: 1000, energy_unit: "kcal" }, ctx, "_100g"), "energy")).toMatchObject({ state: "invalid", note: "off_energy_unit_ambiguous:kcal" });
    expect(must(mapOffNutriments({ "energy-kcal_100g": 5, "energy-kcal_unit": "kJ" }, ctx, "_100g"), "energy")).toMatchObject({ state: "invalid", note: "unit_conflict:kJ" });
    // an invalid kcal value does not hide a usable kJ value
    const fallback = mapOffNutriments({ "energy-kcal_100g": -5, "energy-kj_100g": 418.4, "energy-kj_unit": "kJ" }, ctx, "_100g");
    expect(must(fallback, "energy")).toMatchObject({ state: "present", sourceNutrientId: "energy-kj" });
    expect(must(fallback, "energy").amount).toBeCloseTo(100, 12);
  });
  it("'<' modifier => trace; unsupported modifier => invalid", () => {
    const rows = mapOffNutriments({ sugars_100g: 0.5, sugars_unit: "g", sugars_modifier: "<", fat_100g: 3, fat_unit: "g", fat_modifier: ">" }, ctx, "_100g");
    expect(must(rows, "sugar")).toMatchObject({ state: "trace", amount: null });
    expect(must(rows, "fat")).toMatchObject({ state: "invalid", note: "modifier_unsupported:>" });
  });
  it("salt is never sodium; 'Sodium (salt equivalent)' style keys are not emitted", () => {
    const rows = mapOffNutriments({ salt_100g: 1.27, salt_unit: "g", "Sodium (salt equivalent)_100g": 0.5, "sodium (salt)_100g": 3 }, ctx, "_100g");
    expect(byKey(rows, "sodium")).toBeUndefined();
    expect(rows).toEqual([expect.objectContaining({ nutrientKey: "unmapped:open_food_facts:salt", state: "unmapped", originalValue: 1.27, note: "salt_is_not_sodium" })]);
    allValid(rows);
  });
  it("one suffix only: _serving reads *_serving keys and never borrows *_100g", () => {
    const n = { proteins_100g: 10, proteins_serving: 3, proteins_unit: "g", fat_100g: 2, fat_unit: "g" };
    const rows = mapOffNutriments(n, ctx, "_serving");
    expect(rows).toHaveLength(1);
    expect(must(rows, "protein").amount).toBe(3);
    expect(mapOffNutriments(n, ctx, "_bogus" as never)).toEqual([]);
  });
  it("hostile input never throws", () => {
    for (const bad of [null, [], "x", 3]) expect(mapOffNutriments(bad, ctx, "_100g")).toEqual([]);
    const throwing = Object.defineProperty({}, "proteins_100g", { get: () => { throw new Error("boom"); } });
    expect(mapOffNutriments(throwing, ctx, "_100g")).toEqual([]);
    expect(chooseOffBasisSuffix(throwing)).toBe("");
    const polluted = JSON.parse('{"__proto__": {"proteins_100g": 5, "proteins_unit": "g"}}') as unknown;
    expect(mapOffNutriments(polluted, ctx, "_100g")).toEqual([]);
  });
});

describe("rowsToDatums (seam to the engine)", () => {
  it("unmapped rows are not datums; '~' rows are at most 'estimated'; record-level basis/source/time", () => {
    const rows = mapOffNutriments({ sodium_100g: 0.4, sodium_unit: "g", sodium_modifier: "~", proteins_100g: 5, proteins_unit: "g", salt_100g: 1, salt_unit: "g" }, ctx, "_100g");
    const ds = rowsToDatums(rows, { kind: "per_100g" }, "open_food_facts", T, "verified");
    expect(ds.map((d) => d.nutrient).sort()).toEqual(["protein", "sodium"]);
    expect(ds.find((d) => d.nutrient === "sodium")).toMatchObject({ state: "present", verification: "estimated", basis: { kind: "per_100g" }, source: "open_food_facts", observedAt: T });
    expect(ds.find((d) => d.nutrient === "protein")).toMatchObject({ value: 5, verification: "verified" });
  });
  it("a corrupt present row becomes invalid, never a value", () => {
    const bad: NutrientRow = { nutritionId: "x", nutrientKey: "protein", state: "present", amount: -1, unit: "g", sourceNutrientId: null, originalName: null, originalValue: null, originalUnit: null, qualifier: null, note: null };
    expect(rowsToDatums([bad], { kind: "per_100g" }, "usda_fdc", T, "verified")[0]).toMatchObject({ state: "invalid", value: null });
  });
});

// ---------------------------------------------------------------- Part 3: real captured evidence

const usda = (q: string) => {
  const f = evidence.usda.find((x) => x.query === q);
  if (f === undefined) throw new Error(q);
  return f;
};

describe("real data: USDA evidence", () => {
  it("Branded almonds: ids/units mapped, zeros kept as zero, 1008 energy", () => {
    const rows = mapUsdaNutrients(usda("Branded almonds").foodNutrients, ctx);
    allValid(rows);
    expect(rows).toHaveLength(15);
    expect(must(rows, "energy")).toMatchObject({ state: "present", amount: 567, unit: "kcal", sourceNutrientId: "1008", originalUnit: "KCAL" });
    expect(must(rows, "protein")).toMatchObject({ amount: 20, unit: "g", sourceNutrientId: "1003" });
    expect(must(rows, "sugar")).toMatchObject({ amount: 3.33, sourceNutrientId: "2000" });
    expect(must(rows, "calcium")).toMatchObject({ amount: 200, unit: "mg" });
    for (const k of ["sodium", "vitamin_d", "added_sugar", "cholesterol", "trans_fat"]) expect(must(rows, k)).toMatchObject({ state: "zero", amount: 0 });
  });
  it("Foundation spinach: Atwater 2047 energy (no 1008), 2048 kept unmapped (not double counted); folate total 1177 not conflated", () => {
    const rows = mapUsdaNutrients(usda("Foundation spinach raw").foodNutrients, ctx);
    allValid(rows);
    expect(rows.filter((r) => r.nutrientKey === "energy")).toHaveLength(1);
    expect(must(rows, "energy")).toMatchObject({ amount: 26.6, sourceNutrientId: "2047" });
    expect(must(rows, "unmapped:usda_fdc:2048")).toMatchObject({ state: "unmapped", originalValue: 20.7, note: "superseded_by:2047", amount: null });
    expect(byKey(rows, "folate")).toBeUndefined();
    expect(must(rows, "unmapped:usda_fdc:1177")).toMatchObject({ state: "unmapped", originalName: "Folate, total", originalValue: 116, originalUnit: "UG" });
    expect(must(rows, "vitamin_a")).toMatchObject({ amount: 283, unit: "ug", sourceNutrientId: "1106" });
    expect(must(rows, "magnesium").amount).toBe(92.9);
    expect(must(rows, "zinc").amount).toBe(0.447);
  });
  it("SR Legacy bananas: 1008 kcal wins over 1062 kJ (kept separately, not double counted); IU never converted; folate DFE only", () => {
    const fns = usda("SR Legacy bananas raw").foodNutrients;
    const rows = mapUsdaNutrients(fns, ctx);
    allValid(rows);
    expect(rows.filter((r) => r.nutrientKey === "energy")).toHaveLength(1);
    expect(must(rows, "energy")).toMatchObject({ amount: 89, sourceNutrientId: "1008" });
    expect(must(rows, "unmapped:usda_fdc:1062")).toMatchObject({ originalValue: 371, originalUnit: "kJ", note: "superseded_by:1008" });
    expect(must(rows, "folate")).toMatchObject({ amount: 20, unit: "ug", sourceNutrientId: "1190" });
    for (const id of ["1177", "1187", "1186"]) expect(must(rows, `unmapped:usda_fdc:${id}`).state).toBe("unmapped");
    expect(must(rows, "vitamin_d")).toMatchObject({ state: "zero", sourceNutrientId: "1114" }); // ug wins over IU 1110
    expect(must(rows, "unmapped:usda_fdc:1110").note).toBe("superseded_by:1114");
    expect(must(rows, "vitamin_a")).toMatchObject({ amount: 3, sourceNutrientId: "1106" });
    for (const k of ["vitamin_b12", "caffeine", "cholesterol", "trans_fat"]) expect(must(rows, k).state).toBe("zero");
    expect(rowsToDatums(rows, { kind: "per_100g" }, "usda_fdc", T, "verified").filter((d) => d.nutrient === "energy")).toHaveLength(1);

    // Without 1008: 371 kJ => 88.67 kcal, original kept.
    const noKcal = mapUsdaNutrients(fns.filter((f) => f.nutrientId !== 1008), ctx);
    const e = must(noKcal, "energy");
    expect(e).toMatchObject({ sourceNutrientId: "1062", originalValue: 371, originalUnit: "kJ", unit: "kcal" });
    expect(e.amount).toBeCloseTo(371 / 4.184, 12);
    expect(e.amount).toBeCloseTo(88.67, 2);
    // Without the ug forms: IU rows are 'invalid', never converted (a 0 IU is not a verified zero).
    const iuOnly = mapUsdaNutrients(fns.filter((f) => f.nutrientId !== 1114 && f.nutrientId !== 1106), ctx);
    expect(must(iuOnly, "vitamin_d")).toMatchObject({ state: "invalid", amount: null, note: "unit_not_convertible:iu", originalValue: 0, originalUnit: "IU" });
    expect(must(iuOnly, "vitamin_a")).toMatchObject({ state: "invalid", note: "unit_not_convertible:iu", originalValue: 64 });
  });
});

/** Synthetic OFF nutriments from the evidence: real keys/units/modifiers, INVENTED values (no OFF values were captured). */
const INVENTED: Readonly<Record<string, number>> = {
  "energy-kcal": 539, "energy-kj": 2255, energy: 2255, proteins: 6.3, carbohydrates: 57.5, fat: 30.9, "saturated-fat": 10.6,
  sugars: 56.3, "added-sugars": 50, fiber: 0, sodium: 0.0428, salt: 0.107, calcium: 0.0094, magnesium: 0.0018, potassium: 0.0005,
  bicarbonate: 0.03, chloride: 0.001, fluoride: 0.0001, nitrate: 0.0002, silica: 0.001, ph: 7.2, "nova-group": 4,
};
function offNutriments(i: number): Record<string, unknown> {
  const p = evidence.off[i];
  if (p === undefined) throw new Error(String(i));
  const n: Record<string, unknown> = { ...p.units, ...p.modifiers };
  for (const k of p.keys) {
    const m = /^(.*?)(_100g|_serving)?$/.exec(k);
    const baseKey = m?.[1] ?? k;
    if (k.endsWith("_unit") || k.endsWith("_modifier") || !(baseKey in INVENTED)) continue;
    n[k] = (INVENTED[baseKey] as number) * (k.endsWith("_serving") ? 3.3 : 1);
  }
  return n;
}

describe("real data: OFF evidence (invented values)", () => {
  it("spread (3017620422003): kcal energy, sodium g->mg with '~', salt not sodium, fiber zero", () => {
    const n = offNutriments(0);
    expect(chooseOffBasisSuffix(n)).toBe("_100g");
    const rows = mapOffNutriments(n, ctx, "_100g");
    allValid(rows);
    expect(must(rows, "energy")).toMatchObject({ amount: 539, sourceNutrientId: "energy-kcal", qualifier: null });
    expect(rows.filter((r) => r.nutrientKey === "energy")).toHaveLength(1);
    const na = must(rows, "sodium");
    expect(na).toMatchObject({ unit: "mg", originalValue: 0.0428, originalUnit: "g", qualifier: "approximate" });
    expect(na.amount).toBeCloseTo(42.8, 9);
    expect(must(rows, "unmapped:open_food_facts:salt").originalValue).toBe(0.107);
    expect(must(rows, "fiber").state).toBe("zero");
    expect(byKey(rows, "unmapped:open_food_facts:nova-group")).toBeUndefined();
  });
  it("cola (5449000000996): '~' on energy-kcal and added-sugars; serving suffix reads only *_serving", () => {
    const n = offNutriments(1);
    const rows = mapOffNutriments(n, ctx, "_100g");
    expect(must(rows, "energy").qualifier).toBe("approximate");
    expect(must(rows, "added_sugar").qualifier).toBe("approximate");
    expect(must(rows, "protein").qualifier).toBeNull();
    const serving = mapOffNutriments(n, ctx, "_serving");
    expect(must(serving, "protein").amount).toBeCloseTo(6.3 * 3.3, 12);
    allValid(serving);
  });
  it("mineral water (3274080005003): no proteins key; M16 legacy selector and chooser agree on the 100 g basis", () => {
    const n = offNutriments(2);
    expect(Object.keys(n).some((k) => k.startsWith("proteins"))).toBe(false);
    expect(selectOffNutrition(n, { productState: "liquid", servingQuantity: null, servingSizeText: "1,5L" }).basis).toEqual({ kind: "per_100ml" });
    expect(chooseOffBasisSuffix(n)).toBe("_100g");
    const rows = mapOffNutriments(n, ctx, "_100g");
    allValid(rows);
    expect(must(rows, "calcium").amount).toBeCloseTo(9.4, 9);
    expect(must(rows, "magnesium").amount).toBeCloseTo(1.8, 9);
    expect(must(rows, "potassium").amount).toBeCloseTo(0.5, 9);
    expect(must(rows, "sodium").amount).toBeCloseTo(42.8, 9); // invented 0.0428 g/100 g
    expect(rows.map((r) => r.nutrientKey).sort()).toEqual(["added_sugar", "calcium", "magnesium", "potassium", "sodium", "unmapped:open_food_facts:salt"]);
  });
  it("chooser: _serving only, then '' when nothing mapped", () => {
    expect(chooseOffBasisSuffix({ proteins_serving: 3 })).toBe("_serving");
    expect(chooseOffBasisSuffix({ silica_100g: 1, proteins: 2 })).toBe("");
    expect(chooseOffBasisSuffix({ proteins_100g: null, sodium_serving: 1 })).toBe("_serving");
  });
});

describe("fix cycle 1: OFF string values and the bare suffix", () => {
  const prot = (v: unknown) => must(mapOffNutriments({ proteins_100g: v, proteins_unit: "g" }, ctx, "_100g"), "protein");
  it("comma / space strings are ambiguous => invalid, never a 1000x value", () => {
    for (const v of ["1,250", "0,5", "1 250", "1,5g"]) {
      expect(prot(v)).toMatchObject({ state: "invalid", note: "ambiguous_separator", amount: null });
    }
  });
  it("plain decimals and numbers are read literally; '1.250' is 1.25", () => {
    expect(prot("1.250")).toMatchObject({ state: "present", amount: 1.25 });
    expect(prot("0.5")).toMatchObject({ state: "present", amount: 0.5 });
    expect(prot("12")).toMatchObject({ state: "present", amount: 12 });
    expect(prot(1250)).toMatchObject({ state: "present", amount: 1250 });
  });
  it("trace strings keep trace handling", () => {
    expect(prot("trace")).toMatchObject({ state: "trace", amount: null });
    expect(prot("<0.5")).toMatchObject({ state: "trace", amount: null });
  });
  it("bare '' suffix rows with an 'unknown' basis never give a computable per_package result", () => {
    const rows = mapOffNutriments({ proteins: 20, proteins_unit: "g", "energy-kcal": 100, "energy-kcal_unit": "kcal" }, ctx, "");
    const ds = rowsToDatums(rows, { kind: "unknown" }, "open_food_facts", T, "verified");
    expect(ds.length).toBe(2);
    const item = { id: "a", data: ds, packaging: { netMassG: 100, netVolumeMl: null, netVerification: "verified", packCount: 1, packCountVerified: true, perPackageScope: "unknown" }, price: null } as const;
    for (const s of [ENGINE_BUILT_INS.calories_per_protein, { ...ENGINE_BUILT_INS.calories_per_protein, basisPolicy: "same_basis" as const }]) {
      expect(evaluate(s, item as never).status).not.toBe("computable");
    }
  });
});

describe("huge provider values never produce rows the writer rejects", () => {
  const ctxHuge = { nutritionId: "usda_fdc:1", source: "usda_fdc", observedAt: 1 } as never;
  it("USDA: 1e305 and 1e302 mg rows pass validateNutrientRow", () => {
    const rows = mapUsdaNutrients(
      [
        { nutrientId: 1003, unitName: "G", value: 1e305 },
        { nutrientId: 1093, unitName: "MG", value: 1e302 },
        { nutrientId: 1177, unitName: "UG", value: 1e305 },
      ],
      ctxHuge,
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) expect(() => validateNutrientRow(r)).not.toThrow();
    expect(rows.find((r) => r.nutrientKey === "protein")).toMatchObject({ state: "invalid", amount: null });
  });
  it("OFF: huge numeric and huge plain-decimal string rows pass validateNutrientRow", () => {
    const rows = mapOffNutriments({ proteins_100g: 1e305, proteins_unit: "g", fat_100g: "1" + "0".repeat(305), fat_unit: "g" }, ctxHuge, "_100g");
    for (const r of rows) expect(() => validateNutrientRow(r)).not.toThrow();
  });
});
