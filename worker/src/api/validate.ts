// Runtime validation of public request inputs (queue-lifecycle.md section 2; data-contracts.md section 14).
// Pure and synchronous: never throws, never echoes input values (details carry field names and fixed problem codes only),
// no clock, no randomness. Where a rule depends on cache state (first-time public query => pages = 1) see pagesAllowedForPublic.
import type { Marketplace, PagesRequested, ProductId, SearchId } from "@valuescope/contracts";
import { normalizeQuery } from "../domain/query";
import { ID_PATTERNS, MAX_PRODUCT_ID_LENGTH } from "../internal/validate-queue";

export interface ValidationDetailItem {
  readonly field: string;
  readonly problem: string;
}

export type ValidationFailure<C extends string> = {
  readonly ok: false;
  readonly code: C;
  readonly details: ValidationDetailItem[];
};

export const SUPPORTED_MARKETPLACES: readonly Marketplace[] = ["US"];
export const DEFAULT_MARKETPLACE: Marketplace = "US";
/** Hard cap on pages, independent of configuration. */
export const HARD_MAX_PAGES = 5;
export const DEFAULT_LIMIT = 25;
export const MAX_LIMIT = 100;
export const MAX_CURSOR_LENGTH = 512;

const PAGE_VALUES: readonly PagesRequested[] = [1, 2, 3, 4, 5];
const SECTIONS = ["ranked", "rankedUnverified", "unrankable"] as const;
export type SearchSection = (typeof SECTIONS)[number];

const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const fail = <C extends string>(code: C, field: string, problem: string): ValidationFailure<C> => ({
  ok: false,
  code,
  details: [{ field, problem }],
});

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/** Own enumerable keys not in `allowed` (includes an own "__proto__" or "constructor" key from JSON.parse). */
function unknownKeys(o: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(o).filter((k) => !allowed.includes(k));
}

// ---------------------------------------------------------------------------------------------------------------------
// POST /api/searches

export interface CreateSearchValue {
  readonly query: string; // display form (case preserved, whitespace collapsed)
  readonly queryNormalized: string;
  readonly marketplace: Marketplace;
  readonly pages: PagesRequested;
}
export type CreateSearchResult =
  | { readonly ok: true; readonly value: CreateSearchValue }
  | ValidationFailure<"invalid_request" | "invalid_query" | "unsupported_marketplace">;

/**
 * Precedence when several things are wrong (doc silent; chosen so one code is reported): invalid_request (shape, unknown
 * keys, pages) > unsupported_marketplace > invalid_query. A missing `query` is reported as invalid_query / not_a_string.
 * Duplicate JSON keys are last-wins (standard JSON.parse); this function sees only the parsed object.
 * Unknown keys are reported by position only ("unknown_key" on field "body"): the key name is never echoed.
 */
export function validateCreateSearchRequest(body: unknown, config: { maxPages: number }): CreateSearchResult {
  if (!isPlainRecord(body)) return fail("invalid_request", "body", "not_an_object");

  const structural: ValidationDetailItem[] = [];
  if (unknownKeys(body, ["query", "marketplace", "pages"]).length > 0) {
    structural.push({ field: "body", problem: "unknown_key" });
  }

  const cap =
    Number.isInteger(config.maxPages) && config.maxPages >= 1 ? Math.min(config.maxPages, HARD_MAX_PAGES) : 1;
  let pages: PagesRequested = 1;
  if (has(body, "pages")) {
    const raw = body["pages"];
    if (typeof raw !== "number" || !Number.isInteger(raw)) structural.push({ field: "pages", problem: "not_an_integer" });
    else if (raw < 1) structural.push({ field: "pages", problem: "too_small" });
    else if (raw > cap) structural.push({ field: "pages", problem: "too_large" });
    else {
      const p = PAGE_VALUES.find((v) => v === raw);
      if (p === undefined) structural.push({ field: "pages", problem: "too_large" });
      else pages = p;
    }
  }
  if (structural.length > 0) return { ok: false, code: "invalid_request", details: structural };

  let marketplace: Marketplace = DEFAULT_MARKETPLACE;
  if (has(body, "marketplace")) {
    const raw = body["marketplace"];
    const m = SUPPORTED_MARKETPLACES.find((v) => v === raw);
    if (m === undefined) {
      return fail("unsupported_marketplace", "marketplace", typeof raw === "string" ? "unsupported" : "not_a_string");
    }
    marketplace = m;
  }

  const n = normalizeQuery(has(body, "query") ? body["query"] : undefined);
  if (!n.ok) return fail("invalid_query", "query", n.reason);

  return { ok: true, value: { query: n.queryDisplay, queryNormalized: n.queryNormalized, marketplace, pages } };
}

/**
 * The 'first-time public query accepts only pages = 1' rule (queue-lifecycle.md section 2): pages > 1 is allowed only
 * for curated queries and for refreshes of an already cached key.
 */
export function pagesAllowedForPublic(isCachedKey: boolean, isCurated: boolean, pages: number): boolean {
  if (!Number.isInteger(pages) || pages < 1) return false;
  return pages === 1 || isCachedKey || isCurated;
}

