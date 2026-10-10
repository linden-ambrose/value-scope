import { describe, expect, it } from "vitest";
import type { EpochMs, SearchId, SnapshotId } from "@valuescope/contracts";
import {
  checkPagesAttributable, derivePageStates, extractPageHint,
  type DerivePageStatesInput, type PageCount,
} from "../../../src/domain/pagination";
import { validatePaginationEvidence } from "../../../src/internal/validate-pages";

const SEARCH = "srch_aaaaaaaaaaaaaaaaaaaa" as SearchId;
const SNAP = "snap_aaaaaaaaaaaaaaaaaaaa" as SnapshotId;
const T = 1_000_000 as EpochMs;
const LIST = 3_600_000;
const EMPTY = 600_000;

function run(over: Partial<DerivePageStatesInput> & { pagesRequested: number }) {
  return derivePageStates({
    searchId: SEARCH, snapshotRef: SNAP, outcome: "ready", counts: [], provenEmptyPages: [],
    fetchedAt: T, searchListFreshMs: LIST, emptyPageFreshMs: EMPTY, ...over,
  });
}
const states = (r: ReturnType<typeof run>) => r.pages.map((p) => p.state);
const c = (page: number | null, count: number): PageCount => ({ page, count });

describe("derivePageStates rules", () => {
  it("R1: single page with records ignores provider page field", () => {
    const r = run({ pagesRequested: 1, counts: [c(1, 3), c(null, 2), c(4, 1)] });
    expect(states(r)).toEqual(["fetched_with_results"]);
    expect(r.pages[0]).toMatchObject({ recordCount: 6, evidenceKind: "single_page_request", fetchedAt: T, expiresAt: T + LIST });
    expect(r.evidence).toEqual({ pagesRequested: 1, pagesAttributable: 1, evidenceKind: "single_page_request", unattributedRecordCount: 0, perPageRecordCounts: [6], fetchedAt: T, snapshotRef: SNAP });
    expect(r.coverage).toBe("full");
  });
  it("R2: single page with zero records is fetched_empty with the short TTL", () => {
    const r = run({ pagesRequested: 1 });
    expect(states(r)).toEqual(["fetched_empty"]);
    expect(r.pages[0]).toMatchObject({ recordCount: 0, evidenceKind: "single_page_request", expiresAt: T + EMPTY });
    expect(r.evidence?.pagesAttributable).toBe(1);
    expect(r.coverage).toBe("full");
  });
  it("R3: all rows attributed; page without rows is incomplete, never empty", () => {
    const r = run({ pagesRequested: 3, counts: [c(1, 5), c(3, 2)] });
    expect(states(r)).toEqual(["fetched_with_results", "incomplete", "fetched_with_results"]);
    expect(r.pages[1]).toMatchObject({ recordCount: 0, evidenceKind: "none", fetchedAt: null, expiresAt: null });
    expect(r.evidence).toMatchObject({ pagesAttributable: 2, evidenceKind: "provider_page_field", unattributedRecordCount: 0, perPageRecordCounts: [5, 0, 2] });
    expect(r.coverage).toBe("partial");
  });
  it("R3: every page has rows -> full", () => {
    const r = run({ pagesRequested: 2, counts: [c(1, 1), c(2, 1)] });
    expect(r.coverage).toBe("full");
    expect(r.evidence?.pagesAttributable).toBe(2);
  });
  it("R4: mixed attributed and unattributed rows -> empty pages are attribution_unknown", () => {
    const r = run({ pagesRequested: 3, counts: [c(1, 4), c(null, 2), c(9, 1), c(0, 1)] });
    expect(states(r)).toEqual(["fetched_with_results", "attribution_unknown", "attribution_unknown"]);
    expect(r.evidence).toMatchObject({ unattributedRecordCount: 4, perPageRecordCounts: [4, 0, 0], pagesAttributable: 1 });
    expect(r.coverage).toBe("partial");
  });
  it("R5: nothing attributable -> all attribution_unknown, unattributed coverage, evidence none", () => {
    const r = run({ pagesRequested: 3, counts: [c(null, 70)] });
    expect(states(r)).toEqual(["attribution_unknown", "attribution_unknown", "attribution_unknown"]);
    expect(r.evidence).toMatchObject({ evidenceKind: "none", pagesAttributable: 0, unattributedRecordCount: 70 });
    expect(r.coverage).toBe("unattributed");
    for (const p of r.pages) expect([p.fetchedAt, p.expiresAt]).toEqual([null, null]);
  });
  it("R6: provider-proven empty page is fetched_empty with provider_page_field", () => {
    const r = run({ pagesRequested: 3, counts: [c(1, 2), c(2, 2)], provenEmptyPages: [3] });
    expect(states(r)).toEqual(["fetched_with_results", "fetched_with_results", "fetched_empty"]);
    expect(r.pages[2]).toMatchObject({ evidenceKind: "provider_page_field", expiresAt: T + EMPTY });
    expect(r.coverage).toBe("full");
  });
  it("R6 without signal never fires; zero-row multi-page snapshot is all incomplete", () => {
    const r = run({ pagesRequested: 2 });
    expect(states(r)).toEqual(["incomplete", "incomplete"]);
    expect(r.evidence).toMatchObject({ evidenceKind: "none", pagesAttributable: 0 });
    expect(r.coverage).toBe("partial");
  });
  it("R6 on a page that has rows: rows win; out-of-range proven pages ignored", () => {
    const r = run({ pagesRequested: 2, counts: [c(1, 1)], provenEmptyPages: [1, 7, 0] });
    expect(states(r)).toEqual(["fetched_with_results", "incomplete"]);
  });
  it("R6 with unattributed rows only: proven page empty, others unknown, coverage partial", () => {
    const r = run({ pagesRequested: 3, counts: [c(null, 5)], provenEmptyPages: [2] });
    expect(states(r)).toEqual(["attribution_unknown", "fetched_empty", "attribution_unknown"]);
    expect(r.coverage).toBe("partial");
  });
  it("R7: failed before ingest -> all failed, no evidence, partial coverage", () => {
    const r = run({ pagesRequested: 2, outcome: "failed_before_ingest", snapshotRef: null, counts: [c(1, 9)] });
    expect(states(r)).toEqual(["failed", "failed"]);
    expect(r.pages.every((p) => p.recordCount === 0 && p.fetchedAt === null && p.expiresAt === null && p.snapshotRef === null)).toBe(true);
    expect(r.evidence).toBeNull();
    expect(r.pages.every((p) => p.evidenceKind === "none")).toBe(true);
    expect(r.coverage).toBe("partial");
  });
  it("R8: failed after partial ingest -> all incomplete, retained rows reported, never fresh", () => {
    const r = run({ pagesRequested: 3, outcome: "failed_after_partial_ingest", counts: [c(1, 4), c(null, 2)] });
    expect(states(r)).toEqual(["incomplete", "incomplete", "incomplete"]);
    expect(r.pages.map((p) => p.recordCount)).toEqual([4, 0, 0]);
    expect(r.pages.every((p) => p.fetchedAt === null && p.expiresAt === null)).toBe(true);
    expect(r.evidence).toBeNull();
    expect(r.coverage).toBe("partial");
  });
  it("R8 single page: still incomplete even with rows", () => {
    const r = run({ pagesRequested: 1, outcome: "failed_after_partial_ingest", counts: [c(1, 4)] });
    expect(states(r)).toEqual(["incomplete"]);
    expect(r.pages[0]?.recordCount).toBe(4);
    expect(r.evidence).toBeNull();
    expect(r.pages[0]).toMatchObject({ fetchedAt: null, expiresAt: null });
    expect(r.coverage).toBe("partial");
  });
});

