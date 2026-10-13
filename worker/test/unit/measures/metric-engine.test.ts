// M14 metric engine: spec validation (untrusted JSON), dimensional analysis, typed outcomes, per-operand verification, ranking.
import { describe, expect, it } from "vitest";
import { displayValue, ENGINE_BUILT_INS, evaluate, parseMetricSpec, rank } from "../../../src/domain/metric-engine";
import type { EngineItem, EngineMetricSpec, EngineOutcome, Expr } from "../../../src/domain/metric-engine";
import { normalizeDatum } from "../../../src/domain/measures-index";
import type { MeasurementBasis, NutrientDatum, PackagingInput, PriceDatum } from "../../../src/domain/measures-index";
import { dat, pack, price, P100, T } from "./helpers";

const nut = (id: string) => ({ op: "nutrient", id });
const raw = (o: Record<string, unknown> = {}) => ({
  id: "m", label: "M", numerator: nut("magnesium"), denominator: nut("sodium"), direction: "higher_is_better", ...o,
});
const spec = (o: Record<string, unknown> = {}): EngineMetricSpec => {
  const r = parseMetricSpec(raw(o));
  if (!r.ok) throw new Error(`spec rejected: ${r.reason} at ${r.at}`);
  return r.spec;
};
const item = (data: NutrientDatum[], o: { packaging?: PackagingInput; price?: PriceDatum | null; id?: string } = {}): EngineItem => ({
  id: o.id ?? "a", data, packaging: o.packaging ?? pack(), price: o.price === undefined ? price() : o.price,
});
const val = (o: EngineOutcome): number => {
  if (o.status !== "computable") throw new Error(`expected computable, got ${JSON.stringify(o)}`);
  return o.value;
};
const nest = (depth: number): unknown => (depth <= 1 ? nut("protein") : { op: "scale", factor: 2, expr: nest(depth - 1) });

