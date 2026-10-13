// M16: OFF liquid basis with the real mineral-water / cola key shapes (evidence has NO values: they are invented here), the
// fail-closed mg unit field, USDA labelNutrients (per serving, implied units) and the nutrition_pending metric reason.
import { describe, expect, it } from "vitest";
import evidence from "../../fixtures/m16-provider-evidence.json";
import { selectOffNutrition } from "../../../src/domain/nutrition";
import { mapOffNutriments, mapUsdaLabelNutrients } from "../../../src/providers/nutrition/nutrient-map";
import { offProductState, parseOffProduct } from "../../../src/providers/nutrition/off";

const [water, cola] = evidence.off as Array<{
  code: string; quantity: string; product_quantity_unit: string; serving_size: string; serving_quantity: number; units: Record<string, string>; keys: string[];
}>;
const base = (o: (typeof evidence.off)[number]): Record<string, unknown> => ({ ...o.units });

describe("OFF mineral water (real key shape 3274080005003, invented values): basis from ANY legacy *_100g key", () => {
  // Real keys: calcium/magnesium/potassium/sodium (+units 'g'), NO proteins key. Only sodium is a legacy-mapped key.
  const nutriments = { ...base(water as never), sodium_100g: 0.0065, calcium_100g: 0.08, magnesium_100g: 0.026, potassium_100g: 0.001 };
  const prod = { code: water!.code, product_name: "Mineral water", quantity: water!.quantity, product_quantity_unit: water!.product_quantity_unit, serving_size: water!.serving_size, serving_quantity: water!.serving_quantity, nutriments };

  it("has no proteins key in the real shape", () => {
    expect(water!.keys.some((k) => k.startsWith("proteins"))).toBe(false);
    expect(water!.keys).toContain("sodium_100g");
  });
  it("liquid state (ml) => per_100ml although nutrition_data_per says '100g'", () => {
    expect(offProductState(water!.product_quantity_unit, water!.quantity)).toBe("liquid");
    const s = selectOffNutrition(nutriments, { productState: "liquid", servingQuantity: 1500, servingSizeText: "1,5L" });
    expect(s).toMatchObject({ basis: { kind: "per_100ml" }, basisIssue: null });
    expect(s.amounts.sodiumMg).toBeCloseTo(6.5, 9);
    expect(s.amounts.proteinG).toBeNull();
  });
  it("nutrients attach on the per_100ml basis with '_100g' rows, grams converted to mg", () => {
    const f = parseOffProduct(prod)?.facts;
    expect(f?.basis).toEqual({ kind: "per_100ml" });
    const by = (k: string) => f?.nutrients?.find((o) => o.nutrientKey === k);
    expect(by("magnesium")).toMatchObject({ state: "present", unit: "mg", originalName: "magnesium_100g" });
    expect(by("magnesium")?.amount).toBeCloseTo(26, 9);
    expect(by("calcium")?.amount).toBeCloseTo(80, 9);
    expect(by("sodium")?.amount).toBeCloseTo(6.5, 9);
    expect(f?.nutrients?.some((o) => o.originalName?.endsWith("_serving"))).toBe(false);
    expect(by("protein")).toBeUndefined(); // not reported: no row, not zero
  });
  it("unknown solid/liquid state => basis null, issue unknown, NO nutrients (never a guessed basis)", () => {
    const s = selectOffNutrition(nutriments, { productState: "unknown", servingQuantity: null, servingSizeText: null });
    expect(s).toMatchObject({ basis: null, basisIssue: "unknown" });
    const f = parseOffProduct({ ...prod, quantity: "1 bottle", product_quantity_unit: undefined })?.facts;
    expect(f?.basis).toBeNull();
    expect(f?.basisIssue).toBe("unknown");
    expect(f !== undefined && "nutrients" in f).toBe(false);
  });
  it("only non-legacy minerals (no legacy key) and no serving basis => unknown, still no guess", () => {
    const s = selectOffNutrition({ magnesium_100g: 0.026, calcium_100g: 0.08 }, { productState: "liquid", servingQuantity: null, servingSizeText: null });
    expect(s).toMatchObject({ basis: null, basisIssue: "unknown" });
  });
});

describe("OFF cola (real shape 5449000000996)", () => {
  it("liquid: per_100ml; '~' modifiers keep approximate; energy kcal key preferred", () => {
    const n = { ...base(cola as never), "energy-kcal_100g": 42, energy_100g: 180, proteins_100g: 0, sodium_100g: 0.01, "energy-kcal_modifier": "~" };
    const f = parseOffProduct({ code: cola!.code, quantity: cola!.quantity, product_quantity_unit: "ml", serving_size: cola!.serving_size, serving_quantity: 330, nutriments: n })?.facts;
    expect(f?.basis).toEqual({ kind: "per_100ml" });
    expect(f?.nutrients?.find((o) => o.nutrientKey === "energy")).toMatchObject({ amount: 42, unit: "kcal", qualifier: "approximate" });
    expect(f?.nutrients?.find((o) => o.nutrientKey === "protein")).toMatchObject({ state: "zero", amount: 0 });
  });
});

