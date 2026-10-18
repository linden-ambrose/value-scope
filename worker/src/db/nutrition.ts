// Nutrition persistence: database-design.md H10 (fan-out), H11 (claim), H12 (read + GTIN reuse), H13 (persist outcomes),
// H14 (progress, finalize nutrition, materialise). Named operations only; bound parameters only; injected clock.
//
// Write-side invariants enforced in code BEFORE any statement is sent (the DB CHECKs are the second line, never the first):
//   - tier 'none' is never persisted as a match (and no record is written): the outcome becomes a no_match with backoff;
//   - `verified` only for method barcode_exact (listing_embedded is clamped to 'high'); anything else is invalid_input;
//   - a match row's productId / nutritionId / source agree with the record it points at;
//   - no_match / failed / retry_wait always carry a finite next-attempt time (PD8: no permanent negative state).
// Rule B1: every statement whose success gates another is its own call; the batches below contain independent statements.
import type {
  EpochMs, Field, Gtin14, Money, NutrientBasis, NutritionFacts, NutritionId, NutritionLookupStatus, NutritionSource,
  PageEvidenceKind, ProductId, ProductNutritionMatch, ProductIdentity, Unit, CurrencyCode, MatchMethod, MatchConfidence,
  AvailabilityState, PageCoverage,
} from "@valuescope/contracts";
import { MATCH_CONFIDENCES, MATCH_METHODS, UNITS } from "@valuescope/contracts";
import type { FreshnessPolicy } from "../internal/freshness";
import type { MaterialisedResult } from "../internal/materialised";
import type { PackagingFacts } from "../internal/records";
import { MATCHER_VERSION, MIN_MATCH_SCORE } from "../domain/matching";
import type { ConfidenceTier } from "../domain/matching";
import { rankSearch } from "../domain/ranking";
import type { RankingInputItem } from "../domain/ranking";
import { chunk, DbError } from "./core";
import type { Clock, Db } from "./core";
import { observationsToNutrientRows, planNutrientRowsBatch } from "./nutrient-rows";
import type { NutrientRow } from "../internal/nutrient-rows";

/** A nutrition message carries at most this many products (queue-lifecycle.md section 6). */
export const MAX_NUTRITION_MESSAGE_PRODUCTS = 5;
/** Materialise about every 20 settled products (H14). */
export const MATERIALISE_EVERY = 20;
/** search_results.payload_json CHECK bound (migration 0001). */
export const MAX_PAYLOAD_CHARS = 1_500_000;

// ------------------------------------------------------------------ helpers

function wrap(e: unknown, what: string): never {
  if (e instanceof DbError) throw e;
  const msg = e instanceof Error ? e.message : String(e);
  if (/constraint|FOREIGN KEY|UNIQUE|CHECK/i.test(msg)) throw new DbError("constraint", `${what}: ${msg}`);
  throw new DbError("unavailable", `${what}: ${msg}`);
}

async function guard<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    return wrap(e, what);
  }
}

const invalid = (msg: string): never => {
  throw new DbError("invalid_input", msg);
};
const corrupt = (msg: string): never => {
  throw new DbError("corrupt_state", msg);
};

const isInt = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n);
const isFiniteNum = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n);

function uniq<T>(items: readonly T[]): T[] {
  return [...new Set(items)];
}

function placeholders(n: number, from: number): string {
  return Array.from({ length: n }, (_, i) => `?${from + i}`).join(", ");
}

// ------------------------------------------------------------------ H10 fan-out

/** Preferred form: by search membership (no parameter chunking). */
export const FANOUT_BY_SEARCH_SQL = `SELECT sp.product_id AS product_id
FROM search_products sp
LEFT JOIN nutrition_lookups nl ON nl.product_id = sp.product_id
LEFT JOIN nutrition_matches nm ON nm.product_id = sp.product_id
WHERE sp.search_id = ?1
  AND (nl.product_id IS NULL
       OR (nl.status IN ('no_match','failed') AND nl.next_attempt_at <= ?2)
       OR (nl.status = 'matched' AND nm.expires_at <= ?2))
ORDER BY sp.position`;

const fanOutByIdsSql = (n: number): string => `SELECT p.product_id AS product_id
FROM products p
LEFT JOIN nutrition_lookups nl ON nl.product_id = p.product_id
LEFT JOIN nutrition_matches nm ON nm.product_id = p.product_id
WHERE p.product_id IN (${placeholders(n, 2)})
  AND (nl.product_id IS NULL
       OR (nl.status IN ('no_match','failed') AND nl.next_attempt_at <= ?1)
       OR (nl.status = 'matched' AND nm.expires_at <= ?1))`;

/** Products of a search that need a lookup, in listing order. Products with in_progress/retry_wait or a fresh match are skipped. */
export async function selectNutritionFanOut(db: Db, clock: Clock, searchId: string): Promise<ProductId[]> {
  return guard("selectNutritionFanOut", async () => {
    const r = await db.prepare(FANOUT_BY_SEARCH_SQL).bind(searchId, clock.now()).all<{ product_id: string }>();
    return r.results.map((x) => x.product_id as ProductId);
  });
}

/** Same selection for an explicit id list (chunked <= 90 ids per statement). Result keeps the input order. */
export async function selectNutritionFanOutByIds(db: Db, clock: Clock, productIds: readonly ProductId[]): Promise<ProductId[]> {
  const ids = uniq(productIds);
  if (ids.length === 0) return [];
  return guard("selectNutritionFanOutByIds", async () => {
    const now = clock.now();
    const found = new Set<string>();
    for (const c of chunk(ids)) {
      const r = await db.prepare(fanOutByIdsSql(c.length)).bind(now, ...c).all<{ product_id: string }>();
      for (const row of r.results) found.add(row.product_id);
    }
    return ids.filter((id) => found.has(id));
  });
}

// ------------------------------------------------------------------ H11 claim

export interface ClaimedLookup {
  readonly productId: ProductId;
  readonly round: number;
  readonly attempts: number;
}

/**
 * Claims products for this consumer. A missing row is created (round 1, attempts 1). An existing row is taken over only when due
 * (retry_wait with next_attempt_at <= now, in_progress with an expired lease, no_match/failed due, matched revalidation due);
 * a new round (from matched/no_match/failed) increments `round` and restarts `attempts` at 1. Returns only the ids now owned.
 * The upsert is ONE statement, so exactly one of two concurrent claimers of the same product receives it.
 */
export async function claimNutritionLookups(
  db: Db, clock: Clock, productIds: readonly ProductId[], leaseMs: number,
): Promise<ClaimedLookup[]> {
  const ids = uniq(productIds);
  if (ids.length === 0) return [];
  if (ids.length > MAX_NUTRITION_MESSAGE_PRODUCTS) invalid(`claim of ${ids.length} products exceeds ${MAX_NUTRITION_MESSAGE_PRODUCTS}`);
  if (!isInt(leaseMs) || leaseMs <= 0) invalid("leaseMs must be a positive integer");
  const now = clock.now();
  // INSERT .. SELECT FROM products: an unknown product is simply not claimed (a deferred FK violation would surface only at commit).
  const sql = `INSERT INTO nutrition_lookups (product_id, status, round, attempts, lease_until, wake_at, updated_at)
SELECT p.product_id, 'in_progress', 1, 1, ?1, ?1, ?2 FROM products p WHERE p.product_id IN (${placeholders(ids.length, 3)})
ON CONFLICT (product_id) DO UPDATE SET
  status   = 'in_progress',
  attempts = CASE WHEN nutrition_lookups.status IN ('matched','no_match','failed') THEN 1 ELSE nutrition_lookups.attempts + 1 END,
  round    = CASE WHEN nutrition_lookups.status IN ('matched','no_match','failed') THEN nutrition_lookups.round + 1 ELSE nutrition_lookups.round END,
  lease_until = excluded.lease_until, wake_at = excluded.wake_at, updated_at = excluded.updated_at
WHERE (nutrition_lookups.status = 'retry_wait' AND nutrition_lookups.next_attempt_at <= excluded.updated_at)
   OR (nutrition_lookups.status = 'in_progress' AND nutrition_lookups.lease_until < excluded.updated_at)
   OR (nutrition_lookups.status IN ('no_match','failed') AND nutrition_lookups.next_attempt_at <= excluded.updated_at)
   OR (nutrition_lookups.status = 'matched' AND nutrition_lookups.wake_at <= excluded.updated_at)
RETURNING product_id, round, attempts`;
  return guard("claimNutritionLookups", async () => {
    const r = await db.prepare(sql).bind(now + leaseMs, now, ...ids).all<{ product_id: string; round: number; attempts: number }>();
    const got = new Map(r.results.map((x) => [x.product_id, x]));
    const out: ClaimedLookup[] = [];
    for (const id of ids) {
      const x = got.get(id);
      if (x !== undefined) out.push({ productId: id, round: x.round, attempts: x.attempts });
    }
    return out;
  });
}

