import { describe, expect, it } from "vitest";
import type { EpochMs } from "@valuescope/contracts";
import {
  amountForPackage, convertAmount, normalizeDatum, NUTRIENT_IDS, NUTRIENT_REGISTRY, offerPriceMinor, pricePerMass, resolveNutrient,
} from "../../../src/domain/measures-index";
import type { MeasurementBasis, NutrientDatum, PackagingInput, PriceDatum, RawDatum } from "../../../src/domain/measures-index";

const T = 1_700_000_000_000 as EpochMs;
const raw = (o: Partial<RawDatum> & { name: string }): RawDatum => ({
  basis: { kind: "per_100g" }, source: "usda_fdc", observedAt: T, verification: "verified", ...o,
});
const pack = (o: Partial<PackagingInput> = {}): PackagingInput => ({
  netMassG: null, netVolumeMl: null, netVerification: "verified", packCount: 1, packCountVerified: true, perPackageScope: "unknown", ...o,
});
const dat = (nutrient: Parameters<typeof normalizeDatum>[0]["nutrient"], value: number, basis: MeasurementBasis): NutrientDatum => {
  const unit = NUTRIENT_REGISTRY[nutrient as keyof typeof NUTRIENT_REGISTRY].canonicalUnit;
  const d = normalizeDatum(raw({ name: String(nutrient), nutrient, value, unit, basis }));
  if (d === null) throw new Error("datum");
  return d;
};

