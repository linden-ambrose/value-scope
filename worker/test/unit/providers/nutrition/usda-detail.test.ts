// M17: bounded USDA branded-label gap-fill. Fixture = trimmed real U1 capture (almonds fdc 2642417). Variants named SYNTHETIC.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { EpochMs } from "@valuescope/contracts";
import type { NutrientKey } from "../../../../src/internal/nutrient-rows";
import { normalizeGtin } from "../../../../src/domain/gtin";
import { mapUsdaLabelNutrients, rowsToDatums } from "../../../../src/providers/nutrition/nutrient-map";
import { createCallBudget } from "../../../../src/providers/nutrition/call-budget";
import { createUsdaProvider, gapFillUsdaFood, needsUsdaDetail, parseUsdaFood } from "../../../../src/providers/nutrition/usda";
import type { UsdaFood } from "../../../../src/providers/nutrition/usda";
import { fakeHttp, NOT_ABORTED, query, respond, SENTINEL_KEY } from "./helpers";
import type { Responder } from "./helpers";
import type { HttpClient } from "../../../../src/providers/http-types";
import type { CallBudget } from "../../../../src/internal/providers";

const DETAIL = JSON.parse(readFileSync("test/fixtures/m17-usda-detail.json", "utf8")) as Record<string, unknown>;
const g = normalizeGtin("079893162140");
if (!g.ok) throw new Error("fixture gtin");
const GT = g.gtin;
const NOW = () => 1_700_000_000_000;
const detailBody = (o: Record<string, unknown> = {}) => JSON.stringify({ ...DETAIL, ...o });

/** SYNTHETIC search record for the almonds GTIN: fat only (no protein) on a g basis unless overridden. */
const searchRec = (o: Record<string, unknown> = {}) => ({
  fdcId: 2642417, dataType: "Branded", description: "ALMONDS", brandName: "O ORGANICS", gtinUpc: "079893162140",
  servingSizeUnit: "GRM", foodNutrients: [{ nutrientId: 1004, value: 50, unitName: "G" }], ...o,
});
const searchBody = (rec: Record<string, unknown> = searchRec()) => JSON.stringify({ foods: [rec] });

function setup(rec: Record<string, unknown>, detail: (n: number) => ReturnType<Responder> = () => respond(200, detailBody())) {
  const http = fakeHttp((req, n) => (req.method === "GET" ? detail(n) : respond(200, searchBody(rec))));
  const p = createUsdaProvider({ http, getApiKey: () => SENTINEL_KEY, now: NOW });
  const details = () => http.requests.filter((r) => r.method === "GET");
  return { http, p, details };
}
const run = async (p: ReturnType<typeof setup>["p"], gtins = [GT], budget: CallBudget = createCallBudget(3), signal = NOT_ABORTED) => {
  const r = await p.lookup(query(gtins), budget, signal);
  if (!r.ok) throw new Error("expected ok");
  return r.value;
};
const baseline = async (rec: Record<string, unknown>) => {
  // the no-enrichment result: same search, detail never answers usefully (deep-compared against failures)
  const { p } = setup(rec, () => "transport_error");
  return run(p);
};
const obsOf = (c: Awaited<ReturnType<typeof run>>[number], k: string) => c.facts.nutrients?.find((o) => o.nutrientKey === k);

describe("M17 trigger: no detail call", () => {
  it("no exact-GTIN match", async () => {
    const { p, details } = setup(searchRec({ gtinUpc: "036000291452" }));
    await run(p);
    expect(details()).toHaveLength(0);
  });
  it("match already has basis AND protein", async () => {
    const { p, details } = setup(searchRec({ foodNutrients: [{ nutrientId: 1003, value: 20, unitName: "G" }] }));
    await run(p);
    expect(details()).toHaveLength(0);
  });
  it("a verified zero protein counts as protein", async () => {
    const { p, details } = setup(searchRec({ foodNutrients: [{ nutrientId: 1003, value: 0, unitName: "G" }, { nutrientId: 1004, value: 1, unitName: "G" }] }));
    await run(p);
    expect(details()).toHaveLength(0);
  });
  it("budget denied for the detail (budget of 1 covers only the search)", async () => {
    const { p, details } = setup(searchRec());
    const out = await run(p, [GT], createCallBudget(1));
    expect(details()).toHaveLength(0);
    expect(out).toHaveLength(1);
    expect(obsOf(out[0] as never, "protein")).toBeUndefined();
  });
  it("aborted before the detail call", async () => {
    const sig = { aborted: false } as { aborted: boolean };
    const http = fakeHttp((req) => {
      sig.aborted = true; // aborts while the search is answered
      return respond(200, searchBody());
    });
    const p = createUsdaProvider({ http, getApiKey: () => SENTINEL_KEY, now: NOW });
    const r = await p.lookup(query([GT]), createCallBudget(3), sig as never);
    expect(r.ok).toBe(true);
    expect(http.requests.filter((x) => x.method === "GET")).toHaveLength(0);
  });
});

