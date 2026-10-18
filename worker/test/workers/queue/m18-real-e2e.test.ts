// M18 end to end with AUTHENTIC USDA evidence (fixtures/m18-usda-evidence.json), no prices anywhere:
// handleNutritionLookup -> real createUsdaProvider (incl. M17 detail call) over a fake HttpClient -> persistLookupOutcomes -> local D1
// -> materialiseSearch -> public GET /api/searches/{id}/metrics. Products are synthetic scaffolding (ids/titles/GTIN link only).
import { beforeAll, describe, expect, it } from "vitest";
import type { CurrencyCode, EpochMs, Gtin14, MetricItemResult, MetricRankingResponse, ProductId, SearchId } from "@valuescope/contracts";
import { materialiseSearch } from "../../../src/db/nutrition";
import { DEFAULT_FRESHNESS_POLICY } from "../../../src/domain/freshness";
import { handleNutritionLookup } from "../../../src/queue/nutrition-consumer";
import type { HttpRequest } from "../../../src/providers/http-types";
import evidence from "../../fixtures/m18-usda-evidence.json";
import committed from "../../../../web/src/fixtures/m18-e2e-metrics.json";
import { harness as httpHarness, rawDb, T0 } from "../http/http-fixtures";
import { ungatedMetrics } from "../http/ungated-metrics";
import { db, delivery, fakeHttp, harness, lookupMessage, lookupRow, makeClock, matchRow, OFF_EMPTY, offProvider, ok, product, search, sections, usdaProvider } from "./nutrition-helpers";

type Food = { fdcId: number; gtinUpc: string; foodNutrients: { nutrientId: number; value: number }[] };
const R1 = (evidence as unknown as { R1_pumpkin_seeds: { foods: Food[] } }).R1_pumpkin_seeds.foods;
const R2 = (evidence as unknown as { R2_magnesium: { foods: Food[] } }).R2_magnesium.foods;
const R3 = JSON.stringify((evidence as unknown as { R3_detail_2507022: unknown }).R3_detail_2507022);
const stripZeros = (s: string): string => s.replace(/^0+/, "");
const bodyFor = (q: string): string => {
  for (const [foods, key] of [[R1, "R1"], [R2, "R2"]] as const) {
    if (foods.some((f) => stripZeros(f.gtinUpc) === stripZeros(q))) return JSON.stringify({ totalHits: foods.length, foods });
  }
  return JSON.stringify({ totalHits: 0, foods: [] });
};

// fdcId -> [synthetic title, gtin as in the evidence]
const SPEC = {
  iu: [2507022, "651433691565"], bigNa: [1882058, "722648932085"], seeds: [2608445, "799137203728"], noEnergy: [2278349, "092825756699"],
  water: [2567324, "0068274347368"], mood: [2665105, "850019179767"], basil: [2393360, "850013362035"],
} as const;
type K = keyof typeof SPEC;
const KEYS = Object.keys(SPEC) as K[];
const pid = {} as Record<K, ProductId>;
let SID = "";
const usdaReqs: HttpRequest[] = [];
const QUERIES = [
  "numerator=magnesium&denominator=sodium", "numerator=energy&denominator=protein", "numerator=potassium&denominator=energy",
  "numerator=fiber&denominator=energy", "numerator=protein&denominator=sodium", "numerator=magnesium&denominator=price",
];

beforeAll(async () => {
  const usdaHttp = fakeHttp((req) => {
    usdaReqs.push(req);
    if (req.method === "GET" && req.url.includes("/food/2507022")) return ok(R3);
    if (req.method === "POST" && req.url.includes("foods/search")) return ok(bodyFor((JSON.parse(req.body ?? "{}") as { query: string }).query));
    throw new Error(`unexpected USDA request ${req.method} ${req.url}`);
  });
  const offHttp = fakeHttp((req) => {
    if (!req.url.includes("openfoodfacts")) throw new Error(`unexpected request ${req.url}`);
    return OFF_EMPTY(req);
  });
  for (const k of KEYS) {
    const g = SPEC[k][1];
    pid[k] = await product({ gtin: g.padStart(14, "0") as Gtin14, title: `Synthetic ${k} ${SPEC[k][0]}`, brand: null });
    // the helper seeds a price; M18 has NO price data anywhere
    await db.prepare("UPDATE products SET latest_price_minor = NULL, latest_currency = NULL, latest_availability = 'unknown', latest_price_state = 'missing', latest_observed_at = NULL WHERE product_id = ?").bind(pid[k]).run();
  }
  SID = await search(KEYS.map((k) => pid[k]));
  const h = harness([usdaProvider(usdaHttp), offProvider(offHttp)], makeClock());
  const batches = [KEYS.slice(0, 4), KEYS.slice(4)];
  for (let i = 0; i < batches.length; i++) {
    const out = await handleNutritionLookup(lookupMessage(SID, batches[i]!.map((k) => pid[k]), 1, i), delivery(), h.deps);
    expect(out.kind).toBe("ack");
  }
  const m = await materialiseSearch(rawDb, { now: () => T0 as EpochMs }, SID, { policy: DEFAULT_FRESHNESS_POLICY, expectedCurrency: "USD" as CurrencyCode, rankingVersion: "m18" });
  expect(m.materialised).toBe(true);
});