describe("convertAmount", () => {
  it("mass factors are exact", () => {
    expect(convertAmount(1, "g", "mg")).toEqual({ ok: true, value: 1000 });
    expect(convertAmount(1500, "mg", "g")).toEqual({ ok: true, value: 1.5 });
    expect(convertAmount(250, "ug", "mg")).toEqual({ ok: true, value: 0.25 });
    expect(convertAmount(0.001, "g", "ug")).toEqual({ ok: true, value: 1000 });
  });
  it("kj -> kcal uses 4.184; never mass <-> energy; iu never converted", () => {
    const r = convertAmount(1673.6, "kj", "kcal");
    expect(r.ok && r.value).toBeCloseTo(400, 10);
    expect(convertAmount(5, "g", "kcal")).toEqual({ ok: false, reason: "incompatible_unit" });
    expect(convertAmount(5, "kcal", "mg")).toEqual({ ok: false, reason: "incompatible_unit" });
    expect(convertAmount(5, "iu", "ug")).toEqual({ ok: false, reason: "incompatible_unit" });
    expect(convertAmount(5, "mg", "iu")).toEqual({ ok: false, reason: "incompatible_unit" });
  });
  it("non-finite and negative are invalid", () => {
    for (const v of [Number.NaN, Infinity, -1]) expect(convertAmount(v, "g", "mg")).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("resolveNutrient aliases", () => {
  const table: Array<[string, string | null]> = [
    ["Energy", "energy"], ["Calories", "energy"], ["energy-kcal", "energy"], ["Protein", "protein"], ["PROTEINS", "protein"],
    ["Total lipid (fat)", "fat"], ["Total Fat", "fat"], ["Fiber, total dietary", "fiber"], ["Dietary Fibre", "fiber"],
    ["Sodium, Na", "sodium"], ["Potassium, K", "potassium"], ["Magnesium, Mg", "magnesium"], ["Magnesium (Mg)", "magnesium"],
    ["Vitamin C, total ascorbic acid", "vitamin_c"], ["Vitamin D (D2 + D3)", "vitamin_d"], ["Vitamin B-12", "vitamin_b12"],
    ["Carbohydrate, by difference", "carbohydrate"], ["Sugars, total including NLEA", "sugar"], ["Sugars, added", "added_sugar"],
    ["Sugars (added)", "added_sugar"], ["Fatty acids, total saturated", "saturated_fat"], ["Fatty acids, total trans", "trans_fat"],
    ["Cholesterol", "cholesterol"], ["Folate, DFE", "folate"], ["Calcium, Ca", "calcium"], ["Iron, Fe", "iron"], ["Zinc, Zn", "zinc"],
    ["Phosphorus, P", "phosphorus"], ["Caffeine", "caffeine"], ["Vitamin A, RAE", "vitamin_a"], ["  magnesium  ", "magnesium"],
    ["Sodium (salt equivalent)", null], ["Fat (omega-3)", null], ["Fiber (soluble)", "soluble_fiber"], ["Fiber (insoluble)", "insoluble_fiber"], // M29: distinct ids, never "fiber"
    ["Carbohydrate (of which sugars)", null], ["Fat (of which saturates)", null], ["Iron (heme)", null], ["Sodium (as salt)", null],
    ["Vitamin D (D2+D3)", "vitamin_d"], ["Vitamin A (IU)", "vitamin_a"], ["Protein (g)", "protein"], ["Potassium (K)", "potassium"],
    ["Calories (fat)", null], ["Energy (fat)", null], ["Protein (fat)", null], ["Sodium (K)", null], ["Calcium (Na)", null],
    ["Magnesium (Na)", null], ["Fat (total lipid)", "fat"], ["Energy (kcal)", "energy"], ["Energy (kJ)", "energy"], ["Sodium (mg)", "sodium"],
    ["Calcium (Ca)", "calcium"], ["Vitamin C (ascorbic acid)", "vitamin_c"], ["Protein (RAE)", null],
    ["Folate, total", null], ["Folate, food", null], ["Folic acid", null], ["Folate", null], ["Folate, total DFE", "folate"],
    ["Folate (DFE)", "folate"], ["Vitamin A", null], ["Retinol activity equivalents", "vitamin_a"], ["Vitamin A, IU", "vitamin_a"],
    ["Salt", null], ["Fat (monounsaturated)", null], ["Omega-3", null], ["", null], ["(Mg)", null], ["Vitamin K", "vitamin_k"], // M29: vitamin_k is a registry id
    ["Energy (Atwater General Factors)", "energy"],
  ];
  it.each(table)("%s -> %s", (name, id) => expect(resolveNutrient(name)).toBe(id));
  it("has >= 25 aliases and every registry id resolves from its own id", () => {
    expect(table.length).toBeGreaterThanOrEqual(25);
    for (const id of NUTRIENT_IDS) {
      // folate and vitamin_a: the bare name does not say which measure (DFE vs total, RAE vs IU), so it is unresolved.
      expect(resolveNutrient(id.replace(/_/g, " "))).toBe(id === "folate" || id === "vitamin_a" ? null : id);
    }
  });
});

describe("normalizeDatum states", () => {
  const nd = (o: Partial<RawDatum> & { name: string }) => {
    const d = normalizeDatum(raw(o));
    if (d === null) throw new Error("null");
    return d;
  };
  it("missing: undefined and null and blank", () => {
    for (const value of [undefined, null, "  "]) expect(nd({ name: "Protein", value, unit: "g" })).toMatchObject({ state: "missing", value: null });
  });
  it("zero is a source-asserted 0 (value 0), distinct from missing", () => {
    expect(nd({ name: "Protein", value: 0, unit: "g" })).toMatchObject({ state: "zero", value: 0 });
    expect(nd({ name: "Protein", value: "0.0", unit: "g" })).toMatchObject({ state: "zero", value: 0 });
  });
  it("trace strings have no value", () => {
    for (const value of ["trace", "Tr", "<1", "< 0.5 g"]) expect(nd({ name: "Sodium", value, unit: "mg" })).toMatchObject({ state: "trace", value: null });
  });
  it("unavailable flag wins and keeps value null", () => {
    expect(nd({ name: "Sodium", value: 5, unit: "mg", unavailable: true })).toMatchObject({ state: "unavailable", value: null });
  });
  it("invalid: NaN, negative, Infinity, unparseable, unit missing/unknown, dimension mismatch", () => {
    for (const value of [Number.NaN, -3, Infinity, "abc", "-2"]) expect(nd({ name: "Protein", value, unit: "g" })).toMatchObject({ state: "invalid", value: null });
    expect(nd({ name: "Protein", value: 5, unit: null })).toMatchObject({ state: "invalid", note: "unit_missing" });
    expect(nd({ name: "Protein", value: 5, unit: "oz" })).toMatchObject({ state: "invalid" });
    const mm = nd({ name: "Sodium", value: 120, unit: "kcal" });
    expect(mm).toMatchObject({ state: "invalid", value: null });
    expect(mm.note).toContain("unit_mismatch");
    expect(nd({ name: "Vitamin D", value: 400, unit: "IU" })).toMatchObject({ state: "invalid" });
  });
  it("present converts to canonical unit and preserves the original", () => {
    const d = nd({ name: "Sodium, Na", value: 1.2, unit: "g" });
    expect(d).toMatchObject({ nutrient: "sodium", state: "present", value: 1200, original: { name: "Sodium, Na", value: 1.2, unit: "g" } });
    const e = nd({ name: "Energy", value: 1673.6, unit: "kJ" });
    expect(e.value).toBeCloseTo(400, 10);
    expect(nd({ name: "Folate, DFE", value: 0.4, unit: "mg" }).value).toBe(400);
    expect(nd({ name: "Protein", value: "12,5", unit: "g" }).value).toBe(12.5);
  });
  it("D2: Vitamin A given in IU resolves but the datum is invalid", () => {
    expect(normalizeDatum(raw({ name: "Vitamin A (IU)", value: 500, unit: "IU" }))).toMatchObject({ nutrient: "vitamin_a", state: "invalid", value: null });
  });
  it("M1: unit in parentheses must agree with the supplied unit, else invalid unit_conflict", () => {
    const nd = (o: Partial<RawDatum> & { name: string }) => normalizeDatum(raw(o)) as NutrientDatum;
    expect(nd({ name: "Energy (kJ)", value: 400, unit: "kcal" })).toMatchObject({ state: "invalid", value: null, note: "unit_conflict" });
    expect(nd({ name: "Vitamin A (IU)", value: 500, unit: "ug" })).toMatchObject({ state: "invalid", note: "unit_conflict" });
    expect(nd({ name: "Sodium (mg)", value: 5, unit: "g" })).toMatchObject({ state: "invalid", note: "unit_conflict" });
    expect(nd({ name: "Energy (kcal)", value: 400, unit: "kcal" })).toMatchObject({ state: "present", value: 400 });
    expect(nd({ name: "Energy (kJ)", value: 1673.6, unit: "KJ" }).value).toBeCloseTo(400, 10);
    // no supplied unit: the label unit may be used
    expect(nd({ name: "Energy (kcal)", value: 400, unit: null })).toMatchObject({ state: "present", value: 400 });
    expect(nd({ name: "Sodium (g)", value: 1.2, unit: undefined })).toMatchObject({ state: "present", value: 1200 });
    // '(Mg)' on magnesium is the element symbol, not milligrams
    expect(nd({ name: "Magnesium (Mg)", value: 0.1, unit: "g" })).toMatchObject({ state: "present", value: 100 });
    expect(nd({ name: "Vitamin A (IU)", value: 500, unit: null })).toMatchObject({ state: "invalid" });
  });
  it("M1b: a unit word OUTSIDE parentheses must also agree with the supplied unit (NFKC, any punctuation)", () => {
    const nd = (o: Partial<RawDatum> & { name: string }) => normalizeDatum(raw(o)) as NutrientDatum;
    // negatives (the reported examples)
    expect(nd({ name: "Vitamin A, IU", value: 500, unit: "ug" })).toMatchObject({ nutrient: "vitamin_a", state: "invalid", value: null, note: "unit_conflict" });
    expect(nd({ name: "Energy-kj", value: 400, unit: "kcal" })).toMatchObject({ state: "invalid", value: null, note: "unit_conflict" });
    expect(nd({ name: "Energy kJ", value: 400, unit: "kcal" })).toMatchObject({ state: "invalid", value: null, note: "unit_conflict" });
    expect(nd({ name: "Vitamin D (D2 + D3), International Units", value: 40, unit: "ug" })).toMatchObject({ state: "invalid", note: "unit_conflict" });
    expect(nd({ name: "Vitamin D, IU", value: 40, unit: "mg" })).toMatchObject({ state: "invalid", note: "unit_conflict" });
    // full-width / bracket forms of an implied unit
    expect(nd({ name: "Energy （kJ）", value: 400, unit: "kcal" })).toMatchObject({ state: "invalid", note: "unit_conflict" });
    expect(nd({ name: "Energy [kJ]", value: 400, unit: "kcal" })).toMatchObject({ state: "invalid", note: "unit_conflict" });
    // IU is never converted to mass, even when the supplied unit agrees
    expect(nd({ name: "Vitamin D, IU", value: 40, unit: "IU" })).toMatchObject({ nutrient: "vitamin_d", state: "invalid", value: null });
    // a label unit outside parentheses is not used as the unit when none is supplied
    expect(nd({ name: "Energy-kj", value: 400, unit: null })).toMatchObject({ state: "invalid", note: "unit_missing" });
  });
  it("M1b: legitimate labels with an agreeing unit stay present", () => {
    const nd = (o: Partial<RawDatum> & { name: string }) => normalizeDatum(raw(o)) as NutrientDatum;
    expect(nd({ name: "Energy-kj", value: 1673.6, unit: "kJ" }).value).toBeCloseTo(400, 10);
    expect(nd({ name: "Energy kJ", value: 1673.6, unit: "KJ" }).value).toBeCloseTo(400, 10);
    expect(nd({ name: "Energy-kcal", value: 400, unit: "kcal" })).toMatchObject({ state: "present", value: 400 });
    expect(nd({ name: "Magnesium, Mg", value: 100, unit: "mg" })).toMatchObject({ nutrient: "magnesium", state: "present", value: 100 });
    expect(nd({ name: "Sodium, Na", value: 1.2, unit: "g" })).toMatchObject({ state: "present", value: 1200 });
    expect(nd({ name: "Vitamin A, RAE", value: 300, unit: "µg" })).toMatchObject({ state: "present", value: 300 });
    expect(nd({ name: "Energy （kcal）", value: 400, unit: "kcal" })).toMatchObject({ state: "present", value: 400 });
  });
  it("unknown label => null", () => expect(normalizeDatum(raw({ name: "Salt", value: 1, unit: "g" }))).toBeNull());
});

describe("amountForPackage", () => {
  it("per_100g x net mass; per_100ml x net volume", () => {
    expect(amountForPackage(dat("protein", 20, { kind: "per_100g" }), pack({ netMassG: 500 }))).toMatchObject({ ok: true, value: 100, formula: "per_100g_x_net_mass" });
    expect(amountForPackage(dat("protein", 8, { kind: "per_100ml" }), pack({ netVolumeMl: 330 }))).toMatchObject({ ok: true, value: 26.4, formula: "per_100ml_x_net_volume" });
  });
  it("L1: serving in both g and ml with only a volume net uses the volume path", () => {
    const b: MeasurementBasis = { kind: "per_serving", servingG: 30, servingMl: 250 };
    expect(amountForPackage(dat("protein", 8, b), pack({ netVolumeMl: 1000 }))).toMatchObject({ ok: true, value: 32 });
    expect(amountForPackage(dat("protein", 8, b), pack({ netMassG: 300 }))).toMatchObject({ ok: true, value: 80 });
    expect(amountForPackage(dat("protein", 8, b), pack())).toEqual({ ok: false, reason: "servings_per_package_missing" });
  });
  it("never mixes mass and volume", () => {
    expect(amountForPackage(dat("protein", 20, { kind: "per_100g" }), pack({ netVolumeMl: 500 }))).toEqual({ ok: false, reason: "mass_volume_mismatch" });
    expect(amountForPackage(dat("protein", 8, { kind: "per_100ml" }), pack({ netMassG: 500 }))).toEqual({ ok: false, reason: "mass_volume_mismatch" });
    expect(amountForPackage(dat("protein", 8, { kind: "per_serving", servingMl: 250 }), pack({ netMassG: 500 }))).toEqual({ ok: false, reason: "mass_volume_mismatch" });
    expect(amountForPackage(dat("protein", 20, { kind: "per_100g" }), pack())).toEqual({ ok: false, reason: "net_quantity_missing" });
  });
  it("per_serving needs servings evidence: never taken as the package total", () => {
    const noEvidence = amountForPackage(dat("protein", 20, { kind: "per_serving", servingG: 60 }), pack());
    expect(noEvidence).toEqual({ ok: false, reason: "servings_per_package_missing" });
    expect(amountForPackage(dat("protein", 20, { kind: "per_serving" }), pack({ netMassG: 720 }))).toEqual({ ok: false, reason: "serving_size_missing" });
    expect(amountForPackage(dat("protein", 20, { kind: "per_serving", servingsPerPackage: 12 }), pack())).toMatchObject({ ok: true, value: 240 });
    expect(amountForPackage(dat("protein", 20, { kind: "per_serving", servingG: 60 }), pack({ netMassG: 720 }))).toMatchObject({ ok: true, value: 240, formula: "per_serving_x_net_over_serving" });
  });
  it("pack count multiplies per-serving/per-package only when verified (or 1)", () => {
    const s = dat("protein", 10, { kind: "per_serving", servingsPerPackage: 4 });
    expect(amountForPackage(s, pack({ packCount: 3, packCountVerified: true }))).toMatchObject({ ok: true, value: 120 });
    expect(amountForPackage(s, pack({ packCount: 3, packCountVerified: false }))).toEqual({ ok: false, reason: "pack_count_unverified" });
    expect(amountForPackage(s, pack({ packCount: null }))).toEqual({ ok: false, reason: "pack_count_unverified" });
    const p = dat("protein", 30, { kind: "per_package" });
    expect(amountForPackage(p, pack({ packCount: 6, perPackageScope: "retail_unit" }))).toMatchObject({ ok: true, value: 180 });
    expect(amountForPackage(p, pack({ packCount: 6, perPackageScope: "whole_offer" }))).toMatchObject({ ok: true, value: 30 });
    expect(amountForPackage(p, pack({ packCount: 6, perPackageScope: "unknown" }))).toEqual({ ok: false, reason: "pack_count_unverified" });
    expect(amountForPackage(p, pack({ packCount: 1, perPackageScope: "unknown" }))).toMatchObject({ ok: true, value: 30 });
  });
  it("basis unknown and non-present datum", () => {
    expect(amountForPackage(dat("protein", 20, { kind: "unknown" }), pack({ netMassG: 500 }))).toEqual({ ok: false, reason: "basis_unknown" });
    const tr = normalizeDatum(raw({ name: "Sodium", value: "trace", unit: "mg" })) as NutrientDatum;
    expect(amountForPackage(tr, pack({ netMassG: 500 }))).toEqual({ ok: false, reason: "datum_not_present" });
  });
  it("a zero datum gives a zero total, not a refusal", () => {
    expect(amountForPackage(dat("sodium", 0, { kind: "per_100g" }), pack({ netMassG: 500 }))).toMatchObject({ ok: true, value: 0 });
  });
});

describe("price helpers", () => {
  const price = (o: Partial<PriceDatum> = {}): PriceDatum => ({
    amountMinor: 1299, currency: "USD", exponent: 2, basis: "per_package", packCount: null, observedAt: T, source: "listing_embedded", verification: "verified", ...o,
  });
  it("pricePer100g in minor units, currency attached", () => {
    // 1299 minor x 100 g / 454 g = 286.1233...
    const r = pricePerMass(price(), 454, 100);
    expect(r).toMatchObject({ ok: true, currency: "USD" });
    expect(r.ok && r.value).toBeCloseTo(286.123348, 5);
    const k = pricePerMass(price({ currency: "EUR" }), 500, 1000);
    expect(k.ok && k.value).toBe(2598);
    expect(k).toMatchObject({ currency: "EUR" });
  });
  it("refusals", () => {
    expect(pricePerMass(price(), null, 100)).toEqual({ ok: false, reason: "net_quantity_missing" });
    expect(pricePerMass(price(), 0, 100)).toEqual({ ok: false, reason: "net_quantity_invalid" });
    for (const p of [price({ amountMinor: 0 }), price({ amountMinor: -5 }), price({ amountMinor: 12.5 }), price({ currency: "usd" }), price({ exponent: 5 }), price({ exponent: 1.5 })]) {
      expect(pricePerMass(p, 100, 100)).toEqual({ ok: false, reason: "price_invalid" });
    }
  });
  it("per_unit price needs a pack count and multiplies; JPY exponent 0", () => {
    const pk4 = { packCount: 4, packCountVerified: true };
    expect(offerPriceMinor(price({ basis: "per_unit", packCount: 4, amountMinor: 250 }), pk4)).toEqual({ ok: true, minor: 1000 });
    expect(offerPriceMinor(price({ basis: "per_unit", packCount: null }), pk4)).toEqual({ ok: false, reason: "pack_count_unverified" });
    expect(offerPriceMinor(price({ currency: "JPY", exponent: 0, amountMinor: 980 }), null)).toEqual({ ok: true, minor: 980 });
  });
  it("L-c: an unsafe per_unit total is price_invalid (overflow branch)", () => {
    const u = price({ basis: "per_unit", packCount: 2, amountMinor: Number.MAX_SAFE_INTEGER });
    expect(offerPriceMinor(u, { packCount: 2, packCountVerified: true })).toEqual({ ok: false, reason: "price_invalid" });
  });
  it("D2: per_unit price is guarded by the packaging pack count", () => {
    const u = price({ basis: "per_unit", packCount: 6, amountMinor: 250 });
    expect(offerPriceMinor(u, null)).toEqual({ ok: false, reason: "pack_count_unverified" });
    expect(offerPriceMinor(u, { packCount: 1, packCountVerified: true })).toEqual({ ok: false, reason: "pack_count_mismatch" });
    expect(offerPriceMinor(u, { packCount: 6, packCountVerified: false })).toEqual({ ok: false, reason: "pack_count_unverified" });
    expect(offerPriceMinor(u, { packCount: 6, packCountVerified: true })).toEqual({ ok: true, minor: 1500 });
    expect(offerPriceMinor(price({ basis: "per_unit", packCount: 1 }), { packCount: 1, packCountVerified: false })).toEqual({ ok: true, minor: 1299 });
    for (const basis of ["per_item", "per_package"] as const) {
      expect(offerPriceMinor(price({ basis }), null)).toEqual({ ok: true, minor: 1299 });
    }
    expect(pricePerMass(u, 500, 100)).toEqual({ ok: false, reason: "pack_count_unverified" });
    const r = pricePerMass(u, 500, 100, { packCount: 6, packCountVerified: true });
    expect(r.ok && r.value).toBe(300); // 1500 minor x 100 / 500 g
  });
});
