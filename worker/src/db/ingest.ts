// Ingest persistence (database-design.md H8 ingest one part, H9 finalize listing, H16 product detail).
// Named operations only, bound parameters only, explicit column lists, injected clock. Page-state derivation and the
// attribution cross-check are reused from domain/pagination.ts, never reimplemented here.
// Rule B1: a statement whose success gates another is its own call. The H8 data statements are idempotent and sent first
// (split into batches of <= 50 statements, parents before children); the checkpoint is ONE guarded statement afterwards.
import type {
  CapacityReason, EpochMs, Field, Money, PageCoverage, PageEvidenceKind, PageState, ProductId, SearchId, SnapshotId,
} from "@valuescope/contracts";
import { CAPACITY_REASONS, PAGE_EVIDENCE_KINDS, PAGE_STATES } from "@valuescope/contracts";
import { SNAPSHOT_STATUSES, type SnapshotStatus } from "../internal/enums";
import type { PageFetchState, PaginationEvidence } from "../internal/pages";
import type { NutritionFacts } from "@valuescope/contracts";
import type { AmazonProductRecord, PackagingFacts } from "../internal/records";
import { checkPagesAttributable, computeCoverage, derivePageStates, MAX_PAGES_REQUESTED, type PageCount } from "../domain/pagination";
import { dedupeByIdentity } from "../domain/identity";
import { chunk, DbError, type Clock, type Db } from "./core";

const BATCH_MAX = 50; // D1 statements per batch
const RETENTION_MS = 365 * 86_400_000; // price_observations retention (opportunistic delete)
const NUTRITION_DEADLINE_MS = 1_800_000; // database-design H9
const PACKAGING_MAX_BYTES = 4096;

type Bind = string | number | null;

// ---------------------------------------------------------------------------------------------------------------------
// plumbing

async function guarded<T>(op: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof DbError) throw e;
    const msg = e instanceof Error ? e.message : "";
    throw new DbError(/constraint|foreign key/i.test(msg) ? "constraint" : "unavailable", `${op} failed`);
  }
}

async function runBatches(db: Db, stmts: D1PreparedStatement[]): Promise<void> {
  for (const c of chunk(stmts, BATCH_MAX)) await db.batch(c);
}

function placeholders(columns: number, rows: number): string {
  const one = `(${new Array<string>(columns).fill("?").join(", ")})`;
  return new Array<string>(rows).fill(one).join(", ");
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function corrupt(what: string): DbError {
  return new DbError("corrupt_state", `corrupt ${what}`);
}

function badInput(what: string): DbError {
  return new DbError("invalid_input", what);
}

function oneOf<T extends string>(set: readonly T[], v: unknown, what: string): T {
  if (typeof v === "string" && (set as readonly string[]).includes(v)) return v as T;
  throw corrupt(what);
}

function nullableInt(v: unknown, what: string): number | null {
  if (v === null || v === undefined) return null;
  if (!isNonNegInt(v)) throw corrupt(what);
  return v;
}

function nullableStr(v: unknown, what: string): string | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") throw corrupt(what);
  return v;
}

function nullableNum(v: unknown, what: string): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v !== "number" || !Number.isFinite(v)) throw corrupt(what);
  return v;
}

/** Persisted R6 proof: JSON array of unique integers in 1..pagesRequested, or NULL. Anything else is corrupt state. */
function parseProvenPages(raw: unknown, pagesRequested: number): number[] {
  if (raw === null || raw === undefined) return [];
  if (typeof raw !== "string") throw corrupt("proven_empty_pages");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw corrupt("proven_empty_pages");
  }
  if (!Array.isArray(parsed)) throw corrupt("proven_empty_pages");
  const out: number[] = [];
  for (const p of parsed) {
    if (typeof p !== "number" || !Number.isInteger(p) || p < 1 || p > pagesRequested) throw corrupt("proven_empty_pages");
    if (!out.includes(p)) out.push(p);
  }
  return out.sort((a, b) => a - b);
}

interface SnapshotRow {
  readonly searchId: string;
  readonly status: SnapshotStatus;
  readonly pagesRequested: number;
  readonly fetchedAt: number | null;
  readonly readyAt: number | null;
  readonly recordsIngested: number;
  readonly deliveredUnits: number;
  readonly partsTotal: number | null;
  readonly partsDone: number;
  readonly recordCount: number | null;
  readonly unattributedCount: number | null;
  readonly evidenceKind: PageEvidenceKind | null;
  readonly provenEmptyPages: number[];
}

const SNAPSHOT_COLUMNS =
  "search_id, status, pages_requested, fetched_at, ready_at, records_ingested, delivered_units, parts_total, parts_done, " +
  "record_count, unattributed_count, evidence_kind, proven_empty_pages";

function toSnapshot(r: Record<string, unknown>): SnapshotRow {
  const pagesRequested = r["pages_requested"];
  if (!isNonNegInt(pagesRequested) || pagesRequested < 1 || pagesRequested > MAX_PAGES_REQUESTED) throw corrupt("pages_requested");
  const recordsIngested = r["records_ingested"];
  const deliveredUnits = r["delivered_units"];
  const partsDone = r["parts_done"];
  if (!isNonNegInt(recordsIngested) || !isNonNegInt(deliveredUnits) || !isNonNegInt(partsDone)) throw corrupt("snapshot counters");
  if (typeof r["search_id"] !== "string") throw corrupt("snapshot search_id");
  const ek = r["evidence_kind"];
  return {
    searchId: r["search_id"],
    status: oneOf(SNAPSHOT_STATUSES, r["status"], "snapshot status"),
    pagesRequested,
    fetchedAt: nullableInt(r["fetched_at"], "fetched_at"),
    readyAt: nullableInt(r["ready_at"], "ready_at"),
    recordsIngested,
    deliveredUnits,
    partsTotal: nullableInt(r["parts_total"], "parts_total"),
    partsDone,
    recordCount: nullableInt(r["record_count"], "record_count"),
    unattributedCount: nullableInt(r["unattributed_count"], "unattributed_count"),
    evidenceKind: ek === null || ek === undefined ? null : oneOf(PAGE_EVIDENCE_KINDS, ek, "snapshot evidence_kind"),
    provenEmptyPages: parseProvenPages(r["proven_empty_pages"], pagesRequested),
  };
}

async function readSnapshot(db: Db, snapshotId: string): Promise<SnapshotRow | null> {
  const r = await db.prepare(`SELECT ${SNAPSHOT_COLUMNS} FROM fetch_snapshots WHERE snapshot_id = ?`).bind(snapshotId).first<Record<string, unknown>>();
  return r === null ? null : toSnapshot(r);
}

// ---------------------------------------------------------------------------------------------------------------------
// H8 ingest one part

export interface IngestPartInput {
  readonly searchId: SearchId;
  readonly snapshotId: SnapshotId;
  /** Record offset (0-based index in the provider output) of the first array entry of this part. */
  readonly startOffset: number;
  /** ALL array entries in the part, including entries that are not objects (they are delivered units). */
  readonly entryCount: number;
  /** Normalised records of the part; `ordinal` is the absolute provider-output index and must lie in [startOffset, startOffset + entryCount). */
  readonly records: readonly AmazonProductRecord[];
  /** R6 signal from the final part: pages the provider proved empty. Idempotent overwrite; omit/null on other parts. */
  readonly provenEmptyPages?: readonly number[] | null;
  /**
   * True only on the last part of the download (provider hasMore = false). R6 proof is accepted ONLY on the final part
   * (`provenEmptyPages` without `isFinalPart: true` is invalid_input), so a partial download can never prove a page empty.
   */
  readonly isFinalPart?: boolean;
}

export type IngestPartOutcome =
  | "ingested" // new entries persisted (checkpoint may still have lost a CAS race, see checkpointAdvanced)
  | "replayed" // the whole part is at or below the persisted offset (or empty): nothing written
  | "gap" // part starts beyond the persisted offset: refused, nothing written
  | "already_ingested" // snapshot already finalized: nothing written
  | "snapshot_not_ready" // requested/triggered/failed/canceled: nothing written
  | "search_not_active" // the search is no longer queued/fetching (failed, finalized, ...): nothing written
  | "proof_conflict" // an empty final part replayed with a DIFFERENT proof than the persisted one: nothing written
  | "parts_total_required"; // an empty final part needs fetch_snapshots.parts_total (recordPartsTotal) to be counted exactly once