const MAX_FANOUT_LIMIT = 1000;

/** Same selection and order as FANOUT_BY_SEARCH_SQL, with the round the sender observes (existing row's round, else 1) and a bound. */
export const FANOUT_WITH_ROUND_SQL = `SELECT sp.product_id AS product_id, COALESCE(nl.round, 1) AS round
FROM search_products sp
LEFT JOIN nutrition_lookups nl ON nl.product_id = sp.product_id
LEFT JOIN nutrition_matches nm ON nm.product_id = sp.product_id
WHERE sp.search_id = ?1
  AND (nl.product_id IS NULL
       OR (nl.status IN ('no_match','failed') AND nl.next_attempt_at <= ?2)
       OR (nl.status = 'matched' AND nm.expires_at <= ?2))
ORDER BY sp.position
LIMIT ?3`;

/** selectNutritionFanOut plus the observed round, at most `limit` (1..1000) products in listing order. */
export async function selectNutritionFanOutWithRound(
  db: Db, searchId: string, limit: number, clock: Clock,
): Promise<{ productId: ProductId; round: number }[]> {
  if (!isInt(limit) || limit < 1 || limit > MAX_FANOUT_LIMIT) invalid(`limit must be an integer within 1..${MAX_FANOUT_LIMIT}`);
  return guard("selectNutritionFanOutWithRound", async () => {
    const r = await db.prepare(FANOUT_WITH_ROUND_SQL).bind(searchId, clock.now(), limit).all<{ product_id: string; round: number }>();
    return r.results.map((x) => ({ productId: x.product_id as ProductId, round: x.round }));
  });
}

// ------------------------------------------------------------------ stale lease release

/** In-progress lookups whose lease expired (wake_at mirrors lease_until for in_progress, so the partial wake index serves it). */
export const RELEASE_STALE_LEASES_SQL = `UPDATE nutrition_lookups
SET status = 'retry_wait', next_attempt_at = ?1, wake_at = ?1, lease_until = NULL, updated_at = ?1
WHERE product_id IN (
  SELECT product_id FROM nutrition_lookups
  WHERE wake_at < ?1 AND status = 'in_progress' AND lease_until < ?1
  ORDER BY wake_at LIMIT ?2)
  AND status = 'in_progress' AND lease_until < ?1
RETURNING product_id`;

/**
 * Moves expired in_progress lookups to retry_wait, due now. No attempt increment, no no_match, never a match/verified write.
 * Status and expiry are re-checked in the UPDATE, so a replay or a concurrent claim/outcome is untouched. Returns the released ids.
 */
export async function releaseStaleNutritionLeases(db: Db, clock: Clock, opts: { readonly limit: number }): Promise<ProductId[]> {
  if (!isInt(opts.limit) || opts.limit < 1 || opts.limit > 25) invalid("limit must be an integer within 1..25");
  return guard("releaseStaleNutritionLeases", async () => {
    const r = await db.prepare(RELEASE_STALE_LEASES_SQL).bind(clock.now(), opts.limit).all<{ product_id: string }>();
    return r.results.map((x) => x.product_id as ProductId);
  });
}

// ------------------------------------------------------------------ H12 read + reuse

export interface ClaimedProduct {
  readonly productId: ProductId;
  readonly title: string | null;
  readonly brand: string | null;
  readonly gtin: Gtin14 | null;
  /** Present when a listing-embedded record exists for this product ('listing_embedded:<productId>'). */
  readonly listingNutritionId: NutritionId | null;
}

/** Product facts the matcher needs for the claimed products (one statement, <= 5 ids). */
export async function readClaimedProducts(db: Db, productIds: readonly ProductId[]): Promise<ClaimedProduct[]> {
  const ids = uniq(productIds);
  if (ids.length === 0) return [];
  if (ids.length > MAX_NUTRITION_MESSAGE_PRODUCTS) invalid(`read of ${ids.length} products exceeds ${MAX_NUTRITION_MESSAGE_PRODUCTS}`);
  const sql = `SELECT p.product_id AS product_id, p.title AS title, p.brand AS brand, p.gtin AS gtin, nr.nutrition_id AS listing_nutrition_id
FROM products p
LEFT JOIN nutrition_records nr ON nr.nutrition_id = 'listing_embedded:' || p.product_id
WHERE p.product_id IN (${placeholders(ids.length, 1)})`;
  return guard("readClaimedProducts", async () => {
    const r = await db.prepare(sql).bind(...ids).all<{
      product_id: string; title: string | null; brand: string | null; gtin: string | null; listing_nutrition_id: string | null;
    }>();
    const byId = new Map(r.results.map((x) => [x.product_id, x]));
    const out: ClaimedProduct[] = [];
    for (const id of ids) {
      const x = byId.get(id);
      if (x === undefined) continue;
      out.push({
        productId: id, title: x.title, brand: x.brand, gtin: x.gtin as Gtin14 | null,
        listingNutritionId: x.listing_nutrition_id as NutritionId | null,
      });
    }
    return out;
  });
}

export interface ReusableNutrition {
  readonly nutritionId: NutritionId;
  readonly source: NutritionSource;
  readonly fetchedAt: EpochMs;
  readonly expiresAt: EpochMs;
}

/**
 * Unexpired usda_fdc / open_food_facts record per GTIN-14 (idx_nutrition_records_gtin). One independent probe per distinct GTIN,
 * sent as one batch (<= 5). The caller persists the reuse as method barcode_exact (the only path to `verified`).
 */
export async function findReusableNutritionByGtins(
  db: Db, clock: Clock, gtins: readonly Gtin14[],
): Promise<Map<Gtin14, ReusableNutrition>> {
  const list = uniq(gtins);
  const out = new Map<Gtin14, ReusableNutrition>();
  if (list.length === 0) return out;
  if (list.length > MAX_NUTRITION_MESSAGE_PRODUCTS) invalid(`GTIN probe of ${list.length} exceeds ${MAX_NUTRITION_MESSAGE_PRODUCTS}`);
  const now = clock.now();
  const sql = `SELECT nutrition_id, source, fetched_at, expires_at FROM nutrition_records
WHERE gtin = ?1 AND source IN ('usda_fdc','open_food_facts') AND expires_at > ?2
ORDER BY fetched_at DESC, nutrition_id LIMIT 1`;
  return guard("findReusableNutritionByGtins", async () => {
    const res = await db.batch(list.map((g) => db.prepare(sql).bind(g, now)));
    res.forEach((r, i) => {
      const row = (r.results as { nutrition_id: string; source: string; fetched_at: number; expires_at: number }[])[0];
      const g = list[i];
      if (row !== undefined && g !== undefined) {
        out.set(g, {
          nutritionId: row.nutrition_id as NutritionId, source: row.source as NutritionSource,
          fetchedAt: row.fetched_at as EpochMs, expiresAt: row.expires_at as EpochMs,
        });
      }
    });
    return out;
  });
}

