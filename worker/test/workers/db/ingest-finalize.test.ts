// H9 finalize / failure, delivery evidence read and H16 product detail against real local D1.
import { describe, expect, it } from "vitest";
import {
  enforcePageProof, failListing, finalizeListing, getProductDetail, recordPartsTotal, H16_SQL, H9_COUNTS_SQL, ingestPart, readDeliveryEvidence,
} from "../../../src/db/ingest";
import type { PageFetchState, PaginationEvidence } from "../../../src/internal/pages";
import type { EpochMs, SearchId, SnapshotId } from "@valuescope/contracts";
import { classifyDelivery, type DeliveryEvidence } from "../../../src/domain/drift";
import { builders, count, db, insert, uid } from "./schema-helpers";
import { fixedClock, freshAsin, rec, row, rows, seed, snapshotRow, T0, type Seed } from "./ingest-fixtures";

const NOW = T0 + 60_000;
const FRESH = { searchListFreshMs: 7 * 86_400_000, emptyPageFreshMs: 86_400_000 };
const offsetOf = async (s: Seed): Promise<number> => Number((await snapshotRow(s.snapshotId))["records_ingested"]);
const fin = async (s: Seed, expected?: number) =>
  finalizeListing(db, fixedClock(NOW), {
    searchId: s.searchId, snapshotId: s.snapshotId, jobId: s.jobId, expectedRecordsIngested: expected ?? (await offsetOf(s)), ...FRESH,
  });
const put = (s: Seed, records: ReturnType<typeof rec>[], entryCount = records.length, extra: { provenEmptyPages?: number[] } = {}, startOffset = 0) =>
  ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset, entryCount, records, ...extra, isFinalPart: extra.provenEmptyPages !== undefined });
const pageRows = (s: Seed) =>
  rows<Record<string, unknown>>("SELECT page, state, record_count, evidence_kind, fetched_at, expires_at, snapshot_id FROM page_fetch_state WHERE search_id = ? ORDER BY page", s.searchId);
const searchRow = (s: Seed) => row<Record<string, unknown>>("SELECT * FROM searches WHERE search_id = ?", s.searchId);

