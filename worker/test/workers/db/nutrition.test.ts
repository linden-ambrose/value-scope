import { describe, expect, it } from "vitest";
import type { CurrencyCode, EpochMs, Gtin14, NutritionFacts, NutritionId, ProductId, SearchId } from "@valuescope/contracts";
import {
  claimNutritionLookups, countPendingNutrition, FANOUT_BY_SEARCH_SQL, findReusableNutritionByGtins, finalizeNutrition,
  materialiseSearch, MATERIALISE_INPUT_SQL, persistLookupOutcomes, readClaimedProducts, readMaterialisedResult, readNutritionFacts,
  recordNutritionProgress, selectNutritionFanOut, selectNutritionFanOutByIds,
} from "../../../src/db/nutrition";
import type { LookupOutcome, MatchWrite } from "../../../src/db/nutrition";
import { DbError } from "../../../src/db/core";
import { DEFAULT_FRESHNESS_POLICY, effectiveSearchWindow, toPublicResult } from "../../../src/domain/freshness";
import { MATCHER_VERSION } from "../../../src/domain/matching";
import { count, db, insert, NOW, uid } from "./schema-helpers";

const clockAt = (t: number) => ({ now: () => t as EpochMs });
const clock = clockAt(NOW);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CTX = { policy: DEFAULT_FRESHNESS_POLICY, expectedCurrency: "USD" as CurrencyCode, rankingVersion: "rv-test" };

const prov = { source: "amazon_listing", method: "structured_field", observedAt: NOW, ref: null };
const PACKAGING = JSON.stringify({
  packCount: { state: "verified", value: 1, provenance: prov },
  unitNetQuantity: { state: "verified", value: { value: 500, unit: "g" }, provenance: prov },
  totalNetQuantity: { state: "missing", reason: null },
  servingsPerPackage: { state: "missing", reason: null },
  pieceCount: { state: "missing", reason: null },
  cues: [],
});

async function product(over: Record<string, string | number | null> = {}): Promise<ProductId> {
  const id = uid("asin:US:P") as ProductId;
  await insert("products", {
    product_id: id, marketplace: "US", identity_kind: "asin", identity_confidence: "high", asin: "B0ABC12345",
    asin_source: "record_field", title: "Whey Protein 500g", brand: "Acme", first_seen_at: NOW, last_seen_at: NOW,
    metadata_fetched_at: NOW, latest_price_minor: 1000, latest_currency: "USD", latest_availability: "in_stock",
    latest_price_state: "verified", latest_observed_at: NOW, packaging_json: PACKAGING, gtin: "00012345678905", ...over,
  });
  return id;
}

async function search(status = "enriching", over: Record<string, string | number | null> = {}): Promise<string> {
  const id = uid("search");
  await insert("searches", {
    search_id: id, search_key: uid("US|whey|1"), marketplace: "US", query_normalized: "whey", query_display: "whey",
    pages_requested: 1, status, listing_stage: "done", nutrition_stage: "running", requested_at: NOW, updated_at: NOW,
    page_coverage: "full", as_of: NOW, products_total: 0, ...over,
  });
  return id;
}

async function member(searchId: string, productId: ProductId, position: number): Promise<void> {
  await insert("search_products", {
    search_id: searchId, position, product_id: productId, page: 1, position_on_page: position,
    attribution: "single_page_request", snapshot_id: "snap",
  });
}

async function lookup(productId: string, row: Record<string, string | number | null>): Promise<void> {
  await insert("nutrition_lookups", { product_id: productId, updated_at: NOW, round: 1, attempts: 1, ...row } as never);
}

async function lookupRow(productId: string): Promise<Record<string, string | number | null> | null> {
  return db.prepare("SELECT * FROM nutrition_lookups WHERE product_id = ?").bind(productId).first();
}

const facts = (over: Partial<NutritionFacts> = {}, ref = uid("fdc")): NutritionFacts => ({
  nutritionId: `usda_fdc:${ref}` as NutritionId, source: "usda_fdc", sourceRef: ref, basisIssue: null, basis: { kind: "per_100g" },
  amounts: { proteinG: 50, caloriesKcal: 400, fatG: 5, carbsG: 10, fiberG: 1, sugarG: 2, sodiumMg: 100 },
  servingsPerPackage: null, name: "Whey protein", brand: "Acme", gtin: "00012345678905" as Gtin14, fetchedAt: NOW as EpochMs, expiresAt: (NOW + 90 * DAY) as EpochMs,
  ...over,
});

const matchFor = (productId: ProductId, f: NutritionFacts, over: Partial<MatchWrite> = {}): MatchWrite => ({
  productId, nutritionId: f.nutritionId, source: f.source, method: "barcode_exact", score: 100, confidence: "verified",
  matchedName: f.name, matchedBrand: f.brand, matchedAt: NOW as EpochMs, expiresAt: (NOW + 90 * DAY) as EpochMs, ...over,
});

const matched = (productId: ProductId, f: NutritionFacts | null, m: MatchWrite): LookupOutcome => ({
  kind: "matched", productId, facts: f, match: m, noMatchNextAttemptAt: (NOW + 7 * DAY) as EpochMs,
});

async function inProgress(productId: ProductId): Promise<void> {
  await lookup(productId, { status: "in_progress", lease_until: NOW + HOUR, wake_at: NOW + HOUR });
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return "no error";
  } catch (e) {
    return e instanceof DbError ? e.code : `other: ${String(e)}`;
  }
}

async function plan(sql: string, ...binds: (string | number)[]): Promise<string[]> {
  const r = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>();
  return r.results.map((x) => x.detail);
}