// ------------------------------------------------------------------ record decode / encode

export const RECORD_COLUMNS = `nr.nutrition_id AS nr_nutrition_id, nr.source AS nr_source, nr.source_ref AS nr_source_ref,
  nr.basis_kind AS nr_basis_kind, nr.basis_issue AS nr_basis_issue, nr.serving_amount AS nr_serving_amount,
  nr.serving_unit AS nr_serving_unit, nr.serving_household_text AS nr_serving_household_text,
  nr.pieces_per_serving AS nr_pieces_per_serving, nr.servings_per_package AS nr_servings_per_package,
  nr.protein_g AS nr_protein_g, nr.calories_kcal AS nr_calories_kcal, nr.fat_g AS nr_fat_g, nr.carbs_g AS nr_carbs_g,
  nr.fiber_g AS nr_fiber_g, nr.sugar_g AS nr_sugar_g, nr.sodium_mg AS nr_sodium_mg, nr.name AS nr_name, nr.brand AS nr_brand,
  nr.gtin AS nr_gtin, nr.fetched_at AS nr_fetched_at, nr.expires_at AS nr_expires_at`;

export type Raw = Record<string, unknown>;

export function decodeFacts(r: Raw): NutritionFacts | null {
  if (r["nr_nutrition_id"] === null || r["nr_nutrition_id"] === undefined) return null;
  const kind = r["nr_basis_kind"] as string | null;
  let basis: NutrientBasis | null = null;
  if (kind === "per_100g" || kind === "per_100ml" || kind === "per_package") basis = { kind };
  else if (kind === "per_serving") {
    const amount = r["nr_serving_amount"] as number | null;
    const unit = r["nr_serving_unit"] as Unit | null;
    basis = {
      kind: "per_serving",
      serving: {
        quantity: amount !== null && unit !== null ? { value: amount, unit } : null,
        householdText: r["nr_serving_household_text"] as string | null,
        piecesPerServing: r["nr_pieces_per_serving"] as number | null,
      },
    };
  }
  const num = (k: string): number | null => (r[k] as number | null | undefined) ?? null;
  return {
    nutritionId: r["nr_nutrition_id"] as NutritionId,
    source: r["nr_source"] as NutritionSource,
    sourceRef: r["nr_source_ref"] as string,
    basisIssue: (r["nr_basis_issue"] as "mixed" | "unknown" | null) ?? null,
    basis,
    amounts: {
      proteinG: num("nr_protein_g"), caloriesKcal: num("nr_calories_kcal"), fatG: num("nr_fat_g"), carbsG: num("nr_carbs_g"),
      fiberG: num("nr_fiber_g"), sugarG: num("nr_sugar_g"), sodiumMg: num("nr_sodium_mg"),
    },
    servingsPerPackage: num("nr_servings_per_package"),
    name: (r["nr_name"] as string | null) ?? null,
    brand: (r["nr_brand"] as string | null) ?? null,
    gtin: (r["nr_gtin"] as Gtin14 | null) ?? null,
    fetchedAt: r["nr_fetched_at"] as EpochMs,
    expiresAt: r["nr_expires_at"] as EpochMs,
  };
}

/** Decoded nutrition records by id (<= 90 per statement). Missing ids are absent from the map. */
export async function readNutritionFacts(db: Db, ids: readonly NutritionId[]): Promise<Map<NutritionId, NutritionFacts>> {
  const out = new Map<NutritionId, NutritionFacts>();
  const list = uniq(ids);
  if (list.length === 0) return out;
  return guard("readNutritionFacts", async () => {
    for (const c of chunk(list)) {
      const sql = `SELECT ${RECORD_COLUMNS} FROM nutrition_records nr WHERE nr.nutrition_id IN (${placeholders(c.length, 1)})`;
      const r = await db.prepare(sql).bind(...c).all<Raw>();
      for (const row of r.results) {
        const f = decodeFacts(row);
        if (f !== null) out.set(f.nutritionId, f);
      }
    }
    return out;
  });
}

const DB_SOURCES: readonly NutritionSource[] = ["listing_embedded", "usda_fdc", "open_food_facts"];
const nonNeg = (v: number | null, what: string): void => {
  if (v !== null && (!isFiniteNum(v) || v < 0)) invalid(`${what} must be a finite number >= 0 or null`);
};

function checkFacts(f: NutritionFacts): void {
  // M29: label records are written ONLY by db/label-ingest.ts (bundle path, with label provenance); never by the lookup writer.
  if (f.source === "label_extraction") invalid("label_extraction records need label provenance not present in NutritionFacts");
  if (!DB_SOURCES.includes(f.source)) invalid(`unknown nutrition source ${String(f.source)}`);
  if (typeof f.sourceRef !== "string" || f.sourceRef === "") invalid("sourceRef is required");
  if ((f.nutritionId as string) !== `${f.source}:${f.sourceRef}`) invalid(`nutritionId must be '<source>:<sourceRef>', got ${f.nutritionId}`);
  if (!isInt(f.fetchedAt) || !isInt(f.expiresAt)) invalid("fetchedAt/expiresAt must be integer epoch ms");
  if ((f.basis === null) === (f.basisIssue === null)) invalid("exactly one of basis / basisIssue must be set");
  const a = f.amounts;
  nonNeg(a.proteinG, "proteinG"); nonNeg(a.caloriesKcal, "caloriesKcal"); nonNeg(a.fatG, "fatG"); nonNeg(a.carbsG, "carbsG");
  nonNeg(a.fiberG, "fiberG"); nonNeg(a.sugarG, "sugarG"); nonNeg(a.sodiumMg, "sodiumMg");
  if (f.servingsPerPackage !== null && !(isFiniteNum(f.servingsPerPackage) && f.servingsPerPackage > 0)) invalid("servingsPerPackage must be > 0 or null");
  if (f.basis?.kind === "per_serving") {
    const s = f.basis.serving;
    if (s.quantity !== null && !(isFiniteNum(s.quantity.value) && s.quantity.value > 0 && UNITS.includes(s.quantity.unit))) {
      invalid("serving quantity must be > 0 with a known unit");
    }
    if (s.piecesPerServing !== null && !(isFiniteNum(s.piecesPerServing) && s.piecesPerServing > 0)) invalid("piecesPerServing must be > 0 or null");
  }
}

function recordStatement(db: Db, f: NutritionFacts): D1PreparedStatement {
  const s = f.basis?.kind === "per_serving" ? f.basis.serving : null;
  const a = f.amounts;
  return db.prepare(`INSERT INTO nutrition_records (nutrition_id, source, source_ref, basis_kind, basis_issue, serving_amount, serving_unit,
  serving_household_text, pieces_per_serving, servings_per_package, protein_g, calories_kcal, fat_g, carbs_g, fiber_g, sugar_g, sodium_mg,
  name, brand, gtin, fetched_at, expires_at)
VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22)
ON CONFLICT (nutrition_id) DO UPDATE SET basis_kind = excluded.basis_kind, basis_issue = excluded.basis_issue,
  serving_amount = excluded.serving_amount, serving_unit = excluded.serving_unit, serving_household_text = excluded.serving_household_text,
  pieces_per_serving = excluded.pieces_per_serving, servings_per_package = excluded.servings_per_package, protein_g = excluded.protein_g,
  calories_kcal = excluded.calories_kcal, fat_g = excluded.fat_g, carbs_g = excluded.carbs_g, fiber_g = excluded.fiber_g,
  sugar_g = excluded.sugar_g, sodium_mg = excluded.sodium_mg, name = excluded.name, brand = excluded.brand, gtin = excluded.gtin,
  fetched_at = excluded.fetched_at, expires_at = excluded.expires_at`).bind(
    f.nutritionId, f.source, f.sourceRef, f.basis?.kind ?? null, f.basisIssue,
    s?.quantity?.value ?? null, s?.quantity?.unit ?? null, s?.householdText ?? null, s?.piecesPerServing ?? null,
    f.servingsPerPackage, a.proteinG, a.caloriesKcal, a.fatG, a.carbsG, a.fiberG, a.sugarG, a.sodiumMg,
    f.name, f.brand, f.gtin, f.fetchedAt, f.expiresAt,
  );
}