describe("parseMetricSpec: validation of untrusted JSON", () => {
  it("accepts a minimal spec and fills explicit defaults", () => {
    const r = parseMetricSpec(raw());
    expect(r).toEqual({ ok: true, spec: expect.objectContaining({ basisPolicy: "per_package_total", currency: "USD", requires: { verification: "any" } }) });
  });
  it("every built-in survives a JSON round trip unchanged", () => {
    for (const s of Object.values(ENGINE_BUILT_INS)) expect(parseMetricSpec(JSON.parse(JSON.stringify(s)))).toEqual({ ok: true, spec: s });
  });
  it.each<[string, unknown, string]>([
    ["not an object", "x", "not_object"],
    ["array", [], "not_object"],
    ["null", null, "not_object"],
    ["unknown top-level field", raw({ extra: 1 }), "unknown_field"],
    ["__proto__ key (JSON.parse own property)", JSON.parse('{"__proto__":{"x":1},"id":"m"}'), "unknown_field"],
    ["constructor key", raw({ constructor: 1 }), "unknown_field"],
    ["missing id", { label: "x" }, "missing_field"],
    ["bad id", raw({ id: "Robert'); DROP TABLE" }), "invalid_id"],
    ["label with control char", raw({ label: "a\u0000b" }), "invalid_label"],
    ["over-long label", raw({ label: "x".repeat(121) }), "invalid_label"],
    ["bad direction", raw({ direction: "up" }), "invalid_direction"],
    ["bad basis policy", raw({ basisPolicy: "per_serving" }), "invalid_basis_policy"],
    ["lower-case currency", raw({ currency: "usd" }), "invalid_currency"],
    ["bad requires", raw({ requires: { verification: "maybe" } }), "invalid_requires"],
    ["extra requires key", raw({ requires: { verification: "any", x: 1 } }), "invalid_requires"],
    ["unknown op", raw({ numerator: { op: "eval", code: "1" } }), "unknown_op"],
    ["op via prototype only", raw({ numerator: Object.create({ op: "price" }) as unknown }), "invalid_node"],
    ["extra node field", raw({ numerator: { op: "price", sql: "x" } }), "unknown_field"],
    ["unknown nutrient", raw({ numerator: nut("omega3") }), "unknown_nutrient"],
    ["proto nutrient", raw({ numerator: nut("__proto__") }), "unknown_nutrient"],
    ["NaN const", raw({ denominator: { op: "const", value: Number.NaN } }), "invalid_const"],
    ["string const", raw({ denominator: { op: "const", value: "1" } }), "invalid_const"],
    ["zero const", raw({ denominator: { op: "const", value: 0 } }), "invalid_const"],
    ["negative scale", raw({ numerator: { op: "scale", factor: -1, expr: nut("magnesium") } }), "invalid_scale"],
    ["infinite scale", raw({ numerator: { op: "scale", factor: Number.POSITIVE_INFINITY, expr: nut("magnesium") } }), "invalid_scale"],
    ["sum of one", raw({ numerator: { op: "sum", terms: [nut("fiber")] } }), "invalid_sum"],
    ["huge sum array", raw({ numerator: { op: "sum", terms: new Array(1_000_000).fill(nut("fiber")) } }), "invalid_sum"],
    ["sum not array", raw({ numerator: { op: "sum", terms: { 0: nut("fiber"), length: 2 } } }), "invalid_sum"],
    ["sum mass + energy", raw({ numerator: { op: "sum", terms: [nut("fiber"), nut("energy")] } }), "dimension_mismatch"],
    ["sum mass + money", raw({ numerator: { op: "sum", terms: [nut("fiber"), { op: "price" }] } }), "dimension_mismatch"],
    ["deep nesting (5)", raw({ numerator: nest(5) }), "too_deep"],
    ["too many nodes (17)", raw({ numerator: { op: "sum", terms: [nest(3), nest(3), nest(3), nest(3)] }, denominator: nest(4) }), "too_many_nodes"],
    ["constant numerator", raw({ numerator: { op: "const", value: 1 } }), "constant_side"],
    ["same expression both sides", raw({ denominator: nut("magnesium") }), "numerator_equals_denominator"],
    ["net mass with net volume", raw({ numerator: { op: "net_mass" }, denominator: { op: "net_volume" } }), "mass_volume_mismatch"],
    ["same_basis with price", raw({ basisPolicy: "same_basis", denominator: { op: "price" } }), "basis_policy_conflict"],
  ])("rejects %s", (_l, input, reason) => {
    const r = parseMetricSpec(input);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe(reason);
  });
  it("depth 4 and 16 nodes are the inclusive limits", () => {
    expect(parseMetricSpec(raw({ numerator: nest(4) })).ok).toBe(true);
    const sum4 = { op: "sum", terms: [nest(3), nest(3), nest(3), nest(2)] }; // 1 + 3+3+3+2 = 12 nodes
    expect(parseMetricSpec(raw({ numerator: sum4, denominator: { op: "scale", factor: 1, expr: { op: "scale", factor: 2, expr: { op: "scale", factor: 3, expr: nut("sodium") } } } })).ok).toBe(true);
  });
  it("throwing getters are a typed rejection, not an exception", () => {
    const evil = Object.defineProperty(raw(), "numerator", { get: () => { throw new Error("boom"); }, enumerable: true });
    expect(parseMetricSpec(evil)).toMatchObject({ ok: false });
  });
  it("the returned spec is a fresh copy (later mutation of the input has no effect)", () => {
    const input = raw();
    const r = parseMetricSpec(input);
    (input.numerator as { id: string }).id = "sodium";
    expect(r.ok && r.spec.numerator).toEqual({ op: "nutrient", id: "magnesium" });
  });
  it("evaluate re-validates: a hand-built bad spec is invalid_input, never a throw", () => {
    const bad = { ...spec(), numerator: { op: "nutrient", id: "omega3" } as unknown as Expr };
    expect(evaluate(bad, item([]))).toMatchObject({ status: "invalid_input", detail: "spec_unknown_nutrient" });
  });
});