describe("H9 finalizeListing", () => {
  it("R1: single page with results (and idempotent re-finalize)", async () => {
    const s = await seed();
    await put(s, [rec({ ordinal: 0, price: 100, single: true }), rec({ ordinal: 1, price: 100, single: true }), rec({ ordinal: 2, price: 100, single: true })]);
    const r = await fin(s);
    expect(r).toMatchObject({ outcome: "finalized", productsTotal: 3, unattributedCount: 0, coverage: "full", downgraded: false });
    expect(await pageRows(s)).toEqual([{
      page: 1, state: "fetched_with_results", record_count: 3, evidence_kind: "single_page_request", fetched_at: T0,
      expires_at: T0 + FRESH.searchListFreshMs, snapshot_id: s.snapshotId,
    }]);
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ status: "ingested", record_count: 3, unattributed_count: 0, evidence_kind: "single_page_request" });
    expect(await searchRow(s)).toMatchObject({
      status: "enriching", listing_stage: "done", nutrition_stage: "running", products_total: 3, page_coverage: "full", as_of: T0,
      listing_done_at: NOW, nutrition_deadline_at: NOW + 1_800_000, completed_at: null, version: 2,
    });
    expect(await row("SELECT status, stage, finished_at FROM jobs WHERE job_id = ?", s.jobId)).toEqual({ status: "succeeded", stage: "finalize", finished_at: NOW });
    // Idempotent: a later replay changes no row and does not bump the version or timestamps.
    const before = [await pageRows(s), await snapshotRow(s.snapshotId), await searchRow(s)];
    const again = await finalizeListing(db, fixedClock(NOW + 999), { searchId: s.searchId, snapshotId: s.snapshotId, jobId: s.jobId, expectedRecordsIngested: 3, ...FRESH });
    expect(again).toMatchObject({ outcome: "finalized", productsTotal: 3 });
    expect([await pageRows(s), await snapshotRow(s.snapshotId), await searchRow(s)]).toEqual(before);
    expect(await count("page_fetch_state", "search_id = ?", s.searchId)).toBe(1);
  });

  it("R2: single page, zero records is fetched_empty with the short TTL; search complete; recent query marked", async () => {
    const s = await seed();
    await insert("recent_queries", { ...builders["recent_queries"]!({ pid: "", sid: "", nid: "", period: "" }), query_key: s.queryKey, query_display: "q" });
    await fin(s);
    expect(await pageRows(s)).toEqual([{
      page: 1, state: "fetched_empty", record_count: 0, evidence_kind: "single_page_request", fetched_at: T0,
      expires_at: T0 + FRESH.emptyPageFreshMs, snapshot_id: s.snapshotId,
    }]);
    expect(await searchRow(s)).toMatchObject({
      status: "complete", nutrition_stage: "skipped", products_total: 0, page_coverage: "full", completed_at: NOW,
    });
    expect(await row("SELECT last_completed_at FROM recent_queries WHERE query_key = ?", s.queryKey)).toEqual({ last_completed_at: NOW });
    // Replays do not move the completion mark.
    await finalizeListing(db, fixedClock(NOW + 5), { searchId: s.searchId, snapshotId: s.snapshotId, jobId: s.jobId, expectedRecordsIngested: 0, ...FRESH });
    expect(await row("SELECT last_completed_at FROM recent_queries WHERE query_key = ?", s.queryKey)).toEqual({ last_completed_at: NOW });
  });

  it("R3: attributed rows only; pages without rows are incomplete, never fresh or empty", async () => {
    const s = await seed({ pages: 3 });
    await put(s, [rec({ ordinal: 0, page: 1, price: 100 }), rec({ ordinal: 1, page: 2, price: 100 }), rec({ ordinal: 2, page: 2, price: 100 })]);
    const r = await fin(s);
    expect(r.coverage).toBe("partial");
    expect(await pageRows(s)).toEqual([
      { page: 1, state: "fetched_with_results", record_count: 1, evidence_kind: "provider_page_field", fetched_at: T0, expires_at: T0 + FRESH.searchListFreshMs, snapshot_id: s.snapshotId },
      { page: 2, state: "fetched_with_results", record_count: 2, evidence_kind: "provider_page_field", fetched_at: T0, expires_at: T0 + FRESH.searchListFreshMs, snapshot_id: s.snapshotId },
      { page: 3, state: "incomplete", record_count: 0, evidence_kind: "none", fetched_at: null, expires_at: null, snapshot_id: s.snapshotId },
    ]);
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ evidence_kind: "provider_page_field", unattributed_count: 0, record_count: 3 });
    expect(await searchRow(s)).toMatchObject({ status: "enriching", page_coverage: "partial" });
  });

  it("R4: some rows unattributed; pages with no attributed rows are attribution_unknown", async () => {
    const s = await seed({ pages: 3 });
    await put(s, [rec({ ordinal: 0, page: 1, price: 100 }), rec({ ordinal: 1, page: null, price: 100 }), rec({ ordinal: 2, page: null, price: 100 })]);
    await fin(s);
    const p = await pageRows(s);
    expect(p.map((x) => x["state"])).toEqual(["fetched_with_results", "attribution_unknown", "attribution_unknown"]);
    expect(p[1]).toMatchObject({ record_count: 0, evidence_kind: "none", fetched_at: null, expires_at: null });
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ unattributed_count: 2, record_count: 3 });
    expect(await searchRow(s)).toMatchObject({ page_coverage: "partial" });
  });

  it("R5: nothing attributable -> every page attribution_unknown, coverage unattributed", async () => {
    const s = await seed({ pages: 2 });
    await put(s, [rec({ ordinal: 0, page: null, price: 100 }), rec({ ordinal: 1, page: null, price: 100 })]);
    const r = await fin(s);
    expect(r.coverage).toBe("unattributed");
    expect((await pageRows(s)).map((x) => x["state"])).toEqual(["attribution_unknown", "attribution_unknown"]);
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ evidence_kind: "none", unattributed_count: 2 });
    expect(await searchRow(s)).toMatchObject({ status: "enriching", page_coverage: "unattributed" });
  });

  it("multi-page with zero records and no proof stays incomplete/partial, never fetched_empty (negative cache only)", async () => {
    const s = await seed({ pages: 3 });
    const r = await fin(s);
    expect(r).toMatchObject({ coverage: "partial", productsTotal: 0 });
    expect((await pageRows(s)).map((x) => [x["state"], x["fetched_at"]])).toEqual([["incomplete", null], ["incomplete", null], ["incomplete", null]]);
    expect(await searchRow(s)).toMatchObject({ status: "partial", products_total: 0, page_coverage: "partial" });
  });

  it("R6: a persisted provider proof makes that page fetched_empty (short TTL); rows beat the proof", async () => {
    const s = await seed({ pages: 3 });
    await put(s, [rec({ ordinal: 0, page: 1, price: 100 }), rec({ ordinal: 1, page: 2, price: 100 })], 2, { provenEmptyPages: [3, 2] });
    const r = await fin(s);
    expect(r).toMatchObject({ coverage: "full", downgraded: false });
    expect(await pageRows(s)).toEqual([
      { page: 1, state: "fetched_with_results", record_count: 1, evidence_kind: "provider_page_field", fetched_at: T0, expires_at: T0 + FRESH.searchListFreshMs, snapshot_id: s.snapshotId },
      { page: 2, state: "fetched_with_results", record_count: 1, evidence_kind: "provider_page_field", fetched_at: T0, expires_at: T0 + FRESH.searchListFreshMs, snapshot_id: s.snapshotId },
      { page: 3, state: "fetched_empty", record_count: 0, evidence_kind: "provider_page_field", fetched_at: T0, expires_at: T0 + FRESH.emptyPageFreshMs, snapshot_id: s.snapshotId },
    ]);
    expect(await searchRow(s)).toMatchObject({ page_coverage: "full" });
  });

  it("forged R6: the proof comes only from the persisted column; without it multi-page emptiness is never stored fresh", async () => {
    const s = await seed({ pages: 2 });
    await put(s, [rec({ ordinal: 0, page: 1, price: 100 })]);
    // The finalize input has no way to supply a proof; only fetch_snapshots.proven_empty_pages counts.
    await fin(s);
    const p = await pageRows(s);
    expect(p[1]).toMatchObject({ state: "incomplete", evidence_kind: "none", fetched_at: null, expires_at: null });
    expect(await row("SELECT COUNT(*) AS n FROM page_fetch_state WHERE search_id = ? AND state = 'fetched_empty'", s.searchId)).toEqual({ n: 0 });
  });

  it("enforcePageProof downgrades an unproven multi-page fetched_empty and recomputes evidence and coverage", () => {
    const sid = "srch_x" as SearchId;
    const snap = "snap_x" as SnapshotId;
    const fetchedAt = T0 as EpochMs;
    const mk = (page: number, state: PageFetchState["state"], n: number): PageFetchState => ({
      searchId: sid, page, state, recordCount: n, evidenceKind: state === "fetched_empty" || state === "fetched_with_results" ? "provider_page_field" : "none",
      fetchedAt: state === "fetched_empty" || state === "fetched_with_results" ? fetchedAt : null,
      expiresAt: state === "fetched_empty" || state === "fetched_with_results" ? ((T0 + 1000) as EpochMs) : null, snapshotRef: snap,
    });
    const pages = [mk(1, "fetched_with_results", 2), mk(2, "fetched_empty", 0), mk(3, "fetched_empty", 0)];
    const evidence: PaginationEvidence = {
      pagesRequested: 3, pagesAttributable: 3, evidenceKind: "provider_page_field", unattributedRecordCount: 0,
      perPageRecordCounts: [2, 0, 0], fetchedAt, snapshotRef: snap,
    };
    const out = enforcePageProof(evidence, pages, [3]);
    expect(out.downgraded).toBe(true);
    expect(out.pages.map((p) => p.state)).toEqual(["fetched_with_results", "incomplete", "fetched_empty"]);
    expect(out.pages[1]).toMatchObject({ evidenceKind: "none", fetchedAt: null, expiresAt: null });
    expect(out.evidence.pagesAttributable).toBe(2);
    expect(out.coverage).toBe("partial");
    const unattributed = enforcePageProof({ ...evidence, unattributedRecordCount: 4 }, pages, []);
    expect(unattributed.pages.map((p) => p.state)).toEqual(["fetched_with_results", "attribution_unknown", "attribution_unknown"]);
    const none = enforcePageProof({ ...evidence, perPageRecordCounts: [0, 0, 0] }, [mk(1, "fetched_empty", 0), mk(2, "fetched_empty", 0), mk(3, "fetched_empty", 0)], []);
    expect(none.evidence).toMatchObject({ pagesAttributable: 0, evidenceKind: "none" });
    // Single page requests are never downgraded: R2 is proven by the request itself.
    const single = enforcePageProof({ ...evidence, pagesRequested: 1, pagesAttributable: 1, perPageRecordCounts: [0] }, [{ ...mk(1, "fetched_empty", 0), evidenceKind: "single_page_request" }], []);
    expect(single.downgraded).toBe(false);
  });

  it("refuses to finalize when persisted proof or page evidence is corrupt (fails closed, nothing written)", async () => {
    const s = await seed({ pages: 2 });
    await put(s, [rec({ ordinal: 0, page: 1, price: 100 })]);
    for (const bad of ["not json", "{\"a\":1}", "[9]", "[1.5]", "[\"2\"]"]) {
      await db.prepare("UPDATE fetch_snapshots SET proven_empty_pages = ? WHERE snapshot_id = ?").bind(bad, s.snapshotId).run();
      await expect(fin(s)).rejects.toMatchObject({ code: "corrupt_state" });
      await expect(readDeliveryEvidence(db, s.snapshotId)).rejects.toMatchObject({ code: "corrupt_state" });
    }
    await db.prepare("UPDATE fetch_snapshots SET proven_empty_pages = NULL WHERE snapshot_id = ?").bind(s.snapshotId).run();
    expect(await count("page_fetch_state", "search_id = ?", s.searchId)).toBe(0);
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ status: "ready" });
    // pages_requested drift between the search and the snapshot.
    await db.prepare("UPDATE fetch_snapshots SET pages_requested = 3 WHERE snapshot_id = ?").bind(s.snapshotId).run();
    await expect(fin(s)).rejects.toMatchObject({ code: "corrupt_state" });
    // Unknown snapshot.
    await expect(finalizeListing(db, fixedClock(NOW), { searchId: s.searchId, snapshotId: "snap-none" as SnapshotId, jobId: s.jobId, expectedRecordsIngested: 0, ...FRESH }))
      .rejects.toMatchObject({ code: "corrupt_state" });
  });

  it("does not finalize a snapshot that is not ready", async () => {
    const s = await seed({ status: "triggered", extra: { provider_ref: uid("ref") } });
    const r = await fin(s);
    expect(r.outcome).toBe("snapshot_not_ready");
    expect(await count("page_fetch_state", "search_id = ?", s.searchId)).toBe(0);
    expect(await searchRow(s)).toMatchObject({ status: "fetching", version: 1 });
  });

  it("a finalized job is not flipped by a replay and a canceled job stays canceled", async () => {
    const s = await seed();
    await db.prepare("UPDATE jobs SET status = 'canceled', wake_at = NULL, finished_at = ? WHERE job_id = ?").bind(T0 + 5, s.jobId).run();
    await fin(s);
    expect(await row("SELECT status, finished_at FROM jobs WHERE job_id = ?", s.jobId)).toEqual({ status: "canceled", finished_at: T0 + 5 });
  });
});