describe("H10 fan-out selection", () => {
  it("selects products with no lookup, due no_match/failed and expired matches, in listing order", async () => {
    const s = await search();
    const ids: Record<string, ProductId> = {};
    const states = ["none", "nm_due", "nm_future", "failed_due", "matched_fresh", "matched_expired", "in_progress", "retry_wait"];
    let pos = 1;
    for (const k of states) {
      ids[k] = await product();
      await member(s, ids[k]!, pos++);
    }
    await lookup(ids["nm_due"]!, { status: "no_match", next_attempt_at: NOW - 1, wake_at: NOW - 1 });
    await lookup(ids["nm_future"]!, { status: "no_match", next_attempt_at: NOW + 1, wake_at: NOW + 1 });
    await lookup(ids["failed_due"]!, { status: "failed", next_attempt_at: NOW, wake_at: NOW });
    await lookup(ids["in_progress"]!, { status: "in_progress", lease_until: NOW + HOUR, wake_at: NOW + HOUR });
    await lookup(ids["retry_wait"]!, { status: "retry_wait", next_attempt_at: NOW - 5, wake_at: NOW - 5 });
    for (const [k, exp] of [["matched_fresh", NOW + DAY], ["matched_expired", NOW - 1]] as const) {
      const f = facts();
      await insert("nutrition_records", { nutrition_id: f.nutritionId, source: "usda_fdc", source_ref: f.sourceRef, basis_kind: "per_100g", fetched_at: NOW - DAY, expires_at: exp });
      await insert("nutrition_matches", {
        product_id: ids[k]!, nutrition_id: f.nutritionId, source: "usda_fdc", method: "barcode_exact", score: 100, confidence: "verified",
        verified: 1, matcher_version: "x", matched_at: NOW - DAY, expires_at: exp,
      });
      await lookup(ids[k]!, { status: "matched", wake_at: exp });
    }
    const got = await selectNutritionFanOut(db, clock, s);
    expect(got).toEqual([ids["none"], ids["nm_due"], ids["failed_due"], ids["matched_expired"]]);
    const byIds = await selectNutritionFanOutByIds(db, clock, Object.values(ids).reverse());
    expect(new Set(byIds)).toEqual(new Set(got));
  });

  it("chunks id lists above 90 and keeps input order", async () => {
    const ids: ProductId[] = [];
    for (let i = 0; i < 100; i++) ids.push(await product());
    await lookup(ids[3]!, { status: "in_progress", lease_until: NOW + HOUR, wake_at: NOW + HOUR });
    await lookup(ids[95]!, { status: "retry_wait", next_attempt_at: NOW + 5, wake_at: NOW + 5 });
    const got = await selectNutritionFanOutByIds(db, clock, [...ids, ids[0]!]);
    expect(got).toHaveLength(98);
    expect(got).toEqual(ids.filter((_, i) => i !== 3 && i !== 95));
  });

  it("uses the search_products primary key and PK probes (no table scans)", async () => {
    const d = await plan(FANOUT_BY_SEARCH_SQL, "s", NOW);
    expect(d.some((x) => /SEARCH sp USING (COVERING )?INDEX sqlite_autoindex_search_products_1 \(search_id=\?\)|SEARCH sp USING PRIMARY KEY \(search_id=\?\)/.test(x))).toBe(true);
    expect(d.filter((x) => /^SCAN/.test(x))).toEqual([]);
  });
});

describe("H11 claim", () => {
  it("creates the row at round 1 attempts 1 with a lease and returns only owned ids", async () => {
    const a = await product();
    const b = await product();
    const got = await claimNutritionLookups(db, clock, [a, b, a], 600_000);
    expect(got).toEqual([{ productId: a, round: 1, attempts: 1 }, { productId: b, round: 1, attempts: 1 }]);
    const row = await lookupRow(a);
    expect(row).toMatchObject({ status: "in_progress", round: 1, attempts: 1, lease_until: NOW + 600_000, wake_at: NOW + 600_000 });
  });

  it("does not claim a product that does not exist", async () => {
    expect(await claimNutritionLookups(db, clock, ["asin:US:NOPE" as ProductId], 1000)).toEqual([]);
    expect(await count("nutrition_lookups", "product_id = 'asin:US:NOPE'")).toBe(0);
  });

  it("rejects more than 5 products and bad leases", async () => {
    const ids: ProductId[] = [];
    for (let i = 0; i < 6; i++) ids.push(await product());
    expect(await code(claimNutritionLookups(db, clock, ids, 1000))).toBe("invalid_input");
    expect(await code(claimNutritionLookups(db, clock, ids.slice(0, 1), 0))).toBe("invalid_input");
    expect(await count("nutrition_lookups", "product_id = ?", ids[0]!)).toBe(0);
  });

  it("does not re-claim retry_wait before next_attempt_at; re-claims when due with attempts + 1 and same round", async () => {
    const p = await product();
    await lookup(p, { status: "retry_wait", round: 2, attempts: 2, next_attempt_at: NOW + 1000, wake_at: NOW + 1000 });
    expect(await claimNutritionLookups(db, clock, [p], 1000)).toEqual([]);
    expect(await lookupRow(p)).toMatchObject({ status: "retry_wait", attempts: 2, round: 2 });
    const later = clockAt(NOW + 1000);
    expect(await claimNutritionLookups(db, later, [p], 1000)).toEqual([{ productId: p, round: 2, attempts: 3 }]);
    expect(await lookupRow(p)).toMatchObject({ status: "in_progress", attempts: 3, round: 2 });
  });

  it("starts a new round (attempts reset to 1) from matched, no_match and failed when due; not before", async () => {
    const m = await product();
    const n = await product();
    const f = await product();
    await lookup(m, { status: "matched", round: 1, attempts: 2, wake_at: NOW + 100 });
    await lookup(n, { status: "no_match", round: 3, attempts: 3, next_attempt_at: NOW + 100, wake_at: NOW + 100 });
    await lookup(f, { status: "failed", round: 2, attempts: 3, next_attempt_at: NOW + 100, wake_at: NOW + 100 });
    expect(await claimNutritionLookups(db, clock, [m, n, f], 1000)).toEqual([]);
    const got = await claimNutritionLookups(db, clockAt(NOW + 100), [m, n, f], 1000);
    expect(got).toEqual([{ productId: m, round: 2, attempts: 1 }, { productId: n, round: 4, attempts: 1 }, { productId: f, round: 3, attempts: 1 }]);
  });

  it("takes over only an expired in_progress lease", async () => {
    const live = await product();
    const dead = await product();
    await lookup(live, { status: "in_progress", attempts: 1, lease_until: NOW + 10, wake_at: NOW + 10 });
    await lookup(dead, { status: "in_progress", attempts: 1, lease_until: NOW - 1, wake_at: NOW - 1 });
    expect(await claimNutritionLookups(db, clock, [live, dead], 1000)).toEqual([{ productId: dead, round: 1, attempts: 2 }]);
  });

  it("two concurrent claims of the same product: exactly one wins", async () => {
    // Honest scope: local D1 (miniflare) runs statements one at a time, so this verifies the single-statement upsert
    // semantics (the loser's WHERE sees the winner's in_progress row), not true parallel execution on separate connections.
    const p = await product();
    const [x, y] = await Promise.all([claimNutritionLookups(db, clock, [p], 60_000), claimNutritionLookups(db, clock, [p], 60_000)]);
    expect(x.length + y.length).toBe(1);
    expect(await lookupRow(p)).toMatchObject({ status: "in_progress", attempts: 1, round: 1 });
  });
});

