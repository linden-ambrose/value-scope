// Runtime validators for pagination evidence (data-contracts.md section 7, rules R1-R9). INTERNAL, pure, never throw.
// Mirrors the page_fetch_state CHECKs in migrations/0001_init.sql (and is STRICTER where the doc rules say so).
// Errors carry a reason code and field path only, never input values.
import type { EpochMs, PageEvidenceKind, PageState, SearchId, SnapshotId } from "@valuescope/contracts";
import { PAGE_EVIDENCE_KINDS, PAGE_STATES, PAGES_REQUESTED } from "@valuescope/contracts";
import type { PageFetchState, PaginationEvidence } from "./pages";
import {
  firstUnknownKey, isPlainRecord, readEnum, readId, readInt, ID_PATTERNS,
  type ValidationReason, type ValidationResult,
} from "./validate-queue";

const MAX_PAGES = Math.max(...PAGES_REQUESTED); // 5, matches CHECK (page BETWEEN 1 AND 5)
const MAX_INT = Number.MAX_SAFE_INTEGER;

const fail = (reason: ValidationReason, field?: string): { ok: false; reason: ValidationReason; field?: string } =>
  field === undefined ? { ok: false, reason } : { ok: false, reason, field };

/**
 * The accepted (state, evidenceKind) pairs. SQL CHECK: fetched_with_results and fetched_empty require
 * single_page_request | provider_page_field (never 'none'); other states are unconstrained in SQL.
 * Stricter here: non-fetched states carry evidence 'none' (positive evidence is what proves a page; attribution_unknown
 * MUST pair with none). fetched_empty also accepts provider_page_field because rule R6 (explicit provider empty-page
 * signal) produces exactly that pair; a multi-page empty page without such a signal is never fetched_empty.
 */
export function isAllowedStateEvidence(state: PageState, evidence: PageEvidenceKind): boolean {
  if (state === "fetched_with_results" || state === "fetched_empty") return evidence !== "none";
  return evidence === "none";
}

const PAGE_STATE_KEYS = ["searchId", "page", "state", "recordCount", "evidenceKind", "fetchedAt", "expiresAt", "snapshotRef"] as const;
const EVIDENCE_KEYS = ["pagesRequested", "pagesAttributable", "evidenceKind", "unattributedRecordCount", "perPageRecordCounts", "fetchedAt", "snapshotRef"] as const;

function readNullableTime(o: Record<string, unknown>, key: string): ValidationResult<number | null> {
  if (!Object.prototype.hasOwnProperty.call(o, key)) return fail("missing_field", key);
  if (o[key] === null) return { ok: true, value: null };
  const r = readInt(o, key, 0, MAX_INT);
  return r;
}

export function validatePageFetchState(input: unknown): ValidationResult<PageFetchState> {
  try {
    if (!isPlainRecord(input)) return fail("not_an_object");
    const o = input;
    if (firstUnknownKey(o, PAGE_STATE_KEYS) !== null) return fail("unknown_key");
    const searchId = readId(o, "searchId", ID_PATTERNS.searchId);
    if (!searchId.ok) return searchId;
    const page = readInt(o, "page", 1, MAX_PAGES);
    if (!page.ok) return page;
    const state = readEnum(o, "state", PAGE_STATES);
    if (!state.ok) return state;
    const recordCount = readInt(o, "recordCount", 0, MAX_INT);
    if (!recordCount.ok) return recordCount;
    const evidence = readEnum(o, "evidenceKind", PAGE_EVIDENCE_KINDS);
    if (!evidence.ok) return evidence;
    const fetchedAt = readNullableTime(o, "fetchedAt");
    if (!fetchedAt.ok) return fetchedAt;
    const expiresAt = readNullableTime(o, "expiresAt");
    if (!expiresAt.ok) return expiresAt;
    if (!Object.prototype.hasOwnProperty.call(o, "snapshotRef")) return fail("missing_field", "snapshotRef");
    let snapshotRef: string | null = null;
    if (o["snapshotRef"] !== null) {
      const s = readId(o, "snapshotRef", ID_PATTERNS.snapshotId);
      if (!s.ok) return s;
      snapshotRef = s.value;
    }

    if (!isAllowedStateEvidence(state.value, evidence.value)) return fail("inconsistent", "evidenceKind");
    const fetched = state.value === "fetched_with_results" || state.value === "fetched_empty";
    // SQL: fetched_at NULL unless fetched; fetched states need fetched_at AND expires_at.
    if (fetched) {
      if (fetchedAt.value === null) return fail("inconsistent", "fetchedAt");
      if (expiresAt.value === null) return fail("inconsistent", "expiresAt");
      if (expiresAt.value < fetchedAt.value) return fail("inconsistent", "expiresAt");
    } else if (fetchedAt.value !== null) return fail("inconsistent", "fetchedAt");
    // Record counts: results need >= 1 attributed row; empty needs 0; unproven states attribute nothing.
    if (state.value === "fetched_with_results" && recordCount.value < 1) return fail("inconsistent", "recordCount");
    if (state.value !== "fetched_with_results" && state.value !== "incomplete" && recordCount.value !== 0) {
      return fail("inconsistent", "recordCount");
    }
    // R1/R2: a single-page request attributes everything to page 1.
    if (evidence.value === "single_page_request" && page.value !== 1) return fail("inconsistent", "page");

    return {
      ok: true,
      value: {
        searchId: searchId.value as SearchId, page: page.value, state: state.value, recordCount: recordCount.value,
        evidenceKind: evidence.value, fetchedAt: fetchedAt.value as EpochMs | null, expiresAt: expiresAt.value as EpochMs | null,
        snapshotRef: snapshotRef as SnapshotId | null,
      },
    };
  } catch {
    return fail("not_an_object");
  }
}