describe("H9 failListing (R7/R8)", () => {
  it("R7: nothing persisted -> pages failed, evidence none, search failed", async () => {
    const s = await seed({ pages: 2, status: "failed" });
    const r = await failListing(db, fixedClock(NOW), { searchId: s.searchId, snapshotId: s.snapshotId, failureCode: "upstream_failed" });
    expect(r).toMatchObject({ outcome: "failed", rule: "R7", retainedRecordCount: 0 });
    expect(await pageRows(s)).toEqual([
      { page: 1, state: "failed", record_count: 0, evidence_kind: "none", fetched_at: null, expires_at: null, snapshot_id: s.snapshotId },
      { page: 2, state: "failed", record_count: 0, evidence_kind: "none", fetched_at: null, expires_at: null, snapshot_id: s.snapshotId },
    ]);
    expect(await searchRow(s)).toMatchObject({ status: "failed", failure_code: "upstream_failed", listing_stage: "failed", nutrition_stage: "skipped", completed_at: NOW, version: 2 });
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ evidence_kind: "none", record_count: 0 });
    // Replay: same rows, no second version bump.
    await failListing(db, fixedClock(NOW + 9), { searchId: s.searchId, snapshotId: s.snapshotId, failureCode: "upstream_failed" });
    expect(await searchRow(s)).toMatchObject({ version: 2, completed_at: NOW });
  });

  it("R8: failed after partial ingest -> pages incomplete with retained counts, evidence none, never fresh", async () => {
    const s = await seed({ pages: 3 });
    await put(s, [rec({ ordinal: 0, page: 1, price: 100 }), rec({ ordinal: 1, page: 1, price: 100 }), rec({ ordinal: 2, page: 3, price: 100 })]);
    const r = await failListing(db, fixedClock(NOW), { searchId: s.searchId, snapshotId: s.snapshotId, failureCode: "internal_error" });
    expect(r).toMatchObject({ rule: "R8", retainedRecordCount: 3 });
    expect(await pageRows(s)).toEqual([
      { page: 1, state: "incomplete", record_count: 2, evidence_kind: "none", fetched_at: null, expires_at: null, snapshot_id: s.snapshotId },
      { page: 2, state: "incomplete", record_count: 0, evidence_kind: "none", fetched_at: null, expires_at: null, snapshot_id: s.snapshotId },
      { page: 3, state: "incomplete", record_count: 1, evidence_kind: "none", fetched_at: null, expires_at: null, snapshot_id: s.snapshotId },
    ]);
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ evidence_kind: "none", record_count: 3, status: "failed" });
    expect(await searchRow(s)).toMatchObject({ status: "failed", failure_code: "internal_error" });
    // Rows already persisted are kept.
    expect(await count("search_products", "search_id = ?", s.searchId)).toBe(3);
  });

  it("R8 single page keeps the retained total; an all-non-object partial ingest is still R8", async () => {
    const s = await seed();
    await put(s, [rec({ ordinal: 0, price: 100, single: true })], 1);
    expect(await failListing(db, fixedClock(NOW), { searchId: s.searchId, snapshotId: s.snapshotId, failureCode: "upstream_timeout" }))
      .toMatchObject({ rule: "R8" });
    expect(await pageRows(s)).toEqual([{ page: 1, state: "incomplete", record_count: 1, evidence_kind: "none", fetched_at: null, expires_at: null, snapshot_id: s.snapshotId }]);
    const t = await seed({ pages: 2 });
    await put(t, [], 3);
    expect(await failListing(db, fixedClock(NOW), { searchId: t.searchId, snapshotId: t.snapshotId, failureCode: "canceled" })).toMatchObject({ rule: "R8" });
  });

  it("never downgrades a finalized snapshot and rejects unsupported failure codes", async () => {
    const s = await seed();
    await put(s, [rec({ ordinal: 0, price: 100, single: true })]);
    await fin(s);
    const before = [await pageRows(s), await searchRow(s)];
    const r = await failListing(db, fixedClock(NOW + 1), { searchId: s.searchId, snapshotId: s.snapshotId, failureCode: "upstream_failed" });
    expect(r.outcome).toBe("already_finalized");
    expect([await pageRows(s), await searchRow(s)]).toEqual(before);
    await expect(failListing(db, fixedClock(NOW), { searchId: s.searchId, snapshotId: s.snapshotId, failureCode: "search_capacity_reached" as never }))
      .rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("lifecycle guards", () => {
  it("a late finalize or part after failListing is refused and writes no fresh pages", async () => {
    const s = await seed({ pages: 2 });
    await put(s, [rec({ ordinal: 0, page: 1, price: 100 })]);
    await failListing(db, fixedClock(NOW), { searchId: s.searchId, snapshotId: s.snapshotId, failureCode: "upstream_failed" });
    const pagesBefore = await pageRows(s);
    const late = await fin(s, 1);
    expect(late.outcome).toBe("snapshot_not_ready");
    expect(await pageRows(s)).toEqual(pagesBefore);
    expect(await row("SELECT COUNT(*) AS n FROM page_fetch_state WHERE search_id = ? AND fetched_at IS NOT NULL", s.searchId)).toEqual({ n: 0 });
    const lateOffset = await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 1, entryCount: 1, records: [rec({ ordinal: 1, page: 2, price: 100 })] });
    expect(lateOffset.outcome).toBe("snapshot_not_ready");
    expect(await count("search_products", "search_id = ?", s.searchId)).toBe(1);
  });

  it("refuses finalize and parts when the search is no longer active, even with a ready snapshot", async () => {
    const s = await seed();
    await put(s, [rec({ ordinal: 0, price: 100, single: true })]);
    await db.prepare("UPDATE searches SET status = 'failed', failure_code = 'internal_error' WHERE search_id = ?").bind(s.searchId).run();
    expect((await fin(s)).outcome).toBe("search_not_active");
    const r = await put(s, [rec({ ordinal: 1, price: 100, single: true })], 1, {}, 1);
    expect(r.outcome).toBe("search_not_active");
    expect(await count("page_fetch_state", "search_id = ?", s.searchId)).toBe(0);
    expect(await count("search_products", "search_id = ?", s.searchId)).toBe(1);
  });

  it("refuses to finalize a truncated listing (offset differs from the expected array length)", async () => {
    const s = await seed();
    await put(s, [rec({ ordinal: 0, price: 100, single: true }), rec({ ordinal: 1, price: 100, single: true })]);
    expect((await fin(s, 5)).outcome).toBe("incomplete_ingest");
    expect(await count("page_fetch_state", "search_id = ?", s.searchId)).toBe(0);
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ status: "ready" });
    expect((await fin(s, 2)).outcome).toBe("finalized");
  });

  it("a part in flight cannot add rows after finalize (statement-level snapshot guard)", async () => {
    const s = await seed();
    await put(s, [rec({ ordinal: 0, price: 100, single: true })]);
    // Finalize lands between the part's status read and its data batch.
    const racing = {
      prepare: db.prepare.bind(db),
      batch: async (stmts: D1PreparedStatement[]) => {
        await db.prepare("UPDATE fetch_snapshots SET status = 'ingested' WHERE snapshot_id = ?").bind(s.snapshotId).run();
        return db.batch(stmts);
      },
    } as unknown as D1Database;
    const r = await ingestPart(racing, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 1, entryCount: 1, records: [rec({ ordinal: 1, price: 100, single: true })] });
    expect(r.outcome).toBe("already_ingested");
    expect(r.checkpointAdvanced).toBe(false);
    expect(await count("search_products", "search_id = ?", s.searchId)).toBe(1);
    expect(await count("price_observations", "snapshot_id = ?", s.snapshotId)).toBe(1);
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ records_ingested: 1, delivered_units: 1 });
  });

  it("failListing does not write pages over a snapshot that finalized meanwhile; job update is scoped to its search", async () => {
    const s = await seed();
    await put(s, [rec({ ordinal: 0, price: 100, single: true })]);
    const racing = {
      prepare: db.prepare.bind(db),
      batch: async (stmts: D1PreparedStatement[]) => {
        await fin(s);
        return db.batch(stmts);
      },
    } as unknown as D1Database;
    await failListing(racing, fixedClock(NOW), { searchId: s.searchId, snapshotId: s.snapshotId, failureCode: "upstream_failed" });
    expect((await pageRows(s))[0]).toMatchObject({ state: "fetched_with_results" });
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ status: "ingested" });
    // A job id that belongs to another search is not touched.
    const other = await seed();
    await put(other, [rec({ ordinal: 0, price: 100, single: true })]);
    await finalizeListing(db, fixedClock(NOW), { searchId: other.searchId, snapshotId: other.snapshotId, jobId: s.jobId, expectedRecordsIngested: 1, ...FRESH });
    expect(await row("SELECT status FROM jobs WHERE job_id = ?", other.jobId)).toEqual({ status: "running" });
  });

  it("finalize racing a failListing commit: job not succeeded and outcome is not 'finalized'", async () => {
    const s = await seed();
    await put(s, [rec({ ordinal: 0, price: 100, single: true })]);
    const racing = {
      prepare: db.prepare.bind(db),
      batch: async (stmts: D1PreparedStatement[]) => {
        await failListing(db, fixedClock(NOW), { searchId: s.searchId, snapshotId: s.snapshotId, failureCode: "upstream_failed" });
        return db.batch(stmts);
      },
    } as unknown as D1Database;
    const r = await finalizeListing(racing, fixedClock(NOW), { searchId: s.searchId, snapshotId: s.snapshotId, jobId: s.jobId, expectedRecordsIngested: 1, ...FRESH });
    expect(r.outcome).not.toBe("finalized");
    expect(await row("SELECT status FROM jobs WHERE job_id = ?", s.jobId)).toEqual({ status: "running" });
    expect(await searchRow(s)).toMatchObject({ status: "failed" });
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ status: "failed" });
    expect((await pageRows(s))[0]).toMatchObject({ state: "incomplete", fetched_at: null });
  });

  it("search failed directly (not via failListing) before the batch: no fresh pages, snapshot not ingested, search_not_active", async () => {
    const s = await seed({ pages: 2 });
    await put(s, [rec({ ordinal: 0, page: 1, price: 100 })]);
    const racing = {
      prepare: db.prepare.bind(db),
      batch: async (stmts: D1PreparedStatement[]) => {
        await db.prepare("UPDATE searches SET status = 'failed', failure_code = 'internal_error' WHERE search_id = ?").bind(s.searchId).run();
        return db.batch(stmts);
      },
    } as unknown as D1Database;
    const r = await finalizeListing(racing, fixedClock(NOW), { searchId: s.searchId, snapshotId: s.snapshotId, jobId: s.jobId, expectedRecordsIngested: 1, ...FRESH });
    expect(r.outcome).toBe("search_not_active");
    expect(await count("page_fetch_state", "search_id = ?", s.searchId)).toBe(0);
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ status: "ready" });
    expect(await row("SELECT status FROM jobs WHERE job_id = ?", s.jobId)).toEqual({ status: "running" });
  });

  it("failListing never asserts R6 proof: persisted proof is ignored, evidence is always none", async () => {
    const s = await seed({ pages: 3 });
    await put(s, [rec({ ordinal: 0, page: 1, price: 100 })], 1, { provenEmptyPages: [2, 3] });
    await failListing(db, fixedClock(NOW), { searchId: s.searchId, snapshotId: s.snapshotId, failureCode: "internal_error" });
    const p = await pageRows(s);
    expect(p.map((x) => x["state"])).toEqual(["incomplete", "incomplete", "incomplete"]);
    expect(p.every((x) => x["evidence_kind"] === "none" && x["fetched_at"] === null && x["expires_at"] === null)).toBe(true);
  });

  it("rejects non-integer clocks and a non-integer expected length", async () => {
    const s = await seed();
    for (const bad of [Number.NaN, 1.5, -1, Number.POSITIVE_INFINITY]) {
      await expect(finalizeListing(db, { now: () => bad as EpochMs }, { searchId: s.searchId, snapshotId: s.snapshotId, jobId: s.jobId, expectedRecordsIngested: 0, ...FRESH }))
        .rejects.toMatchObject({ code: "invalid_input" });
      await expect(failListing(db, { now: () => bad as EpochMs }, { searchId: s.searchId, snapshotId: s.snapshotId, failureCode: "internal_error" }))
        .rejects.toMatchObject({ code: "invalid_input" });
    }
    await expect(fin(s, 1.5)).rejects.toMatchObject({ code: "invalid_input" });
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ status: "ready" });
  });
});