describe("M17 fix cycle", () => {
  it("L2: a throwing budget.reserve for the detail is a denial; candidates unchanged", async () => {
    const base = await baseline(searchRec());
    let n = 0;
    const budget: CallBudget = { maxCalls: 3, reserve: async () => { if (++n > 1) throw new Error("counter down"); return true; } };
    const { p, details } = setup(searchRec());
    expect(await run(p, [GT], budget)).toEqual(base);
    expect(details()).toHaveLength(0);
  });
  it("L3: an invalid/trace protein row means no detail call; no protein row at all still triggers", () => {
    const f = parseUsdaFood(searchRec());
    if (f === null) throw new Error("food");
    const withProtein = (state: "invalid" | "trace"): UsdaFood => ({
      ...f, facts: { ...f.facts, nutrients: [{ nutrientKey: "protein", state, amount: null, unit: null, sourceNutrientId: "1003", originalName: null, originalValue: null, originalUnit: null, qualifier: null, note: null }] },
    });
    expect(needsUsdaDetail(withProtein("invalid"))).toBe(false);
    expect(needsUsdaDetail(withProtein("trace"))).toBe(false);
    expect(needsUsdaDetail(f)).toBe(true);
  });
  it("L1: an implausible converted amount becomes an invalid row, never a huge number", async () => {
    const { p } = setup(searchRec(), () => respond(200, detailBody({ servingSize: 1e-298 })));
    const c = (await run(p))[0];
    expect(c === undefined ? undefined : obsOf(c, "protein")).toMatchObject({ state: "invalid", amount: null, note: "label_converted_implausible" });
    const all = c?.facts.nutrients ?? [];
    expect(all.every((o) => o.amount === null || o.amount < 1e300)).toBe(true);
  });
  it("L1-b: a present label value that underflows to 0 after conversion becomes invalid; search rows are kept", async () => {
    // SYNTHETIC: 5e-324 g per 1000 g serving -> 5e-325 g/100 g, which underflows to 0 in IEEE-754
    const body = detailBody({ servingSize: 1000, labelNutrients: { protein: { value: 5e-324 } } });
    const c = (await run(setup(searchRec(), () => respond(200, body)).p))[0];
    expect(c === undefined ? undefined : obsOf(c, "protein")).toMatchObject({ state: "invalid", amount: null, note: "label_converted_implausible" });
    expect(c === undefined ? undefined : obsOf(c, "fat")).toMatchObject({ state: "present", amount: 50 });
    expect((c?.facts.nutrients ?? []).every((o) => o.state !== "present" || (o.amount !== null && o.amount > 0))).toBe(true);
  });
  it("M1: basis-unknown search keeps its legacy amounts; only null-amount keys are gap-filled", async () => {
    const rec = searchRec({ servingSizeUnit: "OZ", foodNutrients: [{ nutrientId: 1003, value: 21.43, unitName: "G" }] });
    const c = (await run(setup(rec).p))[0];
    if (c === undefined) throw new Error("candidate");
    expect(c.facts.basis).toEqual({ kind: "per_100g" });
    expect(c.facts.amounts.proteinG).toBe(21.43);
    expect(obsOf(c, "protein")).toBeUndefined(); // the verified search amount is not shadowed by an approximate label row
    expect(obsOf(c, "potassium")?.amount).toBeCloseTo(466.6666667, 6);
    expect(obsOf(c, "fat")?.amount).toBeCloseTo(50, 9); // fat amount was null in the search
  });
});

describe("M17 one detail call", () => {
  it("exactly one GET, key only in the header, URL has no key", async () => {
    const { p, details, http } = setup(searchRec());
    await run(p);
    const d = details();
    expect(d).toHaveLength(1);
    expect(d[0]?.url).toBe("https://api.nal.usda.gov/fdc/v1/food/2642417?format=full");
    expect(d[0]?.headers).toEqual({ "x-api-key": SENTINEL_KEY });
    expect(http.requests.every((r) => !r.url.includes(SENTINEL_KEY))).toBe(true);
  });
  it("search + detail stays within MAX_CALLS_PER_PRODUCT (3): GTIN search matched on the first query, then detail", async () => {
    const budget = createCallBudget(3);
    const { p, http } = setup(searchRec());
    await run(p, [GT], budget);
    expect(http.requests.length).toBeLessThanOrEqual(3);
  });
  it("failed detail is never retried", async () => {
    const { p, details } = setup(searchRec(), () => respond(500, "x"));
    await run(p);
    expect(details()).toHaveLength(1);
  });
});

