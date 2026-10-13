// M14 engine golden tests. Numbers are hand-checked in the comments. Includes parity with the M13 evaluateMetric built-ins
// and an end-to-end path from captured USDA evidence -> mapper rows -> datums -> engine.
import { describe, expect, it } from "vitest";
import evidence from "../../fixtures/m14-provider-evidence.json";
import { ENGINE_BUILT_INS, evaluate, rank } from "../../../src/domain/metric-engine";
import type { EngineItem, EngineMetricSpec, EngineOutcome } from "../../../src/domain/metric-engine";
import {
  caloriesPerProtein, evaluateMetric, fiberPerCalorie, magnesiumPerDollar, magnesiumPerSodium, normalizeDatum, potassiumPerSodium, pricePer100g,
  proteinPerDollarSpec,
} from "../../../src/domain/measures-index";
import type { MeasurementBasis, MetricSpec as M13Spec, NutrientDatum, NutrientId, PackagingInput, PriceDatum } from "../../../src/domain/measures-index";
import { mapOffNutriments, mapUsdaNutrients, rowsToDatums } from "../../../src/providers/nutrition/nutrient-map";
import { dat, pack, price, P100, T } from "./helpers";

const B = ENGINE_BUILT_INS;
const item = (data: NutrientDatum[], packaging: PackagingInput = pack(), p: PriceDatum | null = price(), id = "a"): EngineItem => ({ id, data, packaging, price: p });
const val = (o: EngineOutcome): number => {
  if (o.status !== "computable") throw new Error(`expected computable, got ${JSON.stringify(o)}`);
  return o.value;
};
const withUnit = (nutrient: NutrientId, value: number | string, unit: string, basis: MeasurementBasis = P100): NutrientDatum => {
  const d = normalizeDatum({ name: nutrient, nutrient, value, unit, basis, source: "label_extraction", observedAt: T, verification: "verified" });
  if (d === null || d.state !== "present") throw new Error(`datum ${nutrient} ${String(value)} ${unit}`);
  return d;
};

describe("golden: required metrics", () => {
  it("magnesium per USD: 100 mg x 60 servings = 6000 mg for $24.00 => 250 mg/USD", () => {
    const o = evaluate(B.magnesium_per_dollar, item([dat("magnesium", 100, { kind: "per_serving", servingG: 1.5, servingsPerPackage: 60 })]));
    expect(val(o)).toBe(250);
    expect(o).toMatchObject({ unit: { label: "mg/USD" }, currency: "USD", basis: "per_package_total" });
  });
  it("magnesium per sodium: same basis 50/10 = 5; mixed bases via totals 300 mg/100 g x 500 g = 1500 mg over 20 mg x 3 = 60 mg => 25", () => {
    const same = evaluate(B.magnesium_per_sodium, item([dat("magnesium", 50, P100), dat("sodium", 10, P100)]));
    expect(val(same)).toBe(5);
    expect(same).toMatchObject({ basis: "per_100g", unit: { label: "mg/mg" } });
    const mixed = item([dat("magnesium", 300, P100), dat("sodium", 20, { kind: "per_serving", servingG: 30, servingsPerPackage: 3 })], pack({ netMassG: 500 }));
    expect(val(evaluate(B.magnesium_per_sodium, mixed))).toBe(25);
  });
  it("calories per gram protein: 200 kcal / 20 g = 10 kcal/g; lower is better (160/20 = 8 ranks first)", () => {
    const a = item([dat("energy", 200, P100), dat("protein", 20, P100)], pack(), price(), "a");
    const b = item([dat("energy", 160, P100), dat("protein", 20, P100)], pack(), price(), "b");
    expect(val(evaluate(B.calories_per_protein, a))).toBe(10);
    expect(evaluate(B.calories_per_protein, a)).toMatchObject({ unit: { label: "kcal/g" }, currency: null });
    expect(rank(B.calories_per_protein, [a, b]).ranked.map((e) => [e.id, val(e.outcome)])).toEqual([["b", 8], ["a", 10]]);
  });
  it("potassium per calorie: 400 mg / 200 kcal = 2 mg/kcal (also from 836.8 kJ)", () => {
    expect(val(evaluate(B.potassium_per_calorie, item([dat("potassium", 400, P100), dat("energy", 200, P100)])))).toBe(2);
    expect(val(evaluate(B.potassium_per_calorie, item([dat("potassium", 400, P100), withUnit("energy", 836.8, "kJ")])))).toBeCloseTo(2, 12);
  });
  it("(fiber + protein) per calorie: (5 g + 20 g) / 400 kcal = 0.0625 g/kcal", () => {
    const o = evaluate(B.fiber_protein_per_calorie, item([dat("fiber", 5, P100), dat("protein", 20, P100), dat("energy", 400, P100)]));
    expect(val(o)).toBe(0.0625);
    expect(o).toMatchObject({ unit: { label: "g/kcal" } });
    // a missing term is never treated as 0
    expect(evaluate(B.fiber_protein_per_calorie, item([dat("protein", 20, P100), dat("energy", 400, P100)]))).toMatchObject({ status: "insufficient_data", reasons: ["no_datum"] });
  });
  it("a sum across canonical units converts to the first term's unit: 20 g protein + 500 mg magnesium = 20.5 g; / 410 kcal = 0.05", () => {
    const s: EngineMetricSpec = { ...B.fiber_protein_per_calorie, id: "pm", numerator: { op: "sum", terms: [{ op: "nutrient", id: "protein" }, { op: "nutrient", id: "magnesium" }] } };
    expect(val(evaluate(s, item([dat("protein", 20, P100), dat("magnesium", 500, P100), dat("energy", 410, P100)])))).toBeCloseTo(0.05, 15);
  });
  it("price per 100 g: $12.99 over 454 g = 2.861233... USD per 100 g (lower is better)", () => {
    const o = evaluate(B.price_per_100g, item([], pack({ netMassG: 454 }), price({ amountMinor: 1299 })));
    expect(val(o)).toBeCloseTo(12.99 / 4.54, 12);
    expect(o).toMatchObject({ unit: { label: "USD/100 g" } });
  });
});