export function validatePaginationEvidence(input: unknown): ValidationResult<PaginationEvidence> {
  try {
    if (!isPlainRecord(input)) return fail("not_an_object");
    const o = input;
    if (firstUnknownKey(o, EVIDENCE_KEYS) !== null) return fail("unknown_key");
    const requested = readInt(o, "pagesRequested", 1, MAX_PAGES);
    if (!requested.ok) return requested;
    const attributable = readInt(o, "pagesAttributable", 0, MAX_INT);
    if (!attributable.ok) return attributable;
    if (attributable.value > requested.value) return fail("out_of_range", "pagesAttributable");
    const evidence = readEnum(o, "evidenceKind", PAGE_EVIDENCE_KINDS);
    if (!evidence.ok) return evidence;
    const unattributed = readInt(o, "unattributedRecordCount", 0, MAX_INT);
    if (!unattributed.ok) return unattributed;
    if (!Object.prototype.hasOwnProperty.call(o, "perPageRecordCounts")) return fail("missing_field", "perPageRecordCounts");
    const raw = o["perPageRecordCounts"];
    if (!Array.isArray(raw)) return fail("wrong_type", "perPageRecordCounts");
    if (raw.length !== requested.value) return fail("out_of_range", "perPageRecordCounts");
    const counts: number[] = [];
    for (let i = 0; i < raw.length; i++) {
      const c: unknown = raw[i];
      if (typeof c !== "number" || !Number.isSafeInteger(c)) return fail("wrong_type", `perPageRecordCounts[${i}]`);
      if (c < 0) return fail("out_of_range", `perPageRecordCounts[${i}]`);
      counts.push(c);
    }
    const fetchedAt = readInt(o, "fetchedAt", 0, MAX_INT);
    if (!fetchedAt.ok) return fetchedAt;
    const snapshotRef = readId(o, "snapshotRef", ID_PATTERNS.snapshotId);
    if (!snapshotRef.ok) return snapshotRef;

    // R1/R2 (data-contracts.md section 7): "pagesRequested = 1, snapshot ready, >= 1 record | 0 records -> page 1 ...,
    // evidence single_page_request ... (the provider page field is ignored)". PaginationEvidence is derived once per
    // completed snapshot (fetchedAt is a non-null EpochMs); the doc defines no evidence object for a failed single-page
    // fetch (R7 yields page states only), so a one-page evidence object with any other kind is impossible.
    if (requested.value === 1 && evidence.value !== "single_page_request") return fail("inconsistent", "evidenceKind");

    const pagesWithRows = counts.filter((c) => c > 0).length;
    const attributedRows = counts.reduce((a, b) => a + b, 0);
    if (!Number.isSafeInteger(attributedRows + unattributed.value)) return fail("out_of_range", "perPageRecordCounts");
    // A page with attributed rows is fetched_with_results, hence attributable.
    if (pagesWithRows > attributable.value) return fail("inconsistent", "pagesAttributable");
    if (evidence.value === "none") {
      // 'none' = no record attributed (R4 residual / R5) and no page proven: nothing may be attributable.
      if (attributedRows !== 0 || attributable.value !== 0) return fail("inconsistent", "evidenceKind");
    } else if (attributable.value < 1) {
      return fail("inconsistent", "pagesAttributable");
    }
    if (evidence.value === "single_page_request") {
      // R1/R2: exactly one page requested, all records attributed to page 1 (no unattributed rows), page 1 attributable.
      if (requested.value !== 1) return fail("inconsistent", "pagesRequested");
      if (unattributed.value !== 0) return fail("inconsistent", "unattributedRecordCount");
      if (attributable.value !== 1) return fail("inconsistent", "pagesAttributable");
    }
    // NOTE: pagesAttributable cannot be cross-checked against proven-empty pages (R6) without PageFetchState[]; that
    // cross-check belongs to derivePageStates / the consumer (M2), not to this validator.
    // R4/R5: unattributed rows leave every page without attributed rows attribution_unknown (not attributable),
    // except pages proven empty by a provider signal (R6, evidence provider_page_field). So under 'none' or
    // 'single_page_request' no extra constraint remains; with provider_page_field attributable may exceed pagesWithRows.
    return {
      ok: true,
      value: {
        pagesRequested: requested.value, pagesAttributable: attributable.value, evidenceKind: evidence.value,
        unattributedRecordCount: unattributed.value, perPageRecordCounts: counts,
        fetchedAt: fetchedAt.value as EpochMs, snapshotRef: snapshotRef.value as SnapshotId,
      },
    };
  } catch {
    return fail("not_an_object");
  }
}
