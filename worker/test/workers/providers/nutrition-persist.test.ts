// Contract tests: NutritionCandidate facts from the USDA / OFF / listing adapters (fixture HttpClients, injected reader) fed through
// db/nutrition.persistLookupOutcomes and materialiseSearch. No network: the workers global fetch guard is installed by setup.ts.
import { describe, expect, it } from "vitest";
import type { CurrencyCode, EpochMs, Gtin14, NutritionFacts, ProductId, SearchId } from "@valuescope/contracts";
import { materialiseSearch, persistLookupOutcomes, readMaterialisedResult } from "../../../src/db/nutrition";
import type { LookupOutcome, MatchWrite } from "../../../src/db/nutrition";
import { DbError } from "../../../src/db/core";
import { DEFAULT_FRESHNESS_POLICY, effectiveSearchWindow, toPublicResult } from "../../../src/domain/freshness";
import { classifyConfidence } from "../../../src/domain/matching";
import type { ConfidenceDecision } from "../../../src/domain/matching";
import type { NutritionCandidate, NutritionQuery, ProviderSignal } from "../../../src/internal/providers";
import type { HttpClient, HttpRequest, HttpResponse } from "../../../src/providers/http-types";
import { createCallBudget } from "../../../src/providers/nutrition/call-budget";
import { createListingProvider } from "../../../src/providers/nutrition/listing";
import type { ListingNutritionRow } from "../../../src/providers/nutrition/listing";
import { createOffProvider } from "../../../src/providers/nutrition/off";
import { createUsdaProvider } from "../../../src/providers/nutrition/usda";
import { count, db, insert, NOW, uid } from "../db/schema-helpers";