describe("golden: unit and basis equivalence", () => {
  it("mg vs g vs ug give the same metric (100 mg magnesium / 10 mg sodium = 10)", () => {
    for (const [v, unit] of [[100, "mg"], [0.1, "g"], [100_000, "ug"], ["100", "MG"], [100_000, "µg"]] as const) {
      expect(val(evaluate(B.magnesium_per_sodium, item([withUnit("magnesium", v, unit), withUnit("sodium", 0.01, "g")])))).toBeCloseTo(10, 12);
    }
  });
  it("kJ vs kcal give the same metric: fiber 5 g / 400 kcal = 0.0125 = 5 g / 1673.6 kJ", () => {
    const a = val(evaluate(B.fiber_per_calorie, item([dat("fiber", 5, P100), dat("energy", 400, P100)])));
    const b = val(evaluate(B.fiber_per_calorie, item([dat("fiber", 5, P100), withUnit("energy", 1673.6, "kJ")])));
    expect(a).toBe(0.0125);
    expect(b).toBeCloseTo(a, 15);
  });
  it("per_100g vs per_serving vs per_package describe the same 200 mg => 50 mg/USD at $4.00", () => {
    const p = price({ amountMinor: 400 });
    const pk = pack({ netMassG: 500, perPackageScope: "whole_offer" });
    const forms: NutrientDatum[] = [
      dat("magnesium", 40, P100), // 40 x 500/100 = 200
      dat("magnesium", 10, { kind: "per_serving", servingG: 25, servingsPerPackage: 20 }), // 10 x 20 = 200
      dat("magnesium", 5, { kind: "per_serving", servingG: 12.5 }), // 5 x 500/12.5 = 200
      dat("magnesium", 200, { kind: "per_package" }), // as is (whole offer)
    ];
    for (const d of forms) expect(val(evaluate(B.magnesium_per_dollar, item([d], pk, p)))).toBeCloseTo(50, 12);
  });
});

// ---------------------------------------------------------------- parity with M13 evaluateMetric

