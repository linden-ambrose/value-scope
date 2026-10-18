// M16 end to end with REAL public-domain source values (m14/m16 provider evidence), no prices anywhere:
// real USDA parsers (Branded via the provider over a mock transport; Foundation / SR Legacy via parseUsdaReferenceFood)
// -> persistLookupOutcomes -> materialiseSearch -> GET /api/searches/{id}/metrics. No network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CurrencyCode, EpochMs, Gtin14, MetricItemResult, MetricRankingResponse, NutritionFacts, ProductId } from "@valuescope/contracts";
import { materialiseSearch, persistLookupOutcomes } from "../../../src/db/nutrition";
import type { LookupOutcome, MatchWrite } from "../../../src/db/nutrition";
import { DEFAULT_FRESHNESS_POLICY } from "../../../src/domain/freshness";
import type { ProviderSignal } from "../../../src/internal/providers";
import type { HttpClient, HttpRequest } from "../../../src/providers/http-types";
import { createCallBudget } from "../../../src/providers/nutrition/call-budget";
import { createUsdaProvider, parseUsdaReferenceFood } from "../../../src/providers/nutrition/usda";
import { REAL_FOODS } from "../../unit/helpers/real-profiles";
import { harness, rawDb, resetDb, seedSearch, T0, DAY } from "./http-fixtures";
import { ungatedMetrics } from "./ungated-metrics";

const SIG = { aborted: false } as ProviderSignal;
const NOW = (T0 - DAY) as EpochMs;
const PID = {
  spinach: "asin:US:B0RSPINACH", almonds: "asin:US:B0RALMOND1", oj: "asin:US:B0RORANGE1", seeds: "asin:US:B0RPUMPKIN", pending: "asin:US:B0RPENDING", nomatch: "asin:US:B0RNOMATCH",
} as const;
const food = (id: string) => REAL_FOODS.find((f) => f.demoId === id) as (typeof REAL_FOODS)[number];

function transport(): HttpClient & { requests: HttpRequest[] } {
  const requests: HttpRequest[] = [];
  const byQuery: Record<string, unknown> = { almonds: food("demo-almonds").raw, "orange juice": food("demo-orange-juice").raw };
  return {
    requests,
    request(req: HttpRequest) {
      requests.push(req);
      const q = (JSON.parse(req.body ?? "{}") as { query: string }).query;
      const f = byQuery[q];
      return Promise.resolve({ ok: true as const, value: { status: 200, body: JSON.stringify({ foods: f === undefined ? [] : [f] }), retryAfterMs: null } });
    },
  };
}

async function addProduct(id: string, title: string, lookupStatus: string): Promise<void> {
  const packaging = JSON.stringify({
    packCount: { state: "missing", reason: null }, unitNetQuantity: { state: "missing", reason: null }, totalNetQuantity: { state: "missing", reason: null },
    servingsPerPackage: { state: "missing", reason: null }, pieceCount: { state: "missing", reason: null }, cues: [],
  });
  await rawDb.prepare(
    `INSERT INTO products (product_id, marketplace, identity_kind, identity_confidence, asin, asin_source, title, brand, first_seen_at, last_seen_at,
       metadata_fetched_at, latest_price_minor, latest_currency, latest_availability, latest_price_state, latest_observed_at, packaging_json)
     VALUES (?1, 'US', 'asin', 'high', ?2, 'record_field', ?3, NULL, ?4, ?4, ?4, NULL, NULL, 'unknown', 'missing', NULL, ?5)`,
  ).bind(id, id.slice(-10), title, NOW, packaging).run();
  await rawDb.prepare(`INSERT INTO nutrition_lookups (product_id, updated_at, round, attempts, status, lease_until, wake_at)
                       VALUES (?1, ?2, 1, 1, ?3, ?4, ?4)`).bind(id, NOW, lookupStatus, T0 + 3_600_000).run();
}
async function addToSearch(searchId: string, ids: readonly string[]): Promise<void> {
  let pos = 1;
  for (const id of ids) {
    await rawDb.prepare(`INSERT INTO search_products (search_id, position, product_id, page, position_on_page, attribution, snapshot_id)
                         VALUES (?1, ?2, ?3, NULL, NULL, 'none', 'snap_x')`).bind(searchId, pos++, id).run();
  }
}
const matchOf = (productId: string, f: NutritionFacts): MatchWrite => ({
  productId: productId as ProductId, nutritionId: f.nutritionId, source: f.source, method: "fuzzy_title_brand",
  score: 90, confidence: "high", matchedName: f.name, matchedBrand: f.brand, matchedAt: NOW, expiresAt: (NOW + 30 * DAY) as EpochMs,
});
async function persist(productId: string, facts: NutritionFacts): Promise<void> {
  const outcome: LookupOutcome = { kind: "matched", productId: productId as ProductId, facts, match: matchOf(productId, facts), noMatchNextAttemptAt: (NOW + 7 * DAY) as EpochMs };
  const res = await persistLookupOutcomes(rawDb, { now: () => NOW }, [outcome]);
  expect(res[0]).toMatchObject({ status: "matched", nutrientsWritten: true });
}
async function viaProvider(productId: string, text: string, http: HttpClient): Promise<NutritionFacts> {
  const provider = createUsdaProvider({ http, getApiKey: () => "sk_test_SENTINEL_0123456789abcdef", now: () => NOW as number });
  const r = await provider.lookup({ productId: productId as ProductId, title: text, brand: null, gtins: [] as Gtin14[] }, createCallBudget(3), SIG);
  if (!r.ok) throw new Error(`lookup failed: ${r.error.code}`);
  const facts = r.value[0]?.facts as NutritionFacts;
  await persist(productId, facts);
  return facts;
}
function viaReference(productId: string, demoId: string): Promise<void> {
  const p = parseUsdaReferenceFood(food(demoId).raw);
  if (p === null) throw new Error("reference food not parsed");
  return persist(productId, { ...p.facts, fetchedAt: NOW, expiresAt: (NOW + 90 * DAY) as EpochMs });
}