const route = async (q: string): Promise<MetricRankingResponse> => {
  const r = await httpHarness().call(`/api/searches/${SID}/metrics?${q}`, {});
  expect(r.status).toBe(200);
  return (await r.json()) as MetricRankingResponse;
};
// M29: the route is label-gated (these USDA-matched products have no label evidence: nothing ranks; see the gate test). The M18
// engine golden values and the committed web snapshot (web/src/fixtures/m18-e2e-metrics.json, unchanged) are asserted on the
// ungated engine view (same read model and clock as the route).
const get = async (q: string): Promise<MetricRankingResponse> => ungatedMetrics(rawDb, SID, q, T0);

const fdcOf = (id: string): number => KEYS.map((k) => (pid[k] === id ? SPEC[k][0] : 0)).find((n) => n > 0) as number;
const byFdc = (b: MetricRankingResponse, fdc: number): MetricItemResult => [...b.ranked, ...b.unrankable].find((x) => fdcOf(x.productId) === fdc) as MetricItemResult;
const codes = (b: MetricRankingResponse, fdc: number): string[] => byFdc(b, fdc).reasons.map((r) => r.code);
const ranking = (b: MetricRankingResponse): number[] => b.ranked.map((x) => fdcOf(x.productId));
const IU = 2507022, BIGNA = 1882058, SEEDS = 2608445, NOEN = 2278349, WATER = 2567324, MOOD = 2665105, BASIL = 2393360;

