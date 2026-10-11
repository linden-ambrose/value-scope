// M3 closeout: D1 limits, FK modes, CHECK/UNIQUE tables and hot-path query plans for the db repositories.
//
// HONEST SCOPE: everything here runs against the LOCAL D1 (workerd + SQLite). It does NOT establish remote D1 concurrency
// behaviour (local writes are serialised) nor rows-read/rows-written billing precision (U10): EXPLAIN QUERY PLAN shows the
// access path, not what D1 meters. The parameter limit and PRAGMA behaviour observed here are those of the local engine.
import { describe, expect, it } from "vitest";
import type { EpochMs, NutritionId, ProductId } from "@valuescope/contracts";
import { DbError, type Db } from "../../../src/db/core";
import { H16_SQL, getProductDetail, ingestPart } from "../../../src/db/ingest";
import { H15_DUE_SQL, H15_EXPIRED_LEASE_SQL, H15_PAST_DEADLINE_SQL, H6_SQL, claimJob } from "../../../src/db/jobs";
import {
  l3CheckAndReserve, l9aShadow, l11OrphanCandidates, readRecentReconciled, readRecentReconciledInPeriod, reserve,
} from "../../../src/db/ledger";
import {
  FANOUT_BY_SEARCH_SQL, MATERIALISE_INPUT_SQL, PENDING_COUNT_SQL, claimNutritionLookups, persistLookupOutcomes,
  readClaimedProducts, readNutritionFacts, selectNutritionFanOut, selectNutritionFanOutByIds,
} from "../../../src/db/nutrition";
import { createSearchAndJob } from "../../../src/db/search";
import { builders, count, insert, NOW, parents, productRow, uid, type Row } from "./schema-helpers";
import { fixedClock, rec, seed as seedIngest } from "./ingest-fixtures";
import { SimClock, at, cleanup, db, makeCtx, openReady } from "./ledger-helpers";

const clock = fixedClock(NOW);

// ------------------------------------------------------------------------------------------------------------------
// helpers

/** Records every statement text and bound arguments passing through; delegates to the real D1 binding. */
class RecordingDb {
  readonly calls: { sql: string; args: unknown[] }[] = [];
  constructor(private readonly inner: Db) {}
  prepare(sql: string): unknown {
    const st = this.inner.prepare(sql);
    const calls = this.calls;
    const wrap = (s: D1PreparedStatement, args: unknown[]): unknown => ({
      bind: (...a: unknown[]) => wrap(s.bind(...(a as never[])), a),
      all: (...x: unknown[]) => { calls.push({ sql, args }); return (s as never as { all: (...y: unknown[]) => unknown }).all(...x); },
      first: (...x: unknown[]) => { calls.push({ sql, args }); return (s as never as { first: (...y: unknown[]) => unknown }).first(...x); },
      run: () => { calls.push({ sql, args }); return s.run(); },
      raw: (...x: unknown[]) => { calls.push({ sql, args }); return (s as never as { raw: (...y: unknown[]) => unknown }).raw(...x); },
      __stmt: s,
    });
    return wrap(st, []);
  }
  async batch(stmts: { __stmt?: D1PreparedStatement }[]): Promise<unknown> {
    return this.inner.batch(stmts.map((s) => s.__stmt ?? (s as unknown as D1PreparedStatement)));
  }
  as(): Db {
    return this as unknown as Db;
  }
  /** Distinct statement texts (first args kept) matching a predicate. */
  find(re: RegExp): { sql: string; args: unknown[] }[] {
    const seen = new Set<string>();
    return this.calls.filter((c) => re.test(c.sql) && !seen.has(c.sql) && seen.add(c.sql));
  }
}

async function plan(sql: string, args: unknown[]): Promise<string[]> {
  const r = await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...(args as never[])).all<{ detail: string }>();
  return r.results.map((x) => x.detail);
}

/**
 * Plan assertion: at least one SEARCH; no SCAN line except those matching `allowScan` (documented, bounded scans);
 * no temp b-tree unless `allowTemp`.
 */
function expectIndexed(label: string, lines: string[], opts: { allowScan?: RegExp; allowTemp?: boolean; mustUse?: RegExp } = {}): void {
  const text = `${label}: ${lines.join(" | ")}`;
  expect(lines.some((l) => /^SEARCH /.test(l)), text).toBe(true);
  for (const l of lines) {
    if (/^SCAN /.test(l)) expect(opts.allowScan !== undefined && opts.allowScan.test(l), text).toBe(true);
    if (/TEMP B-TREE/.test(l) && opts.allowTemp !== true) throw new Error(`unexpected temp b-tree. ${text}`);
  }
  if (opts.mustUse) expect(lines.join(" | "), text).toMatch(opts.mustUse);
}

