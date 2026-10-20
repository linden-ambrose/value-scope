// Typed public-API client (M7). Never throws: every call resolves to an ApiOutcome. No credentials, no cookies,
// no custom auth headers. ETag cache is in-memory, per client instance, keyed by the exact request URL.
import type {
  ApiClient, ApiError, ApiOutcome, ContactAcceptedResponse, ContactStatusResponse, CreateSearchResponse, GetProductResponse, GetSearchOptions, GetSearchResponse,
  MetricRankingQuery, MetricRankingResponse, MetricRegistryResponse, SearchNutrientsResponse,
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
/** Route-level id checks (the same patterns the client enforces before any request). */
export const isSearchId = (s: string): boolean => SEARCH_ID_RE.test(s);
export const isProductId = (s: string): boolean => s.length <= 160 && PRODUCT_ID_RE.test(s);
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
    Array.isArray(v.priceHistory) &&
    (v.nutrients === undefined || (Array.isArray(v.nutrients) && v.nutrients.every(isNutrientView))) &&
    (v.label === undefined || isLabelView(v.label));
}
function isApiErrorBody(v: unknown): v is ApiError {
  if (!isObj(v) || !isObj(v.error)) return false;
  const e = v.error;
  return isStr(e.code) && isStr(e.message) && typeof e.retryable === "boolean" &&
    (e.retry === undefined || isNullOr(e.retry, isObj)) &&
    (e.capacity === undefined || (isObj(e.capacity) && isStr(e.capacity.reason) && Array.isArray(e.capacity.suggestions) &&
      e.capacity.suggestions.every((q) => isObj(q) && isStr(q.query))));
}

const OPERAND_KEY_RE = /^[a-z][a-z0-9_]{0,63}$/;
const DIRECTIONS = ["higher_is_better", "lower_is_better"];
const VERIFICATIONS = ["verified", "unverified", "estimated"];
const isDirection = (v: unknown): boolean => isStr(v) && DIRECTIONS.includes(v);
const isNullOrFinite = (v: unknown): boolean => v === null || isNum(v);

function isRegistryBody(v: unknown): boolean {
  if (!isObj(v)) return false;
  const arr = (a: unknown, f: (x: Json) => boolean): boolean => Array.isArray(a) && a.every((x) => isObj(x) && f(x));
  return arr(v.nutrients, (n) => isStr(n.key) && OPERAND_KEY_RE.test(n.key) && isStr(n.label) && isStr(n.unit)) &&
    arr(v.operands, (o) => isStr(o.key) && OPERAND_KEY_RE.test(o.key) && isStr(o.label)) &&
    arr(v.presets, (p) => isStr(p.id) && isStr(p.label) && isStr(p.numerator) && isStr(p.denominator) && isDirection(p.direction)) &&
    isStrArray(v.currencies);
}

function isMetricOperand(o: unknown): boolean {
  return isObj(o) && (o.role === "numerator" || o.role === "denominator") && isStr(o.key) && isNullOrFinite(o.amount) &&
    isStr(o.unit) && isNullOr(o.verification, (x) => isStr(x) && VERIFICATIONS.includes(x)) && isNullOr(o.basis, isStr) &&
    isNullOr(o.source, isStr);
}
function isMetricItem(v: unknown, status: "ranked" | "unrankable"): boolean {
  if (!isObj(v) || v.status !== status) return false;
  const p = v.product;
  if (!(isStr(v.productId) && isObj(p) && isNullOr(p.title, isStr) && isNullOr(p.asin, isStr) && isNullOr(p.productUrl, isStr) &&
    isNullOr(p.imageUrl, isStr) && isNullOr(p.brand, isStr))) return false;
  if (!(isNullOr(v.rank, isNum) && isNullOrFinite(v.value) && isStr(v.unit) &&
    isNullOr(v.verification, (x) => isStr(x) && VERIFICATIONS.includes(x)))) return false;
  if (!(Array.isArray(v.operands) && v.operands.every(isMetricOperand))) return false;
  if (!(Array.isArray(v.reasons) && v.reasons.every((r) => isObj(r) && isStr(r.code) && isStr(r.message)))) return false;
  return status === "ranked" ? isNum(v.rank) && isNum(v.value) : v.value === null && v.rank === null && v.reasons.length > 0;
}
function isMetricRankingBody(v: unknown): boolean {
  if (!isObj(v) || !isObj(v.metric) || !isObj(v.counts)) return false;
  const m = v.metric;
  const c = v.counts;
  return isStr(v.searchId) && isStr(m.numerator) && isStr(m.denominator) && isDirection(m.direction) && isStr(m.unit) && isStr(m.label) &&
    isStr(v.computedAt) && isNum(c.ranked) && isNum(c.unrankable) && isNum(c.total) &&
    Array.isArray(v.ranked) && v.ranked.every((i) => isMetricItem(i, "ranked")) &&
    Array.isArray(v.unrankable) && v.unrankable.every((i) => isMetricItem(i, "unrankable")) &&
    Array.isArray(v.notices) && v.notices.every((n) => isObj(n) && isStr(n.code) && isStr(n.message));
}

