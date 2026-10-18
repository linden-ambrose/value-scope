// M15 end to end on the local migrated D1: USDA fixture (m14-provider-evidence.json) -> real USDA provider parser over a mock
// transport -> persistLookupOutcomes -> materialiseSearch -> GET /api/searches/{id}/metrics, /api/metrics/registry and the
// additive GET /api/products/{id} `nutrients`. No network, no live provider.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CurrencyCode, EpochMs, GetProductResponse, Gtin14, MetricItemResult, MetricRankingResponse, MetricRegistryResponse, NutritionFacts, ProductId,
} from "@valuescope/contracts";
import evidence from "../../fixtures/m14-provider-evidence.json";
import { materialiseSearch, persistLookupOutcomes } from "../../../src/db/nutrition";
import type { LookupOutcome, MatchWrite } from "../../../src/db/nutrition";
import { DEFAULT_FRESHNESS_POLICY } from "../../../src/domain/freshness";
import type { ProviderSignal } from "../../../src/internal/providers";
import type { HttpClient, HttpRequest } from "../../../src/providers/http-types";
import { createCallBudget } from "../../../src/providers/nutrition/call-budget";
import { createUsdaProvider } from "../../../src/providers/nutrition/usda";
import { harness, rawDb, resetDb, seedSearch, T0, DAY } from "./http-fixtures";
import { ungatedMetrics } from "./ungated-metrics";

const SIG = { aborted: false } as ProviderSignal;
const NOW = (T0 - DAY) as EpochMs; // data fetched / observed a day before "now"
const prov = { source: "amazon_listing", method: "structured_field", observedAt: NOW, ref: null };
const packaging = (grams: number | null): string => JSON.stringify({
  packCount: { state: "verified", value: 1, provenance: prov },
  unitNetQuantity: grams === null ? { state: "missing", reason: null } : { state: "verified", value: { value: grams, unit: "g" }, provenance: prov },
  totalNetQuantity: { state: "missing", reason: null }, servingsPerPackage: { state: "missing", reason: null },
  pieceCount: { state: "missing", reason: null }, cues: [],
});

const usdaRows = evidence.usda as Array<Record<string, unknown>>;
const byQuery = (q: string) => usdaRows.find((r) => r["query"] === q) as Record<string, unknown>;
// Real-shaped fixture foodNutrients; the dataType/serving unit are rebuilt as the Branded per-100 g shape the provider parses.
const rebuilt = (src: Record<string, unknown>, fdcId: number, description: string) => ({
  fdcId, description, dataType: "Branded", servingSize: 100, servingSizeUnit: "GRM", foodNutrients: src["foodNutrients"],
});
const FOODS = {
  spinach: rebuilt(byQuery("Foundation spinach raw"), 1999632, "Spinach, raw"),
  almonds: { ...byQuery("Branded almonds"), description: "Almonds" },
  bananas: rebuilt(byQuery("SR Legacy bananas raw"), 173944, "Bananas, raw"),
};

function mockTransport(): HttpClient & { requests: HttpRequest[] } {
  const requests: HttpRequest[] = [];
  return {
    requests,
    request(req: HttpRequest) {
      requests.push(req);
      const text = (JSON.parse(req.body ?? "{}") as { query: string }).query;
      const food = (FOODS as Record<string, unknown>)[text];
      return Promise.resolve({ ok: true as const, value: { status: 200, body: JSON.stringify({ foods: food === undefined ? [] : [food] }), retryAfterMs: null } });
    },
  };
}

const PID = {
  spinach: "asin:US:B0SPINACH1", almonds: "asin:US:B0ALMOND01", bananas: "asin:US:B0BANANA01", noPrice: "asin:US:B0NOPRICE1",
  legacy: "asin:US:B0LEGACY01", spinach2: "asin:US:B0SPINACH2", bananas2: "asin:US:B0BANANA02",
} as const;