declare global {
  interface ImportMeta {
    glob(pattern: string | string[], opts: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
  }
}
const FIXTURES = import.meta.glob(["../../fixtures/providers/usda/*.json", "../../fixtures/providers/off/*.json"], {
  query: "?raw", import: "default", eager: true,
});
const fixture = (rel: string): string => {
  const v = FIXTURES[`../../fixtures/providers/${rel}`];
  if (v === undefined) throw new Error(`missing fixture ${rel}`);
  return v;
};

const G_WHEY = "00036000291452" as Gtin14;
const G_MILK = "00012345678905" as Gtin14;
const G_BAR = "04006381333931" as Gtin14;
const G_COLA = "05449000000996" as Gtin14;
const G_OTHER = "00049000028911" as Gtin14;
const DAY = 24 * 3_600_000;
const SIGNAL = { aborted: false } as ProviderSignal;
const clock = { now: () => NOW as EpochMs };
const CTX = { policy: DEFAULT_FRESHNESS_POLICY, expectedCurrency: "USD" as CurrencyCode, rankingVersion: "rv-persist" };

const fakeHttp = (responder: (req: HttpRequest) => HttpResponse): HttpClient => ({
  request: (req) => Promise.resolve({ ok: true, value: responder(req) }),
});
const ok = (body: string): HttpResponse => ({ status: 200, body, retryAfterMs: null });

const usdaProvider = () =>
  createUsdaProvider({ http: fakeHttp(() => ok(fixture("usda/branded-search.json"))), getApiKey: () => "test-key-not-demo-0123456789", now: () => NOW });
const offProvider = () =>
  createOffProvider({
    userAgent: "ValueScopeTest/0.0",
    now: () => NOW,
    http: fakeHttp((r) => {
      if (r.url.includes("5449000000996")) return ok(fixture("off/product-100g.json"));
      if (r.url.includes("4006381333931")) return ok(fixture("off/product-mixed.json"));
      return { status: 404, body: fixture("off/not-found.json"), retryAfterMs: null };
    }),
  } as never);

const q = (productId: ProductId, gtins: readonly Gtin14[], title: string | null = null, brand: string | null = null): NutritionQuery => ({
  productId, title, brand, gtins,
});
async function candidates(p: { lookup: (q: NutritionQuery, b: ReturnType<typeof createCallBudget>, s: ProviderSignal) => Promise<unknown> }, query: NutritionQuery) {
  const r = (await p.lookup(query, createCallBudget(5), SIGNAL)) as { ok: boolean; value?: readonly NutritionCandidate[] };
  if (!r.ok || r.value === undefined) throw new Error("expected ok candidates");
  return r.value;
}
const pick = (cs: readonly NutritionCandidate[], ref: string): NutritionCandidate => {
  const c = cs.find((x) => x.facts.sourceRef === ref);
  if (c === undefined) throw new Error(`missing candidate ${ref}`);
  return c;
};

const PROV = { source: "amazon_listing", method: "structured_field", observedAt: NOW, ref: null };
const PACKAGING = JSON.stringify({
  packCount: { state: "verified", value: 1, provenance: PROV },
  unitNetQuantity: { state: "verified", value: { value: 500, unit: "g" }, provenance: PROV },
  totalNetQuantity: { state: "missing", reason: null },
  servingsPerPackage: { state: "missing", reason: null },
  pieceCount: { state: "missing", reason: null },
  cues: [],
});

async function product(gtin: string | null, title = "Whey Protein 500g", brand: string | null = "Acme"): Promise<ProductId> {
  const id = uid("asin:US:P") as ProductId;
  await insert("products", {
    product_id: id, marketplace: "US", identity_kind: "asin", identity_confidence: "high", asin: "B0ABC12345", asin_source: "record_field",
    title, brand, first_seen_at: NOW, last_seen_at: NOW, metadata_fetched_at: NOW, latest_price_minor: 1000, latest_currency: "USD",
    latest_availability: "in_stock", latest_price_state: "verified", latest_observed_at: NOW, packaging_json: PACKAGING, gtin,
  });
  await insert("nutrition_lookups", {
    product_id: id, status: "in_progress", lease_until: NOW + 3_600_000, wake_at: NOW + 3_600_000, updated_at: NOW, round: 1, attempts: 1,
  });
  return id;
}

const lookupRow = (id: string) =>
  db.prepare("SELECT status, next_attempt_at, wake_at FROM nutrition_lookups WHERE product_id = ?").bind(id).first<{ status: string; next_attempt_at: number | null; wake_at: number | null }>();
const matchRow = (id: string) =>
  db.prepare("SELECT nutrition_id, source, method, confidence, verified FROM nutrition_matches WHERE product_id = ?").bind(id)
    .first<{ nutrition_id: string; source: string; method: string; confidence: string; verified: number }>();
const recordRow = (nid: string) =>
  db.prepare("SELECT * FROM nutrition_records WHERE nutrition_id = ?").bind(nid).first<Record<string, string | number | null>>();

/** Row count + max rowid of nutrition_records: equal before/after means nothing was written (records are shared across tests). */
async function recordSnapshot(): Promise<string> {
  const r = await db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(fetched_at), 0) AS f, COALESCE(SUM(protein_g), 0) AS p FROM nutrition_records").first<{ n: number; f: number; p: number }>();
  return JSON.stringify(r);
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "no error";
  } catch (e) {
    return e instanceof DbError ? e.code : `other: ${String(e)}`;
  }
}

const writeFor = (productId: ProductId, f: NutritionFacts, d: ConfidenceDecision, method: MatchWrite["method"], score: number): MatchWrite => ({
  productId, nutritionId: f.nutritionId, source: f.source, method, score, confidence: d.confidence,
  matchedName: f.name, matchedBrand: f.brand, matchedAt: NOW as EpochMs, expiresAt: f.expiresAt,
});
const outcome = (productId: ProductId, f: NutritionFacts | null, m: MatchWrite): LookupOutcome => ({
  kind: "matched", productId, facts: f, match: m, noMatchNextAttemptAt: (NOW + 7 * DAY) as EpochMs,
});

/** The stage-side rule under test: tier from classifyConfidence with gtinEqual computed against the product's own GTIN. */
function exactOutcome(productId: ProductId, productGtin: string | null, c: NutritionCandidate): LookupOutcome {
  const gtinEqual = productGtin !== null && c.facts.gtin === productGtin;
  return outcome(productId, c.facts, writeFor(productId, c.facts, classifyConfidence({ method: "barcode_exact", gtinEqual }), "barcode_exact", gtinEqual ? 100 : 0));
}