// ------------------------------------------------------------------ H13 persist outcomes

/** The match to persist. `verified` is derived (confidence === 'verified'); `matcherVersion` is always MATCHER_VERSION. */
export interface MatchWrite {
  readonly productId: ProductId;
  readonly nutritionId: NutritionId;
  readonly source: NutritionSource;
  readonly method: MatchMethod;
  readonly score: number;
  readonly confidence: ConfidenceTier;
  readonly matchedName: string | null;
  readonly matchedBrand: string | null;
  readonly matchedAt: EpochMs;
  readonly expiresAt: EpochMs;
}

export type LookupOutcome =
  | {
      readonly kind: "matched";
      readonly productId: ProductId;
      readonly match: MatchWrite;
      /** The record to upsert. Null = reuse an existing record (GTIN reuse); it must exist with the same source. */
      readonly facts: NutritionFacts | null;
      /** Used when the tier turns out to be 'none' (the outcome is then a no_match, never a stored match). */
      readonly noMatchNextAttemptAt: EpochMs;
    }
  | { readonly kind: "no_match"; readonly productId: ProductId; readonly nextAttemptAt: EpochMs }
  | { readonly kind: "retry_wait" | "failed"; readonly productId: ProductId; readonly nextAttemptAt: EpochMs; readonly errorCode: string };

export interface PersistedOutcome {
  readonly productId: ProductId;
  /** Final lookup status written (or that would have been written). */
  readonly status: Extract<NutritionLookupStatus, "matched" | "no_match" | "retry_wait" | "failed">;
  /** A matched outcome was converted to no_match because the tier was 'none'. */
  readonly droppedTierNone: boolean;
  /** The lookup row left in_progress. False when a stale consumer lost the guard (a newer outcome stands). */
  readonly lookupUpdated: boolean;
  /** The match row was written (false when an existing better/unexpired match was kept, or no match applies). */
  readonly matchWritten: boolean;
  /**
   * M15: the record's per-nutrient rows were persisted by the second (compensating) batch. False when the record has no
   * nutrients, on the reuse path, or when that batch failed (record + match stay committed; readers fall back to the legacy
   * columns, and rows predating the refreshed record are stale-detected).
   */
  readonly nutrientsWritten: boolean;
}

interface Plan {
  readonly outcome: LookupOutcome;
  readonly status: PersistedOutcome["status"];
  readonly dropped: boolean;
  readonly nextAttemptAt: EpochMs | null;
  readonly match: (MatchWrite & { readonly confidence: MatchConfidence }) | null;
}

function planOutcome(o: LookupOutcome, now: EpochMs): Plan {
  const future = (t: unknown, what: string): EpochMs => {
    if (!isInt(t) || t <= now) invalid(`${what} must be an integer epoch ms after now (PD8: no permanent negative state)`);
    return t as EpochMs;
  };
  switch (o.kind) {
    case "no_match":
      return { outcome: o, status: "no_match", dropped: false, nextAttemptAt: future(o.nextAttemptAt, "nextAttemptAt"), match: null };
    case "retry_wait":
    case "failed":
      if (typeof o.errorCode !== "string" || o.errorCode === "") invalid(`${o.kind} needs an errorCode`);
      return { outcome: o, status: o.kind, dropped: false, nextAttemptAt: future(o.nextAttemptAt, "nextAttemptAt"), match: null };
    case "matched": {
      const m = o.match;
      const noMatchAt = future(o.noMatchNextAttemptAt, "noMatchNextAttemptAt");
      if (m.productId !== o.productId) invalid(`match.productId ${m.productId} differs from outcome ${o.productId}`);
      if (!isFiniteNum(m.score) || m.score < 0 || m.score > 100) invalid("score must be within 0..100");
      if (!(MATCH_METHODS as readonly string[]).includes(m.method)) invalid(`unknown match method ${String(m.method)}`);
      if (m.confidence !== "none" && !(MATCH_CONFIDENCES as readonly string[]).includes(m.confidence)) {
        invalid(`unknown match confidence ${String(m.confidence)}`);
      }
      // Tier 'none' (explicit, or a fuzzy score under the minimum): never a match row, never a record.
      const none = m.confidence === "none" || (m.method === "fuzzy_title_brand" && m.score < MIN_MATCH_SCORE);
      if (none) return { outcome: o, status: "no_match", dropped: true, nextAttemptAt: noMatchAt, match: null };
      let confidence: MatchConfidence = m.confidence as MatchConfidence;
      // A seller label is never verified, whatever the method: clamp for its own method, refuse any other combination.
      if (m.source === "listing_embedded" && confidence === "verified") {
        if (m.method !== "listing_embedded") invalid(`source listing_embedded cannot be verified via ${m.method}`);
        confidence = "high";
      }
      if (m.method === "listing_embedded" && confidence === "verified") confidence = "high";
      if (m.method === "barcode_exact" && m.source !== "usda_fdc" && m.source !== "open_food_facts") {
        invalid(`barcode_exact requires an external source, got ${m.source}`);
      }
      if (confidence === "verified" && m.method !== "barcode_exact") invalid(`verified is only valid for barcode_exact, got ${m.method}`);
      if (m.method === "barcode_exact" && m.score !== 100) invalid("barcode_exact requires score 100");
      if (m.method === "listing_embedded" && m.source !== "listing_embedded") invalid("listing_embedded method requires source listing_embedded");
      // M29: label data never becomes a nutrition match; eligibility lives in label_evidence (db/label-ingest.ts).
      if (m.method === "label_extraction" || m.source === "label_extraction") invalid("label_extraction matches are not persistable yet");
      if (!DB_SOURCES.includes(m.source)) invalid(`unknown source ${String(m.source)}`);
      if (!isInt(m.matchedAt) || !isInt(m.expiresAt) || m.expiresAt <= m.matchedAt) invalid("matchedAt/expiresAt must be integers with expiresAt > matchedAt");
      if (m.nutritionId === "" || (m.nutritionId as string).split(":", 1)[0] !== m.source) invalid("nutritionId prefix must equal source");
      if (m.method === "listing_embedded" && m.nutritionId !== (`listing_embedded:${o.productId}` as NutritionId)) {
        invalid("listing_embedded match must point at this product's own record");
      }
      if (o.facts !== null) {
        checkFacts(o.facts);
        if (o.facts.nutritionId !== m.nutritionId) invalid("facts.nutritionId differs from match.nutritionId");
        if (o.facts.source !== m.source) invalid("facts.source differs from match.source");
        if (m.expiresAt > o.facts.expiresAt) invalid("match.expiresAt exceeds the record's expiresAt");
        if (m.method === "listing_embedded" && o.facts.sourceRef !== o.productId) invalid("listing_embedded sourceRef must be the productId");
      } else if (m.method === "listing_embedded") {
        invalid("listing_embedded matches must carry their facts");
      }
      return { outcome: o, status: "matched", dropped: false, nextAttemptAt: null, match: { ...m, confidence } };
    }
  }
}