async function addProduct(id: string, title: string, price: number | null, grams: number | null): Promise<void> {
  await rawDb.prepare(
    `INSERT INTO products (product_id, marketplace, identity_kind, identity_confidence, asin, asin_source, title, brand, first_seen_at, last_seen_at,
       metadata_fetched_at, latest_price_minor, latest_currency, latest_availability, latest_price_state, latest_observed_at, packaging_json)
     VALUES (?1, 'US', 'asin', 'high', ?2, 'record_field', ?3, 'Acme', ?4, ?4, ?4, ?5, ?6, 'in_stock', ?7, ?8, ?9)`,
  ).bind(id, id.slice(-10), title, NOW, price, price === null ? null : "USD", price === null ? "missing" : "verified", price === null ? null : NOW, packaging(grams)).run();
  await rawDb.prepare(`INSERT INTO nutrition_lookups (product_id, updated_at, round, attempts, status, lease_until, wake_at)
                       VALUES (?1, ?2, 1, 1, 'in_progress', ?3, ?3)`).bind(id, NOW, T0 + 3_600_000).run();
}
async function addToSearch(searchId: string, ids: readonly string[]): Promise<void> {
  let pos = 1;
  for (const id of ids) {
    await rawDb.prepare(`INSERT INTO search_products (search_id, position, product_id, page, position_on_page, attribution, snapshot_id)
                         VALUES (?1, ?2, ?3, NULL, NULL, 'none', 'snap_x')`).bind(searchId, pos++, id).run();
  }
}
const matchOf = (productId: string, f: { nutritionId: string; source: string; name: string | null; brand: string | null }): MatchWrite => ({
  productId: productId as ProductId, nutritionId: f.nutritionId as MatchWrite["nutritionId"], source: f.source as MatchWrite["source"], method: "fuzzy_title_brand",
  score: 90, confidence: "high", matchedName: f.name, matchedBrand: f.brand, matchedAt: NOW, expiresAt: (NOW + 30 * DAY) as EpochMs,
});

let transport: ReturnType<typeof mockTransport>;
let fetchSpy: ReturnType<typeof vi.spyOn>;
let S1 = "";
let S2 = "";

async function lookupAndPersist(productId: string, text: string): Promise<NutritionFacts> {
  const provider = createUsdaProvider({ http: transport, getApiKey: () => "sk_test_SENTINEL_0123456789abcdef", now: () => NOW as number });
  const r = await provider.lookup({ productId: productId as ProductId, title: text, brand: null, gtins: [] as Gtin14[] }, createCallBudget(3), SIG);
  if (!r.ok) throw new Error(`lookup failed: ${r.error.code}`);
  const facts = r.value[0]?.facts as NutritionFacts;
  const outcome: LookupOutcome = { kind: "matched", productId: productId as ProductId, facts, match: matchOf(productId, facts), noMatchNextAttemptAt: (NOW + 7 * DAY) as EpochMs };
  const res = await persistLookupOutcomes(rawDb, { now: () => NOW }, [outcome]);
  expect(res[0]).toMatchObject({ status: "matched", nutrientsWritten: true });
  return facts;
}
async function reuse(productId: string, facts: NutritionFacts): Promise<void> {
  await persistLookupOutcomes(rawDb, { now: () => NOW }, [
    { kind: "matched", productId: productId as ProductId, facts: null, match: matchOf(productId, facts), noMatchNextAttemptAt: (NOW + 7 * DAY) as EpochMs },
  ]);
}