describe("USDA / OFF candidates through persistLookupOutcomes", () => {
  it("(a) USDA exact GTIN equality persists verified barcode_exact: record + match + lookup matched", async () => {
    const pid = await product(G_WHEY);
    const c = pick(await candidates(usdaProvider(), q(pid, [G_WHEY])), "1002");
    expect(c.gtinMatch).toBe(true);
    const [r] = await persistLookupOutcomes(db, clock, [exactOutcome(pid, G_WHEY, c)]);
    expect(r).toMatchObject({ status: "matched", droppedTierNone: false, lookupUpdated: true, matchWritten: true });
    expect(await matchRow(pid)).toEqual({ nutrition_id: "usda_fdc:1002", source: "usda_fdc", method: "barcode_exact", confidence: "verified", verified: 1 });
    expect(await recordRow("usda_fdc:1002")).toMatchObject({ source: "usda_fdc", basis_kind: "per_100g", protein_g: 78, gtin: G_WHEY });
    expect((await lookupRow(pid))?.status).toBe("matched");
  });

  it("(a) OFF exact GTIN equality persists verified barcode_exact", async () => {
    const pid = await product(G_COLA);
    const c = pick(await candidates(offProvider(), q(pid, [G_COLA])), "5449000000996");
    expect(c.gtinMatch).toBe(true);
    expect(c.facts.source).toBe("open_food_facts");
    const [r] = await persistLookupOutcomes(db, clock, [exactOutcome(pid, G_COLA, c)]);
    expect(r).toMatchObject({ status: "matched", matchWritten: true, lookupUpdated: true });
    expect(await matchRow(pid)).toMatchObject({ source: "open_food_facts", method: "barcode_exact", confidence: "verified", verified: 1 });
    expect(await recordRow(c.facts.nutritionId)).toMatchObject({ source: "open_food_facts", basis_kind: "per_100g", protein_g: 10.5, gtin: G_COLA });
  });

  it("(b) forced barcode_exact/verified with a different product GTIN is refused (invalid_input) and writes nothing", async () => {
    const pid = await product(G_OTHER);
    const c = pick(await candidates(usdaProvider(), q(pid, [G_WHEY])), "1002");
    const forced = outcome(pid, c.facts, writeFor(pid, c.facts, { confidence: "verified", cappedByPackConflict: false }, "barcode_exact", 100));
    const before = await recordSnapshot();
    expect(await code(persistLookupOutcomes(db, clock, [forced]))).toBe("invalid_input");
    expect(await recordSnapshot()).toBe(before);
    expect(await matchRow(pid)).toBeNull();
    expect((await lookupRow(pid))?.status).toBe("in_progress");
  });

  it("(b) forced barcode_exact/verified with a null product GTIN is refused (invalid_input) for USDA and OFF", async () => {
    const pid = await product(null);
    const u = pick(await candidates(usdaProvider(), q(pid, [G_WHEY])), "1002");
    const o = pick(await candidates(offProvider(), q(pid, [G_COLA])), "5449000000996");
    const before = await recordSnapshot();
    for (const c of [u, o]) {
      const forced = outcome(pid, c.facts, writeFor(pid, c.facts, { confidence: "verified", cappedByPackConflict: false }, "barcode_exact", 100));
      expect(await code(persistLookupOutcomes(db, clock, [forced]))).toBe("invalid_input");
      expect(await recordSnapshot()).toBe(before);
    }
    expect(await matchRow(pid)).toBeNull();
    expect((await lookupRow(pid))?.status).toBe("in_progress");
  });

  it("(b) a refused outcome in a message writes nothing for its siblings either", async () => {
    const good = await product(G_WHEY);
    const bad = await product(G_OTHER);
    const c = pick(await candidates(usdaProvider(), q(good, [G_WHEY])), "1002");
    const forced = outcome(bad, c.facts, writeFor(bad, c.facts, { confidence: "verified", cappedByPackConflict: false }, "barcode_exact", 100));
    const before = await recordSnapshot();
    expect(await code(persistLookupOutcomes(db, clock, [exactOutcome(good, G_WHEY, c), forced]))).toBe("invalid_input");
    expect(await matchRow(good)).toBeNull();
    expect(await recordSnapshot()).toBe(before);
    expect((await lookupRow(good))?.status).toBe("in_progress");
  });

  it("(c) a fuzzy candidate is never verified; forcing verified on fuzzy is refused", async () => {
    const pid = await product(G_MILK, "Whole Milk 1 L", "Dairy Co");
    const c = pick(await candidates(usdaProvider(), q(pid, [G_MILK], "Whole Milk", "Dairy Co")), "1003");
    const d = classifyConfidence({ method: "fuzzy_title_brand", score: 85, brand: { kind: "both", similarity: 60 }, packConflict: false });
    expect(d.confidence).toBe("medium");
    const [r] = await persistLookupOutcomes(db, clock, [outcome(pid, c.facts, writeFor(pid, c.facts, d, "fuzzy_title_brand", 85))]);
    expect(r).toMatchObject({ status: "matched", matchWritten: true });
    expect(await matchRow(pid)).toMatchObject({ method: "fuzzy_title_brand", confidence: "medium", verified: 0 });

    const pid2 = await product(G_MILK, "Whole Milk 1 L", "Dairy Co");
    const forced = outcome(pid2, c.facts, writeFor(pid2, c.facts, { confidence: "verified", cappedByPackConflict: false }, "fuzzy_title_brand", 95));
    expect(await code(persistLookupOutcomes(db, clock, [forced]))).toBe("invalid_input");
    expect(await matchRow(pid2)).toBeNull();
  });

  it("(e) tier none (GTIN mismatch or fuzzy under minimum) => lookup no_match with backoff, no match row, no record", async () => {
    const mismatch = await product(G_OTHER);
    const c = pick(await candidates(usdaProvider(), q(mismatch, [G_WHEY])), "1002");
    const lowFuzzy = await product(G_OTHER, "Something else");
    const c2 = pick(await candidates(usdaProvider(), q(lowFuzzy, [G_MILK])), "1003");
    const low = classifyConfidence({ method: "fuzzy_title_brand", score: 50, brand: { kind: "missing" }, packConflict: false });
    expect(low.confidence).toBe("none");
    const before = await recordSnapshot();
    const rs = await persistLookupOutcomes(db, clock, [
      exactOutcome(mismatch, G_OTHER, c),
      outcome(lowFuzzy, c2.facts, writeFor(lowFuzzy, c2.facts, low, "fuzzy_title_brand", 50)),
    ]);
    for (const r of rs) expect(r).toMatchObject({ status: "no_match", droppedTierNone: true, lookupUpdated: true, matchWritten: false });
    for (const id of [mismatch, lowFuzzy]) {
      expect(await lookupRow(id)).toEqual({ status: "no_match", next_attempt_at: NOW + 7 * DAY, wake_at: NOW + 7 * DAY });
      expect(await matchRow(id)).toBeNull();
    }
    expect(await recordSnapshot()).toBe(before);
    expect(await count("nutrition_matches", "product_id IN (?, ?)", mismatch, lowFuzzy)).toBe(0);
  });

  it("(f) USDA basis mapping survives persistence: per_100g, per_100ml, unknown basisIssue", async () => {
    const cs = await candidates(usdaProvider(), q(await product(null), [G_WHEY, G_MILK]));
    const spec: [string, Gtin14, string | null, string | null][] = [
      ["1002", G_WHEY, "per_100g", null],
      ["1003", G_MILK, "per_100ml", null],
      ["1004", G_BAR, null, "unknown"],
    ];
    for (const [ref, gtin, kind, issue] of spec) {
      const pid = await product(gtin);
      const c = pick(cs, ref);
      expect(c.facts.gtin).toBe(gtin);
      const [r] = await persistLookupOutcomes(db, clock, [exactOutcome(pid, gtin, c)]);
      expect(r?.matchWritten).toBe(true);
      expect(await recordRow(`usda_fdc:${ref}`)).toMatchObject({ basis_kind: kind, basis_issue: issue });
    }
    expect(await recordRow("usda_fdc:1004")).toMatchObject({ protein_g: 10, calories_kcal: null });
    expect(await recordRow("usda_fdc:1003")).toMatchObject({ protein_g: 3.4, carbs_g: 4.8, sodium_mg: 44 });
  });

  it("(f) protein 0 persists as 0 (not missing); negative values are missing; NaN/negative facts are refused by the persister", async () => {
    const pid = await product(null, "Zero Protein Drink", "Water Co");
    const cs = await candidates(usdaProvider(), q(pid, [G_MILK], "Zero Protein Drink"));
    const z = pick(cs, "1005");
    expect(z.facts.amounts.proteinG).toBe(0);
    expect(z.facts.amounts.fatG).toBeNull(); // -1 => missing, never 0
    expect(z.facts.basis).toEqual({ kind: "per_100ml" });
    expect(cs.some((x) => x.facts.sourceRef === "1009")).toBe(false); // string "20" => no usable nutrient => dropped
    const d = classifyConfidence({ method: "fuzzy_title_brand", score: 85, brand: { kind: "missing" }, packConflict: false });
    await persistLookupOutcomes(db, clock, [outcome(pid, z.facts, writeFor(pid, z.facts, d, "fuzzy_title_brand", 85))]);
    const row = await recordRow("usda_fdc:1005");
    expect(row?.["protein_g"]).toBe(0);
    expect(row?.["fat_g"]).toBeNull();
    expect(row?.["carbs_g"]).toBe(2);

    for (const bad of [-1, Number.NaN]) {
      const p2 = await product(null);
      const f: NutritionFacts = { ...z.facts, amounts: { ...z.facts.amounts, proteinG: bad } };
      expect(await code(persistLookupOutcomes(db, clock, [outcome(p2, f, writeFor(p2, f, d, "fuzzy_title_brand", 85))]))).toBe("invalid_input");
      expect(await matchRow(p2)).toBeNull();
    }
  });
});