/**
 * Persists one message's outcomes in ONE db.batch (<= 5 products, <= 3 statements each). Validation and the reuse pre-read happen
 * before the batch; a validation failure writes nothing. Replay-safe: records and matches are upserts, the lookup update is guarded
 * by `status = 'in_progress'` so a stale consumer cannot overwrite a newer outcome.
 */
export async function persistLookupOutcomes(db: Db, clock: Clock, outcomes: readonly LookupOutcome[]): Promise<PersistedOutcome[]> {
  if (outcomes.length === 0) return [];
  if (outcomes.length > MAX_NUTRITION_MESSAGE_PRODUCTS) invalid(`${outcomes.length} outcomes exceed ${MAX_NUTRITION_MESSAGE_PRODUCTS}`);
  const ids = outcomes.map((o) => o.productId);
  if (new Set(ids).size !== ids.length) invalid("duplicate productId in outcomes");
  const now = clock.now();
  const plans = outcomes.map((o) => planOutcome(o, now));

  let productGtins = new Map<string, string | null>();
  // Every matched product must exist: a missing parent would only fail at commit (deferred FK), which is not a clean error.
  const matchedIds = plans.filter((p) => p.match !== null).map((p) => p.outcome.productId);
  if (matchedIds.length > 0) {
    const known = await guard("persistLookupOutcomes.productCheck", async () =>
      db.prepare(`SELECT product_id, gtin FROM products WHERE product_id IN (${placeholders(matchedIds.length, 1)})`)
        .bind(...matchedIds).all<{ product_id: string; gtin: string | null }>());
    productGtins = new Map(known.results.map((r) => [r.product_id, r.gtin]));
    for (const id of matchedIds) if (!productGtins.has(id)) invalid(`unknown product ${id}`);
    // barcode_exact (the only path to verified) needs a non-null product GTIN equal to the facts' GTIN.
    for (const p of plans) {
      if (p.match?.method !== "barcode_exact" || p.outcome.kind !== "matched" || p.outcome.facts === null) continue;
      const g = productGtins.get(p.outcome.productId) ?? null;
      if (g === null || p.outcome.facts.gtin !== g) invalid(`barcode_exact for ${p.outcome.productId}: record GTIN does not equal the product GTIN`);
    }
  }

  // Reuse path: the referenced record must exist with the match's source (a separate read: B1).
  const reuse = plans.flatMap((p) => (p.match !== null && p.outcome.kind === "matched" && p.outcome.facts === null ? [p.match] : []));
  if (reuse.length > 0) {
    const reuseIds = uniq(reuse.map((m) => m.nutritionId));
    const rows = await guard("persistLookupOutcomes.reuseCheck", async () =>
      db.prepare(`SELECT nutrition_id, source, gtin, expires_at FROM nutrition_records WHERE nutrition_id IN (${placeholders(reuseIds.length, 1)})`)
        .bind(...reuseIds).all<{ nutrition_id: string; source: string; gtin: string | null; expires_at: number }>());
    const recs = new Map(rows.results.map((r) => [r.nutrition_id, r]));
    const have = new Map(rows.results.map((r) => [r.nutrition_id, r.source]));
    for (const m of reuse) {
      const src = have.get(m.nutritionId);
      if (src === undefined) invalid(`reused record ${m.nutritionId} does not exist`);
      const rec = recs.get(m.nutritionId)!;
      if (m.expiresAt > rec.expires_at) invalid("match.expiresAt exceeds the reused record's expiresAt");
      if (m.method === "barcode_exact") {
        const g = productGtins.get(m.productId) ?? null;
        if (g === null || rec.gtin !== g) invalid(`reused record ${m.nutritionId} GTIN does not equal the product GTIN`);
      }
      if (src !== m.source) invalid(`reused record ${m.nutritionId} has source ${String(src)}, match says ${m.source}`);
    }
  }

  const stmts: D1PreparedStatement[] = [];
  const index: { lookup: number; match: number }[] = [];
  for (const p of plans) {
    let matchIdx = -1;
    const pid = p.outcome.productId;
    if (p.match !== null && p.outcome.kind === "matched") {
      const m = p.match;
      if (p.outcome.facts !== null) stmts.push(recordStatement(db, p.outcome.facts));
      matchIdx = stmts.length;
      stmts.push(db.prepare(`INSERT INTO nutrition_matches (product_id, nutrition_id, source, method, score, confidence, verified,
  matched_name, matched_brand, matcher_version, matched_at, expires_at)
VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12)
ON CONFLICT (product_id) DO UPDATE SET nutrition_id = excluded.nutrition_id, source = excluded.source, method = excluded.method,
  score = excluded.score, confidence = excluded.confidence, verified = excluded.verified, matched_name = excluded.matched_name,
  matched_brand = excluded.matched_brand, matcher_version = excluded.matcher_version, matched_at = excluded.matched_at,
  expires_at = excluded.expires_at
  WHERE excluded.score > nutrition_matches.score
     OR (excluded.score = nutrition_matches.score AND excluded.matched_at >= nutrition_matches.matched_at)
     OR nutrition_matches.expires_at <= excluded.matched_at
     OR nutrition_matches.matcher_version <> excluded.matcher_version`).bind(
        pid, m.nutritionId, m.source, m.method, m.score, m.confidence, m.confidence === "verified" ? 1 : 0,
        m.matchedName, m.matchedBrand, MATCHER_VERSION, m.matchedAt, m.expiresAt));
    }
    const lookupIdx = stmts.length;
    if (p.status === "matched" && p.match !== null) {
      stmts.push(db.prepare(`UPDATE nutrition_lookups SET status = 'matched', lease_until = NULL, next_attempt_at = NULL,
  wake_at = COALESCE((SELECT expires_at FROM nutrition_matches WHERE product_id = ?1), ?2),
  resolved_at = ?3, last_error_code = NULL, updated_at = ?3 WHERE product_id = ?1 AND status = 'in_progress'`)
        .bind(pid, p.match.expiresAt, now));
    } else if (p.status === "no_match") {
      stmts.push(db.prepare(`UPDATE nutrition_lookups SET status = 'no_match', lease_until = NULL, next_attempt_at = ?2, wake_at = ?2,
  resolved_at = ?3, last_error_code = NULL, updated_at = ?3 WHERE product_id = ?1 AND status = 'in_progress'`)
        .bind(pid, p.nextAttemptAt, now));
    } else {
      const code = p.outcome.kind === "retry_wait" || p.outcome.kind === "failed" ? p.outcome.errorCode : null;
      stmts.push(db.prepare(`UPDATE nutrition_lookups SET status = ?4, lease_until = NULL, next_attempt_at = ?2, wake_at = ?2,
  last_error_code = ?5, last_error_at = ?3, updated_at = ?3 WHERE product_id = ?1 AND status = 'in_progress'`)
        .bind(pid, p.nextAttemptAt, now, p.status, code));
    }
    index.push({ lookup: lookupIdx, match: matchIdx });
  }

  // M15 nutrient rows: validated now (invalid input writes nothing), sent AFTER the main batch as ONE bounded batch
  // (constant 2 statements: ONE DELETE ... IN + ONE json_each INSERT; see nutrientRowsBatchStatements). Reuse (facts === null) and no_match/dropped outcomes have none.
  // A rejected observation set drops only that record's nutrients (legacy record + match persist as before).
  // Same nutritionId => same upserted record: keep the LAST plan (record-upsert order), claim it for every sharing outcome.
  // EVERY plan that upserts a record takes part in the dedupe (the last upsert's fetched_at/legacy columns win), also one
  // with no/invalid observations: its group is zero-row (DELETE-only) so an earlier outcome's rows never survive it.
  const perOutcome = plans.map((p) => {
    const o = p.outcome;
    if (p.match === null || o.kind !== "matched" || o.facts === null) return null;
    const id = o.facts.nutritionId as string;
    const obs = o.facts.nutrients;
    if (obs === undefined || obs.length === 0) return { nutritionId: id, rows: [] as NutrientRow[] };
    try {
      return { nutritionId: id, rows: observationsToNutrientRows(o.facts.nutritionId, obs) };
    } catch (e) {
      if (e instanceof DbError && e.code === "invalid_input") return { nutritionId: id, rows: [] as NutrientRow[] };
      throw e;
    }
  });
  const lastById = new Map<string, NonNullable<(typeof perOutcome)[number]>>();
  for (const np of perOutcome) if (np !== null) lastById.set(np.nutritionId, np);
  const batchPlan = planNutrientRowsBatch(db, [...lastById.values()]);
  const nutrientStmts = batchPlan.statements;

  const res = await guard("persistLookupOutcomes", () => db.batch(stmts));

  const nutrientsOk: boolean[] = plans.map(() => false);
  if (nutrientStmts.length > 0) {
    try {
      const nres = await db.batch(nutrientStmts);
      // All-or-nothing per batch: meta.changes of the INSERT(s) is aggregate, so nutrientsWritten is true for every
      // planned outcome only when the inserted total equals the planned row total (a missing parent => none claimed).
      const inserted = nres.slice(1).reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
      if (inserted === batchPlan.plannedRows) {
        perOutcome.forEach((np, i) => { if (np !== null && (batchPlan.keptByNutritionId.get(np.nutritionId) ?? 0) > 0) nutrientsOk[i] = true; });
      }
    } catch {
      // Compensation by design: the record and match are committed; readers use the legacy columns.
    }
  }
  return plans.map((p, i) => {
    const ix = index[i];
    const changed = (n: number | undefined): number => (n === undefined ? 0 : (res[n]?.meta.changes ?? 0));
    return {
      productId: p.outcome.productId,
      status: p.status,
      droppedTierNone: p.dropped,
      lookupUpdated: changed(ix?.lookup) > 0,
      matchWritten: ix !== undefined && ix.match >= 0 && changed(ix.match) > 0,
      nutrientsWritten: nutrientsOk[i] === true,
    };
  });
}

