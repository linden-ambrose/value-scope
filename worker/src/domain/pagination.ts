// Page-state derivation and attribution extraction (data-contracts.md section 7, rules R1 to R9). Pure: no I/O, no clock;
// time is an explicit argument. Page membership comes ONLY from positive evidence (provider page field, single-page request).
// The Amazon `ref=sr_<a>_<b>` marker is never read here.
import type { EpochMs, PageCoverage, PageEvidenceKind, PageState, SearchId, SnapshotId } from "@valuescope/contracts";
import type { PageFetchState, PaginationEvidence } from "../internal/pages";
import type { PageHint } from "../internal/records";

export const MAX_PAGES_REQUESTED = 5;

/** Provider page-number field names, in documented order (`page_number` observed; the rest are prototype aliases). */
export const PROVIDER_PAGE_FIELDS: readonly string[] = ["page_number", "page", "page_num", "search_page"];
const POSITION_FIELD = "rank_on_page";

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function positiveInt(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 1 ? v : null;
}

/** Page-number field value: integer >= 1, or a plain base-10 digit string (trimmed) of one. Floats, "2.5", "1e1", "0x2", "" are rejected. */
function pageNumber(v: unknown): number | null {
  if (typeof v === "string") {
    if (!/^\s*[0-9]+\s*$/.test(v)) return null;
    return positiveInt(Number(v.trim()));
  }
  return positiveInt(v);
}

/**
 * Attribution extraction for one provider record body.
 * - pagesRequested = 1: page 1, evidence 'single_page_request' (provider field ignored).
 * - otherwise a valid provider page field (integer >= 1, or its base-10 digit string; <= pagesRequested) gives 'provider_page_field'.
 * - Absent, invalid, out-of-range or CONFLICTING (two aliases with different valid values) => page null, 'none'.
 * Intentional differences from the Python `_infer_page` (TS is stricter and conservative): Python takes the first valid alias
 * in key order (page, page_number, search_page, page_num) where TS yields unattributed on conflict; Python truncates floats
 * (int(2.5) = 2) where TS rejects them; Python accepts page > pagesRequested where TS yields unattributed.
 * The `ref=sr_` URL marker is never read (PD15).
 * `positionOnPage` is informational (`rank_on_page`, integer >= 1) and never affects attribution.
 */
export function extractPageHint(body: unknown, pagesRequested: number): PageHint {
  assertPagesRequested(pagesRequested);
  const obj = isPlainObject(body) ? body : null;
  const positionOnPage = obj !== null && Object.prototype.hasOwnProperty.call(obj, POSITION_FIELD) ? positiveInt(obj[POSITION_FIELD]) : null;
  if (pagesRequested === 1) return { page: 1, positionOnPage, evidence: "single_page_request" };
  if (obj === null) return { page: null, positionOnPage, evidence: "none" };
  const seen = new Set<number>();
  for (const name of PROVIDER_PAGE_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(obj, name)) continue;
    const p = pageNumber(obj[name]);
    if (p !== null) seen.add(p);
  }
  if (seen.size !== 1) return { page: null, positionOnPage, evidence: "none" };
  const page = [...seen][0] as number;
  if (page > pagesRequested) return { page: null, positionOnPage, evidence: "none" };
  return { page, positionOnPage, evidence: "provider_page_field" };
}

/** What happened to the fetch, from the consumer's point of view. */
export type PaginationOutcome =
  | "ready" // snapshot ready and finalize reached: R1 to R6
  | "failed_before_ingest" // R7: failed/canceled/deadline before any part persisted
  | "failed_after_partial_ingest"; // R8: failed after >= 1 part persisted, before finalize

export interface PageCount {
  /** `search_products.page`; null = unattributed. Values outside 1..pagesRequested or non-integers count as unattributed. */
  readonly page: number | null;
  /** Post-dedupe row count (GROUP BY page). */
  readonly count: number;
}

export interface DerivePageStatesInput {
  readonly searchId: SearchId;
  readonly snapshotRef: SnapshotId | null; // null only if no snapshot row exists
  readonly pagesRequested: number; // 1..5
  readonly outcome: PaginationOutcome;
  readonly counts: readonly PageCount[]; // grouped post-dedupe rows; duplicate page entries are summed
  readonly provenEmptyPages: readonly number[]; // R6 adapter signal; empty when no signal exists (the normal case)
  readonly fetchedAt: EpochMs; // snapshot fetchedAt (explicit time argument)
  readonly searchListFreshMs: number;
  readonly emptyPageFreshMs: number;
}