describe("end to end delivery classification (no hand-seeded counters)", () => {
  const classify = async (s: Seed): Promise<string> => {
    const e = await readDeliveryEvidence(db, s.snapshotId);
    if (e === null) throw new Error("no evidence");
    const ev: DeliveryEvidence = { ...e, estimatedUnits: 70, payloadInvalid: false, nonObjectEntries: 0 };
    return classifyDelivery(ev);
  };
  const emptyFinal = (s: Seed, proof?: number[]) =>
    ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 0, records: [], isFinalPart: true, ...(proof === undefined ? {} : { provenEmptyPages: proof }) });

  it("(a) single page, zero records: legit_empty; the empty final part is counted exactly once", async () => {
    const s = await seed();
    expect(await recordPartsTotal(db, s.snapshotId, 1)).toBe(true);
    expect((await emptyFinal(s)).outcome).toBe("ingested");
    expect((await emptyFinal(s)).outcome).toBe("replayed");
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ parts_total: 1, parts_done: 1, delivered_units: 0, records_ingested: 0 });
    expect((await fin(s, 0)).outcome).toBe("finalized");
    expect(await classify(s)).toBe("legit_empty");
  });

  it("(b) multi-page zero records with a persisted proof for every page: legit_empty", async () => {
    const s = await seed({ pages: 3 });
    await recordPartsTotal(db, s.snapshotId, 1);
    await emptyFinal(s, [1, 2, 3]);
    expect((await snapshotRow(s.snapshotId))["proven_empty_pages"]).toBe("[1,2,3]");
    expect((await fin(s, 0)).outcome).toBe("finalized");
    expect(await classify(s)).toBe("legit_empty");
  });

  it("N1: a replayed empty final part keeps the first proof; a different proof is a typed conflict", async () => {
    const s = await seed({ pages: 3 });
    await recordPartsTotal(db, s.snapshotId, 1);
    expect((await emptyFinal(s, [1])).outcome).toBe("ingested");
    expect((await emptyFinal(s, [1])).outcome).toBe("replayed");
    const conflict = await emptyFinal(s, [1, 2, 3]);
    expect(conflict.outcome).toBe("proof_conflict");
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ proven_empty_pages: "[1]", parts_done: 1 });
    const none = await emptyFinal(s); // no proof supplied: pure replay
    expect(none.outcome).toBe("replayed");
    expect((await fin(s, 0)).outcome).toBe("finalized");
    expect((await pageRows(s)).map((p) => p["state"])).toEqual(["fetched_empty", "incomplete", "incomplete"]);
  });

  it("(c) multi-page zero records without proof: ambiguous_empty", async () => {
    const s = await seed({ pages: 3 });
    await recordPartsTotal(db, s.snapshotId, 1);
    await emptyFinal(s);
    await fin(s, 0);
    expect(await classify(s)).toBe("ambiguous_empty");
  });

  it("(d) normal ingest is delivered; duplicate ASINs make record_count differ from delivered (incomplete, documented)", async () => {
    const s = await seed();
    await recordPartsTotal(db, s.snapshotId, 1);
    await put(s, [rec({ ordinal: 0, price: 100, single: true }), rec({ ordinal: 1, price: 100, single: true }), rec({ ordinal: 2, price: 100, single: true })]);
    await fin(s, 3);
    expect(await classify(s)).toBe("delivered");
    const d = await seed();
    await recordPartsTotal(db, d.snapshotId, 1);
    const asin = freshAsin();
    await put(d, [rec({ ordinal: 0, asin, price: 100, single: true }), rec({ ordinal: 1, asin, price: 100, single: true })]);
    await fin(d, 2);
    expect(await classify(d)).toBe("incomplete");
  });

  it("(e) a failListing snapshot is provider_failure", async () => {
    const s = await seed();
    await put(s, [rec({ ordinal: 0, price: 100, single: true })]);
    await failListing(db, fixedClock(NOW), { searchId: s.searchId, snapshotId: s.snapshotId, failureCode: "upstream_failed" });
    expect(await classify(s)).toBe("provider_failure");
  });

  it("an empty final part needs parts_total; a non-final empty part is a no-op; finalize waits for every planned part", async () => {
    const s = await seed();
    expect((await emptyFinal(s)).outcome).toBe("parts_total_required");
    const nonFinal = await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 0, entryCount: 0, records: [] });
    expect(nonFinal.outcome).toBe("replayed");
    await recordPartsTotal(db, s.snapshotId, 2);
    await put(s, [rec({ ordinal: 0, price: 100, single: true })]);
    expect((await fin(s, 1)).outcome).toBe("incomplete_ingest"); // parts_done 1 < parts_total 2
    await ingestPart(db, { searchId: s.searchId, snapshotId: s.snapshotId, startOffset: 1, entryCount: 0, records: [], isFinalPart: true });
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ parts_done: 2 });
    expect((await fin(s, 1)).outcome).toBe("finalized");
  });

  it("recordPartsTotal: positive integers only, ready snapshots only, never below parts_done, idempotent, may change", async () => {
    const s = await seed();
    await expect(recordPartsTotal(db, s.snapshotId, 0)).rejects.toMatchObject({ code: "invalid_input" });
    await expect(recordPartsTotal(db, s.snapshotId, 1.5)).rejects.toMatchObject({ code: "invalid_input" });
    expect(await recordPartsTotal(db, s.snapshotId, 3)).toBe(true);
    expect(await recordPartsTotal(db, s.snapshotId, 3)).toBe(true);
    await put(s, [rec({ ordinal: 0, price: 100, single: true })], 1);
    await put(s, [rec({ ordinal: 1, price: 100, single: true })], 1, {}, 1);
    expect(await recordPartsTotal(db, s.snapshotId, 1)).toBe(false); // below parts_done = 2
    expect(await recordPartsTotal(db, s.snapshotId, 2)).toBe(true); // may be lowered to parts_done
    const trig = await seed({ status: "triggered", extra: { provider_ref: uid("ref") } });
    expect(await recordPartsTotal(db, trig.snapshotId, 1)).toBe(false);
    expect((await snapshotRow(trig.snapshotId))["parts_total"]).toBeNull();
  });
});