describe("derivePageStates boundaries", () => {
  it("duplicate page entries are summed", () => {
    const r = run({ pagesRequested: 2, counts: [c(2, 1), c(2, 2), c(1, 1)] });
    expect(r.evidence?.perPageRecordCounts).toEqual([1, 3]);
  });
  it("page greater than pagesRequested and non-integer pages are unattributed", () => {
    const r = run({ pagesRequested: 2, counts: [c(3, 2), c(1.5, 1), c(1, 1)] });
    expect(r.evidence).toMatchObject({ unattributedRecordCount: 3, perPageRecordCounts: [1, 0] });
    expect(states(r)).toEqual(["fetched_with_results", "attribution_unknown"]);
  });
  it("is deterministic (replay yields identical output)", () => {
    const i = { pagesRequested: 4, counts: [c(2, 3), c(null, 1)] };
    expect(run(i)).toEqual(run(i));
  });
  it("invalid input throws", () => {
    expect(() => run({ pagesRequested: 0 })).toThrow(RangeError);
    expect(() => run({ pagesRequested: 6 })).toThrow(RangeError);
    expect(() => run({ pagesRequested: 2, counts: [c(1, -1)] })).toThrow(RangeError);
    expect(() => run({ pagesRequested: 2, snapshotRef: null })).toThrow(RangeError);
  });
  it("no page is fresh unless fetched_with_results|fetched_empty", () => {
    for (const r of [run({ pagesRequested: 3, counts: [c(null, 3)] }), run({ pagesRequested: 3, counts: [c(2, 1)] })]) {
      for (const p of r.pages) {
        const fresh = p.state === "fetched_with_results" || p.state === "fetched_empty";
        expect(p.expiresAt !== null).toBe(fresh);
      }
    }
  });
});

