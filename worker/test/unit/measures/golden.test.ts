// Golden fixtures: synthetic, numbers hand-checked in the comments.
import { describe, expect, it } from "vitest";
import {
  caloriesPerProtein, evaluateMetric, fiberPerCalorie, magnesiumPerDollar, magnesiumPerSodium, potassiumPerSodium, pricePer100g,
  proteinPerDollarSpec, normalizeDatum,
} from "../../../src/domain/measures-index";
import type { MetricOutcome, NutrientDatum, PriceDatum } from "../../../src/domain/measures-index";
import { dat, pack, price, T, P100 } from "./helpers";

const value = (o: MetricOutcome): number => {
  if (o.status !== "computable") throw new Error(`expected computable, got ${o.status}: ${JSON.stringify(o)}`);
  return o.value;
};
const run = (spec: Parameters<typeof evaluateMetric>[0], data: NutrientDatum[], packaging = pack(), p: PriceDatum | null = price()) =>
  evaluateMetric(spec, { data, packaging, price: p });

describe("golden: nutrient ratios", () => {
  it("calories per protein: same per-serving basis 200 kcal / 20 g = 10 kcal/g (lower is better)", () => {
    const b = { kind: "per_serving", servingG: 60 } as const;
    const o = run(caloriesPerProtein, [dat("energy", 200, b), dat("protein", 20, b)]);
    expect(value(o)).toBe(10);
    expect(o).toMatchObject({ unit: { numerator: "kcal", denominator: "g" }, currency: null, verification: "verified" });
  });
  it("magnesium per dollar: 100 mg x 60 servings = 6000 mg; $24.00 => 250 mg/$", () => {
    const o = run(magnesiumPerDollar, [dat("magnesium", 100, { kind: "per_serving", servingG: 1.5, servingsPerPackage: 60 })]);
    expect(value(o)).toBe(250);
    expect(o).toMatchObject({ currency: "USD", unit: { numerator: "mg", denominator: "currency_major" } });
  });
  it("magnesium per sodium: same per_100g basis 50 mg / 10 mg = 5 (no package data needed)", () => {
    expect(value(run(magnesiumPerSodium, [dat("magnesium", 50, P100), dat("sodium", 10, P100)]))).toBe(5);
  });
  it("L2: per_serving vs per_100g with no net quantity => insufficient_data (package net quantity missing), not incompatible", () => {
    const data = [dat("magnesium", 150, { kind: "per_serving", servingG: 30 }), dat("sodium", 20, P100)];
    expect(run(magnesiumPerSodium, data)).toMatchObject({ status: "insufficient_data", missing: [{ kind: "mass" }, { kind: "mass" }] });
  });
  it("L2: genuine mass/volume mismatch stays incompatible_basis", () => {
    const data = [dat("magnesium", 150, { kind: "per_100ml" }), dat("sodium", 20, P100)];
    expect(run(magnesiumPerSodium, data, pack({ netMassG: 300 }))).toMatchObject({ status: "incompatible_basis" });
  });
  it("magnesium per sodium: mixed bases ARE comparable via package totals: 150*300/30=1500 mg; 20*300/100=60 mg => 25", () => {
    const data = [dat("magnesium", 150, { kind: "per_serving", servingG: 30 }), dat("sodium", 20, P100)];
    expect(value(run(magnesiumPerSodium, data, pack({ netMassG: 300 })))).toBe(25);
  });
  it("different serving sizes are different bases (30 g vs 60 g) => totals needed", () => {
    const data = [dat("magnesium", 150, { kind: "per_serving", servingG: 30 }), dat("sodium", 20, { kind: "per_serving", servingG: 60 })];
    expect(run(magnesiumPerSodium, data)).toMatchObject({ status: "insufficient_data" });
    expect(value(run(magnesiumPerSodium, data, pack({ netMassG: 300 })))).toBe(1500 / 100); // 20*(300/60)=100 mg
  });
  it("fiber per calorie: 5 g / 400 kcal = 0.0125; kJ energy 1673.6 kJ = 400 kcal", () => {
    expect(value(run(fiberPerCalorie, [dat("fiber", 5, P100), dat("energy", 400, P100)]))).toBeCloseTo(0.0125, 12);
    const kj = normalizeDatum({ name: "Energy", value: 1673.6, unit: "kJ", basis: P100, source: "open_food_facts", observedAt: T, verification: "verified" }) as NutrientDatum;
    expect(value(run(fiberPerCalorie, [dat("fiber", 5, P100), kj]))).toBeCloseTo(0.0125, 12);
  });
  it("potassium per sodium: 400 mg / 100 mg = 4", () => {
    expect(value(run(potassiumPerSodium, [dat("potassium", 400, P100), dat("sodium", 100, P100)]))).toBe(4);
  });
  it("price per 100 g: $12.99 over 454 g => 12.99/454*100 = 2.86123348", () => {
    const o = run(pricePer100g, [], pack({ netMassG: 454 }), price({ amountMinor: 1299 }));
    expect(value(o)).toBeCloseTo(2.861233480, 8);
    expect(o).toMatchObject({ currency: "USD", unit: { numerator: "currency_major", denominator: "g", scale: 100 } });
  });
});