describe("evaluate: outcomes", () => {
  const S = { kind: "per_serving", servingG: 30, servingsPerPackage: 10 } as const;
  it("missing numerator vs zero denominator vs zero numerator", () => {
    const s = spec();
    expect(evaluate(s, item([dat("sodium", 0, P100)]))).toMatchObject({ status: "insufficient_data", missing: [{ kind: "nutrient", nutrient: "magnesium" }], reasons: ["no_datum"] });
    expect(evaluate(s, item([dat("magnesium", 5, P100), dat("sodium", 0, P100)]))).toMatchObject({ status: "zero_denominator" });
    expect(val(evaluate(s, item([dat("magnesium", 0, P100), dat("sodium", 10, P100)])))).toBe(0);
  });
  it("trace / unavailable / invalid operands are insufficient_data, never 0", () => {
    const mk = (value: unknown, unavailable = false): NutrientDatum =>
      normalizeDatum({ name: "Magnesium", nutrient: "magnesium", value: value as string, unit: "mg", unavailable, basis: P100, source: "usda_fdc", observedAt: T, verification: "verified" }) as NutrientDatum;
    for (const [d, reason] of [[mk("trace"), "datum_trace"], [mk(null, true), "datum_unavailable"], [mk(-1), "datum_invalid"]] as const) {
      expect(evaluate(spec(), item([d, dat("sodium", 10, P100)]))).toMatchObject({ status: "insufficient_data", reasons: [reason] });
    }
  });
  it("mismatched basis: same_basis refuses; per_package_total converts with package data, else insufficient_data", () => {
    const data = [dat("magnesium", 300, P100), dat("sodium", 20, S)];
    expect(evaluate(spec({ basisPolicy: "same_basis" }), item(data))).toMatchObject({ status: "incompatible_basis", detail: "no_common_basis" });
    expect(evaluate(spec(), item(data))).toMatchObject({ status: "insufficient_data", reasons: ["net_quantity_missing"] });
    const o = evaluate(spec(), item(data, { packaging: pack({ netMassG: 300 }) })); // 900 mg / 200 mg
    expect(val(o)).toBe(4.5);
    expect(o).toMatchObject({ basis: "per_package_total", operands: [{ formula: "per_100g_x_net_mass" }, { formula: "per_serving_x_servings" }] });
    expect(evaluate(spec(), item([dat("magnesium", 1, { kind: "unknown" }), dat("sodium", 1, P100)], { packaging: pack({ netMassG: 1 }) }))).toMatchObject({ status: "incompatible_basis" });
    expect(evaluate(spec(), item([dat("magnesium", 1, P100), dat("sodium", 1, S)], { packaging: pack({ netVolumeMl: 500 }) }))).toMatchObject({ status: "incompatible_basis", detail: "magnesium:mass_volume_mismatch" });
  });
  it("per-serving without servings evidence is never a package total", () => {
    const s = spec({ denominator: { op: "price" } });
    expect(evaluate(s, item([dat("magnesium", 100, { kind: "per_serving", servingG: 30 })]))).toMatchObject({ status: "insufficient_data", reasons: ["servings_per_package_missing"] });
  });
  it("currency: explicit spec currency, mismatch is incomparable_currency (no FX)", () => {
    const s = spec({ denominator: { op: "price" } });
    const d = [dat("magnesium", 100, { kind: "per_package" })];
    expect(evaluate(s, item(d, { price: price({ currency: "EUR" }) }))).toEqual({ status: "incomparable_currency", metricId: "m", expected: "USD", found: "EUR" });
    const eur = evaluate(spec({ denominator: { op: "price" }, currency: "EUR" }), item(d, { price: price({ currency: "EUR" }) }));
    expect(eur).toMatchObject({ status: "computable", currency: "EUR", unit: { label: "mg/EUR" } });
    expect(evaluate(s, item(d, { price: null }))).toMatchObject({ status: "insufficient_data", reasons: ["price_missing"] });
    expect(evaluate(s, item(d, { price: price({ amountMinor: -5 }) }))).toMatchObject({ status: "invalid_input", detail: "price_invalid" });
  });
  it("pack count: per_unit price mismatch => incompatible_basis; unverified => insufficient_data", () => {
    const s = spec({ denominator: { op: "price" } });
    const d = [dat("magnesium", 100, { kind: "per_package" })];
    const unit = price({ basis: "per_unit", packCount: 6 });
    expect(evaluate(s, item(d, { price: unit, packaging: pack({ packCount: 4, packCountVerified: true, perPackageScope: "whole_offer" }) }))).toMatchObject({ status: "incompatible_basis", detail: "pack_count_mismatch" });
    expect(evaluate(s, item(d, { price: unit, packaging: pack({ packCount: 6, packCountVerified: false, perPackageScope: "whole_offer" }) }))).toMatchObject({ status: "insufficient_data", reasons: ["pack_count_unverified"] });
    // per_package datum for one retail unit x verified 6 => 600 mg; $24.00 x 6 = $144 => 4.1666 mg/$
    const ok = evaluate(s, item(d, { price: unit, packaging: pack({ packCount: 6, packCountVerified: true, perPackageScope: "retail_unit" }) }));
    expect(val(ok)).toBeCloseTo(600 / 144, 12);
  });
  it("verification is per operand: only the operands used count; requires 'verified' => unverifiable", () => {
    const data = [dat("magnesium", 50, P100, "verified"), dat("sodium", 10, P100, "verified"), dat("protein", 5, P100, "estimated")];
    const o = evaluate(spec(), item(data));
    expect(o).toMatchObject({ status: "computable", verification: "verified" });
    const mix = [dat("magnesium", 50, P100, "verified"), dat("sodium", 10, P100, "unverified")];
    const m = evaluate(spec(), item(mix));
    expect(m).toMatchObject({ verification: "unverified", operands: [{ verification: "verified" }, { verification: "unverified" }] });
    expect(evaluate(spec({ requires: { verification: "verified" } }), item(mix))).toMatchObject({ status: "unverifiable" });
    // unverified net mass weakens a total derived from it
    const net = evaluate(spec({ denominator: { op: "price" } }), item([dat("magnesium", 50, P100)], { packaging: pack({ netMassG: 200, netVerification: "unverified" }) }));
    expect(net).toMatchObject({ verification: "unverified", operands: [{ verification: "unverified", formula: "per_100g_x_net_mass" }, { verification: "verified" }] });
  });
  it("numerator/denominator reversal gives the reciprocal", () => {
    const data = [dat("magnesium", 50, P100), dat("sodium", 8, P100)];
    const a = val(evaluate(spec(), item(data)));
    const b = val(evaluate(spec({ numerator: nut("sodium"), denominator: nut("magnesium") }), item(data)));
    expect(a * b).toBeCloseTo(1, 15);
    expect(b).toBe(0.16);
  });
  it("same nutrient on both sides through a sum is allowed and uses ONE datum", () => {
    const s = spec({ numerator: { op: "sum", terms: [nut("fiber"), nut("protein")] }, denominator: nut("protein") });
    const o = evaluate(s, item([dat("fiber", 5, P100), dat("protein", 20, P100)]));
    expect(val(o)).toBe(1.25);
    expect(o.status === "computable" && o.operands).toHaveLength(2);
  });
  it("bad item shape is invalid_input, not a throw", () => {
    expect(evaluate(spec(), null as never)).toMatchObject({ status: "invalid_input", detail: "item_invalid" });
    expect(evaluate(spec(), { id: "x", data: "nope", packaging: pack(), price: null } as never)).toMatchObject({ status: "invalid_input" });
  });
  it("net quantity operands: missing, invalid, mass vs nutrient per volume", () => {
    const s = spec({ numerator: { op: "price" }, denominator: { op: "net_mass" }, direction: "lower_is_better" });
    expect(evaluate(s, item([]))).toMatchObject({ status: "insufficient_data", reasons: ["net_quantity_missing"] });
    expect(evaluate(s, item([], { packaging: pack({ netMassG: -1 }) }))).toMatchObject({ status: "invalid_input" });
    const perMl = spec({ numerator: nut("sodium"), denominator: { op: "net_volume" } });
    expect(val(evaluate(perMl, item([dat("sodium", 10, { kind: "per_100ml" })], { packaging: pack({ netVolumeMl: 500 }) })))).toBe(0.1);
  });
});

