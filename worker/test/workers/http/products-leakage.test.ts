import { beforeEach, describe, expect, it } from "vitest";
import type { CreateSearchResponse, GetProductResponse, RecentQueriesResponse } from "@valuescope/contracts";
import { DAY, harness, leakScan, openPeriod, poisonedDb, rawDb, resetDb, rows, seedJob, seedSearch, setFlags, T0 } from "./http-fixtures";

const PID = "asin:US:B0ABC12345";

async function seedProduct(source: "usda_fdc" | "listing_embedded", confidence: string, verified: 0 | 1): Promise<void> {
  const nid = `${source}:${source === "usda_fdc" ? "777" : PID}`;
  await rows(
    `INSERT INTO products (product_id, marketplace, identity_kind, identity_confidence, asin, asin_source, title, brand, product_url, image_url, gtin,
       packaging_json, first_seen_at, last_seen_at, metadata_fetched_at, latest_price_minor, latest_list_price_minor, latest_currency, latest_availability,
       latest_price_state, latest_observed_at, latest_snapshot_id)
     VALUES (?1, 'US', 'asin', 'high', 'B0ABC12345', 'record_field', 'Whey 5 lb', 'Acme', 'https://www.amazon.com/dp/B0ABC12345', NULL, '00012345678905',
       NULL, ?2, ?2, ?2, 4999, 5999, 'USD', 'in_stock', 'verified', ?2, 'snap_CANARYxxxxxxxxxxxxxx')`,
    PID, T0 - DAY,
  );
  for (let i = 0; i < 32; i++) {
    await rows(
      `INSERT INTO price_observations (product_id, observed_at, snapshot_id, currency, price_minor, availability, price_state)
       VALUES (?1, ?2, 'snap_CANARYxxxxxxxxxxxxxx', 'USD', ?3, 'in_stock', 'verified')`,
      PID, T0 - (i + 1) * DAY, 4000 + i,
    );
  }
  await rows(
    `INSERT INTO nutrition_records (nutrition_id, source, source_ref, basis_kind, serving_amount, serving_unit, serving_household_text, protein_g, calories_kcal,
       fat_g, carbs_g, fiber_g, sugar_g, sodium_mg, fetched_at, expires_at, extraction_method)
     VALUES (?1, ?2, 'CANARY_ref', 'per_serving', 31, 'g', '1 scoop (31 g)', 24.123, 120, 1.5, 3, NULL, 1, 50, ?3, ?4, NULL)`,
    nid, source, T0 - DAY, T0 + 90 * DAY,
  );
  await rows(
    `INSERT INTO nutrition_matches (product_id, nutrition_id, source, method, score, confidence, verified, matched_name, matched_brand, matcher_version, matched_at, expires_at)
     VALUES (?1, ?2, ?3, ?4, 100, ?5, ?6, 'Whey', 'Acme', 'CANARY_matcher', ?7, ?8)`,
    PID, nid, source, source === "usda_fdc" ? "barcode_exact" : "listing_embedded", confidence, verified, T0 - DAY, T0 + 90 * DAY,
  );
}

beforeEach(async () => {
  await resetDb();
  await openPeriod();
});

describe("GET /api/products/{id}", () => {
  it("allowlist projection: verified match => verified fields; unrounded numbers; history newest first, max 30; no internal ids", async () => {
    const h = harness();
    await seedProduct("usda_fdc", "verified", 1);
    const r = await h.call(`/api/products/${encodeURIComponent(PID)}`);
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
    expect(await leakScan(r)).toBe("");
    const b = (await r.json()) as GetProductResponse;
    expect(Object.keys(b).sort()).toEqual(["nutrition", "nutritionFacts", "price", "priceHistory", "product"]);
    expect(b.product).toEqual({
      productId: PID, marketplace: "US", asin: "B0ABC12345", identityConfidence: "high", title: "Whey 5 lb", brand: "Acme", imageUrl: null,
      productUrl: "https://www.amazon.com/dp/B0ABC12345", page: null, position: 0,
    });
    expect(b.price).toMatchObject({ amountMinor: 4999, listPriceMinor: 5999, currency: "USD", state: "verified", freshness: "fresh" });
    expect(b.nutrition).toMatchObject({ source: "usda_fdc", sourceRef: null, method: "barcode_exact", matchConfidence: "verified", verified: true, proteinGPerBasis: 24.123 });
    expect(b.nutritionFacts?.proteinG).toEqual({ state: "verified", value: 24.123, provenance: { source: "usda_fdc", method: "barcode_exact", observedAt: new Date(T0 - DAY).toISOString(), ref: null } });
    expect(b.nutritionFacts?.fiberG).toEqual({ state: "missing", reason: null });
    expect(b.nutritionFacts?.serving).toEqual({ quantity: { value: 31, unit: "g" }, householdText: "1 scoop (31 g)", piecesPerServing: null });
    expect(b.priceHistory).toHaveLength(30);
    expect(b.priceHistory[0]).toEqual({ observedAt: new Date(T0 - DAY).toISOString(), amountMinor: 4000, currency: "USD", availability: "in_stock" });
    expect(JSON.stringify(b)).not.toMatch(/00012345678905|777|record_field/);
  });

  it("listing_embedded is never verified, even if the stored row claims it", async () => {
    const h = harness();
    await seedProduct("listing_embedded", "high", 0);
    const b = (await (await h.call(`/api/products/${PID}`)).json()) as GetProductResponse;
    expect(b.nutrition).toMatchObject({ verified: false, matchConfidence: "high" });
    expect(b.nutritionFacts?.proteinG).toMatchObject({ state: "unverified", why: "low_match_confidence" });
  });

  it("404 for unknown and malformed ids", async () => {
    const h = harness();
    expect((await h.call(`/api/products/${PID}`)).status).toBe(404);
    expect((await h.call("/api/products/asin:US:short")).status).toBe(404);
  });
});