describe("derived evidence passes validatePaginationEvidence and the cross-check", () => {
  const cases: [string, Parameters<typeof run>[0]][] = [
    ["single results", { pagesRequested: 1, counts: [c(1, 2)] }],
    ["single empty", { pagesRequested: 1 }],
    ["multi R3", { pagesRequested: 3, counts: [c(1, 1), c(3, 1)] }],
    ["multi R4", { pagesRequested: 3, counts: [c(1, 1), c(null, 1)] }],
    ["multi R5", { pagesRequested: 3, counts: [c(null, 1)] }],
    ["multi R6", { pagesRequested: 3, counts: [c(1, 1)], provenEmptyPages: [2, 3] }],
    ["multi zero", { pagesRequested: 5 }],
  ];
  it.each(cases)("%s", (_n, input) => {
    const r = run(input);
    expect(validatePaginationEvidence(r.evidence).ok).toBe(true);
    expect(checkPagesAttributable(r.evidence!, r.pages)).toEqual({ ok: true });
  });
});

describe("checkPagesAttributable rejects", () => {
  const base = run({ pagesRequested: 3, counts: [c(1, 2)] });
  const ev = base.evidence!;
  it("pagesAttributable drift (empty page claimed attributable)", () => {
    expect(checkPagesAttributable({ ...ev, pagesAttributable: 2 }, base.pages)).toMatchObject({ ok: false, reason: "pages_attributable_mismatch" });
  });
  it("a fresh-empty page without evidence", () => {
    const pages = base.pages.map((p) => (p.page === 2 ? { ...p, state: "fetched_empty" as const, fetchedAt: T, expiresAt: (T + EMPTY) as EpochMs } : p));
    expect(checkPagesAttributable({ ...ev, pagesAttributable: 2 }, pages)).toMatchObject({ ok: false, reason: "fetched_without_evidence", page: 2 });
  });
  it("partially persisted: counts disagree with page rows", () => {
    expect(checkPagesAttributable({ ...ev, perPageRecordCounts: [1, 0, 0] }, base.pages)).toMatchObject({ ok: false, reason: "record_count_mismatch", page: 1 });
  });
  it("unproven page carrying timestamps or rows", () => {
    const withTs = base.pages.map((p) => (p.page === 3 ? { ...p, fetchedAt: T } : p));
    expect(checkPagesAttributable(ev, withTs)).toMatchObject({ ok: false, reason: "unproven_page_has_timestamps", page: 3 });
    const withRows = base.pages.map((p) => (p.page === 3 ? { ...p, state: "attribution_unknown" as const, recordCount: 1 } : p));
    expect(checkPagesAttributable(ev, withRows)).toMatchObject({ ok: false, reason: "unproven_page_has_rows", page: 3 });
  });
  it("wrong length, order and snapshot", () => {
    expect(checkPagesAttributable(ev, base.pages.slice(0, 2))).toMatchObject({ ok: false, reason: "page_count_mismatch" });
    expect(checkPagesAttributable(ev, [...base.pages].reverse())).toMatchObject({ ok: false, reason: "page_order" });
    expect(checkPagesAttributable({ ...ev, snapshotRef: "snap_bbbbbbbbbbbbbbbbbbbb" as SnapshotId }, base.pages)).toMatchObject({ ok: false, reason: "snapshot_mismatch" });
  });
  it("R8 incomplete pages may retain rows", () => {
    const r8 = run({ pagesRequested: 3, outcome: "failed_after_partial_ingest", counts: [c(1, 4)] });
    const fake = { ...ev, perPageRecordCounts: [4, 0, 0], pagesAttributable: 0 };
    expect(checkPagesAttributable(fake, r8.pages)).toEqual({ ok: true });
  });
});