describe("M18 real-data end to end (authentic USDA evidence, no prices, no network)", () => {
  it("M29 route gate: verified USDA barcode matches without label evidence never rank", async () => {
    const b = await route("numerator=magnesium&denominator=sodium");
    expect(b.counts.ranked).toBe(0);
    for (const x of b.unrankable) expect(x.reasons.map((r) => r.code)).toEqual(["no_nutrition_match"]);
  });

  it("transport: exactly one detail request (2507022 only), GTIN queries only, no key in any URL or body", () => {
    const detail = usdaReqs.filter((r) => r.method === "GET");
    expect(detail).toHaveLength(1);
    expect(detail[0]?.url).toBe("https://api.nal.usda.gov/fdc/v1/food/2507022?format=full");
    const searches = usdaReqs.filter((r) => r.method === "POST");
    expect(searches.map((r) => (JSON.parse(r.body ?? "{}") as { query: string }).query)).toEqual(
      ["651433691565", "722648932085", "799137203728", "092825756699", "068274347368", "850019179767", "850013362035"]);
    for (const r of usdaReqs) {
      expect(r.url).not.toMatch(/key|test-key/i);
      expect(r.body ?? "").not.toMatch(/test-key/);
    }
    expect(usdaReqs).toHaveLength(8);
  });

  it("every product matched by exact GTIN as verified usda_fdc; the 13-digit GTIN of 2567324 normalises to GTIN-14 and matches", async () => {
    for (const k of KEYS) {
      expect(await matchRow(pid[k])).toMatchObject({ nutrition_id: `usda_fdc:${SPEC[k][0]}`, source: "usda_fdc", method: "barcode_exact", confidence: "verified", verified: 1 });
      expect(await lookupRow(pid[k])).toMatchObject({ status: "matched" });
    }
  });

  it("persisted rows equal the authentic values in canonical units, with basis and provenance ids", async () => {
    const rec = (id: number) => db.prepare("SELECT source, source_ref, basis_kind, basis_issue, gtin FROM nutrition_records WHERE nutrition_id = ?").bind(`usda_fdc:${id}`)
      .first<{ source: string; source_ref: string; basis_kind: string | null; basis_issue: string | null; gtin: string }>();
    const nut = async (id: number) => Object.fromEntries((await db.prepare("SELECT nutrient_key, state, amount, unit, source_nutrient_id FROM nutrition_nutrients WHERE nutrition_id = ?").bind(`usda_fdc:${id}`)
      .all<{ nutrient_key: string; state: string; amount: number | null; unit: string | null; source_nutrient_id: string }>()).results.map((r) => [r.nutrient_key, r]));
    expect(await rec(SEEDS)).toEqual({ source: "usda_fdc", source_ref: "2608445", basis_kind: "per_100g", basis_issue: null, gtin: "00799137203728" });
    const seeds = await nut(SEEDS);
    expect(seeds["potassium"]).toMatchObject({ state: "present", amount: 932, unit: "mg", source_nutrient_id: "1092" });
    expect(seeds["fiber"]).toMatchObject({ state: "zero", amount: 0, unit: "g", source_nutrient_id: "1079" }); // reported 0 is zero, not absent
    expect(seeds["energy"]).toMatchObject({ state: "present", amount: 450, unit: "kcal" });
    expect(seeds["protein"]).toMatchObject({ amount: 25, unit: "g" });
    expect(seeds["sodium"]?.amount).toBeCloseTo(18, 9);
    expect(seeds["magnesium"]).toBeUndefined(); // R1 reports none: absent, never zero
    const water = await nut(WATER);
    expect((await rec(WATER))?.basis_kind).toBe("per_100ml"); // servingSizeUnit MLT
    expect((await rec(WATER))?.gtin).toBe("00068274347368");
    expect(water["magnesium"]).toMatchObject({ state: "present", amount: 23, unit: "mg", source_nutrient_id: "1090" });
    expect(water["energy"]).toMatchObject({ state: "zero", amount: 0, unit: "kcal" });
    expect(water["sodium"]).toMatchObject({ state: "zero", amount: 0, unit: "mg" });
    expect(water["potassium"]).toBeUndefined();
    expect(await rec(BASIL)).toMatchObject({ basis_kind: "per_100ml" });
    expect((await nut(BASIL))["magnesium"]).toMatchObject({ amount: 10 });
    const noen = await nut(NOEN);
    expect(noen["energy"]).toBeUndefined(); // no energy reported: absent, not zero
    expect(noen["sodium"]).toMatchObject({ state: "zero", amount: 0 });
    expect((await nut(BIGNA))["sodium"]).toMatchObject({ state: "present", amount: 4190000, unit: "mg" }); // stored as reported; the metric engine rejects it (below)
    expect((await rec(MOOD))?.basis_kind).toBe("per_100ml");
  });

  it("IU record 2507022: one detail call, still no basis, no nutrient/label rows, explicit unrankable reasons", async () => {
    expect(await db.prepare("SELECT basis_kind, basis_issue, source FROM nutrition_records WHERE nutrition_id = 'usda_fdc:2507022'").first())
      .toEqual({ basis_kind: null, basis_issue: "unknown", source: "usda_fdc" });
    expect((await db.prepare("SELECT COUNT(*) AS n FROM nutrition_nutrients WHERE nutrition_id = 'usda_fdc:2507022'").first<{ n: number }>())?.n).toBe(0);
    expect((await db.prepare("SELECT COUNT(*) AS n FROM nutrition_records WHERE source = 'label_extraction'").first<{ n: number }>())?.n).toBe(0);
    const s = await sections(SID as SearchId);
    expect(s.ranked).not.toContain(pid.iu);
    expect(s.unverified).not.toContain(pid.iu);
    expect(Object.keys(s.unrankable)).toContain(pid.iu);
    expect(s.unrankable[pid.iu]).not.toBe("?");
  });

  it("magnesium / sodium: basil 10/3, mood 15/9; zero sodium -> zero_denominator; absent magnesium -> missing_numerator; 4,190,000 mg sodium never used", async () => {
    const hi = await get("numerator=magnesium&denominator=sodium");
    expect(hi.metric).toMatchObject({ unit: "mg per mg", direction: "higher_is_better" });
    expect(ranking(hi)).toEqual([BASIL, MOOD]);
    expect(byFdc(hi, BASIL).value).toBeCloseTo(10 / 3, 9); // 10 mg Mg / 3 mg Na
    expect(byFdc(hi, MOOD).value).toBeCloseTo(15 / 9, 9); // 15 / 9
    expect(codes(hi, WATER)).toEqual(["zero_denominator"]); // 23 / 0: never infinity, never ranked
    expect(byFdc(hi, WATER).value).toBeNull();
    for (const f of [SEEDS, NOEN, IU]) expect(codes(hi, f)).toEqual(["missing_numerator"]);
    // OBSERVED: the implausible sodium (4,190,000 mg per 100 g > 100,000 mg possible) is dropped like an absent operand: both operands report missing
    expect(codes(hi, BIGNA)).toEqual(["missing_numerator", "missing_denominator"]);
    expect(hi.counts).toEqual({ ranked: 2, unrankable: 5, total: 7 });
    const lo = await get("numerator=magnesium&denominator=sodium&direction=lower_is_better");
    expect(ranking(lo)).toEqual([MOOD, BASIL]);
    expect(lo.metric.direction).toBe("lower_is_better");
    // per_100ml drinks only; operands carry basis and verification
    expect(byFdc(hi, BASIL).operands.map((o) => [o.role, o.key, o.amount, o.unit, o.basis, o.verification, o.source])).toEqual([
      ["numerator", "magnesium", 10, "mg", "per_100ml", "verified", "usda_fdc"], ["denominator", "sodium", 3, "mg", "per_100ml", "verified", "usda_fdc"]]);
    expect(byFdc(hi, WATER).operands.map((o) => [o.key, o.amount, o.verification])).toEqual([["magnesium", 23, "verified"], ["sodium", 0, "verified"]]);
  });

  it("energy / protein (lower is better): bigNa 321/21.4 = 15, seeds 450/25 = 18; zero protein -> zero_denominator; no energy -> missing_numerator; IU -> incompatible_basis", async () => {
    const lo = await get("numerator=energy&denominator=protein");
    expect(lo.metric).toMatchObject({ unit: "kcal per g", direction: "lower_is_better" });
    expect(ranking(lo)).toEqual([BIGNA, SEEDS]);
    expect(byFdc(lo, BIGNA).value).toBeCloseTo(321 / 21.4, 9); // 15
    expect(byFdc(lo, SEEDS).value).toBeCloseTo(450 / 25, 9); // 18
    for (const f of [BASIL, MOOD, WATER]) expect(codes(lo, f)).toEqual(["zero_denominator"]); // protein reported 0 (water: energy 0 / protein 0 too)
    expect(codes(lo, NOEN)).toEqual(["missing_numerator"]); // energy absent is NOT zero (zero would rank first)
    expect(codes(lo, IU)).toEqual(["incompatible_basis"]); // basis unknown: values exist in the record but are never used
    const hi = await get("numerator=energy&denominator=protein&direction=higher_is_better");
    expect(ranking(hi)).toEqual([SEEDS, BIGNA]);
  });

  it("potassium / energy: basil 12/4 = 3, mood 15/6 = 2.5 (per_100ml) rank beside seeds 932/450 = 2.0711 (per_100g); NOEN energy absent; no potassium -> missing_numerator", async () => {
    const hi = await get("numerator=potassium&denominator=energy");
    expect(hi.metric).toMatchObject({ unit: "mg per kcal", direction: "higher_is_better" });
    expect(ranking(hi)).toEqual([BASIL, MOOD, SEEDS]);
    expect(byFdc(hi, BASIL).value).toBeCloseTo(3, 9);
    expect(byFdc(hi, MOOD).value).toBeCloseTo(2.5, 9);
    expect(byFdc(hi, SEEDS).value).toBeCloseTo(932 / 450, 9);
    // cross-basis: a ratio of two nutrients of the SAME record is basis independent; per_100ml and per_100g items share one list, each operand states its basis
    expect(byFdc(hi, BASIL).operands.every((o) => o.basis === "per_100ml")).toBe(true);
    expect(byFdc(hi, SEEDS).operands.every((o) => o.basis === "per_100g")).toBe(true);
    expect(codes(hi, NOEN)).toEqual(["missing_denominator"]); // potassium 818 present, energy absent (not zero, no division)
    expect(codes(hi, WATER)).toEqual(["missing_numerator"]); // energy 0 but potassium not reported
    expect(codes(hi, BIGNA)).toEqual(["missing_numerator"]);
    expect(codes(hi, IU)).toEqual(["missing_numerator"]); // no nutrient rows at all (potassium 700 sits in a record without basis)
    const lo = await get("numerator=potassium&denominator=energy&direction=lower_is_better");
    expect(ranking(lo)).toEqual([SEEDS, MOOD, BASIL]);
  });

  it("fiber / energy: bigNa 39.3/321 = 0.1224, basil 0.2/4 = 0.05, seeds 0/450 = 0 (reported zero ranks last, a real zero)", async () => {
    const hi = await get("numerator=fiber&denominator=energy");
    expect(hi.metric.unit).toBe("g per kcal");
    expect(ranking(hi)).toEqual([BIGNA, BASIL, SEEDS]);
    expect(byFdc(hi, BIGNA).value).toBeCloseTo(39.3 / 321, 9);
    expect(byFdc(hi, BASIL).value).toBeCloseTo(0.2 / 4, 9);
    expect(byFdc(hi, SEEDS).value).toBe(0);
    expect(codes(hi, NOEN)).toEqual(["missing_denominator"]);
    expect(codes(hi, IU)).toEqual(["incompatible_basis"]);
    expect(codes(hi, WATER)).toEqual(["missing_numerator"]);
    expect(codes(hi, MOOD)).toEqual(["missing_numerator"]);
    const lo = await get("numerator=fiber&denominator=energy&direction=lower_is_better");
    expect(ranking(lo)).toEqual([SEEDS, BASIL, BIGNA]);
  });

  it("invalid operand: sodium 4,190,000 mg as a denominator is not used (protein / sodium); zero sodium -> zero_denominator", async () => {
    const hi = await get("numerator=protein&denominator=sodium");
    expect(ranking(hi)).toContain(SEEDS);
    expect(byFdc(hi, SEEDS).value).toBeCloseTo(25 / 18, 9);
    expect(byFdc(hi, BIGNA).value).toBeNull();
    expect(ranking(hi)).not.toContain(BIGNA);
    expect(codes(hi, BIGNA)).toEqual(["missing_denominator"]);
    expect(codes(hi, NOEN)).toEqual(["zero_denominator"]);
  });

  it("price metric: every item unrankable with price_unavailable, no value, no rank", async () => {
    const b = await get("numerator=magnesium&denominator=price");
    expect(b.ranked).toHaveLength(0);
    expect(b.unrankable).toHaveLength(7);
    for (const u of b.unrankable) {
      expect(u.value).toBeNull();
      expect(u.rank).toBeNull();
      expect(u.reasons.map((r) => r.code)).toContain("price_unavailable");
    }
    expect(b.notices.map((n) => n.code)).toContain("no_priced_products");
  });

  it("nothing estimated or unverified is shown as verified; ranked operands are verified usda_fdc only", async () => {
    for (const q of QUERIES) {
      const b = await get(q);
      for (const x of b.ranked) {
        expect(x.verification).toBe("verified");
        for (const o of x.operands) { expect(o.verification).toBe("verified"); expect(o.source).toBe("usda_fdc"); }
      }
      for (const x of b.unrankable) {
        expect(x.verification).toBeNull();
        for (const o of x.operands.filter((o) => o.amount === null)) expect(o.verification).toBeNull();
      }
    }
  });

  it("snapshot web/src/fixtures/m18-e2e-metrics.json is an exact drift guard (VITE_UPDATE_FIXTURES=1 regenerates)", async () => {
    const out: Record<string, unknown> = {};
    for (const q of QUERIES) {
      for (const dir of ["higher_is_better", "lower_is_better"]) {
        const b = await get(`${q}&direction=${dir}`);
        const item = (x: MetricItemResult) => ({
          fdcId: fdcOf(x.productId), title: x.product.title, status: x.status, rank: x.rank, value: x.value, unit: x.unit, verification: x.verification,
          operands: x.operands.map((o) => ({ role: o.role, key: o.key, amount: o.amount, unit: o.unit, basis: o.basis, verification: o.verification, source: o.source })),
          reasons: x.reasons.map((r) => ({ code: r.code, message: r.message })),
        });
        out[`${q}|${dir}`] = {
          metric: b.metric, counts: b.counts, notices: b.notices,
          ranked: b.ranked.map(item), unrankable: b.unrankable.map(item).sort((a, c) => a.fdcId - c.fdcId),
        };
      }
    }
    // The workers runtime has no filesystem: the committed JSON is imported and compared exactly (drift guard). To regenerate, see the Demo
    // section of docs/m18-plan.md: VITE_UPDATE_FIXTURES=1 makes this test fail on purpose with the new snapshot on one marked line.
    if ((import.meta as unknown as { env: Record<string, string> }).env["VITE_UPDATE_FIXTURES"] === "1") throw new Error(`M18SNAPSHOT:${JSON.stringify(out)}`);
    expect(out).toEqual(committed);
  });
});
