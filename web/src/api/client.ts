// Typed public-API client (M7). Never throws: every call resolves to an ApiOutcome. No credentials, no cookies,
// no custom auth headers. ETag cache is in-memory, per client instance, keyed by the exact request URL.
import type {
  ApiClient, ApiError, ApiOutcome, CreateSearchResponse, GetProductResponse, GetSearchOptions, GetSearchResponse,
  RecentQueriesResponse,
} from "../types";

export interface ApiClientOptions {
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
}

export const REQUEST_TIMEOUT_MS = 15_000;
export const MAX_RETRY_AFTER_MS = 3_600_000;
export const ETAG_CACHE_LIMIT = 50;

const SEARCH_ID_RE = /^srch_[0-9A-Za-z_-]{20}$/;
const PRODUCT_ID_RE =
  /^(?:asin:[A-Z]{2,5}:[A-Z0-9]{10}|(?:url|raw):[A-Z]{2,5}:[0-9a-f]{64}|unidentified:[A-Z]{2,5}:srch_[0-9A-Za-z_-]{20}:[0-9]{1,9})$/;
const SEARCH_STATUSES = ["queued", "fetching", "enriching", "complete", "partial", "failed"];

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isNullOr = (v: unknown, f: (x: unknown) => boolean): boolean => v === null || f(v);

const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isStrArray = (v: unknown): boolean => Array.isArray(v) && v.every(isStr);
const RANK_STATUSES = ["ranked", "ranked_unverified", "unrankable"];

function isSearchSummary(v: unknown): boolean {
  if (!isObj(v)) return false;
  const p = v.progress;
  return (
    isStr(v.searchId) && SEARCH_ID_RE.test(v.searchId) && isStr(v.query) && isStr(v.status) && SEARCH_STATUSES.includes(v.status) &&
    isObj(p) && isStr(p.listing) && isStr(p.nutrition) && isNum(p.productsTotal) && isNum(p.nutritionResolved) &&
    Array.isArray(v.notices) && v.notices.every((n) => isObj(n) && isStr(n.code) && isStr(n.message)) &&
    Array.isArray(v.pages) && v.pages.every((g) => isObj(g) && isNum(g.page) && isStr(g.state) && isNum(g.recordCount)) &&
    isNum(v.version) &&
    isNullOr(v.failure, (f) => isObj(f) && isStr(f.code) && isStr(f.message) && isBool(f.retryable) &&
      isNullOr(f.capacityReason, isStr) && isNullOr(f.retryAfter, isStr)) &&
    isNullOr(v.retry, (r) => isObj(r) && isNum(r.attempt) && isNullOr(r.nextRetryAt, isStr)) &&
    isNullOr(v.freshness, isObj) &&
    isNullOr(v.capacity, (c) => isObj(c) && isStr(c.reason) && isNullOr(c.resetsAt, isStr) && Array.isArray(c.suggestions) &&
      c.suggestions.every((q) => isObj(q) && isStr(q.query))) &&
    isNullOr(v.asOf, isStr) && isNullOr(v.pageCoverage, (x) => x === "full" || x === "partial" || x === "unattributed")
  );
}
const isPoll = (p: unknown): boolean => isObj(p) && isNum(p.intervalMs) && isStr(p.nextPollAfter) && isStr(p.giveUpAfter);

function isItem(v: unknown, section: string, status: string): boolean {
  if (!isObj(v) || v.rankStatus !== status || !RANK_STATUSES.includes(status)) return false;
  const ver = v.verification;
  if (!(isObj(ver) && isBool(ver.nutrition) && isBool(ver.quantities) && isBool(ver.price) && isBool(ver.ranking) && isBool(ver.allVerified))) return false;
  if (!(isObj(v.product) && isStr(v.product.productId) && isObj(v.price) && isStr(v.productId) && Array.isArray(v.warnings))) return false;
  if (!isNullOr(v.nutrition, isObj)) return false;
  if (section === "unrankable") {
    return Array.isArray(v.reasons) && v.reasons.every((r) => isObj(r) && isStr(r.code));
  }
  if (!(isNum(v.rank) && isObj(v.metrics) && isObj(v.computation))) return false;
  return section !== "rankedUnverified" || isStrArray(v.unverifiedReasons);
}