const isCount = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
function isSearchNutrientsBody(v: unknown): boolean {
  return isObj(v) && isStr(v.searchId) && isCount(v.totalProducts) && isCount(v.eligibleProducts) &&
    isCount(v.consideredProducts) && isBool(v.truncated) &&
    v.consideredProducts <= v.totalProducts && v.eligibleProducts <= v.consideredProducts &&
    Array.isArray(v.nutrients) && v.nutrients.every((n) => isObj(n) && isStr(n.key) && OPERAND_KEY_RE.test(n.key) && isNum(n.products));
}
const NUTRIENT_STATES = ["present", "zero", "trace", "unavailable", "invalid", "unmapped"];
function isNutrientView(n: unknown): boolean {
  return isObj(n) && isStr(n.key) && isStr(n.state) && NUTRIENT_STATES.includes(n.state) && isNullOrFinite(n.amount) &&
    isNullOr(n.unit, isStr) && isBool(n.approximate);
}
const LABEL_STATES = ["label_usable", "label_unusable", "no_label", "extraction_unavailable"];
function isLabelView(l: unknown): boolean {
  if (!isObj(l)) return false;
  const s = l.serving;
  return isStr(l.state) && LABEL_STATES.includes(l.state) && isBool(l.eligible) && isStrArray(l.reasons) && isStrArray(l.warnings) &&
    l.verified === false && isNullOr(l.basis, isStr) &&
    isNullOr(s, (x) => isObj(x) && isNullOrFinite(x.amount) && isNullOr(x.unit, isStr) && isNullOr(x.householdText, isStr) && isNullOrFinite(x.servingsPerContainer)) &&
    Array.isArray(l.nutrients) && l.nutrients.every(isNutrientView);
}

/** M36 contact: GET /api/contact exposes only a boolean; POST success must say accepted:true with a request id. */
export const isContactStatusBody = (v: unknown): boolean => isObj(v) && isBool(v.available);
export const isContactAcceptedBody = (v: unknown): boolean => isObj(v) && v.accepted === true && isStr(v.requestId);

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
    getMetricRegistry(signal) {
      return plain<MetricRegistryResponse>("GET", "/api/metrics/registry", undefined, isRegistryBody, signal);
    },
    async getMetricRanking(searchId: string, query: MetricRankingQuery, signal) {
      const bad: ApiOutcome<MetricRankingResponse> = { kind: "network_error", reason: "bad_response" };
      if (!SEARCH_ID_RE.test(searchId)) return bad;
      if (!OPERAND_KEY_RE.test(query.numerator) || !OPERAND_KEY_RE.test(query.denominator)) return bad;
      if (query.direction !== undefined && !DIRECTIONS.includes(query.direction)) return bad;
      if (query.limit !== undefined && !(Number.isInteger(query.limit) && query.limit >= 1 && query.limit <= 100)) return bad;
      const qs = new URLSearchParams();
      qs.set("numerator", query.numerator);
      qs.set("denominator", query.denominator);
      if (query.direction !== undefined) qs.set("direction", query.direction);
      if (query.limit !== undefined) qs.set("limit", String(query.limit));
      return plain<MetricRankingResponse>(
        "GET", `/api/searches/${encodeURIComponent(searchId)}/metrics?${qs.toString()}`, undefined, isMetricRankingBody, signal,
      );
    },
    async getSearchNutrients(searchId: string, signal) {
      if (!SEARCH_ID_RE.test(searchId)) return { kind: "network_error", reason: "bad_response" };
      return plain<SearchNutrientsResponse>(
        "GET", `/api/searches/${encodeURIComponent(searchId)}/nutrients`, undefined, isSearchNutrientsBody, signal,
      );
    },
    getContactStatus(signal) {
      return plain<ContactStatusResponse>("GET", "/api/contact", undefined, isContactStatusBody, signal);
    },
    sendContact(body, signal) {
      return plain<ContactAcceptedResponse>("POST", "/api/contact", body, isContactAcceptedBody, signal);
    },
  };
}