async function insertMany(table: string, rows: Row[]): Promise<void> {
  for (let i = 0; i < rows.length; i += 40) {
    const part = rows.slice(i, i + 40);
    await db.batch(part.map((row) => {
      const cols = Object.keys(row).filter((c) => row[c] !== undefined);
      return db.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).bind(...cols.map((c) => row[c] ?? null));
    }));
  }
}

const SIZES = [1, 90, 91, 200, 1000] as const;

// ------------------------------------------------------------------------------------------------------------------
// (1) parameter limits

describe("D1 bound-parameter limit", () => {
  const hostile = (n: number) => db.prepare(`SELECT ${Array.from({ length: n }, (_, i) => `?${i + 1}`).join(", ")}`).bind(...Array.from({ length: n }, (_, i) => i)).all();

  it("100 bound parameters work, 101 are rejected by the engine (limit documented in database-design.md section 1)", async () => {
    await expect(hostile(100)).resolves.toBeDefined();
    const err = await hostile(101).then(() => null, (e: unknown) => e);
    // Observed locally: 100 accepted, 101 rejected with D1_ERROR 'variable...'; see the assertion; the repository never gets near this (MAX_IN_CHUNK = 90).
    expect(err, "101 parameters were accepted locally: the 100 limit is not enforced by this engine").not.toBeNull();
    expect(String((err as Error).message)).toMatch(/variable|parameter|too many/i);
  });

  it.each(SIZES)("selectNutritionFanOutByIds with %i ids returns every id in input order", async (n) => {
    const prefix = uid("asin:US:FAN");
    const ids = Array.from({ length: n }, (_, i) => `${prefix}-${i}` as ProductId);
    await insertMany("products", ids.map((id) => ({ ...productRow({ pid: id } as never), product_id: id, asin: null, identity_kind: "raw", asin_source: undefined })));
    const out = await selectNutritionFanOutByIds(db, clock, ids);
    expect(out).toEqual(ids);
    // Duplicate ids and unknown ids never inflate the result.
    const withNoise = [...ids, ...ids.slice(0, 5), "asin:US:UNKNOWN" as ProductId];
    expect(await selectNutritionFanOutByIds(db, clock, withNoise)).toEqual(ids);
  });

  it.each(SIZES)("readNutritionFacts with %i ids merges chunk results correctly (known ids spread over chunks)", async (n) => {
    const salt = uid("x");
    const ids = Array.from({ length: n }, (_, i) => `usda_fdc:none-${salt}-${i}` as NutritionId);
    // Known records at the first, a chunk-boundary and the last position (when the list is long enough).
    const knownAt = [...new Set([0, Math.min(89, n - 1), Math.min(90, n - 1), n - 1])];
    for (const i of knownAt) {
      await insert("nutrition_records", {
        nutrition_id: ids[i]!, source: "usda_fdc", source_ref: ids[i]!, basis_kind: "per_100g", fetched_at: NOW - 1, expires_at: NOW + 1000,
      });
    }
    const out = await readNutritionFacts(db, ids);
    expect([...out.keys()].sort()).toEqual(knownAt.map((i) => ids[i]!).sort());
    // Duplicated input ids do not duplicate or lose entries.
    const again = await readNutritionFacts(db, [...ids, ...ids.slice(0, 3)]);
    expect(again.size).toBe(knownAt.length);
  });

  it.each(SIZES)("ingestPart with %i records writes every row (insert and retention-delete chunks stay below the limit)", async (n) => {
    const s = await seedIngest();
    const records = Array.from({ length: n }, (_, i) => rec({ ordinal: i, price: 100 + i, single: true }));
    const r = await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: n, records });
    expect(r).toMatchObject({ outcome: "ingested", productsWritten: n, entriesConsumed: n, checkpointAdvanced: true });
    expect(await count("search_products", "search_id = ?", s.searchId)).toBe(n);
    expect(await count("price_observations", "snapshot_id = ?", s.snapshotId)).toBe(n);
  });

  it("per-message id lists above 5 are refused as invalid_input, never sent to D1", async () => {
    const six = Array.from({ length: 6 }, (_, i) => `asin:US:SIX${i}` as ProductId);
    await expect(claimNutritionLookups(db, clock, six, 1000)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(readClaimedProducts(db, six)).rejects.toMatchObject({ code: "invalid_input" });
  });

  // Search and ledger repositories take no id lists (single-key statements), so there is nothing to chunk there.
});

// ------------------------------------------------------------------------------------------------------------------
// (2) foreign keys on and off