describe("failListing leaves unknown-outcome snapshots untouched", () => {
  const fail = (s: Seed) => failListing(db, fixedClock(NOW), { searchId: s.searchId, snapshotId: s.snapshotId, failureCode: "upstream_timeout" });

  it("requested (NULL ref) and triggered snapshots keep their status; pages and search failure are still written", async () => {
    const requested = await seed({ status: "requested" });
    const triggered = await seed({ status: "triggered", extra: { provider_ref: uid("ref") } });
    for (const s of [requested, triggered]) {
      const before = await snapshotRow(s.snapshotId);
      expect((await fail(s)).outcome).toBe("failed");
      expect(await snapshotRow(s.snapshotId)).toEqual(before);
      expect((await pageRows(s))[0]).toMatchObject({ state: "failed", evidence_kind: "none" });
      expect(await searchRow(s)).toMatchObject({ status: "failed" });
    }
    expect((await snapshotRow(requested.snapshotId))["status"]).toBe("requested");
    expect((await snapshotRow(requested.snapshotId))["provider_ref"]).toBeNull();
    expect((await snapshotRow(triggered.snapshotId))["status"]).toBe("triggered");
  });

  it("a ready snapshot (it has a provider ref) is still marked failed", async () => {
    const s = await seed({ extra: { provider_ref: uid("ref") } });
    await fail(s);
    expect(await snapshotRow(s.snapshotId)).toMatchObject({ status: "failed", evidence_kind: "none" });
  });
});

