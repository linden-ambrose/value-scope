// M29 additive nutrient registry: printed label names and exact USDA names resolve; distinct measures never cross-alias;
// IU never converts to mass; the public registry gains the new ids (additive).
import { describe, expect, it } from "vitest";
import { normalizeDatum, NUTRIENT_IDS, NUTRIENT_REGISTRY, resolveNutrient } from "../../../src/domain/measures";
import type { NutrientId } from "../../../src/domain/measures";
import { buildMetricRegistry } from "../../../src/domain/metric-ranking";

const NEW: readonly [NutrientId, "g" | "mg" | "ug"][] = [
  ["vitamin_e", "mg"], ["vitamin_k", "ug"], ["thiamin", "mg"], ["riboflavin", "mg"], ["niacin", "mg"], ["vitamin_b6", "mg"],
  ["pantothenic_acid", "mg"], ["biotin", "ug"], ["iodine", "ug"], ["selenium", "ug"], ["chromium", "ug"], ["molybdenum", "ug"],
  ["copper", "mg"], ["manganese", "mg"], ["choline", "mg"], ["chloride", "mg"], ["polyunsaturated_fat", "g"], ["monounsaturated_fat", "g"],
  ["soluble_fiber", "g"], ["insoluble_fiber", "g"], ["sugar_alcohol", "g"], ["epa", "mg"], ["dha", "mg"],
];

describe("M29 registry ids", () => {
  it("adds the 23 ids with their canonical units, after the original 23 (additive order)", () => {
    expect(NUTRIENT_IDS.slice(0, 23)).toEqual([
      "energy", "protein", "fat", "saturated_fat", "trans_fat", "carbohydrate", "sugar", "added_sugar", "fiber", "sodium",
      "potassium", "magnesium", "calcium", "iron", "zinc", "phosphorus", "cholesterol", "vitamin_a", "vitamin_c", "vitamin_d",
      "vitamin_b12", "folate", "caffeine",
    ]);
    expect(NUTRIENT_IDS.slice(23)).toEqual(NEW.map(([id]) => id));
    for (const [id, unit] of NEW) expect(NUTRIENT_REGISTRY[id].canonicalUnit, id).toBe(unit);
  });

  it("the public registry response gains the new entries (keys, labels, units)", () => {
    const r = buildMetricRegistry();
    expect(r.nutrients).toHaveLength(46);
    expect(r.nutrients.find((n) => n.key === "selenium")).toEqual({ key: "selenium", label: "Selenium", unit: "ug" });
    expect(r.nutrients.find((n) => n.key === "vitamin_b6")).toEqual({ key: "vitamin_b6", label: "Vitamin B6", unit: "mg" });
  });
});

describe("M29 aliases", () => {
  const table: [string, NutrientId | null][] = [
    ["Thiamin", "thiamin"], ["Thiamine", "thiamin"], ["Vitamin B1", "thiamin"], ["Vitamin B-1", "thiamin"],
    ["Riboflavin", "riboflavin"], ["Vitamin B2", "riboflavin"], ["Niacin", "niacin"], ["Vitamin B3", "niacin"],
    ["Vitamin B6", "vitamin_b6"], ["Vitamin B-6", "vitamin_b6"], ["Vitamin B 6", "vitamin_b6"], ["Vitamin B12", "vitamin_b12"], ["Vitamin B-12", "vitamin_b12"],
    ["Pantothenic Acid", "pantothenic_acid"], ["Vitamin B5", "pantothenic_acid"], ["Biotin", "biotin"],
    ["Vitamin E", "vitamin_e"], ["Vitamin E (alpha-tocopherol)", "vitamin_e"], ["Vitamin K", "vitamin_k"], ["Vitamin K (phylloquinone)", "vitamin_k"],
    ["Iodine", "iodine"], ["Iodine, I", "iodine"], ["Selenium", "selenium"], ["Selenium, Se", "selenium"], ["Selenium (Se)", "selenium"],
    ["Chromium", "chromium"], ["Molybdenum", "molybdenum"], ["Copper", "copper"], ["Copper, Cu", "copper"], ["Copper (Cu)", "copper"],
    ["Manganese", "manganese"], ["Manganese, Mn", "manganese"], ["Manganese (Mn)", "manganese"], ["Choline", "choline"], ["Choline, total", "choline"],
    ["Chloride", "chloride"], ["Polyunsaturated Fat", "polyunsaturated_fat"], ["Fatty acids, total polyunsaturated", "polyunsaturated_fat"],
    ["Monounsaturated Fat", "monounsaturated_fat"], ["Fatty acids, total monounsaturated", "monounsaturated_fat"],
    ["Soluble Fiber", "soluble_fiber"], ["Fiber, soluble", "soluble_fiber"], ["Insoluble Fiber", "insoluble_fiber"], ["Fiber, insoluble", "insoluble_fiber"],
    ["Sugar Alcohol", "sugar_alcohol"], ["Sugar Alcohols", "sugar_alcohol"], ["EPA", "epa"], ["Eicosapentaenoic acid", "epa"],
    ["PUFA 20:5 n-3 (EPA)", "epa"], ["DHA", "dha"], ["Docosahexaenoic acid", "dha"], ["PUFA 22:6 n-3 (DHA)", "dha"],
    ["Selenium (mcg)", "selenium"],
    // distinct identities: never cross-aliased, never guessed
    ["Fiber", "fiber"], ["Dietary Fiber", "fiber"], ["Total Sugars", "sugar"], ["Added Sugars", "added_sugar"], ["Omega-3", null],
    ["Omega-3 (EPA)", null], ["EPA + DHA", null], ["EPA and DHA", null], ["Vitamin B", null], ["Vitamin A", null], ["Folate", null],
    ["Folic acid", null], ["Copper (Mn)", null], ["Manganese (Cu)", null], ["Selenium (Na)", null], ["Chlorine", null], ["Vitamin K2", null],
    ["Fat (polyunsaturated)", null], ["Sugar (alcohol)", "sugar_alcohol"],
  ];
  it.each(table)("%s -> %s", (name, id) => expect(resolveNutrient(name)).toBe(id));

  it("IU never converts to mass; element symbols are not units; mcg converts", () => {
    const base = { basis: { kind: "per_serving" as const }, source: "label_extraction" as const, observedAt: 0 as never, verification: "unverified" as const };
    expect(normalizeDatum({ ...base, name: "Vitamin E", value: 30, unit: "IU" })).toMatchObject({ nutrient: "vitamin_e", state: "invalid", value: null });
    expect(normalizeDatum({ ...base, name: "Vitamin K", value: 80, unit: "mcg" })).toMatchObject({ nutrient: "vitamin_k", state: "present", value: 80 });
    expect(normalizeDatum({ ...base, name: "Manganese (Mn)", value: 2, unit: "mg" })).toMatchObject({ nutrient: "manganese", state: "present", value: 2 });
    expect(normalizeDatum({ ...base, name: "Copper, Cu", value: 900, unit: "mcg" })).toMatchObject({ nutrient: "copper", state: "present", value: 0.9 });
    expect(normalizeDatum({ ...base, name: "Selenium (mcg)", value: 20, unit: "mg" })).toMatchObject({ state: "invalid", note: "unit_conflict" });
    expect(normalizeDatum({ ...base, name: "EPA", value: 0.18, unit: "g" })).toMatchObject({ nutrient: "epa", state: "present", value: 180 });
  });
});