export interface IngestPartResult {
  readonly outcome: IngestPartOutcome;
  /** Persisted record offset after this call (the next `startOffset`). */
  readonly recordsIngested: number;
  readonly deliveredUnits: number;
  /** Array entries newly consumed by this call (0 unless the checkpoint advanced). */
  readonly entriesConsumed: number;
  /** Distinct products written by this call (post in-part dedupe). */
  readonly productsWritten: number;
  /** Records dropped as in-part duplicates (first position wins). */
  readonly duplicatesDropped: number;
  /** Embedded panels submitted to the guarded upsert (a replay or an older snapshot is a database no-op). */
  readonly panelsWritten: number;
  /** Embedded panels NOT stored: failed the basis/unit/threshold rules (see embeddedPanelRow). */
  readonly panelsDropped: number;
  readonly checkpointAdvanced: boolean;
}

const MACROS = ["caloriesKcal", "proteinG", "carbsG", "fatG"] as const;
const NUTRITION_COLUMNS =
  "nutrition_id, source, source_ref, basis_kind, basis_issue, serving_amount, serving_unit, serving_household_text, pieces_per_serving, " +
  "servings_per_package, protein_g, calories_kcal, fat_g, carbs_g, fiber_g, sugar_g, sodium_mg, name, brand, gtin, payload_hash, fetched_at, expires_at";
const NUTRITION_UPDATE_COLUMNS = NUTRITION_COLUMNS.split(", ").filter((c) => c !== "nutrition_id" && c !== "source" && c !== "source_ref");
const NUTRITION_UPSERT_TAIL =
  ` ON CONFLICT (nutrition_id) DO UPDATE SET ${NUTRITION_UPDATE_COLUMNS.map((c) => `${c} = excluded.${c}`).join(", ")} ` +
  "WHERE excluded.fetched_at > nutrition_records.fetched_at";

function okAmount(v: number | null): boolean {
  return v === null || (typeof v === "number" && Number.isFinite(v) && v >= 0);
}
function okPositive(v: number | null): boolean {
  return v === null || (typeof v === "number" && Number.isFinite(v) && v > 0);
}

/**
 * listing_embedded panel -> nutrition_records row (23 columns), or null when it must NOT be stored. Dropped: wrong source or
 * an id other than 'listing_embedded:<productId>'; fewer than 2 of {calories, protein, carbs, fat} (nutrition-normalization 5.3);
 * basis and basisIssue both set or both null; negative/non-finite amounts or non-positive serving/pieces/servings; a serving
 * quantity that is not a finite value > 0; an already expired panel. The basis itself is never inferred here, and nothing in
 * this layer sets a verified flag (matches are written elsewhere).
 */
function embeddedPanelRow(f: NutritionFacts, productId: string, fetchedAt: number): Bind[] | null {
  if (f.source !== "listing_embedded" || f.sourceRef !== productId || f.nutritionId !== `listing_embedded:${productId}`) return null;
  const present = MACROS.filter((k) => f.amounts[k] !== null && f.amounts[k] !== undefined).length;
  if (present < 2) return null;
  if ((f.basis === null) === (f.basisIssue === null)) return null;
  const a = f.amounts;
  for (const v of [a.proteinG, a.caloriesKcal, a.fatG, a.carbsG, a.fiberG, a.sugarG, a.sodiumMg]) if (!okAmount(v)) return null;
  if (!okPositive(f.servingsPerPackage)) return null;
  if (!Number.isSafeInteger(f.expiresAt) || f.expiresAt <= fetchedAt) return null;
  let servingAmount: number | null = null;
  let servingUnit: string | null = null;
  let household: string | null = null;
  let pieces: number | null = null;
  if (f.basis !== null && f.basis.kind === "per_serving") {
    const sv = f.basis.serving;
    if (sv.quantity !== null) {
      if (!okPositive(sv.quantity.value) || sv.quantity.value === null) return null;
      servingAmount = sv.quantity.value;
      servingUnit = sv.quantity.unit;
    }
    household = sv.householdText;
    pieces = sv.piecesPerServing;
    if (!okPositive(pieces)) return null;
  }
  return [
    f.nutritionId, "listing_embedded", productId, f.basis === null ? null : f.basis.kind, f.basisIssue, servingAmount, servingUnit,
    household, pieces, f.servingsPerPackage, a.proteinG, a.caloriesKcal, a.fatG, a.carbsG, a.fiberG, a.sugarG, a.sodiumMg,
    f.name, f.brand, f.gtin, null, fetchedAt, f.expiresAt,
  ];
}

interface ProductRowData {
  readonly productId: string;
  readonly values: Bind[]; // 22 columns, products order
  readonly priceValues: Bind[]; // 11 columns, price_observations order
  readonly memberValues: Bind[]; // 7 columns, search_products order
  readonly identifiers: Array<[string, string]>; // [kind, value]
}

function moneyValue(f: Field<Money>, what: string): Money | null {
  if (f.state !== "verified" && f.state !== "unverified") return null;
  const m = f.value;
  if (!Number.isSafeInteger(m.amountMinor) || m.amountMinor <= 0 || typeof m.currency !== "string" || m.currency === "") {
    throw badInput(`${what} money invalid`);
  }
  return m;
}

function packagingJson(p: PackagingFacts): string | null {
  const full = JSON.stringify(p);
  if (new TextEncoder().encode(full).length <= PACKAGING_MAX_BYTES) return full;
  const slim = JSON.stringify({ ...p, cues: [] });
  return new TextEncoder().encode(slim).length <= PACKAGING_MAX_BYTES ? slim : null;
}

function buildRow(rec: AmazonProductRecord, searchId: string, snapshotId: string, fetchedAt: number, pagesRequested: number): ProductRowData {
  const id = rec.identity;
  const price = moneyValue(rec.offer.price, "price");
  const listRaw = moneyValue(rec.offer.listPrice, "list price");
  const unitField = rec.offer.unitPrice;
  let unit: { money: Money; per: { value: number; unit: string } } | null = null;
  if (unitField.state === "verified" || unitField.state === "unverified") {
    const u = unitField.value;
    if (!Number.isSafeInteger(u.money.amountMinor) || u.money.amountMinor <= 0 || !Number.isFinite(u.per.value) || u.per.value <= 0) {
      throw badInput("unit price invalid");
    }
    unit = { money: u.money, per: u.per };
  }
  const currency = price?.currency ?? listRaw?.currency ?? unit?.money.currency ?? null;
  const list = listRaw !== null && listRaw.currency === currency ? listRaw : null;
  const unitOk = unit !== null && unit.money.currency === currency ? unit : null;
  const priceState = rec.offer.price.state === "verified" || rec.offer.price.state === "unverified" ? rec.offer.price.state : "missing";
  const gtin = id.gtins[0] ?? null;

  // Attribution: positive evidence only (pagination.ts). A single-page request attributes everything to page 1.
  const hint = rec.pageHint;
  let page: number | null = null;
  let attribution: PageEvidenceKind = "none";
  if (pagesRequested === 1) {
    page = 1;
    attribution = "single_page_request";
  } else if (hint.evidence === "provider_page_field" && hint.page !== null && Number.isInteger(hint.page) && hint.page >= 1 && hint.page <= pagesRequested) {
    page = hint.page;
    attribution = "provider_page_field";
  }
  const positionOnPage = Number.isSafeInteger(hint.positionOnPage) && (hint.positionOnPage as number) >= 1 ? hint.positionOnPage : null;

  const identifiers: Array<[string, string]> = id.gtins.map((g) => ["gtin", g as string]);
  if (id.kind === "url") {
    const hash = id.productId.split(":").slice(2).join(":");
    if (hash !== "") identifiers.push(["url_hash", hash]);
  }

  return {
    productId: id.productId,
    values: [
      id.productId, id.marketplace, id.kind, id.confidence, id.asin, id.asinSource, rec.title, rec.brand,
      rec.productUrl, rec.imageUrl, gtin, packagingJson(rec.packaging), fetchedAt, fetchedAt, fetchedAt,
      price?.amountMinor ?? null, list?.amountMinor ?? null, currency, rec.offer.availability, priceState,
      fetchedAt, snapshotId,
    ],
    priceValues: [
      id.productId, fetchedAt, snapshotId, currency, price?.amountMinor ?? null, list?.amountMinor ?? null,
      unitOk?.money.amountMinor ?? null, unitOk?.per.value ?? null, unitOk?.per.unit ?? null, rec.offer.availability, priceState,
    ],
    memberValues: [searchId, rec.ordinal + 1, id.productId, page, positionOnPage, attribution, snapshotId],
    identifiers,
  };
}

const GM = "excluded.metadata_fetched_at > products.metadata_fetched_at";
const GP = "excluded.latest_observed_at > COALESCE(products.latest_observed_at, -1)";
const PRODUCT_COLUMNS =
  "product_id, marketplace, identity_kind, identity_confidence, asin, asin_source, title, brand, product_url, image_url, gtin, " +
  "packaging_json, first_seen_at, last_seen_at, metadata_fetched_at, latest_price_minor, latest_list_price_minor, latest_currency, " +
  "latest_availability, latest_price_state, latest_observed_at, latest_snapshot_id";