// ---------------------------------------------------------------------------------------------------------------------
// GET /api/searches/{searchId}

export interface GetSearchValue {
  readonly limit: number;
  readonly section?: SearchSection;
  readonly cursor?: string;
}
export type GetSearchResult =
  | { readonly ok: true; readonly value: GetSearchValue }
  | ValidationFailure<"invalid_request">;

/** Structural stand-in for URLSearchParams (the node test project has no DOM lib). */
export interface ParamsEntries {
  entries(): Iterable<[string, string]>;
}
function isEntries(p: Record<string, string> | ParamsEntries): p is ParamsEntries {
  return typeof (p as { entries?: unknown }).entries === "function";
}

const LIMIT_RE = /^[1-9][0-9]{0,2}$/;
const CURSOR_RE = /^[\x21-\x7e]+$/; // printable ASCII, no whitespace or controls

/** Unknown parameters, repeated parameters, a cursor without section, and malformed values are all invalid_request. */
export function validateGetSearchQuery(params: Record<string, string> | ParamsEntries): GetSearchResult {
  const seen = new Map<string, string>();
  const problems: ValidationDetailItem[] = [];
  let unknown = false;
  let duplicate = false;
  const pairs: [string, string][] = isEntries(params)
    ? Array.from(params.entries())
    : Object.keys(params).map((k): [string, string] => [k, String(params[k])]);
  for (const [k, v] of pairs) {
    if (k !== "limit" && k !== "section" && k !== "cursor") unknown = true;
    else if (seen.has(k)) duplicate = true;
    else seen.set(k, v);
  }
  if (unknown) problems.push({ field: "query", problem: "unknown_parameter" });
  if (duplicate) problems.push({ field: "query", problem: "duplicate_parameter" });

  let limit = DEFAULT_LIMIT;
  const rawLimit = seen.get("limit");
  if (rawLimit !== undefined) {
    const n = LIMIT_RE.test(rawLimit) ? Number(rawLimit) : NaN;
    if (!Number.isInteger(n)) problems.push({ field: "limit", problem: "not_an_integer" });
    else if (n > MAX_LIMIT) problems.push({ field: "limit", problem: "too_large" });
    else limit = n;
  }

  let section: SearchSection | undefined;
  const rawSection = seen.get("section");
  if (rawSection !== undefined) {
    section = SECTIONS.find((s) => s === rawSection);
    if (section === undefined) problems.push({ field: "section", problem: "unsupported" });
  }

  const rawCursor = seen.get("cursor");
  let cursor: string | undefined;
  if (rawCursor !== undefined) {
    if (rawCursor.length === 0) problems.push({ field: "cursor", problem: "empty" });
    else if (rawCursor.length > MAX_CURSOR_LENGTH) problems.push({ field: "cursor", problem: "too_long" });
    else if (!CURSOR_RE.test(rawCursor)) problems.push({ field: "cursor", problem: "malformed" });
    else if (rawSection === undefined) problems.push({ field: "cursor", problem: "requires_section" });
    else cursor = rawCursor;
  }

  if (problems.length > 0) return { ok: false, code: "invalid_request", details: problems };
  const value: { limit: number; section?: SearchSection; cursor?: string } = { limit };
  if (section !== undefined) value.section = section;
  if (cursor !== undefined) value.cursor = cursor;
  return { ok: true, value };
}

// ---------------------------------------------------------------------------------------------------------------------
// Path ids (a wrong shape is answered 404 not_found by the handler)

const SEARCH_ID_RE = /^srch_[0-9A-Za-z_-]{20}$/;

/** `srch_` + 20 url-safe characters, else null. */
export function parseSearchId(raw: string): SearchId | null {
  return typeof raw === "string" && SEARCH_ID_RE.test(raw) ? (raw as SearchId) : null;
}

/** asin:/url:/raw:/unidentified: product keys (data-contracts.md section 3), else null. */
export function parseProductId(raw: string): ProductId | null {
  return typeof raw === "string" && raw.length <= MAX_PRODUCT_ID_LENGTH && ID_PATTERNS.productId.test(raw)
    ? (raw as ProductId)
    : null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Admin bodies. Only POST /api/admin/scraping has a documented body ({ enabled: boolean }, provider-budget.md section 10).
// DEFERRED (no body shape in the docs): budget seed/reconcile/resolve/trip/untrip, queries/seed, searches/{id}/cancel.

export type ScrapingBodyResult =
  | { readonly ok: true; readonly value: { readonly enabled: boolean } }
  | ValidationFailure<"invalid_request">;

export function validateAdminScrapingBody(body: unknown): ScrapingBodyResult {
  if (!isPlainRecord(body)) return fail("invalid_request", "body", "not_an_object");
  if (unknownKeys(body, ["enabled"]).length > 0) return fail("invalid_request", "body", "unknown_key");
  const enabled = has(body, "enabled") ? body["enabled"] : undefined;
  if (typeof enabled !== "boolean") return fail("invalid_request", "enabled", "not_a_boolean");
  return { ok: true, value: { enabled } };
}