describe("M17 any detail failure => candidates identical to no enrichment", () => {
  const cases: [string, (n: number) => ReturnType<Responder>][] = [
    ["non-2xx", () => respond(500, "err")],
    ["404", () => respond(404, "{}")],
    ["transport error / timeout", () => "transport_error"],
    ["invalid JSON", () => respond(200, "{nope")],
    ["fdcId mismatch", () => respond(200, detailBody({ fdcId: 999 }))],
    ["dataType not Branded", () => respond(200, detailBody({ dataType: "Foundation" }))],
    ["GTIN mismatch", () => respond(200, detailBody({ gtinUpc: "036000291452" }))],
    ["GTIN missing", () => respond(200, detailBody({ gtinUpc: null }))],
  ];
  for (const [name, d] of cases) {
    it(name, async () => {
      const base = await baseline(searchRec());
      const { p, details } = setup(searchRec(), d);
      expect(await run(p)).toEqual(base);
      expect(details()).toHaveLength(1);
    });
  }
  it("a throwing http client does not fail the lookup", async () => {
    const http: HttpClient = { request: (req) => (req.method === "GET" ? Promise.reject(new Error("boom")) : Promise.resolve({ ok: true, value: respond(200, searchBody()) })) };
    const r = await createUsdaProvider({ http, getApiKey: () => SENTINEL_KEY, now: NOW }).lookup(query([GT]), createCallBudget(3), NOT_ABORTED);
    expect(r.ok).toBe(true);
  });
});

