// M31 end to end on the local migrated D1: SYNTHETIC capsule / tablet / softgel / gummy label bundle -> ingestLabelBundle -> D1 ->
// real HTTP GET /api/searches/{id}/metrics. Count servings rank in same-basis nutrient ratios; everything else keeps M29 semantics.
// No network, no provider.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MetricItemResult, MetricRankingResponse } from "@valuescope/contracts";
import { ingestLabelBundle } from "../../../src/db/label-ingest";
import { harness, openPeriod, rawDb, seedSearch } from "./http-fixtures";
import { addProduct, addProviderMatches, addToSearch, clock, LEGACY, resetM29, USDA_ONLY } from "./m29-fixtures";
import { C, COUNT_IDS, countBundle, v2 } from "./m31-fixtures";

let SID = "";
let fetchSpy: ReturnType<typeof vi.spyOn>;
const ALL = [...COUNT_IDS, USDA_ONLY, LEGACY];

beforeEach(async () => {
  await resetM29();
  await openPeriod();
  fetchSpy = vi.spyOn(globalThis, "fetch");
  for (const id of ALL) await addProduct(id, 1000, 500); // priced, verified net mass: still blocked by the label gate
  await addProviderMatches();
  SID = await seedSearch({ blob: false, status: "complete", query: "m31 count servings" });
  await addToSearch(SID, ALL);
  await ingestLabelBundle(rawDb, clock, countBundle());
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

const metrics = async (q: string): Promise<MetricRankingResponse> => {
  const r = await harness().call(`/api/searches/${SID}/metrics?${q}`, {});
  expect(r.status).toBe(200);
  return (await r.json()) as MetricRankingResponse;
};
const find = (b: MetricRankingResponse, id: string): MetricItemResult => [...b.ranked, ...b.unrankable].find((x) => x.productId === id) as MetricItemResult;
const codes = (b: MetricRankingResponse, id: string): string[] => find(b, id).reasons.map((r) => r.code);
const order = (b: MetricRankingResponse): string[] => b.ranked.map((x) => x.productId);

describe("count servings rank in same-basis nutrient ratios", () => {
  it("vitamin_d / calcium: capsule, tablet, softgel and gummy rank; the g serving still ranks; unparsed counts stay incompatible", async () => {
    const b = await metrics("numerator=vitamin_d&denominator=calcium");
    // C3 10/10 = 1, C2 50/250 = 0.2, C7 45/300 = 0.15, C5 (1.2 g serving) 20/200 = 0.1, C1 25/500 = 0.05
    expect(order(b)).toEqual([C(3), C(2), C(7), C(5), C(1)]);
    expect(b.ranked.map((x) => x.value)).toEqual([1, 0.2, 0.15, 0.1, 0.05]);
    for (const x of b.ranked) {
      expect(x.verification).toBe("unverified");
      for (const o of x.operands) expect(o).toMatchObject({ source: "label_extraction", verification: "unverified", basis: "per_serving" });
    }
    expect(find(b, C(1)).operands.map((o) => o.amount)).toEqual([25, 500]);
    expect(codes(b, C(4))).toEqual(["incompatible_basis"]); // "2-3 tablets": no count identity
    expect(codes(b, C(6))).toEqual(["incompatible_basis"]); // "two tablets"
    expect(codes(b, USDA_ONLY)).toEqual(["no_nutrition_match"]);
    expect(codes(b, LEGACY)).toEqual(["no_nutrition_match"]);
    expect(b.counts).toEqual({ ranked: 5, unrankable: 4, total: ALL.length });
  });

  it("epa / dha: the capsule ranks; the softgel without DHA is missing_denominator", async () => {
    const b = await metrics("numerator=epa&denominator=dha");
    expect(order(b)).toEqual([C(1)]);
    expect(b.ranked[0]?.value).toBe(1.5);
    expect(codes(b, C(3))).toEqual(["missing_denominator"]);
    expect(codes(b, USDA_ONLY)).toEqual(["no_nutrition_match"]);
  });

  it("magnesium / sodium: capsule ranks, tablet with 0 mg sodium is zero_denominator, unparsed count incompatible", async () => {
    const b = await metrics("numerator=magnesium&denominator=sodium");
    expect(order(b)).toEqual([C(1)]);
    expect(b.ranked[0]?.value).toBe(10);
    expect(codes(b, C(2))).toEqual(["zero_denominator"]);
    expect(find(b, C(2)).value).toBeNull();
    expect(codes(b, C(4))).toEqual(["incompatible_basis"]);
    expect(codes(b, C(7))).toEqual(["missing_numerator", "missing_denominator"]); // gummy: neither on the label
    expect(codes(b, USDA_ONLY)).toEqual(["no_nutrition_match"]); // USDA magnesium 300 / sodium 100 never used
  });

  it("a v2 bundle (source_key) ranks the same", async () => {
    const before = await metrics("numerator=vitamin_d&denominator=calcium");
    await ingestLabelBundle(rawDb, clock, v2());
    const after = await metrics("numerator=vitamin_d&denominator=calcium");
    expect(order(after)).toEqual(order(before));
    expect(after.ranked.map((x) => x.value)).toEqual(before.ranked.map((x) => x.value));
  });
});

describe("price and package operands stay blocked for count servings", () => {
  it("nutrient / price, price / net_mass and nutrient / net_mass never rank and carry the gate's codes", async () => {
    const mp = await metrics("numerator=vitamin_d&denominator=price");
    expect(mp.counts.ranked).toBe(0);
    for (const id of [C(1), C(2), C(3), C(7)]) expect(codes(mp, id)).toEqual(["unverifiable"]);
    expect(codes(mp, USDA_ONLY)).toEqual(["no_nutrition_match", "unverifiable"]);
    const pp = await metrics("numerator=price&denominator=net_mass_g");
    expect(pp.counts.ranked).toBe(0);
    for (const id of ALL) expect(codes(pp, id)).toEqual(["unverifiable", "package_quantity_unverified"]);
    const mm = await metrics("numerator=calcium&denominator=net_mass_g");
    expect(mm.counts.ranked).toBe(0);
    for (const id of [C(1), C(2)]) expect(codes(mm, id)).toEqual(["package_quantity_unverified"]);
    for (const b of [mp, pp, mm]) for (const x of b.unrankable) {
      expect(x.value).toBeNull();
      expect(x.operands.every((o) => o.amount === null && o.verification === null)).toBe(true);
    }
  });

  it("the body never carries source keys, hashes or internal ids", async () => {
    await ingestLabelBundle(rawDb, clock, v2());
    const r = await harness().call(`/api/searches/${SID}/metrics?numerator=vitamin_d&denominator=calcium`, {});
    const text = await r.text();
    expect(text).not.toMatch(/source_key|sourceKey|label_extraction:|image_sha256|bundle_hash|[0-9a-f]{64}|m31-synthetic/);
  });
});