describe("rank", () => {
  const s = spec({ denominator: { op: "price" } });
  const pk: MeasurementBasis = { kind: "per_package" };
  const it3 = (id: string, mg: number, cents: number, v: "verified" | "unverified" = "verified"): EngineItem =>
    item([dat("magnesium", mg, pk, v)], { id, price: price({ amountMinor: cents }) });
  it("orders by raw value in the spec direction; ties by id then input index; unrankable separate and ordered", () => {
    const items = [
      it3("c", 100, 300), // 33.333..
      it3("b", 100, 301), // 33.222..
      it3("a", 100, 300), // tie with c => a first
      item([], { id: "z" }), // insufficient
      item([dat("magnesium", 1, pk)], { id: "y", price: price({ currency: "GBP" }) }), // currency
      it3("a", 100, 300), // duplicate id => input index
      item([dat("magnesium", 1, pk)], { id: "x", price: price({ amountMinor: 0 }) }), // invalid price
    ];
    const r = rank(s, items);
    expect(r.ranked.map((e) => `${e.id}${e.index}`)).toEqual(["a2", "a5", "c0", "b1"]);
    expect(r.unrankable.map((e) => `${e.id}:${e.outcome.status}`)).toEqual(["z:insufficient_data", "y:incomparable_currency", "x:invalid_input"]);
    const low = rank({ ...s, direction: "lower_is_better" }, items);
    expect(low.ranked.map((e) => `${e.id}${e.index}`)).toEqual(["b1", "a2", "a5", "c0"]);
  });
  it("ranks on raw precision even when display rounding ties", () => {
    const r = rank(s, [it3("p", 100_000, 300_000), it3("q", 100_001, 300_000)]); // 33.3333 vs 33.33367
    expect(r.ranked.map((e) => e.id)).toEqual(["q", "p"]);
    expect(displayValue(r.ranked[0]!.outcome, 2)).toBe(displayValue(r.ranked[1]!.outcome, 2));
    expect(displayValue(r.unrankable[0]?.outcome ?? { status: "invalid_input", metricId: "m", detail: "" }, 2)).toBeNull();
  });
  it("unverified computable items stay in the ranked list but carry their verification; required verification moves them out", () => {
    const items = [it3("v", 100, 100), it3("u", 200, 100, "unverified")];
    expect(rank(s, items).ranked.map((e) => [e.id, e.outcome.status === "computable" && e.outcome.verification])).toEqual([["u", "unverified"], ["v", "verified"]]);
    const strict = rank({ ...s, requires: { verification: "verified" } }, items);
    expect(strict.ranked.map((e) => e.id)).toEqual(["v"]);
    expect(strict.unrankable.map((e) => e.outcome.status)).toEqual(["unverifiable"]);
  });
});