const ORPHANS_SQL = `SELECT
  (SELECT COUNT(*) FROM search_products x LEFT JOIN searches s ON s.search_id = x.search_id WHERE s.search_id IS NULL)
+ (SELECT COUNT(*) FROM search_products x LEFT JOIN products p ON p.product_id = x.product_id WHERE p.product_id IS NULL)
+ (SELECT COUNT(*) FROM jobs x LEFT JOIN searches s ON s.search_id = x.search_id WHERE s.search_id IS NULL)
+ (SELECT COUNT(*) FROM fetch_snapshots x LEFT JOIN searches s ON s.search_id = x.search_id WHERE s.search_id IS NULL)
+ (SELECT COUNT(*) FROM page_fetch_state x LEFT JOIN searches s ON s.search_id = x.search_id WHERE s.search_id IS NULL)
+ (SELECT COUNT(*) FROM nutrition_lookups x LEFT JOIN products p ON p.product_id = x.product_id WHERE p.product_id IS NULL)
+ (SELECT COUNT(*) FROM nutrition_matches x LEFT JOIN products p ON p.product_id = x.product_id WHERE p.product_id IS NULL)
+ (SELECT COUNT(*) FROM price_observations x LEFT JOIN products p ON p.product_id = x.product_id WHERE p.product_id IS NULL)
  AS n`;

async function orphans(): Promise<number> {
  return (await db.prepare(ORPHANS_SQL).first<{ n: number }>())!.n;
}

async function fkValue(): Promise<number> {
  return (await db.prepare("PRAGMA foreign_keys").first<{ foreign_keys: number }>())!.foreign_keys;
}

/** Runs `fn` with PRAGMA foreign_keys set, restoring ON afterwards. Returns the value actually in force during `fn`. */
async function withFk<T>(on: boolean, fn: (inForce: number) => Promise<T>): Promise<T> {
  await db.prepare(`PRAGMA foreign_keys = ${on ? "ON" : "OFF"}`).run();
  try {
    return await fn(await fkValue());
  } finally {
    await db.prepare("PRAGMA foreign_keys = ON").run();
  }
}

/** Probed once at module load: does this engine honour `PRAGMA foreign_keys = OFF`? */
const FK_OFF_EFFECTIVE = await withFk(false, async (inForce) => inForce === 0);

function guardTests(on: boolean): void {
  const mode = on ? 1 : 0;
  it("nutrition: claim and outcome writes for unknown products create no lookup rows", async () => {
    await withFk(on, async (inForce) => {
      expect(inForce).toBe(mode);
      const ghost = uid("asin:US:GHOST") as ProductId;
      expect(await claimNutritionLookups(db, clock, [ghost], 60_000)).toEqual([]);
      const out = await persistLookupOutcomes(db, clock, [{ kind: "no_match", productId: ghost, nextAttemptAt: (NOW + 1000) as EpochMs }]);
      expect(out.length).toBeLessThanOrEqual(1);
      expect(await count("nutrition_lookups", "product_id = ?", ghost)).toBe(0);
      expect(await orphans()).toBe(0);
    });
  });

  it("search: create + replay leaves a job only for an existing search", async () => {
    await withFk(on, async (inForce) => {
      expect(inForce).toBe(mode);
      const q = uid("fkq");
      const p = {
        searchId: uid("srch"), jobId: uid("job"), searchKey: `US|${q}|1`, queryKey: `US|${q}`, marketplace: "US" as const,
        queryNormalized: q, queryDisplay: q, pagesRequested: 1 as const, previousSearchId: null, now: NOW as EpochMs, deadlineAt: (NOW + 99_999) as EpochMs,
      };
      expect((await createSearchAndJob(db, p)).created).toBe(true);
      expect((await createSearchAndJob(db, p)).created).toBe(false);
      expect(await count("jobs", "search_id = ?", p.searchId)).toBe(1);
      expect(await orphans()).toBe(0);
    });
  });

  it("ingest: an unknown snapshot or a snapshot of another search writes nothing", async () => {
    await withFk(on, async (inForce) => {
      expect(inForce).toBe(mode);
      const s = await seedIngest();
      const other = await seedIngest();
      const records = [rec({ ordinal: 0, price: 100, single: true })];
      await expect(ingestPart(db, { searchId: s.searchId, snapshotId: uid("snap-none") as never, startOffset: 0, entryCount: 1, records })).rejects.toBeInstanceOf(DbError);
      await expect(ingestPart(db, { searchId: s.searchId, snapshotId: other.snapshotId, startOffset: 0, entryCount: 1, records })).rejects.toMatchObject({ code: "corrupt_state" });
      expect(await count("search_products", "search_id IN (?, ?)", s.searchId, other.searchId)).toBe(0);
      expect(await orphans()).toBe(0);
    });
  });

  it("jobs: claiming an unknown job changes nothing", async () => {
    await withFk(on, async (inForce) => {
      expect(inForce).toBe(mode);
      expect(await claimJob(db, clock, uid("job-none"))).toBeNull();
      expect(await orphans()).toBe(0);
    });
  });

  it("ledger: L3 against a period that does not exist inserts nothing (guard is INSERT .. SELECT .. WHERE EXISTS)", async () => {
    await withFk(on, async (inForce) => {
      expect(inForce).toBe(mode);
      const ok = await l3CheckAndReserve(db, { provider: "fake", periodKey: "2030-01", entryId: uid("snap"), searchId: uid("s"), units: 10, now: NOW, classLimit: 100 });
      expect(ok).toBe(false);
      expect(await count("budget_ledger", "period_key = ?", "2030-01")).toBe(0);
    });
  });
}