describe("readDeliveryEvidence", () => {
  it("exposes the drift-classifier inputs", async () => {
    const s = await seed({ pages: 3, extra: { parts_total: 2 } });
    expect(await readDeliveryEvidence(db, "snap-missing")).toBeNull();
    await put(s, [rec({ ordinal: 0, page: 1, price: 100 }), rec({ ordinal: 1, page: null, price: 100 })], 3);
    expect(await readDeliveryEvidence(db, s.snapshotId)).toEqual({
      snapshotStatus: "ready", providerReportedReady: true, deliveredUnits: 3, pagesRequested: 3, evidenceKind: null,
      unattributedCount: null, recordCount: null, partsTotal: 2, partsDone: 1, recordsIngested: 3, page1State: null, provenEmptyPages: [],
    });
    await put(s, [], 1, { provenEmptyPages: [3] }, 3);
    await fin(s);
    expect(await readDeliveryEvidence(db, s.snapshotId)).toEqual({
      snapshotStatus: "ingested", providerReportedReady: true, deliveredUnits: 4, pagesRequested: 3, evidenceKind: "provider_page_field",
      unattributedCount: 1, recordCount: 2, partsTotal: 2, partsDone: 2, recordsIngested: 4, page1State: "fetched_with_results", provenEmptyPages: [3],
    });
    const notReady = await seed({ status: "triggered", extra: { provider_ref: uid("ref") } });
    expect(await readDeliveryEvidence(db, notReady.snapshotId)).toMatchObject({ snapshotStatus: "triggered", providerReportedReady: false, deliveredUnits: 0 });
  });

  it("page1State only reflects a page row written for this snapshot", async () => {
    const a = await seed();
    await put(a, [rec({ ordinal: 0, price: 100, single: true })]);
    await fin(a);
    // A second snapshot of the same search does not inherit page 1 from the first.
    const second = uid("snap");
    await insert("fetch_snapshots", { snapshot_id: second, search_id: a.searchId, job_id: uid("job"), provider: "fake", status: "ready", pages_requested: 1, requested_at: T0, ready_at: T0 });
    expect(await readDeliveryEvidence(db, second)).toMatchObject({ page1State: null });
  });
});