// ------------------------------------------------------------------ H14 progress

export interface NutritionProgress {
  readonly productsTotal: number;
  readonly nutritionResolved: number;
  readonly pageCoverage: PageCoverage | null;
  readonly status: string;
  readonly nutritionDeadlineAt: EpochMs | null;
  /** nutritionResolved reached productsTotal: run the authoritative recount / finalize. */
  readonly shouldFinalize: boolean;
  /** Stateless cadence: crossed a multiple of 20 or reached the total. */
  readonly shouldMaterialise: boolean;
}

/**
 * Adds `settled` (products settled by THIS delivery; a redelivery whose claim returned nothing passes 0) to the search's counter.
 * Only enriching/partial searches move. Returns null when the search is not in a state that accepts progress.
 * The counter is a hint: the authoritative value is written by materialiseSearch from a recount.
 */
export async function recordNutritionProgress(db: Db, clock: Clock, searchId: string, settled: number): Promise<NutritionProgress | null> {
  if (!isInt(settled) || settled < 0) invalid("settled must be a non-negative integer");
  return guard("recordNutritionProgress", async () => {
    const now = clock.now();
    type R = { products_total: number; nutrition_resolved: number; page_coverage: PageCoverage | null; status: string; nutrition_deadline_at: number | null };
    let row: R | null;
    if (settled > 0) {
      const r = await db.prepare(`UPDATE searches SET nutrition_resolved = MIN(products_total, nutrition_resolved + ?2),
  version = version + 1, updated_at = ?3
WHERE search_id = ?1 AND status IN ('enriching','partial')
RETURNING products_total, nutrition_resolved, page_coverage, status, nutrition_deadline_at`).bind(searchId, settled, now).all<R>();
      row = r.results[0] ?? null;
    } else {
      row = await db.prepare(`SELECT products_total, nutrition_resolved, page_coverage, status, nutrition_deadline_at FROM searches
WHERE search_id = ?1 AND status IN ('enriching','partial')`).bind(searchId).first<R>();
    }
    if (row === null) return null;
    const reached = row.nutrition_resolved >= row.products_total;
    const crossed = Math.floor(row.nutrition_resolved / MATERIALISE_EVERY) > Math.floor((row.nutrition_resolved - settled) / MATERIALISE_EVERY);
    return {
      productsTotal: row.products_total, nutritionResolved: row.nutrition_resolved, pageCoverage: row.page_coverage,
      status: row.status, nutritionDeadlineAt: row.nutrition_deadline_at as EpochMs | null,
      shouldFinalize: reached, shouldMaterialise: reached || (settled > 0 && crossed),
    };
  });
}

/** Authoritative recount: products of the search with no lookup row or a lookup still in_progress/retry_wait. */
export const PENDING_COUNT_SQL = `SELECT COUNT(*) AS pending
FROM search_products sp
LEFT JOIN nutrition_lookups nl ON nl.product_id = sp.product_id
WHERE sp.search_id = ?1 AND (nl.product_id IS NULL OR nl.status IN ('in_progress','retry_wait'))`;

export async function countPendingNutrition(db: Db, searchId: string): Promise<number> {
  return guard("countPendingNutrition", async () => {
    const r = await db.prepare(PENDING_COUNT_SQL).bind(searchId).first<{ pending: number }>();
    return r?.pending ?? 0;
  });
}

// ------------------------------------------------------------------ H14 materialise

/** Ranking input: one statement, ~5N rows read (database-design.md H14, plus the identity/packaging columns decode needs). */
export const MATERIALISE_INPUT_SQL = `SELECT sp.position AS position, sp.page AS page, sp.attribution AS attribution,
  p.product_id AS product_id, p.marketplace AS marketplace, p.identity_kind AS identity_kind, p.identity_confidence AS identity_confidence,
  p.asin AS asin, p.asin_source AS asin_source, p.gtin AS product_gtin, p.title AS title, p.brand AS brand, p.product_url AS product_url,
  p.image_url AS image_url, p.packaging_json AS packaging_json, p.metadata_fetched_at AS metadata_fetched_at,
  p.latest_price_minor AS latest_price_minor, p.latest_currency AS latest_currency, p.latest_availability AS latest_availability,
  p.latest_price_state AS latest_price_state, p.latest_observed_at AS latest_observed_at,
  nl.status AS lookup_status,
  nm.nutrition_id AS nm_nutrition_id, nm.source AS nm_source, nm.method AS nm_method, nm.score AS nm_score,
  nm.confidence AS nm_confidence, nm.verified AS nm_verified, nm.matched_name AS nm_matched_name, nm.matched_brand AS nm_matched_brand,
  nm.matcher_version AS nm_matcher_version, nm.matched_at AS nm_matched_at, nm.expires_at AS nm_expires_at,
  ${RECORD_COLUMNS}
FROM search_products sp
JOIN products p ON p.product_id = sp.product_id
LEFT JOIN nutrition_lookups nl ON nl.product_id = sp.product_id
LEFT JOIN nutrition_matches nm ON nm.product_id = sp.product_id
LEFT JOIN nutrition_records nr ON nr.nutrition_id = nm.nutrition_id
WHERE sp.search_id = ?1
ORDER BY sp.position`;

const EMPTY_PACKAGING: PackagingFacts = {
  packCount: { state: "missing", reason: "not_provided" },
  unitNetQuantity: { state: "missing", reason: "not_provided" },
  totalNetQuantity: { state: "missing", reason: "not_provided" },
  servingsPerPackage: { state: "missing", reason: "not_provided" },
  pieceCount: { state: "missing", reason: "not_provided" },
  cues: [],
};