describe("H12 read and GTIN reuse", () => {
  it("reads claimed products with the listing-embedded record id", async () => {
    const a = await product({ gtin: "00012345678905" });
    const b = await product({ title: null, brand: null, gtin: null });
    const listing = facts({ nutritionId: `listing_embedded:${a}` as NutritionId, source: "listing_embedded", sourceRef: a });
    await insert("nutrition_records", { nutrition_id: listing.nutritionId, source: "listing_embedded", source_ref: a, basis_kind: "per_100g", fetched_at: NOW, expires_at: NOW + DAY });
    const got = await readClaimedProducts(db, [a, b]);
    expect(got).toEqual([
      { productId: a, title: "Whey Protein 500g", brand: "Acme", gtin: "00012345678905", listingNutritionId: listing.nutritionId },
      { productId: b, title: null, brand: null, gtin: null, listingNutritionId: null },
    ]);
  });

  it("finds an unexpired usda/off record by GTIN, ignores expired and listing-embedded ones", async () => {
    const g1 = "00012345678905" as Gtin14;
    const g2 = "00098765432109" as Gtin14;
    const g3 = "00055555555558" as Gtin14;
    const rec = (id: string, source: string, gtin: string, exp: number) =>
      insert("nutrition_records", { nutrition_id: id, source, source_ref: id, basis_kind: "per_100g", gtin, fetched_at: NOW - 1, expires_at: exp });
    await rec(uid("usda_fdc:a"), "usda_fdc", g1, NOW + DAY);
    await rec(uid("usda_fdc:old"), "usda_fdc", g2, NOW);
    await rec(uid("listing_embedded:x"), "listing_embedded", g3, NOW + DAY);
    const got = await findReusableNutritionByGtins(db, clock, [g1, g2, g3]);
    expect([...got.keys()]).toEqual([g1]);
    expect(got.get(g1)?.source).toBe("usda_fdc");
  });

  it("round trips a record through readNutritionFacts", async () => {
    const p = await product();
    const f = facts({
      basis: { kind: "per_serving", serving: { quantity: { value: 30, unit: "g" }, householdText: "1 scoop", piecesPerServing: 1 } },
      servingsPerPackage: 15, gtin: "00012345678905" as Gtin14,
    });
    await persistLookupOutcomes(db, clock, []);
    await inProgress(p);
    await persistLookupOutcomes(db, clock, [matched(p, f, matchFor(p, f, { method: "fuzzy_title_brand", confidence: "high", score: 91 }))]);
    const got = await readNutritionFacts(db, [f.nutritionId]);
    expect(got.get(f.nutritionId)).toEqual(f);
  });
});

