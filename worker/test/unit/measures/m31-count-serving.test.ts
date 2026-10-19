// M31 count servings: strict household-text parser and the engine's same-basis count identity. Pure, no I/O.
import { describe, expect, it } from "vitest";
import { evaluate, parseMetricSpec } from "../../../src/domain/metric-engine";
import type { EngineItem, EngineMetricSpec } from "../../../src/domain/metric-engine";
import { parseCountServing } from "../../../src/domain/measures";
import type { MeasurementBasis, NutrientDatum } from "../../../src/domain/measures-index";
import { dat, pack, P100 } from "./helpers";

describe("parseCountServing (strict `<number> <form>`)", () => {
  it.each<[string, number, string]>([
    ["2 capsules", 2, "capsule"],
    ["1 Softgel", 1, "softgel"],
    ["3 gummies", 3, "gummy"],
    ["1 gummy", 1, "gummy"],
    ["2 TABLETS", 2, "tablet"],
    ["1 tablet", 1, "tablet"],
    ["  2 caplets ", 2, "caplet"],
    ["1 lozenge", 1, "lozenge"],
    ["2 chewables", 2, "chewable"],
    ["1 vegcap", 1, "vegcap"],
    ["2 Veggie Capsules", 2, "veggie capsule"],
    ["1.5 tablets", 1.5, "tablet"],
    ["100 capsules", 100, "capsule"],
  ])("%j => %d %s", (text, count, form) => {
    expect(parseCountServing(text)).toEqual({ count, form });
  });

  it.each<[string | null]>([
    ["1 scoop"], ["2 capsules (1.2 g)"], ["two tablets"], ["0 capsules"], ["0.0 capsules"], ["2-3 tablets"], ["101 capsules"],
    ["2capsules"], ["2  capsules"], ["capsules"], ["2"], ["-1 capsule"], [".5 tablet"], ["1,5 tablets"], ["1/2 tablet"],
    ["2 capsules daily"], ["2 veggie"], ["1 bar"], ["2 g"], [""], [null],
  ])("%j => null (unknown)", (text) => {
    expect(parseCountServing(text)).toBeNull();
  });
});

const nut = (id: string) => ({ op: "nutrient", id });
const spec = (o: Record<string, unknown> = {}): EngineMetricSpec => {
  const r = parseMetricSpec({ id: "m", label: "M", numerator: nut("magnesium"), denominator: nut("sodium"), direction: "higher_is_better", ...o });
  if (!r.ok) throw new Error(`spec rejected: ${r.reason}`);
  return r.spec;
};
const SAME = spec({ basisPolicy: "same_basis" });
const TOTAL = spec();
const item = (data: NutrientDatum[]): EngineItem => ({ id: "a", data, packaging: pack({ netMassG: 500 }), price: null });
const cs = (count: number, form: string, extra: Record<string, unknown> = {}): MeasurementBasis =>
  ({ kind: "per_serving", servingG: null, servingMl: null, servingsPerPackage: null, servingCount: { count, form }, ...extra }) as MeasurementBasis;
const pair = (a: MeasurementBasis, b: MeasurementBasis): EngineItem => item([dat("magnesium", 100, a), dat("sodium", 20, b)]);

describe("engine sameBasis: count identity (same_basis nutrient ratios)", () => {
  it("equal non-null count identities without g/ml are the same basis", () => {
    expect(evaluate(SAME, pair(cs(2, "capsule"), cs(2, "capsule")))).toMatchObject({ status: "computable", value: 5, basis: "per_serving" });
    expect(evaluate(TOTAL, pair(cs(1, "tablet"), cs(1, "tablet")))).toMatchObject({ status: "computable", value: 5 });
  });

  it.each<[string, MeasurementBasis, MeasurementBasis]>([
    ["different count", cs(2, "capsule"), cs(1, "capsule")],
    ["different form", cs(2, "capsule"), cs(2, "tablet")],
    ["one side without identity", cs(2, "capsule"), { kind: "per_serving", servingG: null, servingMl: null }],
    ["both null identities", { kind: "per_serving", servingCount: null }, { kind: "per_serving", servingCount: null }],
    ["both absent", { kind: "per_serving" }, { kind: "per_serving" }],
    ["count vs g serving", cs(2, "capsule"), { kind: "per_serving", servingG: 1.2 }],
    ["g serving vs count", { kind: "per_serving", servingG: 1.2 }, cs(2, "capsule")],
    ["count vs per_100g", cs(2, "capsule"), P100],
    ["count vs unknown", cs(2, "capsule"), { kind: "unknown" }],
    ["invalid count (0)", cs(0, "capsule"), cs(0, "capsule")],
    ["invalid count (NaN)", cs(Number.NaN, "capsule"), cs(Number.NaN, "capsule")],
  ])("%s => incompatible_basis (unchanged)", (_n, a, b) => {
    expect(evaluate(SAME, pair(a, b))).toMatchObject({ status: "incompatible_basis", detail: "no_common_basis" });
  });

  it("the g/ml path is unchanged: equal g => same basis even when count identities differ; different g => not", () => {
    expect(evaluate(SAME, pair(cs(2, "capsule", { servingG: 1.2 }), cs(1, "tablet", { servingG: 1.2 })))).toMatchObject({ status: "computable", value: 5 });
    expect(evaluate(SAME, pair(cs(2, "capsule", { servingG: 1.2 }), cs(2, "capsule", { servingG: 1.3 })))).toMatchObject({ status: "incompatible_basis" });
  });

  it("missing operand and zero denominator keep their codes on a count basis", () => {
    expect(evaluate(SAME, item([dat("magnesium", 100, cs(2, "capsule"))]))).toMatchObject({ status: "insufficient_data", reasons: ["no_datum"] });
    expect(evaluate(SAME, item([dat("magnesium", 100, cs(2, "capsule")), dat("sodium", 0, cs(2, "capsule"))]))).toMatchObject({ status: "zero_denominator" });
  });

  it("package / price paths never use the count identity (no servings, no totals)", () => {
    const one = item([dat("magnesium", 100, cs(2, "capsule"))]);
    const toNet = spec({ id: "mn", denominator: { op: "net_mass" } });
    expect(evaluate(toNet, one)).toMatchObject({ status: "insufficient_data", reasons: ["serving_size_missing"] });
    // different bases fall back to package totals: a count serving cannot convert, so it stays a missing serving size
    const mixed = item([dat("magnesium", 100, cs(2, "capsule")), dat("sodium", 20, P100)]);
    expect(evaluate(TOTAL, mixed)).toMatchObject({ status: "insufficient_data", reasons: ["serving_size_missing"] });
  });
});