beforeEach(async () => {
  for (const t of ["search_products", "nutrition_nutrients", "nutrition_lookups"]) await rawDb.prepare(`DELETE FROM ${t}`).run();
  await resetDb();
  fetchSpy = vi.spyOn(globalThis, "fetch");
  transport = mockTransport();

  await addProduct(PID.spinach, "Spinach 200 g", 200, 200);
  await addProduct(PID.almonds, "Almonds 400 g", 500, 400);
  await addProduct(PID.bananas, "Bananas 500 g", 120, 500);
  await addProduct(PID.noPrice, "Spinach no price", null, 200);
  await addProduct(PID.legacy, "Legacy protein", 1000, 500);
  await addProduct(PID.spinach2, "Spinach unpriced", null, null);
  await addProduct(PID.bananas2, "Bananas unpriced", null, null);

  const spinach = await lookupAndPersist(PID.spinach, "spinach");
  const almonds = await lookupAndPersist(PID.almonds, "almonds");
  const bananas = await lookupAndPersist(PID.bananas, "bananas");
  await reuse(PID.noPrice, spinach);
  await reuse(PID.spinach2, spinach);
  await reuse(PID.bananas2, bananas);
  void almonds;
  // legacy record: columns only, no nutrition_nutrients rows
  await rawDb.prepare(
    `INSERT INTO nutrition_records (nutrition_id, source, source_ref, basis_kind, protein_g, calories_kcal, fat_g, carbs_g, fiber_g, sugar_g, sodium_mg, fetched_at, expires_at)
     VALUES ('usda_fdc:legacy1', 'usda_fdc', 'legacy1', 'per_100g', 25, 400, 10, 20, NULL, NULL, NULL, ?1, ?2)`,
  ).bind(NOW, NOW + 90 * DAY).run();
  await reuse(PID.legacy, { nutritionId: "usda_fdc:legacy1", source: "usda_fdc", name: null, brand: null } as unknown as NutritionFacts);

  S1 = await seedSearch({ blob: false, status: "complete", query: "greens and nuts" });
  await addToSearch(S1, [PID.spinach, PID.almonds, PID.bananas, PID.noPrice, PID.legacy]);
  S2 = await seedSearch({ blob: false, status: "complete", query: "unpriced greens" });
  await addToSearch(S2, [PID.spinach2, PID.bananas2]);
  for (const s of [S1, S2]) {
    const m = await materialiseSearch(rawDb, { now: () => T0 as EpochMs }, s, { policy: DEFAULT_FRESHNESS_POLICY, expectedCurrency: "USD" as CurrencyCode, rankingVersion: "r1" });
    expect(m.materialised).toBe(true);
  }
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled(); // nothing in the pipeline or the handlers touched the network
  fetchSpy.mockRestore();
});

const get = async (h: ReturnType<typeof harness>, path: string, headers: Record<string, string> = {}) => h.call(path, { headers });
const metrics = async (h: ReturnType<typeof harness>, sid: string, q: string): Promise<MetricRankingResponse> => {
  const r = await get(h, `/api/searches/${sid}/metrics?${q}`);
  expect(r.status).toBe(200);
  return (await r.json()) as MetricRankingResponse;
};
const ids = (xs: readonly MetricItemResult[]): string[] => xs.map((x) => x.productId);
// M29: the route is label-gated (no product here has label evidence => nothing ranks); the golden USDA engine values below are
// asserted on the ungated engine view (same read model), and the gate itself on the route.
const engine = async (sid: string, q: string): Promise<MetricRankingResponse> => ungatedMetrics(rawDb, sid, q, T0);

describe("pipeline fixtures", () => {
  it("reached the provider only through the mock transport (3 lookups), never fetch", () => {
    expect(transport.requests).toHaveLength(3);
    for (const r of transport.requests) expect(r.url).toBe("https://api.nal.usda.gov/fdc/v1/foods/search");
  });
});