describe("golden: bases and packs", () => {
  it("protein per dollar: per_100g 20 g x 500 g = 100 g; $20.00 => 5; per_serving 20 x 12 = 240 g; $24 => 10; per_package 30 x 6 = 180; $17.94 => 10.0334", () => {
    expect(value(run(proteinPerDollarSpec, [dat("protein", 20, P100)], pack({ netMassG: 500 }), price({ amountMinor: 2000 })))).toBe(5);
    expect(value(run(proteinPerDollarSpec, [dat("protein", 20, { kind: "per_serving", servingG: 60, servingsPerPackage: 12 })]))).toBe(10);
    const pp = run(proteinPerDollarSpec, [dat("protein", 30, { kind: "per_package" })], pack({ packCount: 6, perPackageScope: "retail_unit" }), price({ amountMinor: 1794 }));
    expect(value(pp)).toBeCloseTo(10.0334448, 6);
  });
  it("per-serving value is never the package total: without servings evidence => insufficient_data", () => {
    const o = run(proteinPerDollarSpec, [dat("protein", 20, { kind: "per_serving", servingG: 60 })]);
    expect(o).toMatchObject({ status: "insufficient_data", missing: [{ kind: "nutrient", nutrient: "protein" }] });
  });
  it("pack mismatch: unverified pack count 3 => insufficient_data; verified => x3", () => {
    const d = [dat("protein", 10, { kind: "per_serving", servingsPerPackage: 4 })];
    expect(run(proteinPerDollarSpec, d, pack({ packCount: 3, packCountVerified: false }))).toMatchObject({ status: "insufficient_data", reasons: ["pack_count_unverified"] });
    expect(value(run(proteinPerDollarSpec, d, pack({ packCount: 3 })))).toBe(5); // 120 g / $24
  });
  it("mass/volume: per_100g datum with only a volume net => incompatible_basis; mass/volume operands never ratio", () => {
    expect(run(proteinPerDollarSpec, [dat("protein", 20, P100)], pack({ netVolumeMl: 500 }))).toMatchObject({ status: "incompatible_basis" });
    expect(evaluateMetric({ ...pricePer100g, id: "x", numerator: { kind: "mass" }, denominator: { kind: "volume" } }, { data: [], packaging: pack({ netMassG: 5, netVolumeMl: 5 }), price: null }))
      .toMatchObject({ status: "incompatible_basis" });
  });
  it("non-USD keeps its currency, no FX: EUR 12.00 and JPY 1200 give the same numeric ratio per major unit", () => {
    const eur = run(proteinPerDollarSpec, [dat("protein", 20, P100)], pack({ netMassG: 500 }), price({ currency: "EUR", amountMinor: 1200 }));
    const jpy = run(proteinPerDollarSpec, [dat("protein", 20, P100)], pack({ netMassG: 500 }), price({ currency: "JPY", exponent: 0, amountMinor: 1200 }));
    expect(value(eur)).toBeCloseTo(100 / 12, 12);
    expect(eur).toMatchObject({ currency: "EUR" });
    expect(value(jpy)).toBeCloseTo(100 / 1200, 12);
    expect(jpy).toMatchObject({ currency: "JPY" });
  });
});