describe("H13 persist outcomes", () => {
  it("persists record, match and lookup; verified only for barcode_exact; stores MATCHER_VERSION", async () => {
    const p = await product();
    await inProgress(p);
    const f = facts();
    const res = await persistLookupOutcomes(db, clock, [matched(p, f, matchFor(p, f))]);
    expect(res).toEqual([{ productId: p, status: "matched", droppedTierNone: false, lookupUpdated: true, matchWritten: true, nutrientsWritten: false }]);
    const m = await db.prepare("SELECT * FROM nutrition_matches WHERE product_id = ?").bind(p).first();
    expect(m).toMatchObject({
      nutrition_id: f.nutritionId, source: "usda_fdc", method: "barcode_exact", confidence: "verified", verified: 1,
      matcher_version: MATCHER_VERSION, score: 100,
    });
    expect(await lookupRow(p)).toMatchObject({
      status: "matched", lease_until: null, next_attempt_at: null, wake_at: NOW + 90 * DAY, resolved_at: NOW, last_error_code: null,
    });
  });

  it("is idempotent: a replay leaves identical row counts and the settled lookup untouched", async () => {
    const p = await product();
    await inProgress(p);
    const f = facts();
    const o = [matched(p, f, matchFor(p, f))];
    await persistLookupOutcomes(db, clock, o);
    const before = [await count("nutrition_records"), await count("nutrition_matches"), await count("nutrition_lookups")];
    const again = await persistLookupOutcomes(db, clockAt(NOW + 5), o);
    expect(again[0]).toMatchObject({ lookupUpdated: false, matchWritten: true });
    expect([await count("nutrition_records"), await count("nutrition_matches"), await count("nutrition_lookups")]).toEqual(before);
    expect(await lookupRow(p)).toMatchObject({ status: "matched", resolved_at: NOW });
  });

  it("drops tier none: no record, no match, lookup no_match with backoff (never permanent)", async () => {
    const p = await product();
    await inProgress(p);
    const f = facts();
    const records = await count("nutrition_records");
    const res = await persistLookupOutcomes(db, clock, [
      matched(p, f, matchFor(p, f, { method: "fuzzy_title_brand", confidence: "none", score: 60 })),
    ]);
    expect(res[0]).toMatchObject({ status: "no_match", droppedTierNone: true, lookupUpdated: true, matchWritten: false });
    expect(await count("nutrition_matches", "product_id = ?", p)).toBe(0);
    expect(await count("nutrition_records")).toBe(records);
    expect(await lookupRow(p)).toMatchObject({ status: "no_match", next_attempt_at: NOW + 7 * DAY, wake_at: NOW + 7 * DAY });
  });

  it("treats a fuzzy match under the 72 minimum as tier none even if labelled low", async () => {
    const p = await product();
    await inProgress(p);
    const f = facts();
    const res = await persistLookupOutcomes(db, clock, [matched(p, f, matchFor(p, f, { method: "fuzzy_title_brand", confidence: "low", score: 71.9 }))]);
    expect(res[0]).toMatchObject({ status: "no_match", droppedTierNone: true });
    expect(await count("nutrition_matches", "product_id = ?", p)).toBe(0);
  });

  it("refuses verified for non-barcode methods with invalid_input and writes nothing", async () => {
    const p = await product();
    const q = await product();
    await inProgress(p);
    await inProgress(q);
    const f = facts();
    const g = facts();
    const bad = matched(p, f, matchFor(p, f, { method: "fuzzy_title_brand", confidence: "verified", score: 95 }));
    const good = matched(q, g, matchFor(q, g));
    expect(await code(persistLookupOutcomes(db, clock, [good, bad]))).toBe("invalid_input");
    expect(await count("nutrition_matches", "product_id IN (?, ?)", p, q)).toBe(0);
    expect(await count("nutrition_records", "nutrition_id IN (?, ?)", f.nutritionId, g.nutritionId)).toBe(0);
    expect(await lookupRow(p)).toMatchObject({ status: "in_progress" });
  });

  it("clamps a listing_embedded 'verified' to high and persists verified = 0", async () => {
    const p = await product();
    await inProgress(p);
    const f = facts({ nutritionId: `listing_embedded:${p}` as NutritionId, source: "listing_embedded", sourceRef: p });
    await persistLookupOutcomes(db, clock, [
      matched(p, f, matchFor(p, f, { source: "listing_embedded", method: "listing_embedded", confidence: "verified", score: 100 })),
    ]);
    expect(await db.prepare("SELECT confidence, verified, method FROM nutrition_matches WHERE product_id = ?").bind(p).first())
      .toEqual({ confidence: "high", verified: 0, method: "listing_embedded" });
  });

  it("refuses inconsistent productId / nutritionId / source", async () => {
    const p = await product();
    const other = await product();
    await inProgress(p);
    const f = facts();
    expect(await code(persistLookupOutcomes(db, clock, [matched(p, f, matchFor(other, f))]))).toBe("invalid_input");
    expect(await code(persistLookupOutcomes(db, clock, [matched(p, f, matchFor(p, f, { nutritionId: "usda_fdc:other" as NutritionId }))]))).toBe("invalid_input");
    expect(await code(persistLookupOutcomes(db, clock, [matched(p, f, matchFor(p, f, { source: "open_food_facts" }))]))).toBe("invalid_input");
    const le = facts({ nutritionId: "listing_embedded:someone-else" as NutritionId, source: "listing_embedded", sourceRef: "someone-else" });
    expect(await code(persistLookupOutcomes(db, clock, [
      matched(p, le, matchFor(p, le, { method: "listing_embedded", source: "listing_embedded", confidence: "high" })),
    ]))).toBe("invalid_input");
    expect(await count("nutrition_matches", "product_id = ?", p)).toBe(0);
  });

  it("barcode_exact needs an external source and a record GTIN equal to the product GTIN", async () => {
    const g = "00012345678905" as Gtin14;
    const withG = await product({ gtin: g });
    const noG = await product({ gtin: null });
    for (const p of [withG, noG]) await inProgress(p);
    // listing_embedded source via barcode_exact: refused
    const le = facts({ nutritionId: `listing_embedded:${withG}` as NutritionId, source: "listing_embedded", sourceRef: withG, gtin: g });
    expect(await code(persistLookupOutcomes(db, clock, [matched(withG, le, matchFor(withG, le, { source: "listing_embedded" }))]))).toBe("invalid_input");
    expect(await code(persistLookupOutcomes(db, clock, [matched(withG, le, matchFor(withG, le, { source: "listing_embedded", method: "fuzzy_title_brand", confidence: "verified", score: 90 }))]))).toBe("invalid_input");
    // mismatched and null GTIN on the record, null GTIN on the product
    const other = facts({ gtin: "00098765432109" as Gtin14 });
    expect(await code(persistLookupOutcomes(db, clock, [matched(withG, other, matchFor(withG, other))]))).toBe("invalid_input");
    const nullG = facts({ gtin: null });
    expect(await code(persistLookupOutcomes(db, clock, [matched(withG, nullG, matchFor(withG, nullG))]))).toBe("invalid_input");
    const noProductGtin = facts({ gtin: g });
    expect(await code(persistLookupOutcomes(db, clock, [matched(noG, noProductGtin, matchFor(noG, noProductGtin))]))).toBe("invalid_input");
    expect(await count("nutrition_matches", "product_id IN (?, ?)", withG, noG)).toBe(0);
    // positive control
    const ok = facts({ gtin: g });
    const res = await persistLookupOutcomes(db, clock, [matched(withG, ok, matchFor(withG, ok))]);
    expect(res[0]).toMatchObject({ status: "matched", matchWritten: true });
    expect(await db.prepare("SELECT verified FROM nutrition_matches WHERE product_id = ?").bind(withG).first()).toEqual({ verified: 1 });
  });

  it("reuse path: record GTIN must equal the product GTIN; match expiry cannot exceed the record's", async () => {
    const g = "00012345678905" as Gtin14;
    const p = await product({ gtin: g });
    await inProgress(p);
    const rec = (gtin: string | null) => {
      const f = facts({ gtin: gtin as Gtin14 | null });
      return insert("nutrition_records", {
        nutrition_id: f.nutritionId, source: "usda_fdc", source_ref: f.sourceRef, basis_kind: "per_100g", gtin, fetched_at: NOW, expires_at: NOW + 10 * DAY,
      }).then(() => f);
    };
    const wrong = await rec("00098765432109");
    expect(await code(persistLookupOutcomes(db, clock, [matched(p, null, matchFor(p, wrong, { expiresAt: (NOW + DAY) as EpochMs }))]))).toBe("invalid_input");
    const right = await rec(g);
    expect(await code(persistLookupOutcomes(db, clock, [matched(p, null, matchFor(p, right))]))).toBe("invalid_input"); // expiresAt 90d > 10d
    const res = await persistLookupOutcomes(db, clock, [matched(p, null, matchFor(p, right, { expiresAt: (NOW + 10 * DAY) as EpochMs }))]);
    expect(res[0]).toMatchObject({ status: "matched", matchWritten: true });
  });

  it("rejects unknown method/confidence strings and a match outliving its facts", async () => {
    const p = await product();
    await inProgress(p);
    const f = facts();
    const bad = (o: Partial<MatchWrite>) => code(persistLookupOutcomes(db, clock, [matched(p, f, matchFor(p, f, o))]));
    expect(await bad({ method: "magic" as never })).toBe("invalid_input");
    expect(await bad({ confidence: "certain" as never })).toBe("invalid_input");
    expect(await bad({ method: "fuzzy_title_brand", confidence: "high", score: 90, expiresAt: (NOW + 91 * DAY) as EpochMs })).toBe("invalid_input");
  });

  it("an equal-score older writer does not replace a newer match, and wake_at follows the kept match", async () => {
    const p = await product();
    await inProgress(p);
    const f1 = facts();
    const mk = (f: NutritionFacts, at: number, exp: number) =>
      matched(p, f, matchFor(p, f, { method: "fuzzy_title_brand", confidence: "high", score: 92, matchedAt: at as EpochMs, expiresAt: exp as EpochMs }));
    await persistLookupOutcomes(db, clockAt(NOW + 100), [mk(f1, NOW + 100, NOW + 30 * DAY)]);
    await db.prepare("UPDATE nutrition_lookups SET status = 'in_progress', lease_until = ?2 WHERE product_id = ?1").bind(p, NOW + HOUR).run();
    const f2 = facts();
    const res = await persistLookupOutcomes(db, clockAt(NOW + 200), [mk(f2, NOW + 50, NOW + 20 * DAY)]);
    expect(res[0]).toMatchObject({ matchWritten: false, lookupUpdated: true });
    expect(await db.prepare("SELECT nutrition_id FROM nutrition_matches WHERE product_id = ?").bind(p).first()).toEqual({ nutrition_id: f1.nutritionId });
    expect(await lookupRow(p)).toMatchObject({ status: "matched", wake_at: NOW + 30 * DAY });
  });

  it("reuses an existing record by id (barcode_exact verified) and refuses a missing or mismatched one", async () => {
    const p = await product();
    await inProgress(p);
    const existing = facts();
    await insert("nutrition_records", {
      nutrition_id: existing.nutritionId, source: "usda_fdc", source_ref: existing.sourceRef, basis_kind: "per_100g", gtin: "00012345678905", fetched_at: NOW, expires_at: NOW + 90 * DAY,
    });
    expect(await code(persistLookupOutcomes(db, clock, [matched(p, null, matchFor(p, existing, { nutritionId: "usda_fdc:nope" as NutritionId }))]))).toBe("invalid_input");
    expect(await code(persistLookupOutcomes(db, clock, [matched(p, null, matchFor(p, existing, { source: "open_food_facts" }))]))).toBe("invalid_input");
    const res = await persistLookupOutcomes(db, clock, [matched(p, null, matchFor(p, existing))]);
    expect(res[0]).toMatchObject({ status: "matched", matchWritten: true, lookupUpdated: true });
  });

  it("records retry_wait and failed with next_attempt_at and error code; PD8 rejects missing or past times", async () => {
    const a = await product();
    const b = await product();
    await inProgress(a);
    await inProgress(b);
    await persistLookupOutcomes(db, clock, [
      { kind: "retry_wait", productId: a, nextAttemptAt: (NOW + 30_000) as EpochMs, errorCode: "usda_429" },
      { kind: "failed", productId: b, nextAttemptAt: (NOW + DAY) as EpochMs, errorCode: "usda_5xx" },
    ]);
    expect(await lookupRow(a)).toMatchObject({ status: "retry_wait", next_attempt_at: NOW + 30_000, wake_at: NOW + 30_000, last_error_code: "usda_429", last_error_at: NOW, lease_until: null });
    expect(await lookupRow(b)).toMatchObject({ status: "failed", next_attempt_at: NOW + DAY, wake_at: NOW + DAY, last_error_code: "usda_5xx" });
    const c = await product();
    await inProgress(c);
    for (const t of [null, undefined, NOW - 1, NOW, Number.POSITIVE_INFINITY]) {
      expect(await code(persistLookupOutcomes(db, clock, [{ kind: "no_match", productId: c, nextAttemptAt: t as unknown as EpochMs }]))).toBe("invalid_input");
      expect(await code(persistLookupOutcomes(db, clock, [{ kind: "failed", productId: c, nextAttemptAt: t as unknown as EpochMs, errorCode: "x" }]))).toBe("invalid_input");
    }
    expect(await lookupRow(c)).toMatchObject({ status: "in_progress" });
  });

  it("a stale consumer cannot overwrite a newer outcome; a lower-score match does not replace a better unexpired one", async () => {
    const p = await product();
    await inProgress(p);
    const f1 = facts();
    await persistLookupOutcomes(db, clock, [matched(p, f1, matchFor(p, f1))]);
    // Lease expired and someone else already finished: this lookup is no longer in_progress.
    const f2 = facts();
    const res = await persistLookupOutcomes(db, clock, [
      matched(p, f2, matchFor(p, f2, { method: "fuzzy_title_brand", confidence: "medium", score: 85 })),
    ]);
    expect(res[0]).toMatchObject({ lookupUpdated: false, matchWritten: false });
    expect(await db.prepare("SELECT nutrition_id, verified FROM nutrition_matches WHERE product_id = ?").bind(p).first())
      .toEqual({ nutrition_id: f1.nutritionId, verified: 1 });
    // A stale consumer also cannot downgrade a settled lookup to retry_wait.
    await persistLookupOutcomes(db, clock, [{ kind: "retry_wait", productId: p, nextAttemptAt: (NOW + 1000) as EpochMs, errorCode: "late" }]);
    expect(await lookupRow(p)).toMatchObject({ status: "matched" });
  });

  it("persists a mixed-basis record (basis null, issue set) and an unknown product is refused before any write", async () => {
    const p = await product();
    await inProgress(p);
    const f = facts({ basis: null, basisIssue: "mixed" });
    await persistLookupOutcomes(db, clock, [matched(p, f, matchFor(p, f, { method: "fuzzy_title_brand", confidence: "medium", score: 85 }))]);
    expect(await db.prepare("SELECT basis_kind, basis_issue FROM nutrition_records WHERE nutrition_id = ?").bind(f.nutritionId).first())
      .toEqual({ basis_kind: null, basis_issue: "mixed" });
    const ghost = "asin:US:GHOST" as ProductId;
    const g = facts();
    expect(await code(persistLookupOutcomes(db, clock, [matched(ghost, g, matchFor(ghost, g))]))).toBe("invalid_input");
    expect(await count("nutrition_records", "nutrition_id = ?", g.nutritionId)).toBe(0);
  });

  it("rejects more than 5 outcomes and duplicate product ids", async () => {
    const p = await product();
    const dup: LookupOutcome = { kind: "no_match", productId: p, nextAttemptAt: (NOW + 1) as EpochMs };
    expect(await code(persistLookupOutcomes(db, clock, [dup, dup]))).toBe("invalid_input");
    const six = Array.from({ length: 6 }, () => ({ ...dup, productId: uid("p") as ProductId }));
    expect(await code(persistLookupOutcomes(db, clock, six))).toBe("invalid_input");
  });
});

