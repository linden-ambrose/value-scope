// Backward compatibility with the protein/dollar pipeline (nutrition.ts is the reference and stays untouched).
import { describe, expect, it } from "vitest";
import type { NutrientBasis, Quantity } from "@valuescope/contracts";
import { computeTotalProtein, proteinPerDollar } from "../../../src/domain/nutrition";
import type { TotalProteinResult } from "../../../src/domain/nutrition";
import { resolveNetQuantity, resolvePackCount } from "../../../src/domain/packaging";
import type { PackCountInput } from "../../../src/domain/packaging";
import { gramsOf, millilitresOf } from "../../../src/domain/units";
import { evaluateMetric, proteinPerDollarSpec } from "../../../src/domain/measures-index";
import type { MeasurementBasis, NutrientDatum } from "../../../src/domain/measures-index";
import { dat, pack, price, T } from "./helpers";
import { normalizeDatum } from "../../../src/domain/measures-index";

const q = (value: number, unit: Quantity["unit"]): Quantity => ({ value, unit });
const noPack: PackCountInput = { structured: null, cues: [], multiplyForm: null, cueWordWithoutNumber: false };

interface Case {
  name: string;
  oldBasis: NutrientBasis;
  newBasis: MeasurementBasis;
  proteinG: number;
  structuredUnit?: Quantity;
  packCount?: number;
  servings?: number;
  priceMinor: number;
  scope?: "retail_unit";
}
const cases: Case[] = [
  { name: "E1 per-serving 20 g x 12 servings", oldBasis: { kind: "per_serving", serving: { quantity: q(60, "g"), householdText: null, piecesPerServing: 1 } }, newBasis: { kind: "per_serving", servingG: 60, servingsPerPackage: 12 }, proteinG: 20, servings: 12, priceMinor: 2400 },
  { name: "E2 per-100g, 2 lb", oldBasis: { kind: "per_100g" }, newBasis: { kind: "per_100g" }, proteinG: 80, structuredUnit: q(2, "lb"), priceMinor: 2999 },
  { name: "E3 per-100g, 4 x 16 oz", oldBasis: { kind: "per_100g" }, newBasis: { kind: "per_100g" }, proteinG: 33, structuredUnit: q(16, "oz"), packCount: 4, priceMinor: 3996 },
  { name: "E9 per-100ml, 12 x 11 fl oz", oldBasis: { kind: "per_100ml" }, newBasis: { kind: "per_100ml" }, proteinG: 8, structuredUnit: q(11, "fl_oz"), packCount: 12, priceMinor: 2799 },
  { name: "E12 per-package, C = 6", oldBasis: { kind: "per_package" }, newBasis: { kind: "per_package" }, proteinG: 30, packCount: 6, priceMinor: 1794, scope: "retail_unit" },
];

function oldTotal(c: Case): { result: TotalProteinResult; netG: number | null; netMl: number | null } {
  const packCount = resolvePackCount({ ...noPack, structured: c.packCount ?? null });
  const C = packCount.ok ? packCount.value : 1;
  const net = resolveNetQuantity({ packCount: C, structuredUnit: c.structuredUnit ?? null, structuredTotal: null, itemWeight: null, cues: [] });
  const result = computeTotalProtein({ basis: c.oldBasis, basisIssue: null, proteinG: c.proteinG, packCount, net, servingsPerPackage: c.servings ?? null, pieceCount: null });
  return { result, netG: net.ok ? gramsOf(net.value.total) : null, netMl: net.ok ? millilitresOf(net.value.total) : null };
}

describe("evaluateMetric(proteinPerDollar) equals proteinPerDollar()", () => {
  it.each(cases)("$name", (c) => {
    const { result, netG, netMl } = oldTotal(c);
    if (result.status !== "computed") throw new Error("old pipeline did not compute");
    const old = proteinPerDollar(result.totalProteinG, c.priceMinor);
    if (!old.ok) throw new Error("old ppd refused");
    const out = evaluateMetric(proteinPerDollarSpec, {
      data: [dat("protein", c.proteinG, c.newBasis)],
      packaging: pack({ netMassG: netG, netVolumeMl: netMl, packCount: c.packCount ?? 1, perPackageScope: c.scope ?? "unknown" }),
      price: price({ amountMinor: c.priceMinor }),
    });
    expect(out.status).toBe("computable");
    if (out.status === "computable") expect(Math.abs(out.value - old.value)).toBeLessThan(1e-12);
  });
});

describe("refusal classes map", () => {
  const good = { packaging: pack({ netMassG: 500 }) };
  const p = dat("protein", 20, { kind: "per_100g" });
  it("price_missing -> insufficient_data(price)", () => {
    expect(proteinPerDollar(100, null)).toEqual({ ok: false, reason: "price_missing" });
    expect(evaluateMetric(proteinPerDollarSpec, { data: [p], ...good, price: null })).toMatchObject({ status: "insufficient_data", missing: [{ kind: "price" }] });
  });
  it("price_invalid -> invalid_input (0, negative, non-integer)", () => {
    for (const minor of [0, -400, 12.5]) {
      expect(proteinPerDollar(100, minor)).toEqual({ ok: false, reason: "price_invalid" });
      expect(evaluateMetric(proteinPerDollarSpec, { data: [p], ...good, price: price({ amountMinor: minor }) })).toMatchObject({ status: "invalid_input" });
    }
  });
  it("protein_missing -> insufficient_data(protein): absent, NaN, negative", () => {
    expect(proteinPerDollar(null, 1000)).toEqual({ ok: false, reason: "protein_missing" });
    expect(proteinPerDollar(Number.NaN, 1000)).toEqual({ ok: false, reason: "protein_missing" });
    expect(proteinPerDollar(-5, 1000)).toEqual({ ok: false, reason: "protein_missing" });
    const bad = (value: number | null) => normalizeDatum({ name: "Protein", value, unit: "g", basis: { kind: "per_100g" }, source: "usda_fdc", observedAt: T, verification: "verified" }) as NutrientDatum;
    for (const d of [bad(null), bad(Number.NaN), bad(-5)]) {
      expect(evaluateMetric(proteinPerDollarSpec, { data: [d], ...good, price: price() })).toMatchObject({ status: "insufficient_data", missing: [{ kind: "nutrient", nutrient: "protein" }] });
    }
    expect(evaluateMetric(proteinPerDollarSpec, { data: [], ...good, price: price() })).toMatchObject({ status: "insufficient_data" });
  });
  it("protein_zero: old ranking guard refuses; the generic engine returns a computable 0 (the ranking layer keeps the policy)", () => {
    expect(proteinPerDollar(0, 1000)).toEqual({ ok: false, reason: "protein_zero" });
    expect(evaluateMetric(proteinPerDollarSpec, { data: [dat("protein", 0, { kind: "per_100g" })], ...good, price: price() })).toMatchObject({ status: "computable", value: 0 });
  });
  it("net quantity missing: old net_quantity_missing -> insufficient_data", () => {
    const old = computeTotalProtein({ basis: { kind: "per_100g" }, basisIssue: null, proteinG: 21, packCount: resolvePackCount(noPack), net: resolveNetQuantity({ packCount: 1, structuredUnit: null, structuredTotal: null, itemWeight: null, cues: [] }), servingsPerPackage: null, pieceCount: null });
    expect(old).toMatchObject({ status: "unrankable", reasons: ["net_quantity_missing"] });
    expect(evaluateMetric(proteinPerDollarSpec, { data: [dat("protein", 21, { kind: "per_100g" })], packaging: pack(), price: price() })).toMatchObject({ status: "insufficient_data", reasons: ["net_quantity_missing"] });
  });
});