function isResults(r: unknown): boolean {
  if (!isObj(r)) return false;
  const c = r.counts;
  if (!(isStr(r.searchId) && isStr(r.servedFrom) && isStr(r.asOf) && isObj(r.freshness) &&
    isObj(c) && isNum(c.ranked) && isNum(c.rankedUnverified) && isNum(c.unrankable) && isNum(c.total))) return false;
  const sections: [string, string][] = [["ranked", "ranked"], ["rankedUnverified", "ranked_unverified"], ["unrankable", "unrankable"]];
  return sections.every(([key, status]) => {
    const list = r[key];
    return Array.isArray(list) && list.every((i) => isItem(i, key, status));
  });
}

function isSearchBody(v: unknown): boolean {
  return isObj(v) && isSearchSummary(v.search) && isNullOr(v.results, isResults) && isNullOr(v.poll, isPoll) &&
    (v.nextCursor === undefined || isNullOr(v.nextCursor, isStr));
}
function isProductBody(v: unknown): boolean {
  return isObj(v) && isObj(v.product) && isObj(v.price) && isNullOr(v.nutrition, isObj) && isNullOr(v.nutritionFacts, isObj) &&
    Array.isArray(v.priceHistory);
}
function isRecentBody(v: unknown): boolean {
  return isObj(v) && Array.isArray(v.queries) && v.queries.every((q) => isObj(q) && isStr(q.query));
}
function isApiErrorBody(v: unknown): v is ApiError {
  if (!isObj(v) || !isObj(v.error)) return false;
  const e = v.error;
  return isStr(e.code) && isStr(e.message) && typeof e.retryable === "boolean" &&
    (e.retry === undefined || isNullOr(e.retry, isObj)) &&
    (e.capacity === undefined || (isObj(e.capacity) && isStr(e.capacity.reason) && Array.isArray(e.capacity.suggestions) &&
      e.capacity.suggestions.every((q) => isObj(q) && isStr(q.query))));
}

function stripWeak(etag: string): string {
  return etag.startsWith("W/") ? etag.slice(2) : etag;
}

const HTTP_DATE_RE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

function parseRetryAfter(header: string | null, nowMs: number): number | null {
  if (header === null) return null;
  const t = header.trim();
  let ms: number;
  if (/^\d{1,10}$/.test(t)) ms = Number(t) * 1000;
  else if (HTTP_DATE_RE.test(t)) {
    const at = Date.parse(t);
    if (!Number.isFinite(at)) return null;
    ms = at - nowMs;
  } else return null;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, ms));
}