const PRODUCT_UPSERT_TAIL = ` ON CONFLICT (product_id) DO UPDATE SET
  title = CASE WHEN ${GM} THEN COALESCE(excluded.title, products.title) ELSE products.title END,
  brand = CASE WHEN ${GM} THEN COALESCE(excluded.brand, products.brand) ELSE products.brand END,
  product_url = CASE WHEN ${GM} THEN COALESCE(excluded.product_url, products.product_url) ELSE products.product_url END,
  image_url = CASE WHEN ${GM} THEN COALESCE(excluded.image_url, products.image_url) ELSE products.image_url END,
  gtin = CASE WHEN ${GM} THEN COALESCE(excluded.gtin, products.gtin) ELSE products.gtin END,
  packaging_json = CASE WHEN ${GM} THEN excluded.packaging_json ELSE products.packaging_json END,
  first_seen_at = MIN(products.first_seen_at, excluded.first_seen_at),
  metadata_fetched_at = MAX(products.metadata_fetched_at, excluded.metadata_fetched_at),
  last_seen_at = MAX(products.last_seen_at, excluded.last_seen_at),
  latest_price_minor = CASE WHEN ${GP} THEN excluded.latest_price_minor ELSE products.latest_price_minor END,
  latest_list_price_minor = CASE WHEN ${GP} THEN excluded.latest_list_price_minor ELSE products.latest_list_price_minor END,
  latest_currency = CASE WHEN ${GP} THEN excluded.latest_currency ELSE products.latest_currency END,
  latest_availability = CASE WHEN ${GP} THEN excluded.latest_availability ELSE products.latest_availability END,
  latest_price_state = CASE WHEN ${GP} THEN excluded.latest_price_state ELSE products.latest_price_state END,
  latest_snapshot_id = CASE WHEN ${GP} THEN excluded.latest_snapshot_id ELSE products.latest_snapshot_id END,
  latest_observed_at = MAX(COALESCE(products.latest_observed_at, -1), excluded.latest_observed_at)`;

const PRICE_COLUMNS =
  "product_id, observed_at, snapshot_id, currency, price_minor, list_price_minor, unit_price_minor, unit_price_per_value, " +
  "unit_price_per_unit, availability, price_state";
const MEMBER_COLUMNS = "search_id, position, product_id, page, position_on_page, attribution, snapshot_id";

/** Multi-row insert helper: every statement only writes while the snapshot is still 'ready' (late parts cannot add rows after finalize/fail). */
function guardedRowStatements(db: Db, head: string, columns: number, rows: Bind[][], tail: string, snapshotId: string): D1PreparedStatement[] {
  const per = Math.floor(99 / columns); // one extra bound parameter for the snapshot guard
  return chunk(rows, per).map((c) =>
    db.prepare(
      `${head} SELECT * FROM (VALUES ${placeholders(columns, c.length)}) WHERE EXISTS (SELECT 1 FROM fetch_snapshots WHERE snapshot_id = ? AND status = 'ready')${tail}`,
    ).bind(...c.flat(), snapshotId),
  );
}

function requireNow(clock: Clock): number {
  const n = clock.now();
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw badInput("clock.now() must be a non-negative integer");
  return n;
}

function requireFreshMs(v: number, what: string): void {
  if (!Number.isSafeInteger(v) || v < 0) throw badInput(`${what} must be a non-negative integer`);
}

function validateIngestInput(input: IngestPartInput): void {
  if (!isNonNegInt(input.startOffset)) throw badInput("startOffset must be a non-negative integer");
  if (!isNonNegInt(input.entryCount)) throw badInput("entryCount must be a non-negative integer");
  if (input.records.length > input.entryCount) throw badInput("more records than array entries");
  if (input.provenEmptyPages !== undefined && input.provenEmptyPages !== null && input.isFinalPart !== true) {
    throw badInput("provenEmptyPages is accepted only on the final part");
  }
  const end = input.startOffset + input.entryCount;
  let prev = -1;
  for (const r of input.records) {
    if (!Number.isInteger(r.ordinal) || r.ordinal < input.startOffset || r.ordinal >= end) throw badInput("record ordinal outside the part");
    if (r.ordinal <= prev) throw badInput("record ordinals must be strictly increasing");
    prev = r.ordinal;
  }
}

/** R6 proof from the final part: undefined = no write, null = clear (NULL), else the JSON array. Validates pages. */
function normaliseProof(input: IngestPartInput, pagesRequested: number): string | null | undefined {
  if (input.provenEmptyPages === undefined || input.provenEmptyPages === null) return undefined;
  const pages: number[] = [];
  for (const p of input.provenEmptyPages) {
    if (!Number.isInteger(p) || p < 1 || p > pagesRequested) throw badInput("provenEmptyPages outside 1..pagesRequested");
    if (!pages.includes(p)) pages.push(p);
  }
  pages.sort((a, b) => a - b);
  return pages.length === 0 ? null : JSON.stringify(pages);
}

/**
 * Records the planned part count (queue-lifecycle: mutable by design, e.g. when the part size is doubled). Positive integer,
 * only while the snapshot is 'ready', never below parts_done; idempotent. Returns false when nothing was changed because the
 * guard refused (status not ready, or value below parts_done); true when the stored value now equals partsTotal.
 */
export async function recordPartsTotal(db: Db, snapshotId: string, partsTotal: number): Promise<boolean> {
  if (!Number.isSafeInteger(partsTotal) || partsTotal < 1) throw badInput("partsTotal must be a positive integer");
  return guarded("recordPartsTotal", async () => {
    await db
      .prepare("UPDATE fetch_snapshots SET parts_total = ?1 WHERE snapshot_id = ?2 AND status = 'ready' AND ?1 >= parts_done")
      .bind(partsTotal, snapshotId)
      .run();
    const r = await readSnapshot(db, snapshotId);
    return r !== null && r.partsTotal === partsTotal;
  });
}

/**
 * H8: persist one ingest part. Replay-safe at every step: data statements are idempotent with strict `>` guards, the
 * checkpoint is a single guarded UPDATE on the record offset (a replayed part adds nothing; a changed part size resumes
 * from the persisted offset by skipping records whose ordinal is below it).
 * Every data statement and the checkpoint carry a snapshot status = 'ready' guard IN the statement, so a part in flight
 * cannot add rows after finalize or failure. Parts are refused ('search_not_active') once the search left queued/fetching,
 * unless the snapshot is already 'ingested' (then 'already_ingested'). An admin late-ingest (accounting only, after a
 * failed search) is deferred to the M5 design; it is deliberately not possible here.
 * Precondition for the caller: the money fields of each record must already be valid (B-5): the M4 normaliser must map a
 * non-positive or non-integer price to a missing field, because ingest fails the whole part (invalid_input) rather than
 * poisoning price history.
 */