describe("GET /api/searches/{id}/metrics golden values", () => {
  it("magnesium_per_sodium (mg per mg): bananas 27/1, spinach 92.9/111; almonds and legacy are unrankable", async () => {
    const h = harness();
    const gated = await metrics(h, S1, "numerator=magnesium&denominator=sodium");
    expect(h.lastCount).toBeLessThanOrEqual(7); // M29: + the label_evidence read
    expect(gated.counts).toEqual({ ranked: 0, unrankable: 5, total: 5 }); // M29 gate: USDA / legacy matches never rank
    expect(gated.unrankable.every((x) => x.reasons.map((r) => r.code).join() === "no_nutrition_match")).toBe(true);
    const b = await engine(S1, "numerator=magnesium&denominator=sodium");
    expect(b.metric).toMatchObject({ numerator: "magnesium", denominator: "sodium", direction: "higher_is_better", unit: "mg per mg" });
    expect(b.ranked[0]?.productId).toBe(PID.bananas);
    expect(ids(b.ranked).sort()).toEqual([PID.bananas, PID.noPrice, PID.spinach].sort()); // spinach and its unpriced twin tie
    const val = (id: string) => b.ranked.find((x) => x.productId === id)?.value;
    expect(val(PID.bananas)).toBeCloseTo(27, 9);
    expect(val(PID.spinach)).toBeCloseTo(92.9 / 111, 9); // 0.83693...
    expect(val(PID.noPrice)).toBeCloseTo(92.9 / 111, 9);
    expect(b.ranked.every((x) => x.rank !== null && x.operands.length === 2 && x.operands.every((o) => o.unit === "mg"))).toBe(true);
    expect(ids(b.unrankable).sort()).toEqual([PID.almonds, PID.legacy].sort());
    expect(b.counts).toEqual({ ranked: 3, unrankable: 2, total: 5 });
    expect(b.notices.map((n) => n.code)).toContain("partial_nutrition");
  });

  it("calories_per_protein (kcal per g, lower is better): spinach 26.6/2.85, legacy 400/25, almonds 567/20, bananas 89/1.09", async () => {
    const b = await engine(S1, "numerator=energy&denominator=protein");
    expect(b.metric).toMatchObject({ direction: "lower_is_better", unit: "kcal per g" });
    const val = (id: string) => b.ranked.find((x) => x.productId === id)?.value as number;
    expect(val(PID.spinach)).toBeCloseTo(26.6 / 2.85, 9); // 9.3333...
    expect(val(PID.legacy)).toBeCloseTo(16, 9); // legacy columns only, no nutrient rows
    expect(val(PID.almonds)).toBeCloseTo(28.35, 9);
    expect(val(PID.bananas)).toBeCloseTo(89 / 1.09, 9); // 81.651...
    const values = b.ranked.map((x) => x.value as number);
    expect(values).toEqual([...values].sort((a, c) => a - c)); // ascending: lower is better
    expect(b.ranked[0]?.rank).toBe(1);
    expect(b.counts.ranked).toBe(5);
  });

  it("direction override flips the order and limit truncates a section", async () => {
    const b = await engine(S1, "numerator=energy&denominator=protein&direction=higher_is_better&limit=2");
    expect(b.ranked).toHaveLength(2);
    expect(b.ranked[0]?.productId).toBe(PID.bananas);
    expect(b.counts.ranked).toBe(5);
  });

  it("magnesium_per_dollar (mg per USD): only priced products with a known package rank; no-price is price_unavailable", async () => {
    const h = harness();
    const gated = await metrics(h, S1, "numerator=magnesium&denominator=price");
    expect(gated.counts.ranked).toBe(0); // M29 gate: price operands are blocked for every item (no verified offer linkage)
    expect(gated.unrankable.every((x) => x.reasons.map((r) => r.code).join() === "no_nutrition_match,unverifiable" && x.value === null)).toBe(true);
    const b = await engine(S1, "numerator=magnesium&denominator=price");
    expect(b.metric.unit).toBe("mg per USD");
    const val = (id: string) => b.ranked.find((x) => x.productId === id)?.value as number;
    expect(val(PID.bananas)).toBeCloseTo((27 * 5) / 1.2, 9); // 135 mg / $1.20 = 112.5
    expect(val(PID.spinach)).toBeCloseTo((92.9 * 2) / 2, 9); // 185.8 mg / $2.00 = 92.9
    expect(ids(b.ranked)).toEqual([PID.bananas, PID.spinach]);
    const np = b.unrankable.find((x) => x.productId === PID.noPrice);
    expect(np?.status).toBe("unrankable");
    expect(np?.reasons.map((r) => r.code)).toContain("price_unavailable");
    expect(np?.value).toBeNull();
    expect(b.unrankable.find((x) => x.productId === PID.almonds)?.reasons.map((r) => r.code)).toContain("missing_numerator");
    expect(JSON.stringify(b.ranked[0])).toContain('"amount":135');
  });

  it("nutrient-to-nutrient ranking works when no product has a price", async () => {
    const b = await engine(S2, "numerator=magnesium&denominator=sodium");
    expect(ids(b.ranked)).toEqual([PID.bananas2, PID.spinach2]);
    expect(b.notices.map((n) => n.code)).not.toContain("no_priced_products");
    const p = await engine(S2, "numerator=magnesium&denominator=price");
    expect(p.counts.ranked).toBe(0);
    expect(p.notices.map((n) => n.code)).toContain("no_priced_products");
    expect(p.unrankable.every((u) => u.reasons.some((r) => r.code === "price_unavailable"))).toBe(true);
  });
});