function decodePackaging(json: unknown, productId: string): PackagingFacts {
  if (json === null || json === undefined) return EMPTY_PACKAGING;
  if (typeof json !== "string") return corrupt(`products.packaging_json of ${productId} is not text`);
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return corrupt(`products.packaging_json of ${productId} is not valid JSON`);
  }
  const o = v as Record<string, unknown> | null;
  const fieldOk = (f: unknown): boolean =>
    typeof f === "object" && f !== null && ["missing", "ambiguous", "unverified", "verified"].includes((f as { state?: string }).state as string);
  if (typeof o !== "object" || o === null || !Array.isArray(o["cues"]) ||
      !["packCount", "unitNetQuantity", "totalNetQuantity", "servingsPerPackage", "pieceCount"].every((k) => fieldOk(o[k]))) {
    return corrupt(`products.packaging_json of ${productId} has an unexpected shape`);
  }
  return v as PackagingFacts;
}

function decodePrice(r: Raw): { price: Field<Money>; observedAt: EpochMs | null; availability: AvailabilityState } {
  const minor = r["latest_price_minor"] as number | null;
  const currency = r["latest_currency"] as string | null;
  const state = r["latest_price_state"] as string | null;
  const observedAt = (r["latest_observed_at"] as EpochMs | null) ?? null;
  const availability = ((r["latest_availability"] as AvailabilityState | null) ?? "unknown");
  // A price without an observation time can never be shown as fresh nor expire: treat it as missing.
  if (minor === null || currency === null || observedAt === null || (state !== "verified" && state !== "unverified")) {
    return { price: { state: "missing", reason: "not_provided" }, observedAt, availability };
  }
  const value: Money = { amountMinor: minor, currency: currency as CurrencyCode };
  const provenance = { source: "amazon_listing", method: "structured_field", observedAt: observedAt ?? (0 as EpochMs), ref: null } as const;
  const price: Field<Money> = state === "verified"
    ? { state: "verified", value, provenance }
    : { state: "unverified", value, provenance, why: "text_parse" };
  return { price, observedAt, availability };
}

export function decodeItem(r: Raw): RankingInputItem {
  const productId = r["product_id"] as ProductId;
  const kind = r["identity_kind"] as ProductIdentity["kind"];
  const gtin = r["product_gtin"] as Gtin14 | null;
  const identity: ProductIdentity = {
    productId, marketplace: r["marketplace"] as ProductIdentity["marketplace"], kind,
    confidence: r["identity_confidence"] as ProductIdentity["confidence"],
    asin: (r["asin"] as ProductIdentity["asin"]) ?? null,
    asinSource: (r["asin_source"] as ProductIdentity["asinSource"]) ?? null,
    gtins: gtin === null ? [] : [gtin],
  };
  const { price, observedAt, availability } = decodePrice(r);
  const facts = decodeFacts(r);
  let match: ProductNutritionMatch | null = null;
  if (r["nm_nutrition_id"] !== null && r["nm_nutrition_id"] !== undefined) {
    const source = r["nm_source"] as NutritionSource;
    const method = r["nm_method"] as MatchMethod;
    let confidence = r["nm_confidence"] as MatchConfidence;
    // `verified` is re-proven on read: barcode_exact from an external source AND the product's CURRENT GTIN equals the record's
    // (ingest may change products.gtin after the match was stored). Anything else is never shown verified.
    const proven = method === "barcode_exact" && (source === "usda_fdc" || source === "open_food_facts") &&
      gtin !== null && facts !== null && facts.gtin === gtin && facts.source === source;
    if ((confidence === "verified" || r["nm_verified"] === 1) && !proven) confidence = "high";
    match = {
      productId, nutritionId: r["nm_nutrition_id"] as NutritionId, source,
      method, score: r["nm_score"] as number, confidence,
      verified: confidence === "verified", matchedName: (r["nm_matched_name"] as string | null) ?? null,
      matchedBrand: (r["nm_matched_brand"] as string | null) ?? null, matcherVersion: r["nm_matcher_version"] as string,
      matchedAt: r["nm_matched_at"] as EpochMs, expiresAt: r["nm_expires_at"] as EpochMs,
    };
  }
  return {
    product: {
      identity, title: (r["title"] as string | null) ?? null, brand: (r["brand"] as string | null) ?? null,
      productUrl: (r["product_url"] as string | null) ?? null, imageUrl: (r["image_url"] as string | null) ?? null,
      metadataFetchedAt: r["metadata_fetched_at"] as EpochMs,
    },
    membership: {
      position: r["position"] as number, page: (r["page"] as number | null) ?? null,
      attribution: r["attribution"] as PageEvidenceKind,
    },
    packaging: decodePackaging(r["packaging_json"], productId),
    price, availability, priceObservedAt: observedAt,
    match, facts, lookup: (r["lookup_status"] as NutritionLookupStatus | null) ?? null,
  };
}

export interface MaterialiseContext {
  readonly policy: FreshnessPolicy;
  readonly expectedCurrency: CurrencyCode;
  readonly rankingVersion: string;
}

export interface MaterialiseOutcome {
  /** False when the search is not in a materialisable state (queued/fetching/failed/missing); nothing was written. */
  readonly materialised: boolean;
  /** A concurrent writer bumped searches.version between our read and write (also after one retry): nothing was written. */
  readonly superseded: boolean;
  readonly statusBefore: string | null;
  readonly statusAfter: string | null;
  /** Status moved from enriching/partial to complete/partial for the first time (the caller marks recent_queries). */
  readonly becameFinal: boolean;
  readonly pending: number;
  readonly total: number;
  readonly ranked: number;
  readonly unverified: number;
  readonly unrankable: number;
}

const NOT_MATERIALISED: MaterialiseOutcome = {
  materialised: false, superseded: false, statusBefore: null, statusAfter: null, becameFinal: false, pending: 0, total: 0, ranked: 0, unverified: 0, unrankable: 0,
};

/**
 * Reads the ranking input, calls domain/ranking.rankSearch, upserts search_results (JSON of the MaterialisedResult) and applies
 * the single status rule (data-contracts.md section 9) in one batch. `pending` comes from the same rows that were ranked, so the
 * blob and the status agree. Idempotent: a replay rewrites the same (search_id, ranking_version) row.
 */
export async function materialiseSearch(db: Db, clock: Clock, searchId: string, ctx: MaterialiseContext): Promise<MaterialiseOutcome> {
  // Optimistic concurrency on searches.version: a stale reader (older input, lower nutrition_resolved) can never overwrite a
  // newer blob/status. One re-read and retry, then a typed `superseded` outcome (the winner has already written fresher data).
  const first = await materialiseOnce(db, clock, searchId, ctx);
  if (!first.superseded) return first;
  return materialiseOnce(db, clock, searchId, ctx);
}

