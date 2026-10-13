// M15: providers attach NutrientObservation[] on the SAME basis as the legacy amounts; legacy fields unchanged.
import { describe, expect, it } from "vitest";
import type { NutrientObservation, NutritionFacts } from "@valuescope/contracts";
import evidence from "../../../fixtures/m14-provider-evidence.json";
import { selectOffNutrition } from "../../../../src/domain/nutrition";
import { mapOffNutriments } from "../../../../src/providers/nutrition/nutrient-map";
import { offNutrientSuffix, offProductState, parseOffProduct } from "../../../../src/providers/nutrition/off";
import { parseUsdaFood, parseUsdaFoods } from "../../../../src/providers/nutrition/usda";
import { fixture } from "./helpers";

type Facts = Omit<NutritionFacts, "fetchedAt" | "expiresAt">;
const obs = (f: Facts | undefined, key: string): NutrientObservation | undefined => f?.nutrients?.find((o) => o.nutrientKey === key);
const legacyOf = (f: Facts): Omit<Facts, "nutrients"> => {
  const { nutrients: _n, ...rest } = f;
  return rest;
};

describe("USDA attach (fixture m14-provider-evidence.json)", () => {
  const almonds = evidence.usda[0] as Record<string, unknown>;

  it("legacy facts are unchanged (golden from the fixture values)", () => {
    const f = parseUsdaFood(almonds)?.facts as Facts;
    expect(legacyOf(f)).toEqual({
      nutritionId: "usda_fdc:2642417", source: "usda_fdc", sourceRef: "2642417", basis: { kind: "per_100g" }, basisIssue: null,
      amounts: { proteinG: 20, caloriesKcal: 567, fatG: 50, carbsG: 20, fiberG: 13.3, sugarG: 3.33, sodiumMg: 0 },
      servingsPerPackage: null, name: null, brand: null, gtin: null,
    });
  });

  it("nutrients are the mapped rows on the per_100g basis, without nutritionId", () => {
    const f = parseUsdaFood(almonds)?.facts;
    expect(f?.nutrients?.length).toBeGreaterThan(10);
    for (const o of f?.nutrients ?? []) expect(Object.keys(o)).not.toContain("nutritionId");
    expect(obs(f, "protein")).toMatchObject({ state: "present", amount: 20, unit: "g", sourceNutrientId: "1003" });
    expect(obs(f, "energy")).toMatchObject({ state: "present", amount: 567, unit: "kcal" });
    expect(obs(f, "potassium")).toMatchObject({ state: "present", amount: 467, unit: "mg" });
    expect(obs(f, "calcium")).toMatchObject({ state: "present", amount: 200, unit: "mg" });
    expect(obs(f, "sodium")).toMatchObject({ state: "zero", amount: 0, unit: "mg" }); // verified zero, not missing
    expect(obs(f, "magnesium")).toBeUndefined(); // not reported => no observation
  });

  it.each([
    ["absent", undefined], ["IU", "IU"], ["piece", "piece"], ["empty", ""],
  ])("basis unknown (servingSizeUnit %s) => no nutrients key, legacy amounts kept", (_n, unit) => {
    const f = parseUsdaFood({ ...almonds, servingSizeUnit: unit })?.facts as Facts;
    expect(f.basisIssue).toBe("unknown");
    expect(f.basis).toBeNull();
    expect("nutrients" in f).toBe(false);
    expect(f.amounts.proteinG).toBe(20);
  });

  it("per_100ml (servingSizeUnit MLT) also attaches", () => {
    const f = parseUsdaFood({ ...almonds, servingSizeUnit: "MLT" })?.facts;
    expect(f?.basis).toEqual({ kind: "per_100ml" });
    expect(obs(f, "protein")?.amount).toBe(20);
  });

  it("non-Branded evidence records stay rejected (unchanged)", () => {
    expect(parseUsdaFood(evidence.usda[1])).toBeNull();
    expect(parseUsdaFood(evidence.usda[2])).toBeNull();
  });

  it("existing branded-search fixture: every non-null legacy amount equals its observation", () => {
    const foods = parseUsdaFoods(fixture("usda/branded-search.json")) ?? [];
    expect(foods.length).toBeGreaterThan(0);
    const pairs = [["proteinG", "protein"], ["caloriesKcal", "energy"], ["fatG", "fat"], ["carbsG", "carbohydrate"], ["fiberG", "fiber"], ["sugarG", "sugar"], ["sodiumMg", "sodium"]] as const;
    let checked = 0;
    for (const food of foods) {
      if (food.facts.basis === null) {
        expect(food.facts.nutrients).toBeUndefined();
        continue;
      }
      for (const [field, key] of pairs) {
        const v = food.facts.amounts[field];
        if (v === null) continue;
        expect(obs(food.facts, key)?.amount, `${food.fdcId} ${key}`).toBeCloseTo(v, 9);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(0);
  });

  it("hostile foodNutrients never throws and never attaches junk", () => {
    const f = parseUsdaFood({ ...almonds, foodNutrients: [...(almonds["foodNutrients"] as unknown[]), null, 7, { nutrientId: "__proto__", value: 1 }] })?.facts;
    expect(obs(f, "protein")?.amount).toBe(20);
  });
});

// OFF: keys/units/modifiers from the real evidence (no values there, ODbL), synthetic values.
const offEv = evidence.off[0] as { keys: string[]; units: Record<string, string>; modifiers: Record<string, string> };
function offNutriments(values100: Record<string, number>, serving: Record<string, number> = {}, bare: Record<string, number> = {}): Record<string, unknown> {
  const n: Record<string, unknown> = { ...offEv.units, ...offEv.modifiers };
  for (const [k, v] of Object.entries(values100)) n[`${k}_100g`] = v;
  for (const [k, v] of Object.entries(serving)) n[`${k}_serving`] = v;
  for (const [k, v] of Object.entries(bare)) n[k] = v;
  return n;
}
const product = (nutriments: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  code: "3017620422003", product_name: "Spread", brands: "B", quantity: "400 g", product_quantity_unit: "g", nutriments, ...extra,
});
function legacyExpected(p: Record<string, unknown>): Pick<Facts, "basis" | "basisIssue"> {
  const sel = selectOffNutrition(p["nutriments"], {
    productState: offProductState(p["product_quantity_unit"], p["quantity"]),
    servingQuantity: p["serving_quantity"], servingSizeText: typeof p["serving_size"] === "string" ? p["serving_size"] : null,
  });
  return { basis: sel.basis, basisIssue: sel.basisIssue };
}

describe("OFF attach (legacy-selected basis only)", () => {
  const base = { proteins: 6.3, fat: 30.9, carbohydrates: 57.5, sugars: 56.3, fiber: 0, "energy-kcal": 539, sodium: 0.041, "saturated-fat": 10.6, salt: 0.107 };

  it("per_100g solid: '_100g' rows only; serving values are never read; legacy unchanged", () => {
    const p = product(offNutriments(base, { proteins: 99, sodium: 9 }));
    const f = parseOffProduct(p)?.facts as Facts;
    expect({ basis: f.basis, basisIssue: f.basisIssue }).toEqual(legacyExpected(p));
    expect(f.basis).toEqual({ kind: "per_100g" });
    expect(f.amounts).toEqual({ proteinG: 6.3, caloriesKcal: 539, fatG: 30.9, carbsG: 57.5, fiberG: 0, sugarG: 56.3, sodiumMg: 41 });
    expect(obs(f, "protein")).toMatchObject({ state: "present", amount: 6.3, unit: "g", originalName: "proteins_100g" });
    expect(obs(f, "fiber")).toMatchObject({ state: "zero", amount: 0 });
    expect(obs(f, "sodium")?.amount).toBeCloseTo(41, 9);
    expect(obs(f, "sodium")?.qualifier).toBe("approximate"); // real evidence: sodium_modifier '~'
    expect(obs(f, "unmapped:open_food_facts:salt")?.state).toBe("unmapped"); // salt is never sodium
    expect(f.nutrients?.every((o) => o.originalName === null || !o.originalName.endsWith("_serving"))).toBe(true);
  });

  it("per_100ml liquid: still the '_100g' keys", () => {
    const p = product(offNutriments(base), { quantity: "1 l", product_quantity_unit: "ml" });
    const f = parseOffProduct(p)?.facts;
    expect(f?.basis).toEqual({ kind: "per_100ml" });
    expect(obs(f, "protein")?.originalName).toBe("proteins_100g");
  });

  it("per_serving: '_serving' rows only; _100g values not borrowed", () => {
    const n = offNutriments({ carbohydrates: 40 }, { proteins: 6, fat: 2, magnesium: 0.05 });
    n["magnesium_unit"] = "g"; // OFF stores grams; a 'mg' unit field fails closed (M14)
    const p = product(n, { serving_quantity: "30", serving_size: "30 g" });
    const f = parseOffProduct(p)?.facts;
    expect(f?.basis?.kind).toBe("per_serving");
    expect(obs(f, "protein")).toMatchObject({ amount: 6, originalName: "proteins_serving" });
    expect(obs(f, "magnesium")?.amount).toBeCloseTo(50, 9);
    expect(obs(f, "carbohydrate")).toBeUndefined();
  });

  it("proteins_100g with unknown solid/liquid state: basis unknown => no nutrients", () => {
    const p = product(offNutriments(base), { quantity: "1 jar", product_quantity_unit: undefined });
    const f = parseOffProduct(p)?.facts as Facts;
    expect(f.basisIssue).toBe("unknown");
    expect("nutrients" in f).toBe(false);
  });

  it("mineral water (no proteins_100g; sodium_100g): M16 gate => per_100ml with nutrients on the same basis", () => {
    const n = offNutriments({ calcium: 0.08, magnesium: 0.026, sodium: 0.0065 }, {}, { sodium: 0.0065 });
    n["calcium_unit"] = "g";
    n["magnesium_unit"] = "g";
    const p = product(n, { quantity: "1.5 l", product_quantity_unit: "ml" });
    const f = parseOffProduct(p)?.facts as Facts;
    expect(legacyExpected(p)).toEqual({ basis: { kind: "per_100ml" }, basisIssue: null });
    expect(f.basis).toEqual({ kind: "per_100ml" });
    expect(f.amounts.sodiumMg).toBeCloseTo(6.5, 9);
    expect(obs(f, "magnesium")).toMatchObject({ originalName: "magnesium_100g" });
    expect(obs(f, "magnesium")?.amount).toBeCloseTo(26, 9);
    expect(f.nutrients?.every((o) => o.originalName === null || !o.originalName.endsWith("_serving"))).toBe(true);
  });

  it("mineral water with unknown solid/liquid state stays unmapped (no nutrients)", () => {
    const n = offNutriments({ calcium: 0.08, magnesium: 0.026, sodium: 0.0065 }, {}, { sodium: 0.0065 });
    const f = parseOffProduct(product(n, { quantity: "1 bottle", product_quantity_unit: undefined }))?.facts as Facts;
    expect(f.basis).toBeNull();
    expect(f.basisIssue).toBe("unknown");
    expect("nutrients" in f).toBe(false);
  });

  it("offNutrientSuffix table", () => {
    expect(offNutrientSuffix(null)).toBeNull();
    expect(offNutrientSuffix({ kind: "per_100g" })).toBe("_100g");
    expect(offNutrientSuffix({ kind: "per_100ml" })).toBe("_100g");
    expect(offNutrientSuffix({ kind: "per_serving", serving: { quantity: null, householdText: null, piecesPerServing: null } })).toBe("_serving");
    expect(offNutrientSuffix({ kind: "per_package" })).toBeNull();
  });

  it("existing fixtures: legacy fields unchanged, nutrients consistent with basis", () => {
    const body = JSON.parse(fixture("off/product-mixed.json")) as { product: Record<string, unknown> };
    const f = parseOffProduct(body.product)?.facts as Facts;
    // legacy priority preserved: proteins_serving beats a non-protein *_100g key
    expect(f.basis?.kind).toBe("per_serving");
    expect(f.amounts.proteinG).toBe(6);
    // no *_unit fields in this fixture: the M14 mapper fails closed (unit_missing), grams are never assumed
    expect(obs(f, "protein")).toMatchObject({ state: "invalid", amount: null, note: "unit_missing" });
    expect(obs(f, "carbohydrate")).toBeUndefined();
  });
});