describe("golden: datum states", () => {
  const mk = (value: number | string | null | undefined, extra: { unavailable?: boolean } = {}) =>
    normalizeDatum({ name: "Sodium", value, unit: "mg", basis: P100, source: "usda_fdc", observedAt: T, verification: "verified", ...extra }) as NutrientDatum;
  const mag = dat("magnesium", 50, P100);
  it("missing / unavailable / trace / invalid denominators are insufficient_data, never zero or Infinity", () => {
    for (const d of [mk(undefined), mk(null, { unavailable: true }), mk("trace"), mk(-4), mk(Number.NaN)]) {
      expect(run(magnesiumPerSodium, [mag, d])).toMatchObject({ status: "insufficient_data", missing: [{ kind: "nutrient", nutrient: "sodium" }] });
    }
  });
  it("missing numerator is insufficient_data; a present zero numerator is computable 0", () => {
    expect(run(magnesiumPerSodium, [mk(5)])).toMatchObject({ status: "insufficient_data" });
    expect(value(run(magnesiumPerSodium, [dat("magnesium", 0, P100), mk(5)]))).toBe(0);
  });
  it("zero denominator => zero_denominator (nutrient zero, and package total zero)", () => {
    expect(run(magnesiumPerSodium, [mag, mk(0)])).toMatchObject({ status: "zero_denominator", operand: { nutrient: "sodium" } });
    expect(run(caloriesPerProtein, [dat("energy", 100, P100), dat("protein", 0, P100)])).toMatchObject({ status: "zero_denominator" });
  });
  it("invalid prices and quantities => invalid_input; zero price is never a denominator", () => {
    for (const p of [price({ amountMinor: 0 }), price({ amountMinor: -1 }), price({ amountMinor: 1.5 }), price({ exponent: 9 }), price({ currency: "us" })]) {
      expect(run(proteinPerDollarSpec, [dat("protein", 20, P100)], pack({ netMassG: 500 }), p)).toMatchObject({ status: "invalid_input" });
    }
    expect(run(pricePer100g, [], pack({ netMassG: -5 }))).toMatchObject({ status: "invalid_input" });
    expect(run(pricePer100g, [], pack({ netMassG: 0 }))).toMatchObject({ status: "invalid_input" });
    expect(run(pricePer100g, [], pack(), null)).toMatchObject({ status: "insufficient_data" });
  });
});