describe("H16 getProductDetail", () => {
  it("projects explicit fields only, with price history newest first (max 30) and nutrition match", async () => {
    const asin = freshAsin();
    const id = `asin:US:${asin}`;
    for (let i = 0; i < 32; i++) {
      const s = await seed({ fetchedAt: T0 + i * 1000 });
      await put(s, [rec({ ordinal: 0, asin, price: 1000 + i, title: `T${i}`, single: true, gtins: ["00012345678905"], cues: 1 })]);
    }
    await insert("nutrition_records", {
      nutrition_id: "usda_fdc:777", source: "usda_fdc", source_ref: "777", basis_kind: "per_100g", protein_g: 20, calories_kcal: 400,
      payload_hash: "secret-hash", fetched_at: T0, expires_at: T0 + 10,
    });
    await insert("nutrition_matches", {
      product_id: id, nutrition_id: "usda_fdc:777", source: "usda_fdc", method: "fuzzy_title_brand", score: 81.5, confidence: "high",
      verified: 0, matcher_version: "v1", matched_at: T0, expires_at: T0 + 10,
    });
    const d = await getProductDetail(db, id);
    expect(d).not.toBeNull();
    expect(d).toMatchObject({
      productId: id, identityKind: "asin", identityConfidence: "high", asin, title: "T31", gtin: "00012345678905", firstSeenAt: T0,
      lastSeenAt: T0 + 31_000, metadataFetchedAt: T0 + 31_000,
      latest: { observedAt: T0 + 31_000, priceMinor: 1031, listPriceMinor: null, currency: "USD", availability: "in_stock", priceState: "verified" },
    });
    expect(d?.packaging?.cues).toHaveLength(1);
    expect(d?.priceHistory).toHaveLength(30);
    expect(d?.priceHistory[0]).toEqual({ observedAt: T0 + 31_000, priceMinor: 1031, currency: "USD", availability: "in_stock" });
    expect(d?.priceHistory[29]?.observedAt).toBe(T0 + 2_000);
    expect(d?.nutrition?.match).toMatchObject({ nutritionId: "usda_fdc:777", confidence: "high", verified: false, score: 81.5 });
    expect(d?.nutrition?.record).toMatchObject({ basisKind: "per_100g", proteinG: 20, caloriesKcal: 400 });
    const text = JSON.stringify(d);
    for (const leak of ["snapshot", "snap-", "provider_ref", "secret-hash", "latest_snapshot_id", "payload"]) expect(text).not.toContain(leak);
    expect(await getProductDetail(db, "asin:US:NOPE000000")).toBeNull();
  });

  it("fails closed on corrupt rows", async () => {
    const asin = freshAsin();
    const s = await seed();
    await put(s, [rec({ ordinal: 0, asin, price: 100, single: true })]);
    const id = `asin:US:${asin}`;
    await db.prepare("UPDATE products SET packaging_json = '{oops' WHERE product_id = ?").bind(id).run();
    await expect(getProductDetail(db, id)).rejects.toMatchObject({ code: "corrupt_state" });
    await db.prepare("UPDATE products SET packaging_json = '[1]' WHERE product_id = ?").bind(id).run();
    await expect(getProductDetail(db, id)).rejects.toMatchObject({ code: "corrupt_state" });
    await db.prepare("UPDATE products SET packaging_json = NULL, first_seen_at = 'yesterday' WHERE product_id = ?").bind(id).run();
    await expect(getProductDetail(db, id)).rejects.toMatchObject({ code: "corrupt_state" });
  });
});