describe("OFF mg/ug unit field stays fail-closed (evidence gap: no real mg-unit product observed)", () => {
  it.each(["mg", "ug", "µg"])("magnesium_unit '%s' on the real key shape => invalid, never a number", (unit) => {
    const n = { ...base(water as never), magnesium_100g: 26, magnesium_unit: unit, sodium_100g: 0.0065 };
    const f = mapOffNutriments(n, { nutritionId: "off:x" }, "_100g");
    const r = f.find((x) => x.nutrientKey === "magnesium");
    expect(r).toMatchObject({ state: "invalid", amount: null });
    expect(r?.note).toMatch(/^off_unit_not_grams:/);
    expect(f.find((x) => x.nutrientKey === "sodium")?.state).toBe("present"); // others unaffected
  });
});

describe("mapUsdaLabelNutrients (U1 almonds 2642417, per SERVING 30 g, no unit field)", () => {
  const label = (evidence.usda[0] as { labelNutrients: Record<string, { value: number }> }).labelNutrients;
  const ctx = { nutritionId: "usda_fdc:2642417", basis: "per_serving", servingSize: 30 } as const;
  const rows = mapUsdaLabelNutrients(label, ctx);
  const by = (k: string) => rows.find((r) => r.nutrientKey === k);

  it("implied units, label provenance and implied_unit note", () => {
    expect(by("protein")).toMatchObject({ state: "present", amount: 6, unit: "g", sourceNutrientId: "label:protein", originalUnit: "g", note: "implied_unit" });
    expect(by("potassium")).toMatchObject({ state: "present", amount: 140, unit: "mg", originalUnit: "mg", sourceNutrientId: "label:potassium" });
    expect(by("energy")).toMatchObject({ amount: 170, unit: "kcal", sourceNutrientId: "label:calories" });
    expect(by("calcium")?.amount).toBe(60);
    expect(by("iron")?.amount).toBeCloseTo(1.08, 9);
    expect(by("fiber")?.amount).toBeCloseTo(3.99, 9);
    expect(by("saturated_fat")?.amount).toBeCloseTo(0.999, 9);
  });
  it("cross-check: per-serving label equals per-100 g record x serving/100 (potassium 467 x 0.3 = 140, protein 20 x 0.3 = 6)", () => {
    expect(467 * 0.3).toBeCloseTo(140.1, 6);
    expect(by("potassium")?.amount).toBeCloseTo(467 * 0.3, 0);
    expect(by("protein")?.amount).toBeCloseTo(20 * 0.3, 9);
  });
  it("verified zero is a 'zero' row, distinct from a missing key (no row)", () => {
    expect(by("sodium")).toMatchObject({ state: "zero", amount: 0, unit: "mg" });
    expect(by("trans_fat")).toMatchObject({ state: "zero", amount: 0 });
    expect(by("vitamin_d")).toMatchObject({ state: "invalid", amount: null, note: "label_unit_ambiguous" }); // M17: IU vs mcg not evidenced, fails closed
    expect(by("magnesium")).toBeUndefined();
  });
  it("unknown label keys are unmapped rows, a unit is never guessed", () => {
    const r = mapUsdaLabelNutrients({ protein: 6, vitaminK: 12, magnesium: 40 }, ctx);
    expect(r.find((x) => x.nutrientKey === "protein")?.amount).toBe(6);
    expect(r.find((x) => x.nutrientKey === "magnesium")).toBeUndefined();
    const u = r.filter((x) => x.state === "unmapped");
    expect(u.map((x) => x.nutrientKey).sort()).toEqual(["unmapped:usda_fdc:label:magnesium", "unmapped:usda_fdc:label:vitaminK"]);
    expect(u.every((x) => x.amount === null && x.unit === null && x.originalUnit === null)).toBe(true);
  });
  it("wrapper edge cases: null inner => no row; non-scalar/no own value => never present/zero", () => {
    const r = mapUsdaLabelNutrients({ protein: { value: null }, fat: { value: {} }, sodium: { amount: 5 }, fiber: { value: "3" } }, ctx);
    expect(r.find((x) => x.nutrientKey === "protein")).toBeUndefined();
    for (const k of ["fat", "sodium"]) {
      const x = r.find((y) => y.nutrientKey === k);
      expect(x === undefined || (x.state !== "present" && x.state !== "zero")).toBe(true);
    }
    expect(r.find((x) => x.nutrientKey === "fiber")).toMatchObject({ state: "present", amount: 3 });
  });
  it("refuses without a per_serving basis and a positive serving size; bad values are invalid", () => {
    expect(mapUsdaLabelNutrients(label, { nutritionId: "x", basis: "per_100g", servingSize: 30 } as never)).toEqual([]);
    expect(mapUsdaLabelNutrients(label, { nutritionId: "x", basis: "per_serving" } as never)).toEqual([]);
    expect(mapUsdaLabelNutrients(label, { nutritionId: "x", basis: "per_serving", servingSize: 0 })).toEqual([]);
    expect(mapUsdaLabelNutrients(null, ctx)).toEqual([]);
    const bad = mapUsdaLabelNutrients({ protein: -1, fat: "abc", sodium: null }, ctx);
    expect(bad.find((r) => r.nutrientKey === "protein")?.state).toBe("invalid");
    expect(bad.find((r) => r.nutrientKey === "fat")?.state).toBe("invalid");
    expect(bad.find((r) => r.nutrientKey === "sodium")).toBeUndefined();
  });
});