async function materialiseOnce(db: Db, clock: Clock, searchId: string, ctx: MaterialiseContext): Promise<MaterialiseOutcome> {
  const search = await guard("materialiseSearch.search", async () =>
    db.prepare(`SELECT status, version, as_of, page_coverage FROM searches WHERE search_id = ?1`).bind(searchId)
      .first<{ status: string; version: number; as_of: number | null; page_coverage: string | null }>());
  if (search === null || !["enriching", "partial", "complete"].includes(search.status)) return NOT_MATERIALISED;
  if (search.as_of === null) corrupt(`search ${searchId} is ${search.status} without as_of`);

  const rows = await guard("materialiseSearch.input", async () => (await db.prepare(MATERIALISE_INPUT_SQL).bind(searchId).all<Raw>()).results);
  const now = clock.now();
  const pending = rows.filter((r) => r["lookup_status"] === null || r["lookup_status"] === "in_progress" || r["lookup_status"] === "retry_wait").length;
  let result: MaterialisedResult;
  try {
    result = rankSearch(rows.map(decodeItem), {
      now, policy: ctx.policy, expectedCurrency: ctx.expectedCurrency, rankingVersion: ctx.rankingVersion, asOf: search.as_of as EpochMs,
    });
  } catch (e) {
    if (e instanceof DbError) throw e;
    return corrupt(`ranking input of search ${searchId} is unreadable: ${e instanceof Error ? e.message : String(e)}`);
  }
  let ranked = 0, unverified = 0, unrankable = 0;
  for (const it of result.items) {
    if (it.outcome.rankStatus === "ranked") ranked += 1;
    else if (it.outcome.rankStatus === "ranked_unverified") unverified += 1;
    else unrankable += 1;
  }
  const payload = JSON.stringify(result);
  if (payload.length > MAX_PAYLOAD_CHARS) invalid(`materialised payload of ${payload.length} chars exceeds ${MAX_PAYLOAD_CHARS}`);

  // Both statements carry `version = <read version>`; the blob insert runs first and does not bump it, the UPDATE bumps it.
  const written = await guard("materialiseSearch.write", () => db.batch([
    db.prepare(`INSERT INTO search_results (search_id, ranking_version, input_version, computed_at, ranked_count, unverified_count,
  unrankable_count, payload_json)
SELECT ?1,?2,?3,?4,?5,?6,?7,?8 FROM searches WHERE search_id = ?1 AND version = ?3
ON CONFLICT (search_id, ranking_version) DO UPDATE SET input_version = excluded.input_version, computed_at = excluded.computed_at,
  ranked_count = excluded.ranked_count, unverified_count = excluded.unverified_count, unrankable_count = excluded.unrankable_count,
  payload_json = excluded.payload_json`).bind(searchId, ctx.rankingVersion, search.version, now, ranked, unverified, unrankable, payload),
    db.prepare(`UPDATE searches SET ranking_version = ?2, nutrition_resolved = ?3, version = version + 1, updated_at = ?4,
  status = CASE WHEN ?5 = 0 AND page_coverage = 'full' AND status IN ('enriching','partial') THEN 'complete'
                WHEN ?5 = 0 AND status = 'enriching' THEN 'partial'
                ELSE status END,
  nutrition_stage = CASE WHEN ?5 = 0 THEN 'done' ELSE nutrition_stage END,
  completed_at = CASE WHEN ?5 = 0 AND completed_at IS NULL THEN ?4 ELSE completed_at END
WHERE search_id = ?1 AND version = ?6`).bind(searchId, ctx.rankingVersion, Math.max(0, result.items.length - pending), now, pending, search.version),
  ]));
  if ((written[1]?.meta.changes ?? 0) === 0) {
    return { ...NOT_MATERIALISED, materialised: false, superseded: true, statusBefore: search.status };
  }

  const after = await guard("materialiseSearch.status", async () =>
    db.prepare(`SELECT status FROM searches WHERE search_id = ?1`).bind(searchId).first<{ status: string }>());
  const statusAfter = after?.status ?? null;
  return {
    materialised: true, superseded: false, statusBefore: search.status, statusAfter,
    becameFinal: statusAfter !== null && statusAfter !== search.status && (statusAfter === "complete" || statusAfter === "partial"),
    pending, total: result.items.length, ranked, unverified, unrankable,
  };
}

/**
 * Finalize nutrition for a search: authoritative recount + materialise + status rule. Safe to call repeatedly
 * (the sweeper and a late lookup may both do it); a repeat rewrites the same rows and keeps completed_at.
 */
export async function finalizeNutrition(db: Db, clock: Clock, searchId: string, ctx: MaterialiseContext): Promise<MaterialiseOutcome> {
  return materialiseSearch(db, clock, searchId, ctx);
}

// ------------------------------------------------------------------ read the materialised form

const RANK_STATUSES = ["ranked", "ranked_unverified", "unrankable"];

function parseMaterialised(json: unknown, what: string): MaterialisedResult {
  if (typeof json !== "string") return corrupt(`${what}: payload_json is not text`);
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return corrupt(`${what}: payload_json is not valid JSON`);
  }
  const o = v as Partial<MaterialisedResult> | null;
  if (o === null || typeof o !== "object" || typeof o.rankingVersion !== "string" || !isFiniteNum(o.computedAt) ||
      !isFiniteNum(o.asOf) || !Array.isArray(o.items)) {
    return corrupt(`${what}: payload_json has an unexpected shape`);
  }
  for (const it of o.items) {
    const x = it as { productId?: unknown; price?: unknown; product?: unknown; outcome?: { rankStatus?: unknown } | null };
    if (typeof x?.productId !== "string" || typeof x.price !== "object" || x.price === null || typeof x.product !== "object" ||
        x.product === null || typeof x.outcome !== "object" || x.outcome === null || !RANK_STATUSES.includes(x.outcome.rankStatus as string)) {
      return corrupt(`${what}: payload_json contains a malformed item`);
    }
  }
  return o as MaterialisedResult;
}

/** The stored result for a search at a ranking version (default: the version the search points at). Null when none stored. */
export async function readMaterialisedResult(db: Db, searchId: string, rankingVersion?: string): Promise<MaterialisedResult | null> {
  return guard("readMaterialisedResult", async () => {
    const row = rankingVersion === undefined
      ? await db.prepare(`SELECT sr.payload_json AS payload_json FROM searches s
JOIN search_results sr ON sr.search_id = s.search_id AND sr.ranking_version = s.ranking_version WHERE s.search_id = ?1`)
          .bind(searchId).first<{ payload_json: string }>()
      : await db.prepare(`SELECT payload_json FROM search_results WHERE search_id = ?1 AND ranking_version = ?2`)
          .bind(searchId, rankingVersion).first<{ payload_json: string }>();
    return row === null ? null : parseMaterialised(row.payload_json, `search_results ${searchId}`);
  });
}

export const EXPIRE_NUTRITION_DEADLINE_SQL = `UPDATE searches
SET status = 'partial', completed_at = COALESCE(completed_at, ?2), version = version + 1, updated_at = ?2
WHERE search_id = ?1 AND status = 'enriching' AND nutrition_deadline_at < ?2`;

/**
 * H15 nutrition deadline: an `enriching` search whose nutrition_deadline_at has passed (strictly, as in H15) becomes `partial`.
 * ONE guarded statement; completed_at is never overwritten, nutrition_stage is left as is (H15 does not set it), version + 1.
 * Idempotent: a replay, or a complete/partial/failed/queued/fetching search, is a typed no-op. No snapshot/ledger/page writes.
 */
export async function expireNutritionDeadline(
  db: Db, clock: Clock, input: { readonly searchId: string },
): Promise<{ readonly changed: boolean; readonly reason?: "not_enriching" | "before_deadline" | "not_found" }> {
  if (typeof input.searchId !== "string" || input.searchId === "") throw new DbError("invalid_input", "expireNutritionDeadline: searchId is required");
  const now = clock.now();
  if (!Number.isSafeInteger(now) || now < 0) throw new DbError("invalid_input", "expireNutritionDeadline: clock returned an invalid time");
  return guard("expireNutritionDeadline", async () => {
    const r = await db.prepare(EXPIRE_NUTRITION_DEADLINE_SQL).bind(input.searchId, now).run();
    if ((r.meta.changes ?? 0) > 0) return { changed: true };
    const s = await db.prepare("SELECT status FROM searches WHERE search_id = ?1").bind(input.searchId).first<{ status: string }>();
    if (s === null) return { changed: false, reason: "not_found" as const };
    if (s.status !== "enriching") return { changed: false, reason: "not_enriching" as const };
    return { changed: false, reason: "before_deadline" as const };
  });
}