describe("query plans", () => {
  const plan = async (sql: string, ...binds: string[]) =>
    (await db.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(...binds).all<{ detail: string }>()).results.map((r) => r.detail).join(" | ");

  it("H16 reads use primary-key searches with no scan and no sort", async () => {
    const d = await plan(H16_SQL.detail, "x");
    expect(d).toMatch(/SEARCH p USING PRIMARY KEY \(product_id=\?\)/);
    expect(d).toMatch(/SEARCH nm USING PRIMARY KEY \(product_id=\?\)/);
    expect(d).toMatch(/SEARCH nr USING PRIMARY KEY \(nutrition_id=\?\)/);
    expect(d).not.toMatch(/SCAN/);
    const h = await plan(H16_SQL.history, "x");
    expect(h).toMatch(/SEARCH price_observations USING PRIMARY KEY \(product_id=\?\)/);
    expect(h).not.toMatch(/SCAN|TEMP B-TREE/);
  });

  it("H9 reads are PK-prefix searches", async () => {
    expect(await plan(H9_COUNTS_SQL, "x")).toMatch(/SEARCH search_products USING PRIMARY KEY \(search_id=\?\)/);
    expect(await plan("SELECT pages_requested, status, marketplace, query_normalized FROM searches WHERE search_id = ?", "x")).toMatch(/SEARCH searches USING PRIMARY KEY/);
    expect(await plan("SELECT search_id FROM fetch_snapshots WHERE snapshot_id = ?", "x")).toMatch(/SEARCH fetch_snapshots USING PRIMARY KEY/);
    expect(await plan("UPDATE page_fetch_state SET state = 'failed' WHERE search_id = ? AND page = 1", "x")).toMatch(/PRIMARY KEY \(search_id=\? AND page=\?\)/);
  });
});