describe("listing_embedded candidates through persistLookupOutcomes", () => {
  const PANEL = "Serving size: 30 g, Calories 120, Protein 24 g, Fat 2 g, Carbohydrate 3 g, % Daily Value";
  const listing = (row: ListingNutritionRow | null) =>
    createListingProvider({ now: () => NOW, reader: { read: () => Promise.resolve(row) } });

  it("(d) never verified, at most high, persisted with source listing_embedded (stored GTIN dropped)", async () => {
    const pid = await product(G_WHEY);
    const cs = await candidates(listing({ facts: null, panelText: PANEL }), q(pid, [G_WHEY]));
    expect(cs).toHaveLength(1);
    const c = cs[0] as NutritionCandidate;
    expect(c.gtinMatch).toBe(false);
    expect(c.facts.gtin).toBeNull();
    expect(c.facts.nutritionId).toBe(`listing_embedded:${pid}`);
    const d = classifyConfidence({ method: "listing_embedded", basisIdentified: c.facts.basis !== null, listsVariations: false });
    expect(["medium", "high"]).toContain(d.confidence);
    const [r] = await persistLookupOutcomes(db, clock, [outcome(pid, c.facts, writeFor(pid, c.facts, d, "listing_embedded", 100))]);
    expect(r).toMatchObject({ status: "matched", matchWritten: true });
    const m = await matchRow(pid);
    expect(m).toMatchObject({ source: "listing_embedded", method: "listing_embedded", verified: 0, nutrition_id: `listing_embedded:${pid}` });
    expect(m?.confidence).not.toBe("verified");
    expect(await recordRow(`listing_embedded:${pid}`)).toMatchObject({ source: "listing_embedded", gtin: null, protein_g: 24 });
  });

  it("(d) a listing match claimed verified is clamped to high (verified=0); listing barcode_exact or foreign-GTIN reuse is refused", async () => {
    const pid = await product(G_WHEY);
    const c = (await candidates(listing({ facts: null, panelText: PANEL }), q(pid, [G_WHEY])))[0] as NutritionCandidate;
    const claimed = outcome(pid, c.facts, writeFor(pid, c.facts, { confidence: "verified", cappedByPackConflict: false }, "listing_embedded", 100));
    const [r] = await persistLookupOutcomes(db, clock, [claimed]);
    expect(r?.matchWritten).toBe(true);
    expect(await matchRow(pid)).toMatchObject({ confidence: "high", verified: 0 });

    const p2 = await product(G_WHEY);
    const c2 = (await candidates(listing({ facts: null, panelText: PANEL }), q(p2, [G_WHEY])))[0] as NutritionCandidate;
    const asExact = outcome(p2, c2.facts, writeFor(p2, c2.facts, { confidence: "verified", cappedByPackConflict: false }, "barcode_exact", 100));
    expect(await code(persistLookupOutcomes(db, clock, [asExact]))).toBe("invalid_input");
    expect(await matchRow(p2)).toBeNull();
    expect(await recordRow(c2.facts.nutritionId)).toBeNull();
  });

  it("(d) stored listing facts carrying a GTIN come back gtin-null and gtinMatch=false", async () => {
    const pid = await product(G_WHEY);
    const stored: NutritionFacts = {
      nutritionId: `listing_embedded:${pid}` as NutritionFacts["nutritionId"], source: "listing_embedded", sourceRef: pid, basis: { kind: "per_100g" },
      basisIssue: null, amounts: { proteinG: 20, caloriesKcal: 100, fatG: 1, carbsG: 2, fiberG: null, sugarG: null, sodiumMg: null },
      servingsPerPackage: null, name: null, brand: null, gtin: G_WHEY, fetchedAt: NOW as EpochMs, expiresAt: (NOW + 30 * DAY) as EpochMs,
    };
    const c = (await candidates(listing({ facts: stored, panelText: null }), q(pid, [G_WHEY])))[0] as NutritionCandidate;
    expect(c.facts.gtin).toBeNull();
    expect(c.gtinMatch).toBe(false);
  });
});