describe("results_truncated boundary", () => {
  async function bigSearch(n: number): Promise<string> {
    const sid = await seedSearch({ blob: false, status: "complete", query: `big ${n}` });
    const pids: string[] = [];
    for (let i = 0; i < n; i++) {
      const id = `asin:US:B0BIG${String(i).padStart(5, "0")}`;
      await addProduct(id, `Big ${i}`, 100, 100);
      pids.push(id);
    }
    await addToSearch(sid, pids);
    return sid;
  }
  const noticeCodes = async (sid: string): Promise<string[]> => {
    const b = await metrics(harness(), sid, "numerator=protein&denominator=price&limit=100");
    return b.notices.map((n) => n.code);
  };

  it("exactly 100 products: no results_truncated", async () => {
    expect(await noticeCodes(await bigSearch(100))).not.toContain("results_truncated");
  });

  it("101 products: results_truncated, 100 items considered, <= 4 statements", async () => {
    const sid = await bigSearch(101);
    const h = harness();
    const r = await get(h, `/api/searches/${sid}/metrics?numerator=protein&denominator=price&limit=100`);
    expect(r.status).toBe(200);
    const b = (await r.json()) as MetricRankingResponse;
    expect(b.notices.map((n) => n.code)).toContain("results_truncated");
    expect(b.counts.total).toBe(100);
    expect(h.lastCount).toBeLessThanOrEqual(4);
  });
});

describe("validation and routing", () => {
  it.each([
    ["numerator=magnesium"], ["numerator=bogus&denominator=sodium"], ["numerator=magnesium&denominator=magnesium"],
    ["numerator=magnesium&denominator=sodium&x=1"], ["numerator=magnesium&denominator=sodium&__proto__=x"], ["numerator=magnesium&numerator=protein&denominator=sodium"],
    ["numerator=magnesium&denominator=sodium&direction=up"], ["numerator=magnesium&denominator=sodium&limit=0"], ["numerator=magnesium&denominator=sodium&limit=101"],
  ])("%s => 400 invalid_request", async (q) => {
    const h = harness();
    const r = await get(h, `/api/searches/${S1}/metrics?${q}`);
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: { code: string } }).error.code).toBe("invalid_request");
    expect(h.lastCount).toBe(0);
  });

  it("404 for a malformed id and an unknown search; 503 retryable while queued; 404 when failed; 405 for non-GET", async () => {
    const h = harness();
    const q = "numerator=magnesium&denominator=sodium";
    expect((await get(h, `/api/searches/srch_short/metrics?${q}`)).status).toBe(404);
    expect((await get(h, `/api/searches/srch_aaaaaaaaaaaaaaaaaaaa/metrics?${q}`)).status).toBe(404);
    const queued = await seedSearch({ status: "queued", asOf: null, query: "q1" });
    const r = await get(h, `/api/searches/${queued}/metrics?${q}`);
    expect(r.status).toBe(503);
    expect(r.headers.get("Retry-After")).toBe("5");
    const failed = await seedSearch({ status: "failed", asOf: null, query: "q2" });
    expect((await get(h, `/api/searches/${failed}/metrics?${q}`)).status).toBe(404);
    for (const path of [`/api/searches/${S1}/metrics?${q}`, "/api/metrics/registry"]) {
      const m = await h.call(path, { method: "POST" });
      expect(m.status).toBe(405);
      expect(m.headers.get("Allow")).toBe("GET");
    }
  });
});