describe("repository guards with foreign-key enforcement ON (the default and the only mode this engine runs)", () => {
  it("foreign_keys is 1 by default", async () => {
    expect(await fkValue()).toBe(1);
  });
  guardTests(true);
});

describe("ENGINE LIMIT: PRAGMA foreign_keys = OFF", () => {
  it("is ignored by local D1 (value stays 1); FK-off behaviour is NOT covered by this suite", () => {
    // If this ever fails the engine honours OFF: the skipIf block below then runs and the limit note must be removed.
    expect(FK_OFF_EFFECTIVE).toBe(false);
  });
});

describe.skipIf(!FK_OFF_EFFECTIVE)("repository guards with foreign-key enforcement truly OFF (runs only if the engine honours the pragma)", () => {
  it("an orphan row is accepted by the engine in this mode (so the guards below are what prevents orphans)", async () => {
    const c = await parents();
    const orphanChild = { ...builders["search_products"]!(c), search_id: uid("no-such-search"), position: 7 };
    await withFk(false, async () => {
      await insert("search_products", orphanChild);
      expect(await orphans()).toBeGreaterThan(0);
      await db.prepare("DELETE FROM search_products WHERE search_id = ?").bind(orphanChild.search_id as string).run();
    });
  });
  guardTests(false);
});

// ------------------------------------------------------------------------------------------------------------------
// (3) CHECK / UNIQUE tables

// [table, label, single-violation overrides on the minimal valid row, text that must appear in SQLite's message].
// SQLite reports "CHECK constraint failed: <expression text>", so the fragment pins WHICH rule fired.
type Case = [table: string, label: string, over: Row, fragment: string | RegExp];