describe("GET /api/recent-queries", () => {
  it("only queries with a completed search, at most 20, public shape", async () => {
    const h = harness();
    for (let i = 0; i < 23; i++) await seedSearch({ query: `query ${String(i).padStart(2, "0")}` });
    await seedSearch({ query: "never finished", status: "queued", asOf: null });
    const r = await h.call("/api/recent-queries");
    expect(r.status).toBe(200);
    const b = (await r.json()) as RecentQueriesResponse;
    expect(b.queries).toHaveLength(20);
    expect(b.queries.some((q) => q.query === "never finished")).toBe(false);
    expect(Object.keys(b.queries[0]!).sort()).toEqual(["lastRequestedAt", "marketplace", "query", "requestCount"]);
  });
});

describe("leakage and per-request statement budget", () => {
  it("malicious extra columns on every row and provider-looking keys in the stored blob never reach any response", async () => {
    const h = harness({}, poisonedDb(rawDb));
    const fresh = await seedSearch({ query: "protein bars", canary: true });
    const stale = await seedSearch({ query: "old bars", asOf: T0 - 10 * DAY, canary: true });
    const prev = await seedSearch({ query: "refresh bars", asOf: T0 - 10 * DAY, canary: true });
    const active = await seedSearch({ query: "refresh bars", status: "fetching", asOf: null, previous: prev });
    await seedJob(active, { status: "waiting", last_error_code: "snapshot_failed", last_error_at: T0 - 5, next_attempt_at: T0 + 5000, snapshot_id: "snap_CANARYxxxxxxxxxxxxxx" });
    await seedProduct("usda_fdc", "verified", 1);
    await setFlags(false, false);
    const responses = [
      await h.call(`/api/searches/${fresh}`),
      await h.call(`/api/searches/${stale}`),
      await h.call(`/api/searches/${active}`),
      await h.post({ query: "protein bars" }),
      await h.post({ query: "old bars" }),
      await h.post({ query: "refresh bars" }),
      await h.post({ query: "brand new" }),
      await h.call(`/api/products/${PID}`),
      await h.call("/api/recent-queries"),
      await h.call("/api/health"),
    ];
    for (const r of responses) {
      expect(r.status).toBeLessThan(500);
      expect(await leakScan(r)).toBe("");
    }
  });

  it("every public request stays within 20 D1 statements", async () => {
    const h = harness();
    const prev = await seedSearch({ query: "protein bars", asOf: T0 - 10 * DAY, pages: 2, productsTotal: 3 });
    h.stats.set("US|protein bars", { curated: false, requestsSinceScrape: 9 });
    const counts: Record<string, number> = {};
    const go = async (name: string, p: Promise<Response>) => {
      const r = await p;
      expect(r.status, name).toBeLessThan(500);
      counts[name] = h.lastCount;
    };
    await go("get stale multipage", h.call(`/api/searches/${prev}`));
    await go("post refresh", h.post({ query: "protein bars", pages: 2 }));
    const created = (await rows<{ search_id: string }>("SELECT search_id FROM searches WHERE previous_search_id = ?1", prev))[0]!.search_id;
    await go("get refreshing", h.call(`/api/searches/${created}`));
    await go("post attach", h.post({ query: "protein bars", pages: 2 }));
    await go("post create", h.post({ query: "brand new" }));
    await rows("UPDATE budget_periods SET ceiling = 10 WHERE provider = 'fake'");
    await go("post 429 capacity", h.post({ query: "another new" }));
    await go("recent", h.call("/api/recent-queries"));
    for (const [k, n] of Object.entries(counts)) expect(n, `${k}: ${n}`).toBeLessThanOrEqual(20);
    expect(counts["post refresh"]).toBeGreaterThan(5);
    expect(((await (await h.call(`/api/searches/${created}`)).json()) as CreateSearchResponse).results?.servedFrom).toBe("previous_search");
  });
});