describe("extractPageHint", () => {
  it.each([
    [{ page_number: 2, rank_on_page: 5 }, 3, { page: 2, positionOnPage: 5, evidence: "provider_page_field" }],
    [{ page: 1 }, 2, { page: 1, positionOnPage: null, evidence: "provider_page_field" }],
    [{ page_num: 3 }, 3, { page: 3, positionOnPage: null, evidence: "provider_page_field" }],
    [{ search_page: 2, page_number: 2 }, 3, { page: 2, positionOnPage: null, evidence: "provider_page_field" }],
    [{ page_number: 4 }, 3, { page: null, positionOnPage: null, evidence: "none" }],
    [{ page_number: 0 }, 3, { page: null, positionOnPage: null, evidence: "none" }],
    [{ page_number: 1.5 }, 3, { page: null, positionOnPage: null, evidence: "none" }],
    [{ page_number: "2" }, 3, { page: 2, positionOnPage: null, evidence: "provider_page_field" }],
    [{ page_number: 1, page: 2 }, 3, { page: null, positionOnPage: null, evidence: "none" }],
    [{ url: "https://www.amazon.com/x?ref=sr_1_17" }, 3, { page: null, positionOnPage: null, evidence: "none" }],
    [{ page_number: 3, rank_on_page: 0 }, 5, { page: 3, positionOnPage: null, evidence: "provider_page_field" }],
    [{ page_number: 3, rank_on_page: 4 }, 1, { page: 1, positionOnPage: 4, evidence: "single_page_request" }],
    [null, 3, { page: null, positionOnPage: null, evidence: "none" }],
    [[1, 2], 3, { page: null, positionOnPage: null, evidence: "none" }],
    [null, 1, { page: 1, positionOnPage: null, evidence: "single_page_request" }],
  ])("%j (pages=%s)", (body, pages, expected) => {
    expect(extractPageHint(body, pages)).toEqual(expected);
  });
  it("rejects invalid pagesRequested", () => {
    expect(() => extractPageHint({}, 0)).toThrow(RangeError);
  });
});

describe("extractPageHint: Python _infer_page parity (tests/test_amazon_cache.py) and documented differences", () => {
  const none = { page: null, positionOnPage: null, evidence: "none" };
  const field = (page: number) => ({ page, positionOnPage: null, evidence: "provider_page_field" });
  const URL = "https://www.amazon.com/dp/X/ref=sr_4_2";
  it.each<[string, unknown, number, unknown]>([
    ["python: {page: 3}", { page: 3 }, 5, field(3)],
    ['python: {page_number: "2"}', { page_number: "2" }, 5, field(2)],
    ["python inverted: page 0 + url ref=sr_4_2 is not evidence", { page: 0, url: "https://www.amazon.com/dp/X/ref=sr_4_2" }, 5, none],
    ["python inverted: url ?ref_=sr_5_9", { url: "https://www.amazon.com/dp/X/?ref_=sr_5_9" }, 5, none],
    ["python: url /dp/X", { url: "https://www.amazon.com/dp/X" }, 5, none],
    ["python: {}", {}, 5, none],
    ["url marker next to a valid field is ignored", { page: 2, url: URL }, 5, field(2)],
    ["string with whitespace", { page: " 3 " }, 5, field(3)],
    ["string on every alias", { page_num: "4" }, 5, field(4)],
    ["string alias", { search_page: "2" }, 5, field(2)],
    ["string and number agree", { page: "2", page_number: 2 }, 5, field(2)],
    ["string and number conflict", { page: "2", page_number: 3 }, 5, none],
    ["string above pagesRequested", { page: "4" }, 3, none],
    ["string ignored for single page request", { page: "3" }, 1, { page: 1, positionOnPage: null, evidence: "single_page_request" }],
    ["difference: Python truncates 2.5 to 2, TS rejects", { page: 2.5 }, 5, none],
    ["difference: Python takes first alias, TS conflict is unattributed", { page: 1, page_number: 2 }, 5, none],
    ["difference: page > pagesRequested is unattributed", { page: 5 }, 3, none],
  ])("%s", (_n, body, pages, expected) => {
    expect(extractPageHint(body, pages)).toEqual(expected);
  });
  it.each(["0", "-1", "2.5", "1e1", "0x2", "", "  ", "abc", "2px", "+2", "99999999999999999999"])("rejects string %j", (v) => {
    expect(extractPageHint({ page: v }, 5)).toEqual(none);
  });
  it.each([0, -1, 2.5, Number.NaN, Infinity, true, false, [2], { n: 2 }, null, undefined])("rejects value %j", (v) => {
    expect(extractPageHint({ page_number: v }, 5)).toEqual(none);
  });
});