describe("H14 progress", () => {
  it("adds settled products, clamps to the total, bumps version, reports cadence", async () => {
    const s = await search("enriching", { products_total: 25 });
    const r1 = await recordNutritionProgress(db, clock, s, 5);
    expect(r1).toMatchObject({ nutritionResolved: 5, productsTotal: 25, shouldFinalize: false, shouldMaterialise: false, status: "enriching" });
    const r2 = await recordNutritionProgress(db, clock, s, 16);
    expect(r2).toMatchObject({ nutritionResolved: 21, shouldMaterialise: true, shouldFinalize: false });
    const r3 = await recordNutritionProgress(db, clock, s, 10);
    expect(r3).toMatchObject({ nutritionResolved: 25, shouldFinalize: true, shouldMaterialise: true });
    const row = await db.prepare("SELECT version FROM searches WHERE search_id = ?").bind(s).first<{ version: number }>();
    expect(row?.version).toBe(4);
    // zero settled: read only, no version bump
    expect(await recordNutritionProgress(db, clock, s, 0)).toMatchObject({ nutritionResolved: 25 });
    expect((await db.prepare("SELECT version FROM searches WHERE search_id = ?").bind(s).first<{ version: number }>())?.version).toBe(4);
  });

  it("does not move a search that is not enriching/partial", async () => {
    const s = await search("complete", { products_total: 3 });
    expect(await recordNutritionProgress(db, clock, s, 1)).toBeNull();
    expect(await recordNutritionProgress(db, clock, "missing", 1)).toBeNull();
  });

  it("recounts pending products authoritatively", async () => {
    const s = await search();
    const ids = [await product(), await product(), await product(), await product()];
    let pos = 1;
    for (const id of ids) await member(s, id, pos++);
    await lookup(ids[0]!, { status: "in_progress", lease_until: NOW + 1, wake_at: NOW + 1 });
    await lookup(ids[1]!, { status: "retry_wait", next_attempt_at: NOW + 1, wake_at: NOW + 1 });
    await lookup(ids[2]!, { status: "no_match", next_attempt_at: NOW + 1, wake_at: NOW + 1 });
    expect(await countPendingNutrition(db, s)).toBe(3); // in_progress, retry_wait, and the unclaimed product
  });
});