describe("(g) materialise and public mapping", () => {
  it("only the GTIN-bound external products carry a verified nutrition claim; the listing_embedded product never does", async () => {
    const usdaP = await product(G_WHEY);
    const offP = await product(G_COLA, "Protein Yogurt 500g", "Brand One");
    const listP = await product(null, "Protein Shake 500g", "Seller");
    const u = pick(await candidates(usdaProvider(), q(usdaP, [G_WHEY])), "1002");
    const o = pick(await candidates(offProvider(), q(offP, [G_COLA])), "5449000000996");
    const l = (await candidates(
      createListingProvider({ now: () => NOW, reader: { read: () => Promise.resolve({ facts: null, panelText: "Serving size: 30 g, Calories 120, Protein 24 g, Fat 2 g, % Daily Value" }) } }),
      q(listP, []),
    ))[0] as NutritionCandidate;
    const ld = classifyConfidence({ method: "listing_embedded", basisIdentified: l.facts.basis !== null, listsVariations: false });
    await persistLookupOutcomes(db, clock, [
      exactOutcome(usdaP, G_WHEY, u),
      exactOutcome(offP, G_COLA, o),
      outcome(listP, l.facts, writeFor(listP, l.facts, ld, "listing_embedded", 100)),
    ]);

    const s = uid("search");
    await insert("searches", {
      search_id: s, search_key: uid("US|whey|1"), marketplace: "US", query_normalized: "whey", query_display: "whey", pages_requested: 1,
      status: "enriching", listing_stage: "done", nutrition_stage: "running", requested_at: NOW, updated_at: NOW, page_coverage: "full",
      as_of: NOW, products_total: 0,
    });
    let pos = 1;
    for (const id of [usdaP, offP, listP]) {
      await insert("search_products", {
        search_id: s, position: pos, product_id: id, page: 1, position_on_page: pos, attribution: "single_page_request", snapshot_id: "snap",
      });
      pos++;
    }
    expect(await materialiseSearch(db, clock, s, CTX)).toMatchObject({ materialised: true, pending: 0, total: 3 });
    const stored = await readMaterialisedResult(db, s);
    expect(stored).not.toBeNull();
    const pub = toPublicResult(stored!, {
      now: clock.now(), policy: DEFAULT_FRESHNESS_POLICY, searchId: s as SearchId, sourceSearchId: s as SearchId, servedFrom: "this_search",
      effectiveSearchWindow: effectiveSearchWindow(DEFAULT_FRESHNESS_POLICY, { productsTotal: 3, anyPageFetchedEmpty: false }),
    });
    type Claim = { productId: string; nutrition?: { verified?: boolean; source?: string } | null };
    const all = [...pub.ranked, ...pub.rankedUnverified, ...pub.unrankable] as unknown as Claim[];
    const verified = all.filter((i) => i.nutrition?.verified === true).map((i) => i.productId).sort();
    expect(verified).toEqual([usdaP, offP].sort());
    // docs/data-contracts.md section 8: a listing_embedded panel is at most `high`, so it may reach `ranked`, but never as verified.
    const listItem = all.find((i) => i.productId === listP) as (Claim & { nutrition: { matchConfidence?: string } }) | undefined;
    expect(listItem).toBeDefined();
    expect(listItem?.nutrition?.verified).toBe(false);
    expect(listItem?.nutrition?.source).toBe("listing_embedded");
    expect(listItem?.nutrition?.matchConfidence).toBe("high");
    for (const i of pub.rankedUnverified as unknown as Claim[]) expect(i.nutrition?.verified).toBe(false);
  });
});