const REJECTED: Case[] = [
  // enums and ranges
  ["searches", "status enum", { status: "zombie" }, "status IN ('queued'"],
  ["searches", "marketplace enum", { marketplace: "CA" }, "marketplace IN ('US')"],
  ["searches", "listing_stage enum", { listing_stage: "halfway" }, "listing_stage IN ("],
  ["searches", "pages_requested above range", { pages_requested: 6 }, "pages_requested BETWEEN 1 AND 5"],
  ["searches", "pages_requested below range", { pages_requested: 0 }, "pages_requested BETWEEN 1 AND 5"],
  ["searches", "query_normalized too short", { query_normalized: "x" }, "length(query_normalized)"],
  ["searches", "page_coverage enum", { page_coverage: "most" }, "page_coverage IN ("],
  ["searches", "failed requires failure_code", { status: "failed" }, "(status = 'failed') = (failure_code IS NOT NULL)"],
  ["searches", "failure_code requires failed", { failure_code: "internal_error" }, "(status = 'failed') = (failure_code IS NOT NULL)"],
  ["searches", "complete requires as_of", { status: "complete", listing_stage: "done", nutrition_stage: "done" }, "as_of IS NOT NULL"],
  ["fetch_snapshots", "provider enum", { provider: "serpapi" }, "provider IN ('brightdata'"],
  ["fetch_snapshots", "status enum", { status: "lost" }, "status IN ('requested'"],
  ["fetch_snapshots", "ready snapshot needs provider_ref", { status: "ready", provider: "brightdata" }, "provider_ref IS NOT NULL OR provider = 'fake'"],
  ["products", "marketplace enum", { marketplace: "DE" }, "marketplace IN ('US')"],
  ["products", "identity_confidence enum", { identity_confidence: "sure" }, "identity_confidence IN ("],
  ["rate_limit_counters", "count >= 0", { count: -1 }, "count >= 0"],
  ["runtime_flags", "flag enum", { flag: "mystery" }, "flag IN ('scraping_enabled'"],
  ["runtime_flags", "value range", { value: 2 }, "value IN (0,1)"],
  ["provider_state", "provider enum", { provider: "serpapi" }, "provider IN ('usda_fdc'"],
  ["recent_queries", "marketplace enum", { marketplace: "CA" }, "marketplace IN ('US')"],
  // budget_periods
  ["budget_periods", "unit enum", { unit: "dollar" }, "unit IN ('delivered_record'"],
  ["budget_periods", "period_kind enum", { period_kind: "week" }, "period_kind IN ('month'"],
  ["budget_periods", "ceiling above allowance", { ceiling: 5001 }, "ceiling <= allowance"],
  ["budget_periods", "margin above 100", { safety_margin_pct: 101 }, "safety_margin_pct BETWEEN 0 AND 100"],
  // budget_ledger: each override breaks exactly one rule (states that would trip a second rule are avoided)
  ["budget_ledger", "kind enum", { kind: "gift" }, "kind IN ('reservation'"],
  ["budget_ledger", "state enum", { state: "lost" }, "state IN ('reserved'"],
  ["budget_ledger", "negative units_consumed (state reconciled, so no state rule fires)", { state: "reconciled", units_reserved: 0, units_consumed: -1 }, "units_consumed >= 0"],
  ["budget_ledger", "negative units_estimated", { units_estimated: -1 }, "units_estimated >= 0"],
  ["budget_ledger", "reserved needs units_reserved > 0", { units_reserved: 0 }, "state <> 'reserved'"],
  ["budget_ledger", "reserved must not hold consumed", { units_consumed: 1 }, "state <> 'reserved'"],
  ["budget_ledger", "reserved must not hold uncertain", { units_uncertain: 1 }, "state <> 'reserved'"],
  ["budget_ledger", "released must not hold reserved", { state: "released", units_reserved: 5 }, "state <> 'released'"],
  ["budget_ledger", "released must not hold consumed", { state: "released", units_reserved: 0, units_consumed: 5 }, "state <> 'released'"],
  ["budget_ledger", "reconciled must not hold reserved", { state: "reconciled", units_reserved: 5 }, "state <> 'reconciled'"],
  ["budget_ledger", "reconciled must not hold uncertain", { state: "reconciled", units_reserved: 0, units_uncertain: 2 }, "state <> 'reconciled'"],
  ["budget_ledger", "expired_unresolved must not hold uncertain", { state: "expired_unresolved", units_reserved: 0, units_uncertain: 3 }, "state <> 'expired_unresolved'"],
  ["budget_ledger", "units_adjust only for manual_adjustment", { units_adjust: 3 }, "units_adjust = 0 OR kind = 'manual_adjustment'"],
  ["budget_ledger", "reservation requires snapshot_id", { snapshot_id: null }, "kind <> 'reservation' OR snapshot_id IS NOT NULL"],
  // jobs
  ["jobs", "type enum", { type: "other" }, "type IN ('search_fetch')"],
  ["jobs", "status enum", { status: "paused" }, "status IN ('queued'"],
  ["jobs", "stage enum", { stage: "begin" }, "stage IN ('trigger'"],
  ["jobs", "terminal status requires finished_at", { status: "succeeded", wake_at: null }, "finished_at IS NOT NULL"],
  ["jobs", "non-terminal status forbids finished_at", { finished_at: NOW }, "finished_at IS NOT NULL"],
  ["jobs", "non-terminal needs wake_at", { wake_at: null }, "wake_at IS NOT NULL"],
  ["jobs", "last_error_code enum", { last_error_code: "oops" }, "last_error_code IN ("],
  // page_fetch_state evidence rules
  ["page_fetch_state", "state enum", { state: "maybe" }, "state IN ('never_fetched'"],
  ["page_fetch_state", "page range", { page: 6 }, "page BETWEEN 1 AND 5"],
  ["page_fetch_state", "fetched_with_results needs evidence", { state: "fetched_with_results", evidence_kind: "none", fetched_at: NOW, expires_at: NOW + 1 }, "state <> 'fetched_with_results'"],
  ["page_fetch_state", "fetched_empty needs evidence", { state: "fetched_empty", evidence_kind: "none", fetched_at: NOW, expires_at: NOW + 1 }, "state <> 'fetched_empty'"],
  ["page_fetch_state", "fetched_* needs fetched_at/expires_at", { state: "fetched_empty", evidence_kind: "single_page_request" }, "state NOT IN ('fetched_with_results','fetched_empty')"],
  ["page_fetch_state", "fetched_at only for fetched_* states", { fetched_at: NOW }, "state IN ('fetched_with_results','fetched_empty') OR fetched_at IS NULL"],
  // nutrition_matches verified rules
  ["nutrition_matches", "verified flag needs verified confidence", { confidence: "high", verified: 1, method: "barcode_exact", score: 100 }, "verified = (confidence = 'verified')"],
  ["nutrition_matches", "verified confidence needs verified flag", { confidence: "verified", verified: 0 }, "verified = (confidence = 'verified')"],
  ["nutrition_matches", "verified only via barcode_exact", { confidence: "verified", verified: 1, method: "fuzzy_title_brand" }, "verified = 0 OR method = 'barcode_exact'"],
  ["nutrition_matches", "barcode_exact needs score 100", { method: "barcode_exact", score: 80 }, "method <> 'barcode_exact' OR score = 100"],
  // listing_embedded may be high/medium only; 'low' is a valid enum value that is not verified, so this isolates that rule
  ["nutrition_matches", "listing_embedded is high/medium only", { source: "listing_embedded", method: "listing_embedded", confidence: "low", verified: 0 }, "method <> 'listing_embedded' OR confidence IN ('high','medium')"],
  // 'verified' is the only confidence outside label_extraction's allowed set, and it also violates the generic verified rule:
  // the two rules are redundant by design (defence in depth), so either message is accepted and this is stated here.
  ["nutrition_matches", "label_extraction is never verified (overlaps the generic verified rules by design)", { source: "label_extraction", method: "label_extraction", confidence: "verified", verified: 1 }, /verified = 0 OR method = 'barcode_exact'|method <> 'label_extraction' OR confidence IN/],
  ["nutrition_matches", "score above 100", { score: 101 }, "score >= 0 AND score <= 100"],
  ["nutrition_matches", "source enum", { source: "guess" }, "source IN ('listing_embedded'"],
  ["nutrition_lookups", "status enum", { status: "thinking" }, "status IN ('in_progress'"],
  ["nutrition_lookups", "round >= 1", { round: 0 }, "round >= 1"],
];