describe("fix cycle 1: hardening and common basis", () => {
  const SV = { kind: "per_serving", servingG: 30, servingsPerPackage: 10 } as const;
  it("explicit null basisPolicy / currency are rejected with typed reasons (only undefined defaults)", () => {
    expect(parseMetricSpec(raw({ basisPolicy: null }))).toMatchObject({ ok: false, reason: "invalid_basis_policy" });
    expect(parseMetricSpec(raw({ currency: null }))).toMatchObject({ ok: false, reason: "invalid_currency" });
    expect(parseMetricSpec(raw({ basisPolicy: undefined, currency: undefined }))).toMatchObject({ ok: true });
  });
  it("evaluate/rank never throw on hostile spec or items", () => {
    const hostile = new Proxy({}, { get() { throw new Error("boom"); }, getPrototypeOf() { throw new Error("boom"); }, ownKeys() { throw new Error("boom"); } });
    expect(evaluate(hostile as never, item([]))).toMatchObject({ status: "invalid_input" });
    expect(evaluate(spec(), hostile as never)).toMatchObject({ status: "invalid_input" });
    const r = rank(hostile as never, [item([]), hostile as never, 5 as never, null as never]);
    expect(r.ranked).toEqual([]);
    expect(r.unrankable).toHaveLength(4);
    expect(r.unrankable.every((e) => e.outcome.status === "invalid_input")).toBe(true);
  });
  it("malformed datums are an unrankable invalid_input, not a throw", () => {
    for (const data of [[null], [5], ["x"], [{}], [{ nutrient: "magnesium" }], [[]]]) {
      expect(evaluate(spec(), { ...item([]), data: data as never })).toMatchObject({ status: "invalid_input", detail: "item_datum_invalid" });
    }
    const r = rank(spec(), [{ ...item([]), data: [null] as never }, item([dat("magnesium", 30, P100), dat("sodium", 10, P100)], { id: "ok" })]);
    expect(r.ranked.map((e) => e.id)).toEqual(["ok"]);
    expect(r.unrankable).toHaveLength(1);
  });
  it("common basis prefers the basis whose weakest verification is strongest", () => {
    const s = spec({ numerator: nut("protein"), denominator: nut("energy"), requires: { verification: "verified" } });
    const data = [
      dat("protein", 20, P100, "verified"), dat("protein", 6, SV, "verified"),
      dat("energy", 400, P100, "estimated"), dat("energy", 120, SV, "verified"),
    ];
    const o = evaluate(s, item(data));
    expect(o).toMatchObject({ status: "computable", basis: "per_serving", verification: "verified" });
    expect(val(o)).toBeCloseTo(6 / 120, 12);
  });
});