describe("fix cycle 1", () => {
  const perUnit = (packCount: number | null) => price({ basis: "per_unit", amountMinor: 250, packCount });
  const d = [dat("protein", 20, P100)];
  it("D2: per_unit 250 x 6 vs packaging 1 verified is NOT computable (QA reproduction)", () => {
    const o = run(proteinPerDollarSpec, d, pack({ netMassG: 500, packCount: 1 }), perUnit(6));
    expect(o).toMatchObject({ status: "incompatible_basis", detail: "pack_count_mismatch" });
    expect(run(pricePer100g, [], pack({ netMassG: 500, packCount: 1 }), perUnit(6))).toMatchObject({ status: "incompatible_basis", detail: "pack_count_mismatch" });
  });
  it("D2: packaging 6 unverified => insufficient_data(pack_count_unverified); equal verified => x6", () => {
    expect(run(proteinPerDollarSpec, d, pack({ netMassG: 500, packCount: 6, packCountVerified: false }), perUnit(6)))
      .toMatchObject({ status: "insufficient_data", reasons: ["pack_count_unverified"], missing: [{ kind: "price" }] });
    expect(value(run(pricePer100g, [], pack({ netMassG: 500, packCount: 6 }), perUnit(6)))).toBeCloseTo(3, 12); // $15.00 / 500 g x 100
    expect(value(run(proteinPerDollarSpec, d, pack({ netMassG: 500, packCount: 6 }), perUnit(6)))).toBeCloseTo(100 / 15, 12);
  });
  it("D2: per_item and per_package prices are unaffected by packaging pack count", () => {
    for (const basis of ["per_item", "per_package"] as const) {
      expect(value(run(pricePer100g, [], pack({ netMassG: 500, packCount: 6, packCountVerified: false }), price({ basis, amountMinor: 250 })))).toBeCloseTo(0.5, 12);
    }
  });
  it("L6: a verified per_serving datum without servings evidence does not hide an unverified per_100g datum that computes", () => {
    const data = [dat("protein", 20, { kind: "per_serving" }, "verified"), dat("protein", 20, P100, "unverified")];
    const o = run(proteinPerDollarSpec, data, pack({ netMassG: 500 }), price({ amountMinor: 2000 }));
    expect(o).toMatchObject({ status: "computable", value: 5, verification: "unverified" });
  });
  it("L6: pair on different bases picks the first pair that converts", () => {
    const data = [
      dat("magnesium", 10, { kind: "per_serving" }, "verified"), // unusable basis (no serving size), best ranked
      dat("magnesium", 50, { kind: "per_serving", servingG: 100 }),
      dat("sodium", 10, P100),
    ];
    // 50 * 300/100 = 150 mg ; 10 * 300/100 = 30 mg => 5
    expect(value(run(magnesiumPerSodium, data, pack({ netMassG: 300 })))).toBe(5);
  });
  it("L-a: absent net source is null, not an invented 'listing_embedded'", () => {
    const o = run(pricePer100g, [], pack({ netMassG: 500 }));
    expect(o.status === "computable" && o.operands.find((x) => x.operand.kind === "mass")?.source).toBeNull();
  });
  it("L4: absent net observation time is null, not epoch 0", () => {
    const o = run(pricePer100g, [], pack({ netMassG: 500 }));
    expect(o.status === "computable" && o.operands.find((x) => x.operand.kind === "mass")?.observedAt).toBeNull();
  });
});

describe("golden: provenance", () => {
  it("an unverified operand downgrades the outcome and requireVerified => unverifiable", () => {
    const d = [dat("protein", 20, P100, "unverified")];
    const o = run(proteinPerDollarSpec, d, pack({ netMassG: 500 }));
    expect(o).toMatchObject({ status: "computable", verification: "unverified" });
    expect(run({ ...proteinPerDollarSpec, requireVerified: true }, d, pack({ netMassG: 500 }))).toMatchObject({ status: "unverifiable" });
  });
  it("unverified net quantity or price downgrades only metrics that use it", () => {
    expect(run(proteinPerDollarSpec, [dat("protein", 20, P100)], pack({ netMassG: 500, netVerification: "unverified" }))).toMatchObject({ verification: "unverified" });
    // same-basis ratio uses no net quantity: unaffected by an unverified net
    expect(run(magnesiumPerSodium, [dat("magnesium", 50, P100), dat("sodium", 10, P100)], pack({ netMassG: 500, netVerification: "unverified" }))).toMatchObject({ verification: "verified" });
    expect(run(proteinPerDollarSpec, [dat("protein", 20, P100)], pack({ netMassG: 500 }), price({ verification: "unverified" }))).toMatchObject({ verification: "unverified" });
  });
  it("operand-specific: verified protein + unverified magnesium => protein metric verified, magnesium metric unverified", () => {
    const data = [dat("protein", 20, P100, "verified"), dat("magnesium", 50, P100, "unverified")];
    const pk = pack({ netMassG: 500 });
    expect(run({ ...proteinPerDollarSpec, requireVerified: true }, data, pk)).toMatchObject({ status: "computable", verification: "verified" });
    expect(run(magnesiumPerDollar, data, pk)).toMatchObject({ status: "computable", verification: "unverified" });
  });
});