export async function ingestPart(db: Db, input: IngestPartInput): Promise<IngestPartResult> {
  validateIngestInput(input);
  return guarded("ingestPart", async () => {
    const snap = await readSnapshot(db, input.snapshotId);
    if (snap === null) throw corrupt("snapshot missing");
    if (snap.searchId !== input.searchId) throw corrupt("snapshot/search mismatch");
    const done = (outcome: IngestPartOutcome): IngestPartResult => ({
      outcome, recordsIngested: snap.recordsIngested, deliveredUnits: snap.deliveredUnits, entriesConsumed: 0,
      productsWritten: 0, duplicatesDropped: 0, panelsWritten: 0, panelsDropped: 0, checkpointAdvanced: false,
    });
    if (snap.status === "ingested") return done("already_ingested");
    if (snap.status !== "ready") return done("snapshot_not_ready");
    if (snap.fetchedAt === null) throw corrupt("ready snapshot without fetched_at");
    const activeSearch = await readSearch(db, input.searchId);
    if (activeSearch.status !== "queued" && activeSearch.status !== "fetching") return done("search_not_active");

    // R6 proof is first-writer-wins for empty and non-empty final parts: a persisted proof is never replaced.
    const suppliedProof = normaliseProof(input, snap.pagesRequested);
    if (suppliedProof !== undefined && snap.provenEmptyPages.length > 0 && JSON.stringify(snap.provenEmptyPages) !== suppliedProof) {
      return done("proof_conflict");
    }

    const offset = snap.recordsIngested;
    const end = input.startOffset + input.entryCount;
    if (input.entryCount === 0) {
      // Empty part. Only an empty FINAL part has a persisted effect: it carries the R6 proof and counts as one part done.
      // A replay must not double count: the part is counted by `parts_done < parts_total` in the guarded UPDATE below, so
      // once parts_done reaches parts_total a repeat is a no-op. A non-final empty part is a no-op.
      if (input.isFinalPart !== true) return done("replayed");
      if (input.startOffset > offset) return done("gap");
      if (input.startOffset < offset) return done("replayed");
      if (snap.partsTotal === null) return done("parts_total_required");
      // First writer wins: the proof is written in the SAME statement as the count, and only while the column is still
      // NULL or already equal, so a replay can never change a counted proof (a differing replay is a typed conflict).
      const proof = normaliseProof(input, snap.pagesRequested);
      const counted =
        proof === undefined
          ? await db
              .prepare("UPDATE fetch_snapshots SET parts_done = parts_done + 1 WHERE snapshot_id = ? AND status = 'ready' AND parts_done < parts_total")
              .bind(input.snapshotId)
              .run()
          : await db
              .prepare(
                "UPDATE fetch_snapshots SET parts_done = parts_done + 1, proven_empty_pages = ?1 WHERE snapshot_id = ?2 AND status = 'ready' " +
                  "AND parts_done < parts_total AND (proven_empty_pages IS NULL OR proven_empty_pages = ?1)",
              )
              .bind(proof, input.snapshotId)
              .run();
      const nowRow = await readSnapshot(db, input.snapshotId);
      if (nowRow === null) throw corrupt("snapshot missing");
      const advancedEmpty = (counted.meta.changes ?? 0) > 0;
      if (proof !== undefined) {
        const persisted = nowRow.provenEmptyPages.length === 0 ? null : JSON.stringify(nowRow.provenEmptyPages);
        if (persisted !== proof) return { ...done("proof_conflict"), recordsIngested: nowRow.recordsIngested, deliveredUnits: nowRow.deliveredUnits };
      }
      return {
        ...done(advancedEmpty ? "ingested" : "replayed"), recordsIngested: nowRow.recordsIngested, deliveredUnits: nowRow.deliveredUnits,
        checkpointAdvanced: advancedEmpty,
      };
    }
    if (offset >= end) return done("replayed");
    if (offset < input.startOffset) return done("gap");

    const fresh = input.records.filter((r) => r.ordinal >= offset);
    const dd = dedupeByIdentity(fresh);
    const rows = dd.kept.map((r) => buildRow(r, input.searchId, input.snapshotId, snap.fetchedAt as number, snap.pagesRequested));

    const panelRows: Bind[][] = [];
    let panelsDropped = 0;
    for (const r of dd.kept) {
      if (r.embeddedNutrition === null) continue;
      const pr = embeddedPanelRow(r.embeddedNutrition, r.identity.productId, snap.fetchedAt);
      if (pr === null) panelsDropped++;
      else panelRows.push(pr);
    }

    const stmts: D1PreparedStatement[] = [];
    const sid = input.snapshotId;
    stmts.push(...guardedRowStatements(db, `INSERT INTO products (${PRODUCT_COLUMNS})`, 22, rows.map((r) => r.values), PRODUCT_UPSERT_TAIL, sid));
    stmts.push(...guardedRowStatements(db, `INSERT INTO nutrition_records (${NUTRITION_COLUMNS})`, 23, panelRows, NUTRITION_UPSERT_TAIL, sid));
    const identifierRows: Bind[][] = [];
    for (const r of rows) for (const [kind, value] of r.identifiers) identifierRows.push([kind, value, r.productId, snap.fetchedAt]);
    stmts.push(...guardedRowStatements(db, "INSERT OR IGNORE INTO product_identifiers (kind, value, product_id, first_seen_at)", 4, identifierRows, "", sid));
    stmts.push(...guardedRowStatements(db, `INSERT OR IGNORE INTO price_observations (${PRICE_COLUMNS})`, 11, rows.map((r) => r.priceValues), "", sid));
    stmts.push(...guardedRowStatements(db, `INSERT OR IGNORE INTO search_products (${MEMBER_COLUMNS})`, 7, rows.map((r) => r.memberValues), "", sid));
    const cutoff = snap.fetchedAt - RETENTION_MS;
    for (const ids of chunk(rows.map((r) => r.productId))) {
      stmts.push(
        db.prepare(`DELETE FROM price_observations WHERE product_id IN (${ids.map(() => "?").join(", ")}) AND observed_at < ? AND EXISTS (SELECT 1 FROM fetch_snapshots WHERE snapshot_id = ? AND status = 'ready')`).bind(...ids, cutoff, sid),
      );
    }
    const proofJson = normaliseProof(input, snap.pagesRequested);
    if (proofJson !== undefined) {
      stmts.push(
        db.prepare("UPDATE fetch_snapshots SET proven_empty_pages = ?1 WHERE snapshot_id = ?2 AND status = 'ready' " +
            "AND (proven_empty_pages IS NULL OR proven_empty_pages = ?1)",
        ).bind(proofJson, input.snapshotId),
      );
    }
    await runBatches(db, stmts);

    // Checkpoint: its own guarded statement AFTER the data (rule B1). A CAS miss is not an error.
    const consumed = end - offset;
    const cas = await db
      .prepare(
        "UPDATE fetch_snapshots SET records_ingested = records_ingested + ?, delivered_units = delivered_units + ?, parts_done = parts_done + 1 " +
          "WHERE snapshot_id = ? AND records_ingested = ? AND status = 'ready'",
      )
      .bind(consumed, consumed, input.snapshotId, offset)
      .run();
    const advanced = (cas.meta.changes ?? 0) > 0;
    let recordsIngested = offset + consumed;
    let deliveredUnits = snap.deliveredUnits + consumed;
    if (!advanced) {
      const now = await readSnapshot(db, input.snapshotId);
      if (now === null) throw corrupt("snapshot missing");
      if (now.status === "ingested") return { ...done("already_ingested"), recordsIngested: now.recordsIngested, deliveredUnits: now.deliveredUnits };
      if (now.status !== "ready") return { ...done("snapshot_not_ready"), recordsIngested: now.recordsIngested, deliveredUnits: now.deliveredUnits };
      recordsIngested = now.recordsIngested;
      deliveredUnits = now.deliveredUnits;
    }
    return {
      outcome: "ingested", recordsIngested, deliveredUnits, entriesConsumed: advanced ? consumed : 0,
      productsWritten: rows.length, duplicatesDropped: dd.counts.duplicates, panelsWritten: panelRows.length, panelsDropped,
      checkpointAdvanced: advanced,
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// H9 finalize listing

export interface FinalizeListingInput {
  readonly searchId: SearchId;
  readonly snapshotId: SnapshotId;
  readonly jobId: string;
  /**
   * The caller's known provider array length (all entries, including non-objects). Precondition: every part has been ingested.
   * Finalize refuses ('incomplete_ingest') when the persisted offset differs, so a truncated listing is never finalized as full.
   */
  readonly expectedRecordsIngested: number;
  readonly searchListFreshMs: number;
  readonly emptyPageFreshMs: number;
}

export interface FinalizeListingResult {
  readonly outcome: "finalized" | "snapshot_not_ready" | "search_not_active" | "incomplete_ingest";
  readonly pages: readonly PageFetchState[];
  readonly evidence: PaginationEvidence | null;
  readonly coverage: PageCoverage | null;
  readonly productsTotal: number;
  readonly unattributedCount: number;
  /** True when a multi-page fetched_empty lacked persisted R6 proof and was stored as non-fresh instead. */
  readonly downgraded: boolean;
}

export interface ProofEnforced {
  readonly pages: readonly PageFetchState[];
  readonly evidence: PaginationEvidence;
  readonly coverage: PageCoverage;
  readonly downgraded: boolean;
}

/**
 * R6 proof check at the database boundary: with pagesRequested > 1 a `fetched_empty` page is only allowed when the persisted
 * `proven_empty_pages` lists it. Any other is downgraded (never stored fresh) and evidence/coverage recomputed.
 */
export function enforcePageProof(evidence: PaginationEvidence, pages: readonly PageFetchState[], provenEmptyPages: readonly number[]): ProofEnforced {
  const n = evidence.pagesRequested;
  let downgraded = false;
  const out = pages.map((p): PageFetchState => {
    if (n > 1 && p.state === "fetched_empty" && !provenEmptyPages.includes(p.page)) {
      downgraded = true;
      return {
        ...p, state: evidence.unattributedRecordCount === 0 ? "incomplete" : "attribution_unknown", recordCount: 0,
        evidenceKind: "none", fetchedAt: null, expiresAt: null,
      };
    }
    return p;
  });
  if (!downgraded) return { pages, evidence, coverage: computeCoverage(pages.map((p) => p.state)), downgraded: false };
  const attributable = out.filter((p) => p.state === "fetched_with_results" || p.state === "fetched_empty").length;
  const fixed: PaginationEvidence = {
    ...evidence, pagesAttributable: attributable, evidenceKind: attributable > 0 ? "provider_page_field" : "none",
  };
  return { pages: out, evidence: fixed, coverage: computeCoverage(out.map((p) => p.state)), downgraded: true };
}

interface SearchRow {
  readonly pagesRequested: number;
  readonly status: string;
  readonly queryKey: string;
}

async function readSearch(db: Db, searchId: string): Promise<SearchRow> {
  const r = await db
    .prepare("SELECT pages_requested, status, marketplace, query_normalized FROM searches WHERE search_id = ?")
    .bind(searchId)
    .first<Record<string, unknown>>();
  if (r === null) throw corrupt("search missing");
  const pr = r["pages_requested"];
  if (!isNonNegInt(pr) || pr < 1 || pr > MAX_PAGES_REQUESTED) throw corrupt("search pages_requested");
  if (typeof r["status"] !== "string" || typeof r["marketplace"] !== "string" || typeof r["query_normalized"] !== "string") throw corrupt("search row");
  return { pagesRequested: pr, status: r["status"], queryKey: `${r["marketplace"]}|${r["query_normalized"]}` };
}

async function readPageCounts(db: Db, searchId: string): Promise<PageCount[]> {
  const res = await db
    .prepare(H9_COUNTS_SQL)
    .bind(searchId)
    .all<Record<string, unknown>>();
  return res.results.map((r) => {
    const page = r["page"];
    if (page !== null && !isNonNegInt(page)) throw corrupt("search_products page");
    if (!isNonNegInt(r["n"])) throw corrupt("search_products count");
    return { page: page as number | null, count: r["n"] };
  });
}

const PAGE_UPSERT_TAIL =
  " ON CONFLICT (search_id, page) DO UPDATE SET state = excluded.state, record_count = excluded.record_count, " +
  "evidence_kind = excluded.evidence_kind, fetched_at = excluded.fetched_at, expires_at = excluded.expires_at, snapshot_id = excluded.snapshot_id";

function pageRows(searchId: string, snapshotId: string, pages: readonly PageFetchState[], forceNone: boolean): Bind[][] {
  return pages.map((p) => [
    searchId, p.page, p.state, p.recordCount, forceNone ? "none" : p.evidenceKind, p.fetchedAt, p.expiresAt, snapshotId,
  ]);
}

/** One statement per page row; each writes only while the snapshot satisfies `snapshotCond` (checked inside the statement). */
const LIVE_SEARCH_STATUSES = "('queued','fetching','enriching','complete','partial')";
const SEARCH_LIVE_GUARD = `EXISTS (SELECT 1 FROM searches WHERE search_id = ? AND status IN ${LIVE_SEARCH_STATUSES})`;

function pageUpsertStatements(db: Db, rows: Bind[][], snapshotId: string, snapshotCond: string, requireLiveSearch = false): D1PreparedStatement[] {
  return rows.map((r) =>
    db.prepare(
      "INSERT INTO page_fetch_state (search_id, page, state, record_count, evidence_kind, fetched_at, expires_at, snapshot_id) " +
        `SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM fetch_snapshots WHERE snapshot_id = ? AND ${snapshotCond})` +
        `${requireLiveSearch ? ` AND ${SEARCH_LIVE_GUARD}` : ""}${PAGE_UPSERT_TAIL}`,
    ).bind(...r, snapshotId, ...(requireLiveSearch ? [r[0] as string] : [])),
  );
}

function totals(counts: readonly PageCount[]): { total: number; unattributed: number } {
  let total = 0;
  let unattributed = 0;
  for (const c of counts) {
    total += c.count;
    if (c.page === null) unattributed += c.count;
  }
  return { total, unattributed };
}

/**
 * H9 (ready snapshot): derive page_fetch_state from persisted post-dedupe counts plus the PERSISTED R6 proof, enforce the proof
 * and the attribution cross-check BEFORE persisting, then one batch of independent idempotent statements. Re-running yields the
 * same rows; searches/jobs/recent_queries transitions are status-guarded so a replay changes nothing.
 * The R6 proof is read ONLY from the persisted fetch_snapshots.proven_empty_pages (written by the final part); the input has
 * no proof parameter. The page upserts and the snapshot flip also require, inside the statement, a live search status, so a
 * writer that failed the search without terminating the snapshot still cannot make finalize write fresh pages.
 * Payload-invalid outcomes (M4 consumer) must be routed through failListing, never finalizeListing (no column is invented).
 */
export async function finalizeListing(db: Db, clock: Clock, input: FinalizeListingInput): Promise<FinalizeListingResult> {
  if (!isNonNegInt(input.expectedRecordsIngested)) throw badInput("expectedRecordsIngested must be a non-negative integer");
  requireFreshMs(input.searchListFreshMs, "searchListFreshMs");
  requireFreshMs(input.emptyPageFreshMs, "emptyPageFreshMs");
  const now = requireNow(clock);
  return guarded("finalizeListing", async () => {
    const refused = (outcome: "snapshot_not_ready" | "search_not_active" | "incomplete_ingest"): FinalizeListingResult =>
      ({ outcome, pages: [], evidence: null, coverage: null, productsTotal: 0, unattributedCount: 0, downgraded: false });
    const snap = await readSnapshot(db, input.snapshotId);
    if (snap === null) throw corrupt("snapshot missing");
    if (snap.searchId !== input.searchId) throw corrupt("snapshot/search mismatch");
    const search = await readSearch(db, input.searchId);
    if (search.pagesRequested !== snap.pagesRequested) throw corrupt("pages_requested mismatch");
    if (snap.status !== "ready" && snap.status !== "ingested") {
      return refused("snapshot_not_ready");
    }
    // A search that left queued/fetching (failed, ...) is never finalized; only an idempotent replay of an ingested snapshot is.
    if (snap.status !== "ingested" && search.status !== "queued" && search.status !== "fetching") return refused("search_not_active");
    if (snap.fetchedAt === null) throw corrupt("ready snapshot without fetched_at");
    if (snap.recordsIngested !== input.expectedRecordsIngested) return refused("incomplete_ingest");
    // When the plan is recorded, every planned part (including an empty final part) must be counted.
    if (snap.partsTotal !== null && snap.partsDone !== snap.partsTotal) return refused("incomplete_ingest");
    const counts = await readPageCounts(db, input.searchId);
    const { total, unattributed } = totals(counts);

    const derived = derivePageStates({
      searchId: input.searchId, snapshotRef: input.snapshotId, pagesRequested: snap.pagesRequested, outcome: "ready", counts,
      provenEmptyPages: snap.provenEmptyPages, fetchedAt: snap.fetchedAt as EpochMs,
      searchListFreshMs: input.searchListFreshMs, emptyPageFreshMs: input.emptyPageFreshMs,
    });
    if (derived.evidence === null) throw corrupt("ready derivation without evidence");
    const enforced = enforcePageProof(derived.evidence, derived.pages, snap.provenEmptyPages);
    const check = checkPagesAttributable(enforced.evidence, enforced.pages);
    if (!check.ok) throw corrupt(`page evidence (${check.reason})`);

    const stmts: D1PreparedStatement[] = [];
    stmts.push(...pageUpsertStatements(db, pageRows(input.searchId, input.snapshotId, enforced.pages, false), input.snapshotId, "status IN ('ready','ingested')", true));
    stmts.push(
      db.prepare(
        `UPDATE fetch_snapshots SET status = 'ingested', record_count = ?, unattributed_count = ?, evidence_kind = ? WHERE snapshot_id = ? AND status IN ('ready','ingested') AND ${SEARCH_LIVE_GUARD}`,
      ).bind(total, unattributed, enforced.evidence.evidenceKind, input.snapshotId, input.searchId),
    );
    if (total === 0) {
      // Placed BEFORE the searches transition so it fires only while the search is still active (first finalize).
      stmts.push(
        db.prepare(
          "UPDATE recent_queries SET last_completed_at = ? WHERE query_key = ? AND EXISTS (SELECT 1 FROM searches WHERE search_id = ? AND status IN ('queued','fetching'))",
        ).bind(now, search.queryKey, input.searchId),
      );
    }
    stmts.push(
      db.prepare(
        "UPDATE searches SET status = CASE WHEN ?1 > 0 THEN 'enriching' WHEN ?2 = 'full' THEN 'complete' ELSE 'partial' END, " +
          "listing_stage = 'done', nutrition_stage = CASE WHEN ?1 > 0 THEN 'running' ELSE 'skipped' END, products_total = ?1, " +
          "page_coverage = ?2, as_of = ?3, listing_done_at = ?4, nutrition_deadline_at = ?4 + ?5, " +
          "completed_at = CASE WHEN ?1 = 0 THEN ?4 ELSE NULL END, version = version + 1, updated_at = ?4 " +
          "WHERE search_id = ?6 AND status IN ('queued','fetching')",
      ).bind(total, enforced.coverage, snap.fetchedAt, now, NUTRITION_DEADLINE_MS, input.searchId),
    );
    stmts.push(
      db.prepare(
        "UPDATE jobs SET stage = 'finalize', status = 'succeeded', wake_at = NULL, finished_at = ?1, updated_at = ?1 " +
          "WHERE job_id = ?2 AND search_id = ?3 AND status NOT IN ('succeeded','failed','canceled') " +
          "AND EXISTS (SELECT 1 FROM fetch_snapshots WHERE snapshot_id = ?4 AND status = 'ingested') " +
          "AND EXISTS (SELECT 1 FROM searches WHERE search_id = ?3 AND status IN ('enriching','complete','partial'))",
      ).bind(now, input.jobId, input.searchId, input.snapshotId),
    );
    await db.batch(stmts);
    // A failure may have committed between the reads and the batch: report what actually happened, never "finalized" blindly.
    const after = await readSnapshot(db, input.snapshotId);
    const searchAfter = await readSearch(db, input.searchId);
    if (searchAfter.status === "failed") return refused("search_not_active");
    if (after === null || after.status !== "ingested") return refused("snapshot_not_ready");
    return {
      outcome: "finalized", pages: enforced.pages, evidence: enforced.evidence, coverage: enforced.coverage,
      productsTotal: total, unattributedCount: unattributed, downgraded: enforced.downgraded,
    };
  });
}

// B-R2: every failure path (sweeper/jobs, M4 consumer) must call failListing (or otherwise terminate the snapshot) when it
// fails a search, so a delayed finalize or part is refused by the snapshot/search status guards above.
export type ListingFailureCode = "upstream_failed" | "upstream_timeout" | "canceled" | "internal_error";
const LISTING_FAILURE_CODES: readonly ListingFailureCode[] = ["upstream_failed", "upstream_timeout", "canceled", "internal_error"];

export interface FailListingInput {
  readonly searchId: SearchId;
  readonly snapshotId: SnapshotId;
  readonly failureCode: ListingFailureCode;
}

export interface FailListingResult {
  readonly outcome: "failed" | "already_finalized";
  /** 'R7' = nothing persisted before the failure; 'R8' = failed after >= 1 part persisted. */
  readonly rule: "R7" | "R8" | null;
  readonly pages: readonly PageFetchState[];
  readonly retainedRecordCount: number;
}

/**
 * H9 failure path (R7/R8). Rows are written with evidence 'none' and a non-fresh state; R8 keeps the retained post-dedupe record
 * counts. A finalized (ingested) snapshot is never downgraded. The search is marked failed only while queued/fetching, and
 * the snapshot is terminated ('failed', unless canceled/ingested) so a delayed finalize or part is refused afterwards.
 * An admin late-ingest after failure (accounting only) is deferred to the M5 design.
 * failListing never asserts R6 proof: it derives with an empty proof and always persists evidence_kind 'none'.
 */
export async function failListing(db: Db, clock: Clock, input: FailListingInput): Promise<FailListingResult> {
  if (!LISTING_FAILURE_CODES.includes(input.failureCode)) throw badInput("unsupported failure code");
  const now = requireNow(clock);
  return guarded("failListing", async () => {
    const snap = await readSnapshot(db, input.snapshotId);
    if (snap === null) throw corrupt("snapshot missing");
    if (snap.searchId !== input.searchId) throw corrupt("snapshot/search mismatch");
    const search = await readSearch(db, input.searchId);
    if (search.pagesRequested !== snap.pagesRequested) throw corrupt("pages_requested mismatch");
    if (snap.status === "ingested") return { outcome: "already_finalized", rule: null, pages: [], retainedRecordCount: 0 };

    const counts = await readPageCounts(db, input.searchId);
    const { total, unattributed } = totals(counts);
    const retained = total > 0 || snap.partsDone > 0 || snap.recordsIngested > 0;
    const derived = derivePageStates({
      searchId: input.searchId, snapshotRef: input.snapshotId, pagesRequested: snap.pagesRequested,
      outcome: retained ? "failed_after_partial_ingest" : "failed_before_ingest", counts,
      provenEmptyPages: [], fetchedAt: (snap.fetchedAt ?? 0) as EpochMs, searchListFreshMs: 0, emptyPageFreshMs: 0,
    });
    // Never fresh: refuse anything that is not an unproven state without timestamps.
    for (const p of derived.pages) {
      if ((p.state !== "failed" && p.state !== "incomplete") || p.fetchedAt !== null || p.expiresAt !== null) throw corrupt("failure derivation");
    }
    const stmts: D1PreparedStatement[] = [
      // Pages first (their guard reads the snapshot status), then the snapshot is terminated so a delayed finalize cannot run.
      ...pageUpsertStatements(db, pageRows(input.searchId, input.snapshotId, derived.pages, true), input.snapshotId, "status <> 'ingested'"),
      db.prepare(
        "UPDATE fetch_snapshots SET record_count = ?, unattributed_count = ?, evidence_kind = 'none', " +
          "status = CASE WHEN status IN ('canceled','failed') THEN status ELSE 'failed' END WHERE snapshot_id = ? AND status <> 'ingested' " +
          // requested/triggered without ready_at: the provider outcome is unknown. The job/ledger path (failJob +
          // recordTriggerFailed / hold) owns that snapshot; it is left untouched so it is never read as "proven not accepted".
          "AND NOT (status IN ('requested','triggered') AND ready_at IS NULL)",
      ).bind(total, unattributed, input.snapshotId),
      db.prepare(
        "UPDATE searches SET status = 'failed', failure_code = ?1, listing_stage = 'failed', nutrition_stage = 'skipped', " +
          "completed_at = ?2, version = version + 1, updated_at = ?2 WHERE search_id = ?3 AND status IN ('queued','fetching')",
      ).bind(input.failureCode, now, input.searchId),
    ];
    await db.batch(stmts);
    return { outcome: "failed", rule: retained ? "R8" : "R7", pages: derived.pages, retainedRecordCount: total };
  });
}

export interface FailSearchForTerminalJobInput {
  readonly searchId: SearchId | string;
  readonly jobId: string;
  readonly failureCode: ListingFailureCode;
}

export type FailSearchForTerminalJobResult =
  | { readonly changed: true }
  | { readonly changed: false; readonly reason: "job_not_failed" | "search_not_active" | "not_found" };

/**
 * Sweeper repair: a job that is terminally `failed` while its search is still queued/fetching leaves the search failed
 * (an `enriching` search holds a valid finalized listing and is never failed by a job row; typed `search_not_active`)
 * (version bump, as_of untouched). ONE statement guarded by the job (status 'failed', same search) and the search status.
 * It does not touch fetch_snapshots, ledger or pages (failListing / L12 own those). A replay, an active or succeeded job, or a
 * finalized search is a typed no-op.
 */
export async function failSearchForTerminalJob(db: Db, clock: Clock, input: FailSearchForTerminalJobInput): Promise<FailSearchForTerminalJobResult> {
  if (!LISTING_FAILURE_CODES.includes(input.failureCode)) throw badInput("unsupported failure code");
  if (typeof input.searchId !== "string" || input.searchId === "" || typeof input.jobId !== "string" || input.jobId === "") {
    throw badInput("searchId and jobId are required");
  }
  const now = requireNow(clock);
  return guarded("failSearchForTerminalJob", async () => {
    const r = await db
      .prepare(
        "UPDATE searches SET status = 'failed', failure_code = ?1, " +
          "listing_stage = 'failed', nutrition_stage = 'skipped', " +
          "completed_at = ?2, version = version + 1, updated_at = ?2 " +
          "WHERE search_id = ?3 AND status IN ('queued','fetching') " +
          "AND EXISTS (SELECT 1 FROM jobs WHERE job_id = ?4 AND search_id = ?3 AND status = 'failed')",
      )
      .bind(input.failureCode, now, input.searchId, input.jobId)
      .run();
    if ((r.meta.changes ?? 0) > 0) return { changed: true } as const;
    const s = await db.prepare("SELECT status FROM searches WHERE search_id = ?").bind(input.searchId).first<{ status: string }>();
    if (s === null) return { changed: false, reason: "not_found" } as const;
    if (s.status !== "queued" && s.status !== "fetching") return { changed: false, reason: "search_not_active" } as const;
    return { changed: false, reason: "job_not_failed" } as const;
  });
}

export interface FailSearchForCapacityInput {
  readonly searchId: SearchId | string;
  readonly jobId: string;
  readonly reason: CapacityReason;
  /** Start of the next budget period (allowance_exhausted | period_boundary) or null. NOT persisted: the schema has no column
   *  for it; the public notice derives it from `reason` and the period at read time. Validated only. */
  readonly resetsAt: EpochMs | null;
}

export type FailSearchForCapacityResult =
  | { readonly changed: true }
  | { readonly changed: false; readonly reason: "job_not_failed" | "search_not_active" | "not_found" };

/**
 * Consumer T3 capacity refusal: the job is already terminally `failed` and its search still queued/fetching. ONE guarded
 * statement sets status 'failed', failure_code 'search_capacity_reached' and capacity_reason (CHECK ties them together),
 * version + 1. Touches no snapshot, ledger or page rows. A replay, a non-failed job or a finalized search is a typed no-op.
 */
export async function failSearchForCapacity(db: Db, clock: Clock, input: FailSearchForCapacityInput): Promise<FailSearchForCapacityResult> {
  if (!CAPACITY_REASONS.includes(input.reason)) throw badInput("unsupported capacity reason");
  if (input.resetsAt !== null && (!Number.isSafeInteger(input.resetsAt) || input.resetsAt < 0)) throw badInput("resetsAt must be an epoch ms or null");
  if (typeof input.searchId !== "string" || input.searchId === "" || typeof input.jobId !== "string" || input.jobId === "") {
    throw badInput("searchId and jobId are required");
  }
  const now = requireNow(clock);
  return guarded("failSearchForCapacity", async () => {
    const r = await db
      .prepare(
        "UPDATE searches SET status = 'failed', failure_code = 'search_capacity_reached', capacity_reason = ?1, " +
          "listing_stage = 'failed', nutrition_stage = 'skipped', completed_at = ?2, version = version + 1, updated_at = ?2 " +
          "WHERE search_id = ?3 AND status IN ('queued','fetching') " +
          "AND EXISTS (SELECT 1 FROM jobs WHERE job_id = ?4 AND search_id = ?3 AND status = 'failed')",
      )
      .bind(input.reason, now, input.searchId, input.jobId)
      .run();
    if ((r.meta.changes ?? 0) > 0) return { changed: true } as const;
    const s = await db.prepare("SELECT status FROM searches WHERE search_id = ?").bind(input.searchId).first<{ status: string }>();
    if (s === null) return { changed: false, reason: "not_found" } as const;
    if (s.status !== "queued" && s.status !== "fetching") return { changed: false, reason: "search_not_active" } as const;
    return { changed: false, reason: "job_not_failed" } as const;
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Delivery evidence read (input of the drift classifier, domain/drift.ts)

export interface DeliveryEvidenceRow {
  readonly snapshotStatus: SnapshotStatus;
  /** True when the provider reported ready (ready_at is set). */
  readonly providerReportedReady: boolean;
  readonly deliveredUnits: number;
  readonly pagesRequested: number;
  readonly evidenceKind: PageEvidenceKind | null;
  readonly unattributedCount: number | null;
  readonly recordCount: number | null;
  readonly partsTotal: number | null;
  readonly partsDone: number;
  readonly recordsIngested: number;
  /** State of page 1 as written for THIS snapshot; null when no page row references the snapshot. */
  readonly page1State: PageState | null;
  readonly provenEmptyPages: number[];
}

export async function readDeliveryEvidence(db: Db, snapshotId: string): Promise<DeliveryEvidenceRow | null> {
  return guarded("readDeliveryEvidence", async () => {
    const r = await db
      .prepare(
        `SELECT s.search_id AS search_id, s.status AS status, s.pages_requested AS pages_requested, s.fetched_at AS fetched_at, ` +
          `s.ready_at AS ready_at, s.records_ingested AS records_ingested, s.delivered_units AS delivered_units, ` +
          `s.parts_total AS parts_total, s.parts_done AS parts_done, s.record_count AS record_count, ` +
          `s.unattributed_count AS unattributed_count, s.evidence_kind AS evidence_kind, ` +
          `s.proven_empty_pages AS proven_empty_pages, p.state AS page1_state ` +
          `FROM fetch_snapshots s LEFT JOIN page_fetch_state p ON p.search_id = s.search_id AND p.page = 1 AND p.snapshot_id = s.snapshot_id ` +
          `WHERE s.snapshot_id = ?1`,
      )
      .bind(snapshotId)
      .first<Record<string, unknown>>();
    if (r === null) return null;
    const s = toSnapshot(r);
    const p1 = r["page1_state"];
    return {
      snapshotStatus: s.status,
      providerReportedReady: s.readyAt !== null,
      deliveredUnits: s.deliveredUnits,
      pagesRequested: s.pagesRequested,
      evidenceKind: s.evidenceKind,
      unattributedCount: s.unattributedCount,
      recordCount: s.recordCount,
      partsTotal: s.partsTotal,
      partsDone: s.partsDone,
      recordsIngested: s.recordsIngested,
      page1State: p1 === null || p1 === undefined ? null : oneOf(PAGE_STATES, p1, "page 1 state"),
      provenEmptyPages: s.provenEmptyPages,
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// H16 product detail (explicit projection; no provider ids, snapshot ids or raw payloads)

export interface ProductDetailPriceHistoryEntry {
  readonly observedAt: number;
  readonly priceMinor: number | null;
  readonly currency: string | null;
  readonly availability: string;
}

export interface ProductDetailNutritionMatch {
  readonly nutritionId: string;
  readonly source: string;
  readonly method: string;
  readonly score: number;
  readonly confidence: string;
  readonly verified: boolean;
  readonly matchedName: string | null;
  readonly matchedBrand: string | null;
  readonly matcherVersion: string;
  readonly matchedAt: number;
  readonly expiresAt: number;
}

export interface ProductDetailNutritionRecord {
  readonly basisKind: string | null;
  readonly basisIssue: string | null;
  readonly servingAmount: number | null;
  readonly servingUnit: string | null;
  readonly servingHouseholdText: string | null;
  readonly piecesPerServing: number | null;
  readonly servingsPerPackage: number | null;
  readonly proteinG: number | null;
  readonly caloriesKcal: number | null;
  readonly fatG: number | null;
  readonly carbsG: number | null;
  readonly fiberG: number | null;
  readonly sugarG: number | null;
  readonly sodiumMg: number | null;
  readonly name: string | null;
  readonly brand: string | null;
  readonly gtin: string | null;
  readonly labelSourceKind: string | null;
  readonly extractionMethod: string | null;
  readonly extractionConfidence: number | null;
  readonly labelConfirmation: string | null;
  readonly fetchedAt: number;
  readonly expiresAt: number;
}

export interface ProductDetail {
  readonly productId: string;
  readonly marketplace: string;
  readonly identityKind: string;
  readonly identityConfidence: string;
  readonly asin: string | null;
  readonly asinSource: string | null;
  readonly title: string | null;
  readonly brand: string | null;
  readonly productUrl: string | null;
  readonly imageUrl: string | null;
  readonly gtin: string | null;
  readonly packaging: PackagingFacts | null;
  readonly firstSeenAt: number;
  readonly lastSeenAt: number;
  readonly metadataFetchedAt: number;
  readonly latest: {
    readonly observedAt: number;
    readonly priceMinor: number | null;
    readonly listPriceMinor: number | null;
    readonly currency: string | null;
    readonly availability: string | null;
    readonly priceState: string;
  } | null;
  readonly nutrition: { readonly match: ProductDetailNutritionMatch; readonly record: ProductDetailNutritionRecord } | null;
  readonly priceHistory: readonly ProductDetailPriceHistoryEntry[];
}

const DETAIL_SQL =
  "SELECT p.product_id AS product_id, p.marketplace AS marketplace, p.identity_kind AS identity_kind, " +
  "p.identity_confidence AS identity_confidence, p.asin AS asin, p.asin_source AS asin_source, p.title AS title, p.brand AS brand, " +
  "p.product_url AS product_url, p.image_url AS image_url, p.gtin AS gtin, p.packaging_json AS packaging_json, " +
  "p.first_seen_at AS first_seen_at, p.last_seen_at AS last_seen_at, p.metadata_fetched_at AS metadata_fetched_at, " +
  "p.latest_price_minor AS latest_price_minor, p.latest_list_price_minor AS latest_list_price_minor, p.latest_currency AS latest_currency, " +
  "p.latest_availability AS latest_availability, p.latest_price_state AS latest_price_state, p.latest_observed_at AS latest_observed_at, " +
  "nm.nutrition_id AS nm_nutrition_id, nm.source AS nm_source, nm.method AS nm_method, nm.score AS nm_score, nm.confidence AS nm_confidence, " +
  "nm.verified AS nm_verified, nm.matched_name AS nm_matched_name, nm.matched_brand AS nm_matched_brand, " +
  "nm.matcher_version AS nm_matcher_version, nm.matched_at AS nm_matched_at, nm.expires_at AS nm_expires_at, " +
  "nr.nutrition_id AS nr_nutrition_id, nr.basis_kind AS nr_basis_kind, nr.basis_issue AS nr_basis_issue, nr.serving_amount AS nr_serving_amount, " +
  "nr.serving_unit AS nr_serving_unit, nr.serving_household_text AS nr_serving_household_text, nr.pieces_per_serving AS nr_pieces_per_serving, " +
  "nr.servings_per_package AS nr_servings_per_package, nr.protein_g AS nr_protein_g, nr.calories_kcal AS nr_calories_kcal, nr.fat_g AS nr_fat_g, " +
  "nr.carbs_g AS nr_carbs_g, nr.fiber_g AS nr_fiber_g, nr.sugar_g AS nr_sugar_g, nr.sodium_mg AS nr_sodium_mg, nr.name AS nr_name, " +
  "nr.brand AS nr_brand, nr.gtin AS nr_gtin, nr.label_source_kind AS nr_label_source_kind, nr.extraction_method AS nr_extraction_method, " +
  "nr.extraction_confidence AS nr_extraction_confidence, nr.label_confirmation AS nr_label_confirmation, nr.fetched_at AS nr_fetched_at, " +
  "nr.expires_at AS nr_expires_at " +
  "FROM products p LEFT JOIN nutrition_matches nm ON nm.product_id = p.product_id " +
  "LEFT JOIN nutrition_records nr ON nr.nutrition_id = nm.nutrition_id WHERE p.product_id = ?1";

const HISTORY_SQL =
  "SELECT observed_at, price_minor, currency, availability FROM price_observations WHERE product_id = ?1 ORDER BY observed_at DESC LIMIT 30";

/** Exposed for EXPLAIN QUERY PLAN tests only. */
export const H16_SQL = { detail: DETAIL_SQL, history: HISTORY_SQL } as const;
export const H9_COUNTS_SQL = "SELECT page, COUNT(*) AS n FROM search_products WHERE search_id = ?1 GROUP BY page";

function reqInt(v: unknown, what: string): number {
  if (!isNonNegInt(v)) throw corrupt(what);
  return v;
}

function reqStr(v: unknown, what: string): string {
  if (typeof v !== "string") throw corrupt(what);
  return v;
}

function parsePackaging(raw: unknown): PackagingFacts | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== "string") throw corrupt("packaging_json");
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    throw corrupt("packaging_json");
  }
  if (typeof v !== "object" || v === null || Array.isArray(v)) throw corrupt("packaging_json");
  const o = v as Record<string, unknown>;
  for (const k of ["packCount", "unitNetQuantity", "totalNetQuantity", "servingsPerPackage", "pieceCount"]) {
    const f = o[k];
    if (typeof f !== "object" || f === null || typeof (f as Record<string, unknown>)["state"] !== "string") throw corrupt("packaging_json");
  }
  if (!Array.isArray(o["cues"])) throw corrupt("packaging_json");
  return o as unknown as PackagingFacts;
}

export async function getProductDetail(db: Db, productId: ProductId | string): Promise<ProductDetail | null> {
  return guarded("getProductDetail", async () => {
    const [detail, history] = await db.batch<Record<string, unknown>>([
      db.prepare(DETAIL_SQL).bind(productId),
      db.prepare(HISTORY_SQL).bind(productId),
    ]);
    const r = detail?.results[0];
    if (r === undefined) return null;

    const identityKind = oneOf(["asin", "url", "raw", "unidentified"] as const, r["identity_kind"], "identity_kind");
    const asin = nullableStr(r["asin"], "asin");
    if ((identityKind === "asin") !== (asin !== null)) throw corrupt("identity/asin");

    const observedAt = nullableInt(r["latest_observed_at"], "latest_observed_at");
    let latest: ProductDetail["latest"] = null;
    if (observedAt !== null) {
      const state = r["latest_price_state"];
      if (typeof state !== "string") throw corrupt("latest_price_state");
      latest = {
        observedAt, priceMinor: nullableInt(r["latest_price_minor"], "latest_price_minor"),
        listPriceMinor: nullableInt(r["latest_list_price_minor"], "latest_list_price_minor"),
        currency: nullableStr(r["latest_currency"], "latest_currency"), availability: nullableStr(r["latest_availability"], "latest_availability"),
        priceState: state,
      };
    }

    let nutrition: ProductDetail["nutrition"] = null;
    if (r["nm_nutrition_id"] !== null && r["nm_nutrition_id"] !== undefined) {
      if (r["nr_nutrition_id"] === null || r["nr_nutrition_id"] === undefined) throw corrupt("nutrition match without record");
      const verified = r["nm_verified"];
      const confidence = reqStr(r["nm_confidence"], "nm confidence");
      if ((verified !== 0 && verified !== 1) || (verified === 1) !== (confidence === "verified")) throw corrupt("nutrition verified flag");
      const score = nullableNum(r["nm_score"], "nm score");
      if (score === null) throw corrupt("nm score");
      nutrition = {
        match: {
          nutritionId: reqStr(r["nm_nutrition_id"], "nm id"), source: reqStr(r["nm_source"], "nm source"), method: reqStr(r["nm_method"], "nm method"),
          score, confidence, verified: verified === 1, matchedName: nullableStr(r["nm_matched_name"], "nm name"),
          matchedBrand: nullableStr(r["nm_matched_brand"], "nm brand"), matcherVersion: reqStr(r["nm_matcher_version"], "nm version"),
          matchedAt: reqInt(r["nm_matched_at"], "nm matched_at"), expiresAt: reqInt(r["nm_expires_at"], "nm expires_at"),
        },
        record: {
          basisKind: nullableStr(r["nr_basis_kind"], "nr basis_kind"), basisIssue: nullableStr(r["nr_basis_issue"], "nr basis_issue"),
          servingAmount: nullableNum(r["nr_serving_amount"], "nr serving_amount"), servingUnit: nullableStr(r["nr_serving_unit"], "nr serving_unit"),
          servingHouseholdText: nullableStr(r["nr_serving_household_text"], "nr household"),
          piecesPerServing: nullableNum(r["nr_pieces_per_serving"], "nr pieces"), servingsPerPackage: nullableNum(r["nr_servings_per_package"], "nr servings"),
          proteinG: nullableNum(r["nr_protein_g"], "nr protein"), caloriesKcal: nullableNum(r["nr_calories_kcal"], "nr calories"),
          fatG: nullableNum(r["nr_fat_g"], "nr fat"), carbsG: nullableNum(r["nr_carbs_g"], "nr carbs"), fiberG: nullableNum(r["nr_fiber_g"], "nr fiber"),
          sugarG: nullableNum(r["nr_sugar_g"], "nr sugar"), sodiumMg: nullableNum(r["nr_sodium_mg"], "nr sodium"),
          name: nullableStr(r["nr_name"], "nr name"), brand: nullableStr(r["nr_brand"], "nr brand"), gtin: nullableStr(r["nr_gtin"], "nr gtin"),
          labelSourceKind: nullableStr(r["nr_label_source_kind"], "nr label_source_kind"),
          extractionMethod: nullableStr(r["nr_extraction_method"], "nr extraction_method"),
          extractionConfidence: nullableNum(r["nr_extraction_confidence"], "nr extraction_confidence"),
          labelConfirmation: nullableStr(r["nr_label_confirmation"], "nr label_confirmation"),
          fetchedAt: reqInt(r["nr_fetched_at"], "nr fetched_at"), expiresAt: reqInt(r["nr_expires_at"], "nr expires_at"),
        },
      };
    }

    const priceHistory = (history?.results ?? []).map((h): ProductDetailPriceHistoryEntry => ({
      observedAt: reqInt(h["observed_at"], "history observed_at"), priceMinor: nullableInt(h["price_minor"], "history price"),
      currency: nullableStr(h["currency"], "history currency"), availability: reqStr(h["availability"], "history availability"),
    }));

    return {
      productId: reqStr(r["product_id"], "product_id"), marketplace: reqStr(r["marketplace"], "marketplace"), identityKind,
      identityConfidence: reqStr(r["identity_confidence"], "identity_confidence"), asin, asinSource: nullableStr(r["asin_source"], "asin_source"),
      title: nullableStr(r["title"], "title"), brand: nullableStr(r["brand"], "brand"), productUrl: nullableStr(r["product_url"], "product_url"),
      imageUrl: nullableStr(r["image_url"], "image_url"), gtin: nullableStr(r["gtin"], "gtin"), packaging: parsePackaging(r["packaging_json"]),
      firstSeenAt: reqInt(r["first_seen_at"], "first_seen_at"), lastSeenAt: reqInt(r["last_seen_at"], "last_seen_at"),
      metadataFetchedAt: reqInt(r["metadata_fetched_at"], "metadata_fetched_at"), latest, nutrition, priceHistory,
    };
  });
}