describe("H14 materialise", () => {
  async function seedSearch(coverage = "full") {
    const s = await search("enriching", { page_coverage: coverage, products_total: 3 });
    const verifiedP = await product();
    const mediumP = await product();
    const pendingP = await product();
    await member(s, verifiedP, 1);
    await member(s, mediumP, 2);
    await member(s, pendingP, 3);
    for (const p of [verifiedP, mediumP, pendingP]) await inProgress(p);
    const f1 = facts();
    const f2 = facts();
    await persistLookupOutcomes(db, clock, [
      matched(verifiedP, f1, matchFor(verifiedP, f1)),
      matched(mediumP, f2, matchFor(mediumP, f2, { method: "fuzzy_title_brand", confidence: "medium", score: 85 })),
    ]);
    return { s, verifiedP, mediumP, pendingP };
  }

  it("ranks, stores the materialised JSON, round trips through toPublicResult without a verified claim for unverified nutrition", async () => {
    const { s, verifiedP, mediumP, pendingP } = await seedSearch();
    const out = await materialiseSearch(db, clock, s, CTX);
    expect(out).toMatchObject({ materialised: true, statusBefore: "enriching", statusAfter: "enriching", pending: 1, total: 3, becameFinal: false });
    const stored = await readMaterialisedResult(db, s);
    expect(stored?.items.map((i) => i.productId)).toEqual([verifiedP, mediumP, pendingP]);
    const pub = toPublicResult(stored!, {
      now: clock.now(), policy: DEFAULT_FRESHNESS_POLICY, searchId: s as SearchId, sourceSearchId: s as SearchId, servedFrom: "this_search",
      effectiveSearchWindow: effectiveSearchWindow(DEFAULT_FRESHNESS_POLICY, { productsTotal: 3, anyPageFetchedEmpty: false }),
    });
    expect(pub.ranked.map((i) => i.productId)).toEqual([verifiedP]);
    expect(pub.ranked[0]?.nutrition?.verified).toBe(true);
    expect(pub.rankedUnverified.map((i) => i.productId)).toEqual([mediumP]);
    expect(pub.rankedUnverified[0]?.nutrition?.verified).toBe(false);
    expect(pub.rankedUnverified[0]?.nutrition?.matchConfidence).toBe("medium");
    expect(pub.unrankable.map((i) => i.productId)).toEqual([pendingP]);
    expect(pub.unrankable[0]?.reasons.map((r) => r.code)).toContain("nutrition_pending");
    expect(pub.ranked.concat(pub.rankedUnverified as never).filter((i) => i.nutrition?.verified && i.productId !== verifiedP)).toEqual([]);
    const row = await db.prepare("SELECT ranked_count, unverified_count, unrankable_count, ranking_version FROM search_results WHERE search_id = ?").bind(s).first();
    expect(row).toEqual({ ranked_count: 1, unverified_count: 1, unrankable_count: 1, ranking_version: "rv-test" });
  });

  it("finalizes to complete only with pending 0 and full coverage; repeat is idempotent", async () => {
    const { s, pendingP } = await seedSearch();
    await materialiseSearch(db, clock, s, CTX);
    const f = facts();
    await persistLookupOutcomes(db, clock, [matched(pendingP, f, matchFor(pendingP, f))]);
    const out = await finalizeNutrition(db, clockAt(NOW + 10), s, CTX);
    expect(out).toMatchObject({ statusAfter: "complete", becameFinal: true, pending: 0, ranked: 2, unverified: 1, unrankable: 0 });
    const srow = await db.prepare("SELECT status, nutrition_stage, completed_at, nutrition_resolved, ranking_version FROM searches WHERE search_id = ?").bind(s).first();
    expect(srow).toEqual({ status: "complete", nutrition_stage: "done", completed_at: NOW + 10, nutrition_resolved: 3, ranking_version: "rv-test" });
    const counts = [await count("search_results"), await count("search_products"), await count("nutrition_matches")];
    const again = await finalizeNutrition(db, clockAt(NOW + 20), s, CTX);
    expect(again).toMatchObject({ statusAfter: "complete", becameFinal: false });
    expect([await count("search_results"), await count("search_products"), await count("nutrition_matches")]).toEqual(counts);
    expect(await count("search_results", "search_id = ?", s)).toBe(1);
    expect((await db.prepare("SELECT completed_at FROM searches WHERE search_id = ?").bind(s).first<{ completed_at: number }>())?.completed_at).toBe(NOW + 10);
  });

  it("settles to partial (never complete) when page coverage is not full", async () => {
    const s = await search("enriching", { page_coverage: "partial", products_total: 1 });
    const p = await product();
    await member(s, p, 1);
    await lookup(p, { status: "no_match", next_attempt_at: NOW + DAY, wake_at: NOW + DAY });
    const out = await materialiseSearch(db, clock, s, CTX);
    expect(out).toMatchObject({ statusAfter: "partial", becameFinal: true, pending: 0 });
    const stored = await readMaterialisedResult(db, s, "rv-test");
    expect(stored?.items[0]?.outcome).toMatchObject({ rankStatus: "unrankable" });
    // late lookups never upgrade a coverage-partial search
    expect((await finalizeNutrition(db, clock, s, CTX)).statusAfter).toBe("partial");
  });

  it("does nothing for searches that are queued, fetching, failed or unknown", async () => {
    const s = await search("queued", { as_of: null, listing_stage: "pending" });
    expect(await materialiseSearch(db, clock, s, CTX)).toMatchObject({ materialised: false });
    expect(await materialiseSearch(db, clock, "nope", CTX)).toMatchObject({ materialised: false });
    expect(await count("search_results", "search_id = ?", s)).toBe(0);
  });

  it("a stored match whose nutrition belongs to another product is shown as nutrition_pending (write side never produces one)", async () => {
    const s = await search("enriching", { products_total: 1 });
    const p = await product();
    await member(s, p, 1);
    await lookup(p, { status: "matched", wake_at: NOW + DAY });
    const out = await materialiseSearch(db, clock, s, CTX);
    expect(out.unrankable).toBe(1);
    const stored = await readMaterialisedResult(db, s);
    expect(stored?.items[0]?.outcome).toMatchObject({ rankStatus: "unrankable", reasons: [{ code: "nutrition_pending" }] });
  });

  it("returns corrupt_state for unreadable or malformed stored results; null when none", async () => {
    const s = await search("complete", { ranking_version: "rv-bad" });
    expect(await readMaterialisedResult(db, s, "rv-bad")).toBeNull();
    const put = (json: string) =>
      db.prepare(`INSERT INTO search_results (search_id, ranking_version, input_version, computed_at, ranked_count, unverified_count, unrankable_count, payload_json)
VALUES (?1, 'rv-bad', 1, ?2, 0, 0, 0, ?3) ON CONFLICT (search_id, ranking_version) DO UPDATE SET payload_json = excluded.payload_json`)
        .bind(s, NOW, json).run();
    await put("{not json");
    expect(await code(readMaterialisedResult(db, s, "rv-bad"))).toBe("corrupt_state");
    expect(await code(readMaterialisedResult(db, s))).toBe("corrupt_state");
    await put(JSON.stringify({ rankingVersion: "rv-bad", computedAt: NOW, asOf: NOW, items: "nope" }));
    expect(await code(readMaterialisedResult(db, s, "rv-bad"))).toBe("corrupt_state");
    await put(JSON.stringify({ rankingVersion: "rv-bad", computedAt: NOW, asOf: NOW, items: [{ productId: "x", price: {}, product: {}, outcome: { rankStatus: "weird" } }] }));
    expect(await code(readMaterialisedResult(db, s, "rv-bad"))).toBe("corrupt_state");
  });

  it("treats a price without observed_at as missing, and a packaging object without required keys as corrupt_state", async () => {
    const s = await search("enriching", { products_total: 1 });
    const p = await product({ latest_observed_at: null });
    await member(s, p, 1);
    await materialiseSearch(db, clock, s, CTX);
    const stored = await readMaterialisedResult(db, s);
    expect(stored?.items[0]?.price.amountMinor).toBeNull();
    expect(stored?.items[0]?.outcome).toMatchObject({ rankStatus: "unrankable" });
    const s2 = await search("enriching", { products_total: 1 });
    const q = await product({ packaging_json: JSON.stringify({ cues: [] }) });
    await member(s2, q, 1);
    expect(await code(materialiseSearch(db, clock, s2, CTX))).toBe("corrupt_state");
  });

  it("returns corrupt_state when a product's packaging_json is unreadable", async () => {
    const s = await search("enriching", { products_total: 1 });
    const p = await product({ packaging_json: "{broken" });
    await member(s, p, 1);
    expect(await code(materialiseSearch(db, clock, s, CTX))).toBe("corrupt_state");
    expect(await count("search_results", "search_id = ?", s)).toBe(0);
  });

  it("gtin changed after a barcode_exact match, or an out-of-band verified listing_embedded row, is never verified", async () => {
    const s = await search("enriching", { products_total: 2 });
    const a = await product();
    const b = await product();
    await member(s, a, 1);
    await member(s, b, 2);
    await inProgress(a);
    const f = facts();
    await persistLookupOutcomes(db, clock, [matched(a, f, matchFor(a, f))]);
    await materialiseSearch(db, clock, s, CTX);
    expect((await readMaterialisedResult(db, s))?.items[0]?.nutrition).toMatchObject({ verified: true, matchConfidence: "verified" });
    await db.prepare("UPDATE products SET gtin = '00098765432109' WHERE product_id = ?").bind(a).run();
    // out-of-band row the CHECKs allow: barcode_exact + listing_embedded source + verified
    const le = `listing_embedded:${b}`;
    await insert("nutrition_records", { nutrition_id: le, source: "listing_embedded", source_ref: b, basis_kind: "per_100g", protein_g: 50, gtin: "00012345678905", fetched_at: NOW, expires_at: NOW + DAY });
    await insert("nutrition_matches", {
      product_id: b, nutrition_id: le, source: "listing_embedded", method: "barcode_exact", score: 100, confidence: "verified",
      verified: 1, matcher_version: "x", matched_at: NOW, expires_at: NOW + DAY,
    });
    await lookup(b, { status: "matched", wake_at: NOW + DAY });
    await materialiseSearch(db, clock, s, CTX);
    const items = (await readMaterialisedResult(db, s))!.items;
    for (const it of items) {
      expect(it.nutrition?.verified).toBe(false);
      expect(it.nutrition?.matchConfidence).toBe("high");
      // `high` may still rank (all other inputs verified), but it is never presented as a verified match.
    }
  });

  it("an interleaved stale materialisation cannot overwrite a newer blob/status (version guard, one retry, then superseded)", async () => {
    const { s, pendingP } = await seedSearch();
    let fired = false;
    const interleave = async (): Promise<void> => {
      if (fired) return;
      fired = true;
      const f = facts();
      await persistLookupOutcomes(db, clockAt(NOW + 50), [matched(pendingP, f, matchFor(pendingP, f))]);
      await materialiseSearch(db, clockAt(NOW + 50), s, CTX); // newer writer: pending 0 -> complete
    };
    const proxy = { prepare: (q: string) => db.prepare(q), batch: async (st: D1PreparedStatement[]) => { await interleave(); return db.batch(st); } } as unknown as D1Database;
    const out = await materialiseSearch(proxy, clockAt(NOW + 10), s, CTX); // read stale input first
    expect(out).toMatchObject({ materialised: true, superseded: false, pending: 0 });
    expect(await db.prepare("SELECT status FROM searches WHERE search_id = ?").bind(s).first()).toEqual({ status: "complete" });
    const stored = (await readMaterialisedResult(db, s))!;
    expect(stored.items.flatMap((i) => (i.outcome.rankStatus === "unrankable" ? [i] : []))).toEqual([]);
  });

  it("returns superseded and writes nothing when the version keeps moving", async () => {
    const { s } = await seedSearch();
    await materialiseSearch(db, clockAt(NOW + 1), s, CTX);
    const before = await db.prepare("SELECT computed_at FROM search_results WHERE search_id = ?").bind(s).first();
    const proxy = {
      prepare: (q: string) => db.prepare(q),
      batch: async (st: D1PreparedStatement[]) => {
        await db.prepare("UPDATE searches SET version = version + 1 WHERE search_id = ?").bind(s).run();
        return db.batch(st);
      },
    } as unknown as D1Database;
    const out = await materialiseSearch(proxy, clockAt(NOW + 99), s, CTX);
    expect(out).toMatchObject({ materialised: false, superseded: true });
    expect(await db.prepare("SELECT computed_at FROM search_results WHERE search_id = ?").bind(s).first()).toEqual(before);
  });

  it("reads the ranking input through the search_products primary key and PK probes (no scans)", async () => {
    const d = await plan(MATERIALISE_INPUT_SQL, "s");
    expect(d.some((x) => /SEARCH sp USING .*\(search_id=\?\)/.test(x))).toBe(true);
    expect(d.filter((x) => /^SCAN/.test(x))).toEqual([]);
    for (const alias of ["p", "nl", "nm", "nr"]) expect(d.some((x) => new RegExp(`SEARCH ${alias} USING`).test(x))).toBe(true);
  });
});