describe("CHECK constraints reject invalid rows (the specific rule fires)", () => {
  it.each(REJECTED)("%s: %s", async (table, _label, over, fragment) => {
    const c = await parents();
    const row = { ...builders[table]!(c), ...over };
    const err = await insert(table, row).then(() => null, (e: unknown) => e as Error);
    expect(err, "insert was accepted").not.toBeNull();
    const msg = String(err!.message);
    expect(msg).toMatch(/CHECK constraint failed/i);
    if (typeof fragment === "string") expect(msg).toContain(fragment);
    else expect(msg).toMatch(fragment);
  });
});

describe("UNIQUE and primary-key constraints reject duplicates (the specific key fires)", () => {
  type C = Awaited<ReturnType<typeof parents>>;
  // [name, message fragment, prepare (accepted first row), duplicate row]
  const cases: [string, string, (c: C) => Promise<void>, (c: C) => { table: string; row: Row }][] = [
    ["jobs.idempotency_key", "jobs.idempotency_key",
      async (c) => { await insert("jobs", { ...builders["jobs"]!(c), idempotency_key: "dup-idem" }); },
      (c) => ({ table: "jobs", row: { ...builders["jobs"]!(c), idempotency_key: "dup-idem" } })],
    ["search_products UNIQUE (search_id, product_id): same product at another position", "search_products.search_id, search_products.product_id",
      async (c) => { await insert("search_products", { ...builders["search_products"]!(c), position: 1 }); },
      (c) => ({ table: "search_products", row: { ...builders["search_products"]!(c), position: 2 } })],
    ["search_products PK (search_id, position): same position, a DIFFERENT product", "search_products.search_id, search_products.position",
      async (c) => { await insert("search_products", { ...builders["search_products"]!(c), position: 1 }); },
      (c) => ({ table: "search_products", row: { ...builders["search_products"]!(c), position: 1, product_id: uid("asin:US:OTHER") } })],
    ["uq_searches_active", "searches.search_key",
      async () => undefined,
      (c) => ({ table: "searches", row: { ...builders["searches"]!(c), search_id: uid("other"), search_key: "@@" } })],
    ["uq_fetch_snapshots_provider_ref", "fetch_snapshots.provider, fetch_snapshots.provider_ref",
      async (c) => { await insert("fetch_snapshots", { ...builders["fetch_snapshots"]!(c), provider: "brightdata", provider_ref: "ref-1", status: "triggered" }); },
      (c) => ({ table: "fetch_snapshots", row: { ...builders["fetch_snapshots"]!(c), provider: "brightdata", provider_ref: "ref-1", status: "triggered" } })],
    ["products PK", "products.product_id",
      async () => undefined,
      (c) => ({ table: "products", row: productRow(c) })],
    ["rate_limit_counters PK", "rate_limit_counters.counter_key",
      async () => { await insert("rate_limit_counters", { counter_key: "dup-key", count: 1, window_end: NOW }); },
      () => ({ table: "rate_limit_counters", row: { counter_key: "dup-key", count: 1, window_end: NOW } })],
    ["budget_ledger PK", "budget_ledger.provider, budget_ledger.period_key, budget_ledger.entry_id",
      async (c) => { await insert("budget_ledger", { ...builders["budget_ledger"]!(c), entry_id: "dup-entry" }); },
      (c) => ({ table: "budget_ledger", row: { ...builders["budget_ledger"]!(c), entry_id: "dup-entry" } })],
    ["page_fetch_state PK", "page_fetch_state.search_id, page_fetch_state.page",
      async (c) => { await insert("page_fetch_state", builders["page_fetch_state"]!(c)); },
      (c) => ({ table: "page_fetch_state", row: builders["page_fetch_state"]!(c) })],
  ];
  it.each(cases)("%s", async (_name, fragment, prepare, dup) => {
    const c = await parents();
    await prepare(c);
    let { table, row } = dup(c);
    if (row["search_key"] === "@@") {
      const s = await db.prepare("SELECT search_key FROM searches WHERE search_id = ?").bind(c.sid).first<{ search_key: string }>();
      row = { ...row, search_key: s!.search_key };
    }
    const err = await insert(table, row).then(() => null, (e: unknown) => e as Error);
    expect(err, "duplicate was accepted").not.toBeNull();
    expect(String(err!.message)).toMatch(/UNIQUE constraint failed|PRIMARY KEY/i);
    expect(String(err!.message)).toContain(fragment);
  });
});