export interface DerivedPages {
  readonly pages: readonly PageFetchState[];
  /**
   * null exactly for R7/R8 (data-contracts.md): PaginationEvidence needs a completed snapshot fetch (fetchedAt, snapshotRef),
   * which a failed fetch lacks. Page rows are still written, with evidence 'none' (database-design H9). R8 keeps persisted row
   * counts in PageFetchState.recordCount, but its pages are incomplete and never fresh.
   */
  readonly evidence: PaginationEvidence | null;
  readonly coverage: PageCoverage;
}

function assertPagesRequested(n: number): void {
  if (!Number.isInteger(n) || n < 1 || n > MAX_PAGES_REQUESTED) throw new RangeError(`pagesRequested must be an integer 1..${MAX_PAGES_REQUESTED}`);
}

function assertNonNegInt(n: number, name: string): void {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`${name} must be a non-negative safe integer`);
}

export function computeCoverage(states: readonly PageState[]): PageCoverage {
  if (states.length > 0 && states.every((s) => s === "fetched_with_results" || s === "fetched_empty")) return "full";
  if (states.length > 0 && states.every((s) => s === "attribution_unknown")) return "unattributed";
  return "partial";
}

/** Invalid numeric input throws RangeError (programmer error); all data-dependent ambiguity yields non-fresh states. */
export function derivePageStates(input: DerivePageStatesInput): DerivedPages {
  const n = input.pagesRequested;
  assertPagesRequested(n);
  assertNonNegInt(input.fetchedAt, "fetchedAt");
  assertNonNegInt(input.searchListFreshMs, "searchListFreshMs");
  assertNonNegInt(input.emptyPageFreshMs, "emptyPageFreshMs");

  // Bucket counts. Index 0..n-1 = pages; `unattributed` = everything else.
  const perPage: number[] = new Array<number>(n).fill(0);
  let unattributed = 0;
  let total = 0;
  for (const c of input.counts) {
    assertNonNegInt(c.count, "count");
    total += c.count;
    if (c.page !== null && Number.isInteger(c.page) && c.page >= 1 && c.page <= n) perPage[c.page - 1] = (perPage[c.page - 1] as number) + c.count;
    else unattributed += c.count;
  }
  const mk = (page: number, state: PageState, recordCount: number, evidenceKind: PageEvidenceKind, fetched: boolean, ttl: number): PageFetchState => ({
    searchId: input.searchId, page, state, recordCount, evidenceKind,
    fetchedAt: fetched ? input.fetchedAt : null,
    expiresAt: fetched ? ((input.fetchedAt + ttl) as EpochMs) : null,
    snapshotRef: input.snapshotRef,
  });
  const finish = (pages: PageFetchState[], evidence: PaginationEvidence | null): DerivedPages => ({
    pages, evidence, coverage: computeCoverage(pages.map((p) => p.state)),
  });

  if (input.outcome === "failed_before_ingest") {
    // R7: nothing is known about any page. evidence is null (no completed snapshot fetch); rows are written with evidence 'none'.
    return finish(perPage.map((_, i) => mk(i + 1, "failed", 0, "none", false, 0)), null);
  }
  if (input.outcome === "failed_after_partial_ingest") {
    // R8: evidence is null (no completed snapshot fetch). All pages incomplete (never fresh: fetchedAt/expiresAt null);
    // rows already persisted are retained in recordCount and reported truthfully.
    const pages = perPage.map((cnt, i) => {
      const kind: PageEvidenceKind = cnt === 0 ? "none" : n === 1 ? "single_page_request" : "provider_page_field";
      return mk(i + 1, "incomplete", n === 1 ? total : cnt, kind, false, 0);
    });
    return finish(pages, null);
  }

  // outcome === 'ready'
  if (input.snapshotRef === null) throw new RangeError("snapshotRef is required for a ready snapshot");
  const snapshotRef = input.snapshotRef;

  if (n === 1) {
    // R1/R2: single-page request; every record belongs to page 1, provider page field ignored.
    const page = total > 0
      ? mk(1, "fetched_with_results", total, "single_page_request", true, input.searchListFreshMs)
      : mk(1, "fetched_empty", 0, "single_page_request", true, input.emptyPageFreshMs);
    return finish([page], {
      pagesRequested: 1, pagesAttributable: 1, evidenceKind: "single_page_request", unattributedRecordCount: 0,
      perPageRecordCounts: [total], fetchedAt: input.fetchedAt, snapshotRef,
    });
  }

  // Multi-page: R3/R4/R5, R6 overlay.
  const proven = new Set<number>();
  for (const p of input.provenEmptyPages) if (Number.isInteger(p) && p >= 1 && p <= n) proven.add(p);
  const pages: PageFetchState[] = perPage.map((cnt, i) => {
    const page = i + 1;
    if (cnt > 0) return mk(page, "fetched_with_results", cnt, "provider_page_field", true, input.searchListFreshMs); // rows beat any empty signal
    if (proven.has(page)) return mk(page, "fetched_empty", 0, "provider_page_field", true, input.emptyPageFreshMs); // R6
    // No rows and no proof: R3 (all attributed) incomplete; R4/R5 (some unattributed) attribution_unknown.
    return mk(page, unattributed === 0 ? "incomplete" : "attribution_unknown", 0, "none", false, 0);
  });
  const attributable = pages.filter((p) => p.state === "fetched_with_results" || p.state === "fetched_empty").length;
  return finish(pages, {
    pagesRequested: n, pagesAttributable: attributable,
    evidenceKind: attributable > 0 ? "provider_page_field" : "none",
    unattributedRecordCount: unattributed, perPageRecordCounts: perPage, fetchedAt: input.fetchedAt, snapshotRef,
  });
}