describe("M17 almonds label gap-fill (real U1 label, 30 g serving)", () => {
  it("converts per 100 g at full precision, approximate, note, label provenance", async () => {
    const { p } = setup(searchRec());
    const c = (await run(p))[0];
    if (c === undefined) throw new Error("candidate");
    const protein = obsOf(c, "protein");
    expect(protein).toMatchObject({ state: "present", unit: "g", qualifier: "approximate", note: "label_per_serving_converted", sourceNutrientId: "label:protein", originalValue: 6, originalUnit: "g" });
    expect(protein?.amount).toBeCloseTo(20, 9);
    expect(obsOf(c, "potassium")?.amount).toBeCloseTo(466.6666667, 6);
    expect(obsOf(c, "energy")?.amount).toBeCloseTo(566.6666667, 6);
    expect(obsOf(c, "energy")?.originalValue).toBe(170);
    expect(obsOf(c, "sodium")).toMatchObject({ state: "zero", amount: 0, qualifier: "approximate" });
    expect(obsOf(c, "vitamin_d")).toMatchObject({ state: "invalid", note: "label_unit_ambiguous", amount: null });
    expect(c.facts.basis).toEqual({ kind: "per_100g" });
  });
  it("search rows and legacy amounts never replaced; no duplicate keys", async () => {
    const rec = searchRec({ foodNutrients: [{ nutrientId: 1004, value: 50, unitName: "G" }, { nutrientId: 1093, value: 7, unitName: "MG" }] });
    const base = await baseline(rec);
    const c = (await run(setup(rec).p))[0];
    const b = base[0];
    if (c === undefined || b === undefined) throw new Error("candidate");
    expect(c.facts.amounts).toEqual(b.facts.amounts);
    for (const k of ["fat", "sodium"]) expect(obsOf(c, k)).toEqual(obsOf(b, k));
    expect(obsOf(c, "sodium")?.amount).toBe(7); // label sodium 0 did not replace the search row
    const keys = (c.facts.nutrients ?? []).map((n) => n.nutrientKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(c.facts.amounts.proteinG).toBeNull(); // legacy amounts are not filled from the label
  });
  it("resulting datum is 'estimated', never verified", async () => {
    const c = (await run(setup(searchRec()).p))[0];
    if (c === undefined) throw new Error("candidate");
    const rows = (c.facts.nutrients ?? []).map((o) => ({ ...o, nutritionId: c.facts.nutritionId, nutrientKey: o.nutrientKey as NutrientKey }));
    const datums = rowsToDatums(rows, { kind: "per_100g" }, "usda_fdc", 0 as EpochMs, "verified");
    const prot = datums.find((d) => d.nutrient === "protein");
    expect(prot?.verification).toBe("estimated");
    expect(prot?.state).toBe("present");
  });
  it("mismatched serving unit (ml label vs g basis) => no label rows, candidates unchanged", async () => {
    const base = await baseline(searchRec());
    const { p } = setup(searchRec(), () => respond(200, detailBody({ servingSizeUnit: "MLT" })));
    expect(await run(p)).toEqual(base);
  });
  it("invalid serving size (0, negative, string, missing) => unchanged when the basis already exists", async () => {
    const base = await baseline(searchRec());
    for (const servingSize of [0, -5, "30", null]) {
      const { p } = setup(searchRec(), () => respond(200, detailBody({ servingSize })));
      expect(await run(p)).toEqual(base);
    }
  });
});

describe("M17 basis from the detail", () => {
  const unknownRec = () => searchRec({ servingSizeUnit: "OZ" });
  it("basis-unknown search + detail g => basis per_100g set, label rows added", async () => {
    const base = await baseline(unknownRec());
    expect(base[0]?.facts.basis).toBeNull();
    const c = (await run(setup(unknownRec()).p))[0];
    expect(c?.facts.basis).toEqual({ kind: "per_100g" });
    expect(c?.facts.basisIssue).toBeNull();
    expect(c === undefined ? undefined : obsOf(c, "protein")?.amount).toBeCloseTo(20, 9);
  });
  it("basis-unknown + detail ml => per_100ml (ml serving)", async () => {
    const c = (await run(setup(unknownRec(), () => respond(200, detailBody({ servingSizeUnit: "MLT" }))).p))[0];
    expect(c?.facts.basis).toEqual({ kind: "per_100ml" });
  });
  it("basis-unknown + detail unit missing/unknown => unchanged", async () => {
    const base = await baseline(unknownRec());
    for (const servingSizeUnit of [undefined, "OZ", "", null]) {
      const { p } = setup(unknownRec(), () => respond(200, detailBody({ servingSizeUnit })));
      expect(await run(p)).toEqual(base);
    }
  });
});

describe("gapFillUsdaFood (pure)", () => {
  const food = (): UsdaFood => {
    const f = parseUsdaFood(searchRec());
    if (f === null) throw new Error("food");
    return f;
  };
  it("returns null for non-object bodies and does not mutate the input", () => {
    const f = food();
    const copy = JSON.stringify(f);
    expect(gapFillUsdaFood(f, "[]")).toBeNull();
    expect(gapFillUsdaFood(f, "null")).toBeNull();
    expect(gapFillUsdaFood(f, detailBody())).not.toBeNull();
    expect(JSON.stringify(f)).toBe(copy);
  });
});

describe("M17 label unit fail-closed (mapUsdaLabelNutrients)", () => {
  const ctx = { nutritionId: "usda_fdc:1", basis: "per_serving", servingSize: 30 } as const;
  const one = (label: unknown, k: string) => mapUsdaLabelNutrients(label, ctx).find((r) => r.nutrientKey === k);
  it("vitaminD is invalid label_unit_ambiguous for any value", () => {
    for (const value of [0, 5, 400]) expect(one({ vitaminD: { value } }, "vitamin_d")).toMatchObject({ state: "invalid", amount: null, note: "label_unit_ambiguous" });
    expect(one({ vitaminD: 5 }, "vitamin_d")).toMatchObject({ state: "invalid", note: "label_unit_ambiguous" });
    expect(one({ vitaminD: { value: null } }, "vitamin_d")).toBeUndefined(); // missing stays missing
  });
  it("wrapper unit agreeing with the implied unit is accepted (mcg == ug)", () => {
    expect(one({ protein: { value: 6, unit: "g" } }, "protein")).toMatchObject({ state: "present", amount: 6 });
    expect(one({ protein: { value: 6, unit: " G " } }, "protein")).toMatchObject({ state: "present", amount: 6 });
    expect(one({ sodium: { value: 5, unit: "mg" } }, "sodium")).toMatchObject({ state: "present", amount: 5 });
  });
  it("wrapper unit conflict => invalid label_unit_conflict", () => {
    expect(one({ protein: { value: 6, unit: "mg" } }, "protein")).toMatchObject({ state: "invalid", amount: null, note: "label_unit_conflict" });
    expect(one({ sodium: { value: 5, unit: "g" } }, "sodium")).toMatchObject({ state: "invalid", note: "label_unit_conflict" });
    expect(one({ protein: { value: 6, unit: null } }, "protein")).toMatchObject({ state: "invalid", note: "label_unit_conflict" });
  });
  it("any other extra wrapper key => invalid label_wrapper_unrecognized", () => {
    expect(one({ protein: { value: 6, dailyValue: 12 } }, "protein")).toMatchObject({ state: "invalid", amount: null, note: "label_wrapper_unrecognized" });
    expect(one({ protein: { value: 6, unit: "g", extra: 1 } }, "protein")).toMatchObject({ state: "invalid", note: "label_wrapper_unrecognized" });
  });
});