// ------------------------------------------------------------------------------------------------------------------
// (4) hot-path EXPLAIN QUERY PLAN for the queries not asserted elsewhere (search H2/H5 are in search.test.ts)

describe("EXPLAIN QUERY PLAN: no full scans on the hot paths", () => {
  it("H6 claim (jobs): primary-key lookup", async () => {
    const rec1 = new RecordingDb(db);
    await claimJob(rec1.as(), clock, "job-x");
    const c = rec1.find(/UPDATE jobs/)[0]!;
    expect(c.sql).toBe(H6_SQL);
    expectIndexed("H6", await plan(c.sql, c.args), { mustUse: /PRIMARY KEY/ });
  });

  it("H7 ledger entry read and L2 summary are served by the budget_ledger primary key", async () => {
    const ctx = makeCtx("fake", new SimClock(at("2026-10-10T12:00:00Z")));
    await cleanup("fake");
    await openReady(ctx, "fake");
    const r = new RecordingDb(db);
    const rctx = { db: r.as(), clock: ctx.clock };
    await reserve(rctx, { provider: "fake", snapshotId: uid("snap"), searchId: uid("s"), units: 5, queryClass: "public_new", configEnabled: true });
    const entry = r.find(/SELECT state FROM budget_ledger/)[0]!;
    expectIndexed("H7 entry read", await plan(entry.sql, entry.args), { mustUse: /PRIMARY KEY/ });
    const l3 = r.find(/INSERT INTO budget_ledger/)[0]!;
    // L3 is an INSERT .. SELECT with a correlated SUM over the period prefix and a PK probe of budget_periods.
    expectIndexed("L3 reserve", await plan(l3.sql, l3.args), { mustUse: /PRIMARY KEY/ });
    const l2 = r.find(/FROM budget_periods bp/)[0]!;
    expectIndexed("L2 summary", await plan(l2.sql, l2.args), { mustUse: /PRIMARY KEY/ });
    await cleanup("fake");
  });

  it("H10 fan-out by search and by ids use search_products/products primary keys", async () => {
    const r = new RecordingDb(db);
    const pid = uid("asin:US:P") as ProductId;
    await selectNutritionFanOut(r.as(), clock, "srch-x");
    await selectNutritionFanOutByIds(r.as(), clock, [pid, `${pid}b` as ProductId]);
    const bySearch = r.find(/FROM search_products sp/)[0]!;
    expect(bySearch.sql).toBe(FANOUT_BY_SEARCH_SQL);
    expectIndexed("H10 by search", await plan(bySearch.sql, bySearch.args), { mustUse: /SEARCH sp USING PRIMARY KEY \(search_id=\?\)/ });
    const byIds = r.find(/WHERE p\.product_id IN/)[0]!;
    expectIndexed("H10 by ids", await plan(byIds.sql, byIds.args), { mustUse: /SEARCH p USING PRIMARY KEY \(product_id=\?\)/ });
  });

  it("H14 materialise input and pending count: PK range of search_products, PK probes of the joined tables", async () => {
    expectIndexed("H14 input", await plan(MATERIALISE_INPUT_SQL, ["srch-x"]));
    expectIndexed("H14/H13 pending count", await plan(PENDING_COUNT_SQL, ["srch-x"]));
    const joined = (await plan(MATERIALISE_INPUT_SQL, ["srch-x"])).join(" | ");
    expect(joined).toMatch(/SEARCH sp USING PRIMARY KEY \(search_id=\?\)/);
  });

  it("H15 sweeper selects use idx_jobs_wake (partial index predicate repeated)", async () => {
    for (const [name, sql] of [["due", H15_DUE_SQL], ["expired", H15_EXPIRED_LEASE_SQL], ["deadline", H15_PAST_DEADLINE_SQL]] as const) {
      expectIndexed(`H15 ${name}`, await plan(sql, [NOW, 20]), { mustUse: /idx_jobs_wake/ });
    }
  });

  it("H16 product detail and history: PK lookups, history ordered by the PK without a temp b-tree", async () => {
    expectIndexed("H16 detail", await plan(H16_SQL.detail, ["asin:US:X"]), { mustUse: /PRIMARY KEY|AUTOINDEX/ });
    expectIndexed("H16 history", await plan(H16_SQL.history, ["asin:US:X"]), { mustUse: /PRIMARY KEY|AUTOINDEX/ });
    // And through the repository entry point (unknown product => null, not a guessed default).
    expect(await getProductDetail(db, "asin:US:NOPE")).toBeNull();
  });

  it("ledger: recent reconciled (global and in-period), L9a shadow select, L11 orphan candidates", async () => {
    const r = new RecordingDb(db);
    await readRecentReconciled(r.as(), "fake", 20);
    await readRecentReconciledInPeriod(r.as(), "fake", "2026-10", 20);
    await l9aShadow(r.as(), { provider: "fake", newPeriodKey: "2026-11", endedPeriodKey: "2026-10", now: NOW, windowStart: 0 });
    await l11OrphanCandidates(r.as(), "fake", "2026-10", NOW);

    // Period variant: PK prefix (provider, period_key); the doc (section 6) lists the ledger PK as serving L1-L11.
    const inPeriod = r.find(/period_key = \?2 AND kind = 'reservation' AND state = 'reconciled'/)[0]!;
    expectIndexed("recent reconciled in period", await plan(inPeriod.sql, inPeriod.args), { mustUse: /PRIMARY KEY \(provider=\? AND period_key=\?\)/, allowTemp: true });

    // Global variant: PK prefix (provider) only, ORDER BY updated_at needs a temp b-tree over <= 1 provider's rows.
    // The doc allows this (bounded by 24 months of ledger rows, a few hundred rows per month); asserted and bounded here.
    const global = r.find(/provider = \?1 AND kind = 'reservation' AND state = 'reconciled'\s+ORDER BY/)[0]!;
    expectIndexed("recent reconciled (provider)", await plan(global.sql, global.args), { mustUse: /PRIMARY KEY \(provider=\?\)/, allowTemp: true });

    const l9a = r.find(/INSERT OR IGNORE INTO budget_ledger/)[0]!;
    const l9aPlan = await plan(l9a.sql, l9a.args);
    expectIndexed("L9a", l9aPlan, { mustUse: /SEARCH l USING PRIMARY KEY \(provider=\? AND period_key=\?\)/, allowTemp: true });

    const l11 = r.find(/s\.snapshot_id IS NULL/)[0]!;
    expectIndexed("L11", await plan(l11.sql, l11.args), { mustUse: /PRIMARY KEY \(provider=\? AND period_key=\?\)/, allowTemp: true });
  });

  it("the plan helper itself rejects a full scan (guards against a vacuous assertion)", async () => {
    const lines = await plan("SELECT search_id FROM searches WHERE query_display = ?1", ["x"]);
    expect(lines.some((l) => /^SCAN /.test(l))).toBe(true);
    expect(() => expectIndexed("scan", lines)).toThrow();
  });

  it("L3 refuses over-large first parameters before D1 (no variable-limit exposure in the ledger)", async () => {
    await expect(l3CheckAndReserve(db, { provider: "fake", periodKey: "2026-10", entryId: "", searchId: "s", units: 1, now: NOW, classLimit: 1 })).rejects.toBeInstanceOf(DbError);
  });
});