export type PagesAttributableCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly page?: number };

/**
 * Deferred cross-check (validate-pages.ts NOTE): PaginationEvidence against the PageFetchState[] it was derived with.
 * Catches pagesAttributable drift, count drift, fetched pages with evidence kind `none` and unproven pages carrying
 * timestamps or rows. It cannot verify R6 proof (no `emptyPages` input): a multi-page `fetched_empty` with
 * `provider_page_field` is accepted here; the persisted proof column must make that check (M3). R8: `incomplete` pages may legitimately retain records, so no count constraint is applied to them.
 */
export function checkPagesAttributable(evidence: PaginationEvidence, pages: readonly PageFetchState[]): PagesAttributableCheck {
  const n = evidence.pagesRequested;
  if (pages.length !== n) return { ok: false, reason: "page_count_mismatch" };
  let attributable = 0;
  for (let i = 0; i < n; i++) {
    const p = pages[i] as PageFetchState;
    const page = i + 1;
    if (p.page !== page) return { ok: false, reason: "page_order", page };
    if (p.snapshotRef !== evidence.snapshotRef) return { ok: false, reason: "snapshot_mismatch", page };
    const fetched = p.state === "fetched_with_results" || p.state === "fetched_empty";
    if (fetched) {
      attributable++;
      if (p.fetchedAt !== evidence.fetchedAt) return { ok: false, reason: "fetched_at_mismatch", page };
      if (p.expiresAt === null || p.expiresAt < p.fetchedAt) return { ok: false, reason: "expiry_invalid", page };
      if (p.evidenceKind === "none") return { ok: false, reason: "fetched_without_evidence", page };
      if (p.evidenceKind === "single_page_request" && n !== 1) return { ok: false, reason: "single_page_evidence_on_multi_page", page };
    } else {
      // Never fresh: no timestamps (fetched_with_results|fetched_empty only).
      if (p.fetchedAt !== null || p.expiresAt !== null) return { ok: false, reason: "unproven_page_has_timestamps", page };
    }
    const rows = evidence.perPageRecordCounts[i];
    if (p.state === "fetched_with_results") {
      if (p.recordCount < 1) return { ok: false, reason: "results_page_without_rows", page };
      if (p.recordCount !== rows) return { ok: false, reason: "record_count_mismatch", page };
    } else if (p.state === "fetched_empty") {
      if (p.recordCount !== 0 || rows !== 0) return { ok: false, reason: "empty_page_has_rows", page };
    } else if (p.state === "failed" || p.state === "attribution_unknown" || p.state === "never_fetched") {
      if (p.recordCount !== 0) return { ok: false, reason: "unproven_page_has_rows", page };
    }
    // 'incomplete': rows may be retained (R8); nothing to check.
  }
  if (evidence.pagesAttributable !== attributable) return { ok: false, reason: "pages_attributable_mismatch" };
  return { ok: true };
}