describe("ETag", () => {
  it("304 on If-None-Match; changes with numerator/denominator, direction, limit and underlying data", async () => {
    const h = harness();
    const path = `/api/searches/${S1}/metrics?numerator=magnesium&denominator=sodium`;
    const r1 = await get(h, path);
    const e1 = r1.headers.get("ETag") as string;
    expect(e1).toMatch(/^"/);
    expect(r1.headers.get("Cache-Control")).toBe("no-store");
    const same = await get(h, path, { "If-None-Match": e1 });
    expect(same.status).toBe(304);
    expect(same.headers.get("ETag")).toBe(e1);
    expect(await same.text()).toBe("");
    const tag = async (q: string) => (await get(h, `/api/searches/${S1}/metrics?${q}`)).headers.get("ETag");
    const others = [
      await tag("numerator=magnesium&denominator=sodium&direction=lower_is_better"),
      await tag("numerator=magnesium&denominator=sodium&limit=2"),
      await tag("numerator=sodium&denominator=magnesium"),
      await tag("numerator=energy&denominator=protein"),
    ];
    expect(new Set([e1, ...others]).size).toBe(5);
    expect((await get(h, path, { "If-None-Match": others[0] as string })).status).toBe(200);
    // M29: a USDA nutrient change no longer moves the tag (USDA data is never an operand of the label-gated route) ...
    await rawDb.prepare("UPDATE nutrition_nutrients SET amount = 30 WHERE nutrition_id = 'usda_fdc:173944' AND nutrient_key = 'magnesium'").run();
    expect((await get(h, path)).headers.get("ETag")).toBe(e1);
    // ... any underlying body change (same search version) still does: the body digest moves the tag
    await rawDb.prepare("UPDATE products SET title = 'Bananas 500 g (new title)' WHERE product_id = ?1").bind(PID.bananas).run();
    const e2 = (await get(h, path)).headers.get("ETag");
    expect(e2).not.toBe(e1);
  });

  it("GET /api/metrics/registry: static body, strong ETag, 304", async () => {
    const h = harness();
    const r = await get(h, "/api/metrics/registry");
    expect(r.status).toBe(200);
    expect(h.lastCount).toBe(0);
    const e = r.headers.get("ETag") as string;
    expect(e.startsWith("W/")).toBe(false);
    expect(r.headers.get("Cache-Control")).toBe("public, max-age=60");
    const b = (await r.json()) as MetricRegistryResponse;
    expect(b.operands.map((o) => o.key)).toEqual(["price", "net_mass_g"]);
    expect(b.nutrients.find((n) => n.key === "magnesium")).toMatchObject({ unit: "mg" });
    expect(b.presets.find((p) => p.id === "calories_per_protein")?.direction).toBe("lower_is_better");
    expect((await get(h, "/api/metrics/registry", { "If-None-Match": e })).status).toBe(304);
    expect((await get(h, "/api/metrics/registry")).headers.get("ETag")).toBe(e);
  });
});

// ---- allowlist / privacy -------------------------------------------------------------------------------------------
const SUMMARY = ["productId", "marketplace", "asin", "identityConfidence", "title", "brand", "imageUrl", "productUrl", "page", "position"];
const ALLOWED = new Set([
  "searchId", "metric", "numerator", "denominator", "direction", "unit", "label", "computedAt", "counts", "ranked", "unrankable", "total",
  "notices", "code", "message", "productId", "product", "status", "rank", "value", "verification", "operands", "reasons", "role", "key",
  "amount", "basis", "source", ...SUMMARY,
]);
function walk(v: unknown, path: string, allowed: ReadonlySet<string>, bad: string[]): void {
  if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`, allowed, bad));
  else if (v !== null && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) {
      if (!allowed.has(k)) bad.push(`${path}.${k}`);
      walk(x, `${path}.${k}`, allowed, bad);
    }
  }
}
const FORBIDDEN = /brightdata|bright_data|provider_ref|snapshot|ledger|entry_id|payload_json|matcher_version|nutrition_id|nutritionId|sk_test|token|admin|hash|budget|api[_-]?key|usda_fdc:\d/i;

describe("allowlist and privacy", () => {
  it.each([
    ["numerator=magnesium&denominator=sodium"], ["numerator=energy&denominator=protein"], ["numerator=magnesium&denominator=price"],
  ])("metrics body for %s contains only contract keys and no internal values", async (q) => {
    const h = harness();
    const r = await get(h, `/api/searches/${S1}/metrics?${q}`);
    const text = await r.text();
    const bad: string[] = [];
    walk(JSON.parse(text), "$", ALLOWED, bad);
    expect(bad).toEqual([]);
    expect(text).not.toMatch(FORBIDDEN);
    const hdr: string[] = [];
    r.headers.forEach((v, k) => hdr.push(`${k}:${v}`));
    expect(hdr.join("\n")).not.toMatch(FORBIDDEN);
  });

  it("registry body contains only contract keys", async () => {
    const h = harness();
    const bad: string[] = [];
    walk(await (await get(h, "/api/metrics/registry")).json(), "$", new Set(["nutrients", "operands", "presets", "currencies", "key", "label", "unit", "id", "numerator", "denominator", "direction"]), bad);
    expect(bad).toEqual([]);
  });
});

describe("GET /api/products/{id} nutrients (additive)", () => {
  const PRODUCT_KEYS = new Set([
    "product", "price", "nutrition", "nutritionFacts", "priceHistory", "nutrients", ...SUMMARY, "amountMinor", "currency", "listPriceMinor",
    "availability", "state", "observedAt", "freshness", "source", "sourceRef", "method", "matchConfidence", "matchScore", "verified", "matchedName",
    "basis", "proteinGPerBasis", "servingSizeText", "serving", "kind", "quantity", "value", "unit", "householdText", "piecesPerServing",
    "proteinG", "caloriesKcal", "fatG", "carbsG", "fiberG", "sugarG", "sodiumMg", "provenance", "ref", "why", "reason",
    "key", "amount", "originalName", "originalValue", "originalUnit", "approximate",
  ]);

  it("table-backed record: nutrients allowlist rows (state/amount/unit/original*/approximate/reason); legacy nutritionFacts unchanged", async () => {
    const h = harness();
    const r = await get(h, `/api/products/${PID.spinach}`);
    expect(r.status).toBe(200);
    const text = await r.text();
    const b = JSON.parse(text) as GetProductResponse;
    const bad: string[] = [];
    walk(b, "$", PRODUCT_KEYS, bad);
    expect(bad).toEqual([]);
    expect(text).not.toMatch(/sk_test|brightdata|nutrition_id|nutritionId|matcher/i);
    const mg = b.nutrients?.find((n) => n.key === "magnesium");
    expect(mg).toEqual({
      key: "magnesium", state: "present", amount: 92.9, unit: "mg", originalName: "Magnesium, Mg", originalValue: 92.9, originalUnit: "MG",
      approximate: false, reason: null,
    });
    expect(Object.keys(mg as object).sort()).toEqual(
      ["amount", "approximate", "key", "originalName", "originalUnit", "originalValue", "reason", "state", "unit"],
    );
    expect(b.nutritionFacts?.proteinG).toMatchObject({ state: "unverified", value: 2.85, why: "low_match_confidence" });
    expect(b.nutritionFacts?.sodiumMg).toMatchObject({ state: "unverified", value: 111 });
  });

  it("legacy record without nutrient rows omits the key", async () => {
    const h = harness();
    const b = (await (await get(h, `/api/products/${PID.legacy}`)).json()) as GetProductResponse;
    expect("nutrients" in b).toBe(false);
    expect(b.nutritionFacts?.proteinG).toMatchObject({ state: "unverified", value: 25 });
  });

  it("a nutrient-row read failure omits `nutrients`, logs only a bounded event, and leaks nothing", async () => {
    const SECRET = "SELECT * FROM nutrition_nutrients WHERE token=sk_test_SECRET nutrition_id usda_fdc:1";
    const failing = new Proxy(rawDb, {
      get: (t, k) => k === "prepare"
        ? (sql: string) => { if (/nutrition_nutrients/.test(sql)) throw new Error(`D1_ERROR: ${SECRET}`); return t.prepare(sql); }
        : (t as never)[k],
    });
    const events: { e: string; f: unknown }[] = [];
    const h = harness({ logger: { log: (e: string, f?: unknown) => void events.push({ e, f }) } } as never, failing as typeof rawDb);
    const r = await get(h, `/api/products/${PID.spinach}`);
    expect(r.status).toBe(200);
    const text = await r.text();
    const b = JSON.parse(text) as GetProductResponse;
    expect("nutrients" in b).toBe(false);
    expect(b.nutritionFacts).not.toBeNull();
    expect(events).toHaveLength(1);
    expect(events[0]?.e).toBe("http_product_nutrients_read_failed");
    expect(Object.keys(events[0]?.f as object).every((k) => k === "route" || k === "code")).toBe(true);
    expect((events[0]?.f as { route: string }).route).toBe("get_product");
    expect(JSON.stringify(events)).not.toMatch(/SELECT|nutrition_nutrients|sk_test|SECRET|usda_fdc|D1_ERROR/);
    expect(text).not.toMatch(/SELECT|nutrition_nutrients|sk_test|SECRET|D1_ERROR|"nutrients"/);
  });

  it("a throwing metric read maps to the 5xx error shape without leaking", async () => {
    const SECRET = "SELECT x FROM nutrition_nutrients sk_test_SECRET";
    const failing = new Proxy(rawDb, {
      get: (t, k) => k === "prepare"
        ? (sql: string) => { if (/nutrition_nutrients|search_results/.test(sql)) throw new Error(`D1_ERROR: ${SECRET}`); return t.prepare(sql); }
        : (t as never)[k],
    });
    const h = harness({}, failing as typeof rawDb);
    const r = await get(h, `/api/searches/${S1}/metrics?numerator=magnesium&denominator=price`);
    expect(r.status).toBeGreaterThanOrEqual(500);
    expect(r.status).toBeLessThan(600);
    const text = await r.text();
    expect(text).not.toMatch(/SELECT|nutrition_nutrients|search_results|sk_test|SECRET|D1_ERROR/);
    expect(Object.keys(JSON.parse(text) as object)).toEqual(["error"]);
  });

  it("a product without a nutrition match omits the key", async () => {
    await addProduct("asin:US:B0NOMATCH1", "No match", 100, null);
    const h = harness();
    const b = (await (await get(h, "/api/products/asin:US:B0NOMATCH1")).json()) as GetProductResponse;
    expect("nutrients" in b).toBe(false);
    expect(b.nutrition).toBeNull();
  });
});