interface CacheEntry { readonly etag: string; readonly body: GetSearchResponse }

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");
  const doFetch: typeof fetch = options.fetch ?? ((...a) => globalThis.fetch(...a));
  const now = options.now ?? (() => Date.now());
  const cache = new Map<string, CacheEntry>();

  function remember(url: string, entry: CacheEntry): void {
    cache.delete(url);
    cache.set(url, entry);
    while (cache.size > ETAG_CACHE_LIMIT) {
      const oldest = cache.keys().next();
      if (oldest.done === true) break;
      cache.delete(oldest.value);
    }
  }

  type Guard = (v: unknown) => boolean;

  async function request<T>(
    method: "GET" | "POST", path: string, body: unknown, guard: Guard, signal: AbortSignal | undefined,
    etagCached: CacheEntry | undefined,
  ): Promise<{ outcome: ApiOutcome<T>; response: Response | null }> {
    const ctl = new AbortController();
    const flags = { timedOut: false };
    const callerAborted = (): boolean => signal?.aborted === true;
    const onAbort = (): void => ctl.abort();
    if (signal?.aborted === true) return { outcome: { kind: "network_error", reason: "aborted" }, response: null };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => { flags.timedOut = true; ctl.abort(); }, REQUEST_TIMEOUT_MS);
    const fail = (): { outcome: ApiOutcome<T>; response: null } => ({
      outcome: { kind: "network_error", reason: callerAborted() ? "aborted" : flags.timedOut ? "timeout" : "offline" },
      response: null,
    });
    const bad = (response: Response | null): { outcome: ApiOutcome<T>; response: Response | null } =>
      ({ outcome: { kind: "network_error", reason: "bad_response" }, response });
    try {
      const headers: Record<string, string> = { Accept: "application/json" };
      if (body !== undefined) headers["Content-Type"] = "application/json";
      if (etagCached !== undefined) headers["If-None-Match"] = etagCached.etag;
      const init: RequestInit = { method, headers, credentials: "omit", signal: ctl.signal };
      if (body !== undefined) init.body = JSON.stringify(body);
      let res: Response;
      try {
        res = await doFetch(baseUrl + path, init);
      } catch {
        return fail();
      }
      const retryAfterMs = parseRetryAfter(res.headers.get("Retry-After"), now());
      const etagHeader = res.headers.get("ETag");
      if (res.status === 304) {
        if (etagCached === undefined) return bad(res);
        if (etagHeader !== null && stripWeak(etagHeader) !== stripWeak(etagCached.etag)) return bad(res);
        return {
          outcome: { kind: "not_modified", body: etagCached.body as unknown as T, etag: etagCached.etag, retryAfterMs },
          response: res,
        };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(await res.text());
      } catch {
        return flags.timedOut || callerAborted() ? fail() : bad(res);
      }
      if (res.status === 200 || res.status === 202) {
        if (!guard(parsed)) return bad(res);
        return {
          outcome: { kind: "ok", status: res.status, body: parsed as T, etag: etagHeader, retryAfterMs },
          response: res,
        };
      }
      if (res.status >= 400 && isApiErrorBody(parsed)) {
        return { outcome: { kind: "api_error", status: res.status, error: parsed.error, retryAfterMs }, response: res };
      }
      return bad(res);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async function plain<T>(method: "GET" | "POST", path: string, body: unknown, guard: Guard, signal?: AbortSignal): Promise<ApiOutcome<T>> {
    try {
      return (await request<T>(method, path, body, guard, signal, undefined)).outcome;
    } catch {
      return { kind: "network_error", reason: "bad_response" };
    }
  }

  return {
    createSearch(body, signal) {
      return plain<CreateSearchResponse>("POST", "/api/searches", body, isSearchBody, signal);
    },
    async getSearch(searchId, opts: GetSearchOptions = {}, signal) {
      if (!SEARCH_ID_RE.test(searchId)) return { kind: "network_error", reason: "bad_response" };
      const qs = new URLSearchParams();
      if (opts.limit !== undefined) qs.set("limit", String(opts.limit));
      if (opts.section !== undefined) qs.set("section", opts.section);
      if (opts.cursor !== undefined) qs.set("cursor", opts.cursor);
      const q = qs.toString();
      const path = `/api/searches/${encodeURIComponent(searchId)}${q === "" ? "" : `?${q}`}`;
      const url = baseUrl + path;
      try {
        const { outcome } = await request<GetSearchResponse>("GET", path, undefined, isSearchBody, signal, cache.get(url));
        if (outcome.kind === "ok" && outcome.status === 200 && outcome.etag !== null) {
          remember(url, { etag: outcome.etag, body: outcome.body });
        } else if (outcome.kind !== "not_modified") {
          cache.delete(url); // never keep an entry that did not just validate; errors are never cached
        }
        return outcome;
      } catch {
        return { kind: "network_error", reason: "bad_response" };
      }
    },
    async getProduct(productId, signal) {
      if (!PRODUCT_ID_RE.test(productId) || productId.length > 160) return { kind: "network_error", reason: "bad_response" };
      return plain<GetProductResponse>("GET", `/api/products/${encodeURIComponent(productId)}`, undefined, isProductBody, signal);
    },
    recentQueries(signal) {
      return plain<RecentQueriesResponse>("GET", "/api/recent-queries", undefined, isRecentBody, signal);
    },
  };
}