let http: ReturnType<typeof transport>;
let fetchSpy: ReturnType<typeof vi.spyOn>;
let SID = "";
let facts: { almonds: NutritionFacts; oj: NutritionFacts };

beforeEach(async () => {
  for (const t of ["search_products", "nutrition_nutrients", "nutrition_lookups"]) await rawDb.prepare(`DELETE FROM ${t}`).run();
  await resetDb();
  fetchSpy = vi.spyOn(globalThis, "fetch");
  http = transport();
  await addProduct(PID.spinach, "Spinach, raw", "in_progress");
  await addProduct(PID.almonds, "Almonds (branded)", "in_progress");
  await addProduct(PID.oj, "Orange juice (branded beverage)", "in_progress");
  await addProduct(PID.seeds, "Pumpkin seed kernels, dried", "in_progress");
  await addProduct(PID.pending, "Not yet looked up", "in_progress");
  await addProduct(PID.nomatch, "No match anywhere", "in_progress");
  await viaReference(PID.spinach, "demo-spinach");
  await viaReference(PID.seeds, "demo-pumpkin-seeds");
  facts = { almonds: await viaProvider(PID.almonds, "almonds", http), oj: await viaProvider(PID.oj, "orange juice", http) };
  await persistLookupOutcomes(rawDb, { now: () => NOW }, [
    { kind: "no_match", productId: PID.nomatch as ProductId, nextAttemptAt: (NOW + 7 * DAY) as EpochMs },
  ]);
  SID = await seedSearch({ blob: false, status: "complete", query: "real foods" });
  await addToSearch(SID, [PID.spinach, PID.almonds, PID.oj, PID.seeds, PID.pending, PID.nomatch]);
  const m = await materialiseSearch(rawDb, { now: () => T0 as EpochMs }, SID, { policy: DEFAULT_FRESHNESS_POLICY, expectedCurrency: "USD" as CurrencyCode, rankingVersion: "r1" });
  expect(m.materialised).toBe(true);
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

const route = async (q: string): Promise<MetricRankingResponse> => {
  const r = await harness().call(`/api/searches/${SID}/metrics?${q}`, {});
  expect(r.status).toBe(200);
  return (await r.json()) as MetricRankingResponse;
};
// M29: the route is label-gated (these USDA / OFF-matched products have no label evidence, so nothing ranks there; see the
// gate test below). The engine golden values over the real sources are asserted on the ungated engine view (same read model).
const metrics = async (q: string): Promise<MetricRankingResponse> => ungatedMetrics(rawDb, SID, q, T0);
const val = (b: MetricRankingResponse, id: string): number | null | undefined => b.ranked.find((x) => x.productId === id)?.value;
const reasons = (b: MetricRankingResponse, id: string): string[] => b.unrankable.find((x) => x.productId === id)?.reasons.map((r) => r.code) ?? [];
const order = (xs: readonly MetricItemResult[]): string[] => xs.map((x) => x.productId);

describe("real-source pipeline (no prices)", () => {
  it("M29 route gate: no product has label evidence, so the route ranks nothing and never uses the USDA values", async () => {
    for (const q of ["numerator=magnesium&denominator=sodium", "numerator=energy&denominator=protein", "numerator=protein&denominator=price"]) {
      const b = await route(q);
      expect(b.counts.ranked).toBe(0);
      for (const u of b.unrankable) {
        expect(u.value).toBeNull();
        expect(u.reasons[0]?.code).toBe("no_nutrition_match");
      }
    }
  });

  it("goes through the mock transport for the two branded foods only; bases follow the real units", () => {
    expect(http.requests).toHaveLength(2);
    expect(facts.almonds.basis).toEqual({ kind: "per_100g" });
    expect(facts.oj.basis).toEqual({ kind: "per_100ml" }); // servingSizeUnit 'ml'
    expect(facts.oj.amounts).toMatchObject({ proteinG: 0.83, caloriesKcal: 46, sodiumMg: 0 });
  });

  it("magnesium / sodium (mg per mg): pumpkin seeds 592/7 = 84.571, spinach 92.9/111 = 0.837; almonds and OJ lack magnesium", async () => {
    const b = await metrics("numerator=magnesium&denominator=sodium");
    expect(b.metric).toMatchObject({ unit: "mg per mg", direction: "higher_is_better" });
    expect(order(b.ranked)).toEqual([PID.seeds, PID.spinach]);
    expect(val(b, PID.seeds)).toBeCloseTo(592 / 7, 9);
    expect(val(b, PID.spinach)).toBeCloseTo(92.9 / 111, 9);
    expect(b.ranked[0]?.operands.map((o) => [o.key, o.amount, o.unit, o.basis])).toEqual([["magnesium", 592, "mg", "per_100g"], ["sodium", 7, "mg", "per_100g"]]);
    expect(reasons(b, PID.almonds)).toEqual(["missing_numerator"]);
    expect(reasons(b, PID.oj)).toEqual(["missing_numerator"]);
  });

  it("calories per protein (lower is better): spinach 26.6/2.85, seeds 559/30.2, almonds 567/20, OJ 46/0.83 (per_100ml ranks too)", async () => {
    const b = await metrics("numerator=energy&denominator=protein");
    expect(b.metric).toMatchObject({ unit: "kcal per g", direction: "lower_is_better" });
    expect(order(b.ranked)).toEqual([PID.spinach, PID.seeds, PID.almonds, PID.oj]);
    expect(val(b, PID.spinach)).toBeCloseTo(26.6 / 2.85, 9); // energy from nutrient id 2047
    expect(val(b, PID.seeds)).toBeCloseTo(559 / 30.2, 9);
    expect(val(b, PID.almonds)).toBeCloseTo(28.35, 9);
    expect(val(b, PID.oj)).toBeCloseTo(46 / 0.83, 9);
    // a ratio of two nutrients of the SAME item is basis-independent: the per_100ml item is ranked, and its operands say per_100ml
    expect(b.ranked.find((x) => x.productId === PID.oj)?.operands.every((o) => o.basis === "per_100ml")).toBe(true);
    expect(b.ranked.every((x) => x.value !== null && x.rank !== null)).toBe(true);
  });

  it("potassium per calorie: spinach 582/26.6, OJ 188/46, seeds 809/559, almonds 467/567", async () => {
    const b = await metrics("numerator=potassium&denominator=energy");
    expect(b.metric.unit).toBe("mg per kcal");
    expect(order(b.ranked)).toEqual([PID.spinach, PID.oj, PID.seeds, PID.almonds]);
    expect(val(b, PID.spinach)).toBeCloseTo(582 / 26.6, 9);
    expect(val(b, PID.oj)).toBeCloseTo(188 / 46, 9);
    expect(val(b, PID.seeds)).toBeCloseTo(809 / 559, 9);
    expect(val(b, PID.almonds)).toBeCloseTo(467 / 567, 9);
  });

  it("price denominator: every item unrankable with price_unavailable and no numeric value", async () => {
    const b = await metrics("numerator=protein&denominator=price");
    expect(b.ranked).toHaveLength(0);
    expect(b.unrankable).toHaveLength(6);
    for (const u of b.unrankable) {
      expect(u.value).toBeNull();
      expect(u.rank).toBeNull();
      expect(u.reasons.map((r) => r.code)).toContain("price_unavailable");
    }
    expect(b.notices.map((n) => n.code)).toContain("no_priced_products");
  });

  it("lookup not yet resolved => nutrition_pending; a settled no_match => no_nutrition_match (never conflated)", async () => {
    const b = await metrics("numerator=energy&denominator=protein");
    expect(reasons(b, PID.pending)).toEqual(["nutrition_pending"]);
    expect(reasons(b, PID.nomatch)).toEqual(["no_nutrition_match"]);
    expect(b.unrankable.find((x) => x.productId === PID.pending)?.reasons[0]?.message).toMatch(/still being looked up/i);
    expect(b.counts).toEqual({ ranked: 4, unrankable: 2, total: 6 });
    expect(b.notices.map((n) => n.code)).toContain("partial_nutrition"); // the settled no_match still raises it
  });

  it("per_100ml beverage against a mass denominator is never silently combined (net_mass_g)", async () => {
    const b = await metrics("numerator=protein&denominator=net_mass_g");
    // no package weight exists anywhere in the evidence: nothing is ranked, nothing is guessed
    expect(b.ranked).toHaveLength(0);
    for (const u of b.unrankable) expect(u.value).toBeNull();
    // observed: package_quantity_unverified (no package size in evidence); the per_100ml basis is never converted to mass
    expect(reasons(b, PID.oj)).toEqual(["package_quantity_unverified"]);
    expect(reasons(b, PID.pending)).toEqual(["nutrition_pending", "package_quantity_unverified"]);
  });
});