const PAIRS: readonly [M13Spec, EngineMetricSpec][] = [
  [caloriesPerProtein, B.calories_per_protein], [proteinPerDollarSpec, B.protein_per_dollar], [magnesiumPerDollar, B.magnesium_per_dollar],
  [magnesiumPerSodium, B.magnesium_per_sodium], [fiberPerCalorie, B.fiber_per_calorie], [potassiumPerSodium, B.potassium_per_sodium],
  [pricePer100g, B.price_per_100g],
];
const SCENARIOS: readonly { name: string; data: NutrientDatum[]; packaging: PackagingInput; price: PriceDatum | null }[] = [
  {
    name: "all per_100g, net 500 g, $20.00",
    data: ["energy", "protein", "magnesium", "sodium", "fiber", "potassium"].map((n, i) => dat(n as NutrientId, 10 + i * 7, P100)),
    packaging: pack({ netMassG: 500 }), price: price({ amountMinor: 2000 }),
  },
  {
    name: "mixed bases with servings evidence, $7.49",
    data: [
      dat("energy", 120, { kind: "per_serving", servingG: 30, servingsPerPackage: 12 }), dat("protein", 21, P100),
      dat("magnesium", 33, { kind: "per_serving", servingG: 30, servingsPerPackage: 12 }), dat("sodium", 140, P100),
      dat("fiber", 3, P100), dat("potassium", 410, { kind: "per_serving", servingG: 30, servingsPerPackage: 12 }),
    ],
    packaging: pack({ netMassG: 360 }), price: price({ amountMinor: 749 }),
  },
  {
    name: "missing net mass and a zero sodium",
    data: [dat("energy", 0, P100), dat("protein", 5, P100), dat("magnesium", 3, P100), dat("sodium", 0, P100), dat("potassium", 9, P100)],
    packaging: pack(), price: price({ currency: "USD", amountMinor: 199 }),
  },
];

describe("parity: engine built-ins == M13 evaluateMetric", () => {
  for (const sc of SCENARIOS) {
    it(sc.name, () => {
      for (const [m13, eng] of PAIRS) {
        const a = evaluateMetric(m13, { data: sc.data, packaging: sc.packaging, price: sc.price });
        const b = evaluate(eng, { id: "x", data: sc.data, packaging: sc.packaging, price: sc.price });
        expect(`${eng.id}:${b.status}`).toBe(`${eng.id}:${a.status}`);
        if (a.status === "computable" && b.status === "computable") {
          expect(Math.abs(a.value - b.value)).toBeLessThanOrEqual(1e-12 * Math.max(1, Math.abs(a.value)));
          expect(b.verification).toBe(a.verification);
        }
      }
    });
  }
});

// ---------------------------------------------------------------- real evidence end to end

const usda = (q: string) => (evidence.usda.find((x) => x.query === q) as (typeof evidence.usda)[number]).foodNutrients;
const fromUsda = (fns: unknown, id: string): EngineItem => ({
  id, data: rowsToDatums(mapUsdaNutrients(fns, { nutritionId: id }), P100, "usda_fdc", T, "verified"), packaging: pack(), price: null,
});

describe("real evidence -> mapper -> engine", () => {
  it("spinach magnesium per sodium per 100 g: 92.9 / 111 = 0.8369369...", () => {
    expect(val(evaluate(B.magnesium_per_sodium, fromUsda(usda("Foundation spinach raw"), "spinach")))).toBeCloseTo(92.9 / 111, 15);
  });
  it("banana potassium per calorie: 358 / 89 (1008); without 1008: 358 / (371 / 4.184) = 4.0374", () => {
    const fns = usda("SR Legacy bananas raw");
    expect(val(evaluate(B.potassium_per_calorie, fromUsda(fns, "banana")))).toBeCloseTo(358 / 89, 15);
    const noKcal = fromUsda(fns.filter((f) => f.nutrientId !== 1008), "banana2");
    expect(val(evaluate(B.potassium_per_calorie, noKcal))).toBeCloseTo((358 * 4.184) / 371, 12);
  });
  it("almonds sodium 0 => potassium per sodium is zero_denominator; calories per protein 567/20 = 28.35", () => {
    const a = fromUsda(usda("Branded almonds"), "almonds");
    expect(evaluate(B.potassium_per_sodium, a)).toMatchObject({ status: "zero_denominator" });
    expect(val(evaluate(B.calories_per_protein, a))).toBeCloseTo(28.35, 12);
  });
  it("OFF '~' sodium is 'estimated': a verified-only metric refuses, an 'any' metric computes and says so", () => {
    const rows = mapOffNutriments({ magnesium_100g: 0.0018, magnesium_unit: "g", sodium_100g: 0.0428, sodium_unit: "g", sodium_modifier: "~" }, { nutritionId: "w" }, "_100g");
    const w: EngineItem = { id: "w", data: rowsToDatums(rows, { kind: "per_100ml" }, "open_food_facts", T, "verified"), packaging: pack(), price: null };
    const o = evaluate(B.magnesium_per_sodium, w);
    expect(val(o)).toBeCloseTo(1.8 / 42.8, 12);
    expect(o).toMatchObject({ verification: "estimated", basis: "per_100ml", operands: [{ verification: "verified" }, { verification: "estimated" }] });
    expect(evaluate({ ...B.magnesium_per_sodium, requires: { verification: "verified" } }, w)).toMatchObject({ status: "unverifiable" });
  });
});
