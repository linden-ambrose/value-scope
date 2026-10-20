// M6 public handlers (data-contracts.md section 14, queue-lifecycle.md sections 2, 3, 9, 15). F1 at the boundary: nothing
// here can reach a SearchProvider / NutritionProvider (none is in HttpAppDeps); reads never write ledger rows. Every body is
// built field by field (mapper / toPublicResult / the explicit product projection below); no stored row is serialised.
import {
  AVAILABILITY_STATES, IDENTITY_CONFIDENCES, MARKETPLACES, MATCH_CONFIDENCES, MATCH_METHODS, NUTRIENT_BASIS_KINDS,
  NUTRITION_SOURCES, UNITS,
} from "@valuescope/contracts";
import type {
  CapacityReason, CreateSearchResponse, CurrencyCode, EpochMs, ExtractionMethod, FreshnessState, FreshnessWindow, GetProductResponse,
  GetSearchResponse, IsoTimestamp, MatchConfidence, MatchMethod, NutritionSource, PollHint, ProductId, PublicField, RankedSearchResult,
  ProductNutrientView, RecentQuery, SearchId, SearchSummary,
} from "@valuescope/contracts";
import { readJsonBody } from "../api/body";
import {
  pagesAllowedForPublic, validateCreateSearchRequest, validateGetSearchQuery, type CreateSearchValue, type GetSearchValue, type SearchSection,
} from "../api/validate";
import { DbError } from "../db/core";
import { readNutrientRows, type ReadNutrientRows } from "../db/nutrient-rows";
import { getProductDetail, type ProductDetail } from "../db/ingest";
import { readLabelUsableIds } from "../db/label-evidence";
import { readProductLabel } from "../db/label-view-read";
import { toProductLabelView } from "./label-view";
import { readMaterialisedResult } from "../db/nutrition";
import { gateMaterialisedResult } from "../domain/label-eligibility";
import {
  anyPageFetchedEmpty, createSearchAndJob, getSearch, incrementRateCounter, lookupCache, markJobEnqueued, readQueryClass, recordCacheHit,
  type SearchView,
} from "../db/search";
import { decideCapacity, deriveCapacityResetsAt, reservationUnits } from "../domain/budget";
import { classifyFreshness, effectiveSearchWindow, toPublicResult } from "../domain/freshness";
import { queryKey, searchKey } from "../domain/query";
import type { SearchAdvanceMessage } from "../internal/queue";
import type { IdempotencyKey, JobId } from "@valuescope/contracts";
import type { HttpAppDeps } from "./app-deps";
import { computeCapacityOutcome, usageKnown, type CapacityOutcome, type CapacityViewInput } from "./capacity-view";
import { alertSaltMissing } from "./admin-auth";
import { clientBucket, nextUtcMidnight, utcDayKey } from "./client-key";
import type { CapacityView, HandlerResult, PublicJobFacts } from "./contracts";
import { buildEtag, failedEtagToken, ifNoneMatchMatches, labelGateEtagToken, retryEtagToken, type EtagF } from "./etag";
import { errorResult, jsonResult, NO_STORE } from "./headers";

export interface Ctx {
  readonly deps: HttpAppDeps;
  readonly requestId: string;
  readonly now: EpochMs;
}

type BudgetReason = Exclude<CapacityReason, "low_demand">;
const FRESH_VIEW: CapacityView = Object.freeze({ reason: null, resetsAt: null, etagClass: "0" });
const NO_CAPACITY: CapacityOutcome = Object.freeze({ view: FRESH_VIEW, staleReason: null });
const TERMINAL = new Set(["complete", "partial", "failed"]);
const PUBLIC_CACHE = "public, max-age=60";
const SUGGESTIONS_MAX = 10;
const RECENT_MAX = 20;
/** queue-lifecycle.md section 9: nutrition deadline 30 min after the listing (giveUpAfter while enriching). */
const NUTRITION_DEADLINE_MS = 30 * 60_000;
const DEFAULT_GET: GetSearchValue = { limit: 25 };

const iso = (ms: number): IsoTimestamp => new Date(ms).toISOString() as IsoTimestamp;
const isTerminal = (v: SearchView): boolean => TERMINAL.has(v.status);

// ------------------------------------------------------------------------------------------------ served list, F and C

interface Served {
  readonly id: string;
  readonly from: "this_search" | "previous_search";
  readonly asOf: number;
  readonly productsTotal: number;
  readonly hasBlob: boolean;
}

/** GET semantics (section 14): while queued/fetching with a previous list, the previous blob; else this search's. */
function servedOf(v: SearchView): Served | null {
  if ((v.status === "queued" || v.status === "fetching") && v.previous !== null) {
    return { id: v.previous.searchId, from: "previous_search", asOf: v.previous.asOf, productsTotal: v.previous.productsTotal, hasBlob: true };
  }
  if (v.asOf !== null) return { id: v.searchId, from: "this_search", asOf: v.asOf, productsTotal: v.productsTotal, hasBlob: v.payloadJson !== null };
  return null;
}

interface Classified {
  readonly served: Served | null;
  readonly window: FreshnessWindow | null;
  readonly f: FreshnessState | null;
  readonly cap: CapacityOutcome;
}

/**
 * Rule SX window. `fetched_empty` with products_total > 0 can only come from a multi-page request (R6; a single-page empty
 * search has products_total = 0), so the page read happens only then: a 1-page search classifies from its one row.
 */
async function windowOf(deps: HttpAppDeps, v: SearchView, s: Served): Promise<FreshnessWindow> {
  let anyEmpty = false;
  if (s.productsTotal > 0 && v.pagesRequested > 1) {
    anyEmpty = s.from === "this_search" && v.pages !== null ? v.pages.some((p) => p.state === "fetched_empty") : await anyPageFetchedEmpty(deps.db, s.id);
  }
  return effectiveSearchWindow(deps.freshness, { productsTotal: s.productsTotal, anyPageFetchedEmpty: anyEmpty });
}

/** C: read budget_periods + runtime_flags (+ the query class) ONLY when F is stale/expired and no refresh is in flight. */
async function capacityFor(ctx: Ctx, v: SearchView, f: FreshnessState | null, refreshInFlight: boolean): Promise<CapacityOutcome> {
  if ((f !== "stale" && f !== "expired") || refreshInFlight) return NO_CAPACITY;
  const { deps, now } = ctx;
  const state = await deps.readRepo.readCapacityState(now).catch(() => null); // unreadable => fail closed in capacity-view
  const stats = await deps.queryStats(queryKey(v.marketplace, v.queryNormalized)).catch(() => null);
  let curated = stats?.curated === true;
  if (stats === null) curated = await readQueryClass(deps.db, v.searchId).then((c) => c === "curated").catch(() => false);
  const input = {
    freshness: f,
    capacity: state,
    configScrapingEnabled: deps.scrapingConfigEnabled,
    now,
    curated,
    requestsSinceScrape: stats?.requestsSinceScrape ?? 0,
    units: reservationUnits(v.pagesRequested, deps.budget.recordsPerPageEstimate),
    refreshInFlight,
    config: deps.budget,
  };
  const i: CapacityViewInput = input;
  return computeCapacityOutcome(i);
}

async function classify(ctx: Ctx, v: SearchView, pre?: CapacityOutcome): Promise<Classified> {
  const served = servedOf(v);
  if (served === null) return { served, window: null, f: null, cap: NO_CAPACITY };
  const window = await windowOf(ctx.deps, v, served);
  const f = classifyFreshness(served.asOf as EpochMs, ctx.now, window);
  const cap = pre ?? (await capacityFor(ctx, v, f, served.from === "previous_search"));
  return { served, window, f, cap };
}

const etagF = (f: FreshnessState | null): EtagF => f ?? "none";

/** Failed and non-terminal searches read their job row (one PK read); terminal-succeeded searches never do. */
const needsJob = (v: SearchView): boolean => !isTerminal(v) || v.status === "failed";

/**
 * ETag R token (etag.ts): derived from the SAME mapper output the body carries (SearchSummary.failure.retryAfter for a
 * failed search, SearchSummary.retry for a non-terminal one), so a 304 can never hide a changed reset or retry block.
 */
function retryTokenOf(ctx: Ctx, v: SearchView, c: Classified, job: PublicJobFacts | null): string | undefined {
  if (!needsJob(v)) return undefined;
  const s = ctx.deps.mapper.toSearchSummary({
    view: v, job, now: ctx.now, freshness: c.f, capacity: c.cap.view, suggestions: [], servedFrom: c.served?.from ?? null, policy: ctx.deps.freshness,
  });
  if (v.status === "failed") return failedEtagToken(s.failure?.retryAfter ?? null);
  const r = s.retry;
  return retryEtagToken(r === null ? null : {
    attempt: r.attempt, maxAttempts: r.maxAttempts, nextRetryAt: r.nextRetryAt, lastError: r.lastError === null ? null : { code: r.lastError.code, at: r.lastError.at },
  });
}

/**
 * M29 E2 label gate input: label_usable product ids of the served search, read ONLY when a stored blob will be served (the
 * same condition buildSearch uses). null => no blob served (no gate, no G token).
 */
interface LabelGateRead { readonly usable: ReadonlySet<string>; readonly token: string }
async function labelGateOf(ctx: Ctx, c: Classified): Promise<LabelGateRead | null> {
  if (c.served === null || !c.served.hasBlob || c.window === null) return null;
  const ids = await readLabelUsableIds(ctx.deps.db, c.served.id);
  return { usable: new Set(ids), token: labelGateEtagToken(ids) };
}

/** The one ETag builder for GET/304 and the full body: same F, C, R, G, cursor offset and low_demand flag on both paths. */
function etagOf(ctx: Ctx, v: SearchView, q: GetSearchValue, c: Classified, job: PublicJobFacts | null, gate: LabelGateRead | null): string {
  const off = q.cursor === undefined ? undefined : (decodeCursor(q.cursor) ?? undefined);
  const r = retryTokenOf(ctx, v, c, job);
  return buildEtag({
    searchId: v.searchId, version: v.version, limit: q.limit, section: q.section, f: etagF(c.f), c: c.cap.view.etagClass,
    ...(off === undefined ? {} : { cursorOffset: off }), lowDemand: c.cap.staleReason === "low_demand", ...(r === undefined ? {} : { r }),
    ...(gate === null ? {} : { g: gate.token }),
  });
}

function cacheControlOf(v: SearchView, c: Classified): string {
  return isTerminal(v) && c.f === "fresh" && c.cap.view.reason === null ? PUBLIC_CACHE : NO_STORE;
}

function pollOf(ctx: Ctx, v: SearchView, job: PublicJobFacts | null): PollHint | null {
  if (isTerminal(v)) return null;
  const now = ctx.now as number;
  const age = now - (v.requestedAt as number);
  const intervalMs = v.status === "enriching" ? 3000 : age < 30_000 ? 3000 : age < 180_000 ? 5000 : 10_000;
  let giveUp = job !== null ? (job.deadlineAt as number) : (v.requestedAt as number) + ctx.deps.jobDeadlineMs;
  if (v.status === "enriching" && v.asOf !== null) giveUp = Math.max(giveUp, (v.asOf as number) + NUTRITION_DEADLINE_MS);
  return { intervalMs, nextPollAfter: iso(now + intervalMs), giveUpAfter: iso(giveUp) };
}

// ------------------------------------------------------------------------------------------------ pagination

const CURSOR_RE = /^o(0|[1-9][0-9]{0,6})$/;
/** Opaque cursor `o<offset>` (valid only with `section`); null when malformed. */
export function decodeCursor(c: string | undefined): number | null {
  if (c === undefined) return 0;
  const m = CURSOR_RE.exec(c);
  return m === null ? null : Number(m[1]);
}

function paginate(r: RankedSearchResult, q: GetSearchValue): { results: RankedSearchResult; nextCursor: string | null } {
  const section: SearchSection | undefined = q.section;
  const offset = decodeCursor(q.cursor) ?? 0;
  const cut = <T>(name: SearchSection, xs: readonly T[]): T[] => {
    if (section === undefined) return xs.slice(0, q.limit);
    return name === section ? xs.slice(offset, offset + q.limit) : [];
  };
  const len = section === undefined ? 0 : r[section].length;
  const nextCursor = section !== undefined && offset + q.limit < len ? `o${offset + q.limit}` : null;
  return {
    results: {
      searchId: r.searchId, sourceSearchId: r.sourceSearchId, servedFrom: r.servedFrom, staleReason: r.staleReason, rankingVersion: r.rankingVersion,
      computedAt: r.computedAt, asOf: r.asOf, freshness: r.freshness,
      counts: { ranked: r.counts.ranked, rankedUnverified: r.counts.rankedUnverified, unrankable: r.counts.unrankable, total: r.counts.total },
      ranked: cut("ranked", r.ranked),
      rankedUnverified: cut("rankedUnverified", r.rankedUnverified),
      unrankable: cut("unrankable", r.unrankable),
    },
    nextCursor,
  };
}

// ------------------------------------------------------------------------------------------------ shared search body

async function suggestionsOf(ctx: Ctx, n: number): Promise<RecentQuery[]> {
  const rows = await ctx.deps.readRepo.listRecentQueries(n);
  return rows.slice(0, n).map((r) => ({ query: r.query, marketplace: r.marketplace, lastRequestedAt: iso(r.lastRequestedAt as number), requestCount: r.requestCount }));
}

interface BuiltSearch {
  readonly body: GetSearchResponse;
  readonly etag: string;
  readonly cacheControl: string;
  readonly retryAfter: number | null;
}

/** The single builder behind POST and GET, so the two SearchSummary values always agree. `v` must carry pages. */
async function buildSearch(ctx: Ctx, v: SearchView, q: GetSearchValue, c: Classified): Promise<BuiltSearch> {
  const { deps } = ctx;
  const job = needsJob(v) ? await deps.readRepo.readPublicJob(v.searchId) : null;
  const suggestions = c.cap.view.reason !== null ? await suggestionsOf(ctx, SUGGESTIONS_MAX) : [];
  const search = deps.mapper.toSearchSummary({
    view: v, job, now: ctx.now, freshness: c.f, capacity: c.cap.view, suggestions, servedFrom: c.served?.from ?? null, policy: deps.freshness,
  });
  let results: RankedSearchResult | null = null;
  let nextCursor: string | null = null;
  const gate = await labelGateOf(ctx, c);
  if (c.served !== null && c.served.hasBlob && c.window !== null && gate !== null) {
    const stored = await readMaterialisedResult(deps.db, c.served.id);
    if (stored !== null) {
      // M29 E2 gate at read time (also for blobs materialised before M29); counts / sections are derived by toPublicResult.
      const m = gateMaterialisedResult(stored, gate.usable);
      const full = toPublicResult(m, {
        now: ctx.now, policy: deps.freshness, searchId: v.searchId as SearchId, sourceSearchId: c.served.id as SearchId,
        servedFrom: c.served.from, effectiveSearchWindow: c.window, staleReason: c.cap.staleReason,
      });
      const p = paginate(full, q);
      results = p.results;
      nextCursor = p.nextCursor;
    }
  }
  const poll = pollOf(ctx, v, job);
  return {
    body: { search, results, nextCursor, poll },
    etag: etagOf(ctx, v, q, c, job, gate),
    cacheControl: cacheControlOf(v, c),
    retryAfter: poll === null ? null : Math.ceil(poll.intervalMs / 1000),
  };
}

function createBody(b: BuiltSearch): CreateSearchResponse {
  return { search: b.body.search, results: b.body.results, poll: b.body.poll };
}

// ------------------------------------------------------------------------------------------------ GET /api/searches/{id}

export async function handleGetSearch(ctx: Ctx, request: Request, searchId: string, url: URL): Promise<HandlerResult> {
  const { deps, requestId } = ctx;
  const vq = validateGetSearchQuery(url.searchParams);
  if (!vq.ok) return errorResult(vq.code, { requestId, details: vq.details });
  const q = vq.value;
  if (decodeCursor(q.cursor) === null) return errorResult("invalid_request", { requestId, details: [{ field: "cursor", problem: "malformed" }] });

  // Phase 1: ONE row (+ the anyPageFetchedEmpty probe for multi-page lists, + the two capacity rows only when not fresh,
  // + the jobs PK read only for failed / non-terminal searches: the R token, + the label_evidence read only when a stored blob
  // is served: the M29 G token).
  const v1 = await getSearch(deps.db, searchId);
  if (v1 === null) return errorResult("not_found", { requestId });
  const c1 = await classify(ctx, v1);
  const job1 = needsJob(v1) ? await deps.readRepo.readPublicJob(v1.searchId) : null;
  const etag1 = etagOf(ctx, v1, q, c1, job1, await labelGateOf(ctx, c1));
  if (ifNoneMatchMatches(request.headers.get("If-None-Match"), etag1)) {
    const headers: Record<string, string> = { ETag: etag1, "Cache-Control": cacheControlOf(v1, c1) };
    const poll = pollOf(ctx, v1, job1);
    if (poll !== null) headers["Retry-After"] = String(Math.ceil(poll.intervalMs / 1000));
    return { status: 304, headers, body: null };
  }

  // Phase 2: the full view with pages; F/C recomputed only if the row moved between the two reads.
  const v2 = await getSearch(deps.db, searchId, { includePages: true });
  if (v2 === null) return errorResult("not_found", { requestId });
  const same = v2.version === v1.version && v2.status === v1.status;
  const c2 = await classify(ctx, v2, same ? c1.cap : undefined);
  const b = await buildSearch(ctx, v2, q, c2);
  const headers: Record<string, string> = { ETag: b.etag, "Cache-Control": b.cacheControl };
  if (b.retryAfter !== null) headers["Retry-After"] = String(b.retryAfter);
  return { status: 200, headers, body: b.body };
}

/** The current SearchSummary of one search (same builder as POST/GET), or null when the search does not exist. */
export async function readSearchSummary(ctx: Ctx, searchId: string): Promise<SearchSummary | null> {
  const v = await getSearch(ctx.deps.db, searchId, { includePages: true });
  if (v === null) return null;
  const c = await classify(ctx, v);
  return (await buildSearch(ctx, v, DEFAULT_GET, c)).body.search;
}

// ------------------------------------------------------------------------------------------------ POST /api/searches

async function respondWith(ctx: Ctx, searchId: string, status: 200 | 202, pre?: CapacityOutcome): Promise<HandlerResult> {
  const v = await getSearch(ctx.deps.db, searchId, { includePages: true });
  if (v === null) return errorResult("service_unavailable", { requestId: ctx.requestId, nowMs: ctx.now });
  const c = await classify(ctx, v, pre);
  const b = await buildSearch(ctx, v, DEFAULT_GET, c);
  return jsonResult(status, createBody(b));
}

async function respondView(ctx: Ctx, v: SearchView, c: Classified): Promise<HandlerResult> {
  return jsonResult(200, createBody(await buildSearch(ctx, v, DEFAULT_GET, c)));
}

/** Create-path capacity gate (kill switch -> boundary -> headroom) for an uncached key; read-only. Null = admitted. */
async function createGate(ctx: Ctx, curated: boolean, pages: number): Promise<{ reason: BudgetReason; resetsAt: IsoTimestamp | null } | null> {
  const { deps, now } = ctx;
  const s = await deps.readRepo.readCapacityState(now).catch(() => null);
  // Unknown capacity state: fail closed with period_boundary and no invented reset (same convention as capacity-view).
  if (s === null) return { reason: "period_boundary", resetsAt: null };
  const units = reservationUnits(pages, deps.budget.recordsPerPageEstimate);
  const known = usageKnown(s, units);
  const d = decideCapacity({
    now: now as number,
    units,
    queryClass: curated ? "curated" : "public_new",
    switches: { configEnabled: deps.scrapingConfigEnabled, runtimeEnabled: s.scrapingEnabled, externalTrip: s.externalTrip, periodTripped: s.tripped, shadowsDone: s.shadowsDone },
    period: { startsAt: s.startsAt as number, endsAt: s.endsAt as number, ceiling: s.ceiling },
    used: s.used,
    config: deps.budget,
  });
  // Same predicate and order as the read view (capacity-view usageKnown): kill switch / boundary refusals still win, but
  // unknown usage is never admitted and never "allowance used up" => period_boundary with no invented reset.
  if (!known && (d.ok || d.reason === "allowance_exhausted")) return { reason: "period_boundary", resetsAt: null };
  if (d.ok) return null;
  const reason: BudgetReason = d.reason === "low_demand" ? "headroom_reserved" : d.reason;
  return { reason, resetsAt: deriveCapacityResetsAt(reason, now as number, now as number, deps.budget.boundaryGuardMin) };
}

interface CreateInput {
  readonly sKey: string;
  readonly qKey: string;
  readonly queryNormalized: string;
  readonly queryDisplay: string;
  readonly pages: 1 | 2 | 3 | 4 | 5;
  readonly previousSearchId: string | null;
}

/** Per-client limit (H1, standalone) -> H3 -> enqueue. `onRefused` decides what a refused refresh returns. */
async function createAndEnqueue(ctx: Ctx, request: Request, inp: CreateInput, onRateLimited: () => Promise<HandlerResult>): Promise<HandlerResult> {
  const { deps, now } = ctx;
  const cb = await clientBucket(request, deps.ipHashSalt);
  if (cb.saltMissing) alertSaltMissing(deps, "post_searches");
  const counterKey = `ip:${cb.bucket}:${utcDayKey(now as number)}`;
  const windowEnd = nextUtcMidnight(now as number);
  const h1 = await incrementRateCounter(deps.db, { counterKey, increment: 1, windowEnd: windowEnd as EpochMs, limit: deps.dailyClientLimit });
  if (!h1.allowed) return onRateLimited();

  const searchId = deps.ids.searchId();
  const jobId = deps.ids.jobId();
  const created = await createSearchAndJob(deps.db, {
    searchId, jobId, searchKey: inp.sKey, queryKey: inp.qKey, marketplace: "US", queryNormalized: inp.queryNormalized, queryDisplay: inp.queryDisplay,
    pagesRequested: inp.pages, previousSearchId: inp.previousSearchId, now, deadlineAt: ((now as number) + deps.jobDeadlineMs) as EpochMs,
  });
  if (!created.created) return respondWith(ctx, created.active.searchId, 202); // lost the race: attach, never enqueue

  const msg: SearchAdvanceMessage = {
    v: 1,
    type: "search.advance",
    messageId: deps.ids.messageId(),
    idempotencyKey: `search.advance:${jobId}` as IdempotencyKey,
    enqueuedAt: now,
    origin: "api",
    traceId: deps.ids.traceId(),
    resend: 0,
    jobId: jobId as JobId,
    searchId: searchId as SearchId,
    stage: "trigger",
  };
  try {
    await deps.searchProducer.send(msg);
  } catch {
    // queue-lifecycle.md section 3 "Enqueue failure": the job is durable (queued, enqueued_at NULL, wake_at = now + 120 s)
    // and the sweeper re-sends it, so the API answers the SAME 202 as a normal create (no second job; a retried POST
    // attaches). 503 service_unavailable is only for a failed D1 write batch (nothing created; DbError via handleRequest).
    deps.logger.log("http_enqueue_failed", { route: "post_searches" });
    return respondWith(ctx, searchId, 202);
  }
  try {
    await markJobEnqueued(deps.db, jobId, now);
  } catch {
    deps.logger.log("http_mark_enqueued_failed", { route: "post_searches" }); // message is out; the sweeper wake covers it
  }
  return respondWith(ctx, searchId, 202);
}

function rateLimited(ctx: Ctx, untilMs: number): HandlerResult {
  const secs = Math.max(1, Math.ceil((untilMs - (ctx.now as number)) / 1000));
  return errorResult("rate_limited", {
    requestId: ctx.requestId, retryAfterSeconds: secs, nowMs: ctx.now as number,
    retry: { attempt: 1, maxAttempts: 1, nextRetryAt: iso(untilMs), lastError: null },
  });
}

export async function handleCreateSearch(ctx: Ctx, request: Request): Promise<HandlerResult> {
  const { deps, requestId, now } = ctx;
  const body = await readJsonBody(request);
  if (!body.ok) {
    return body.code === "payload_too_large"
      ? errorResult("payload_too_large", { requestId })
      : errorResult("invalid_request", { requestId, details: [{ field: "body", problem: body.problem }] });
  }
  const val = validateCreateSearchRequest(body.value, { maxPages: deps.budget.maxPages });
  if (!val.ok) return errorResult(val.code, { requestId, details: val.details });
  return createSearch(ctx, request, val.value, false);
}

/**
 * The single creation pipeline behind POST /api/searches and the admin curated seed (`run: true`). `curatedHint` is set
 * ONLY by the admin seed, right after it marked the query curated in D1 (the same fact queryStats reads); the gate,
 * limits, dedupe and enqueue rules are identical.
 */
export async function createSearch(ctx: Ctx, request: Request, value: CreateSearchValue, curatedHint: boolean): Promise<HandlerResult> {
  const { deps, requestId, now } = ctx;
  const { queryNormalized, query: queryDisplay, marketplace, pages } = value;
  const sKey = searchKey(marketplace, queryNormalized, pages);
  const qKey = queryKey(marketplace, queryNormalized);
  const hit = { queryKey: qKey, marketplace: "US" as const, queryDisplay, now };

  const lookup = await lookupCache(deps.db, sKey, now);

  // Active run: attach (reserves nothing, no job, no enqueue); throttled popularity write only.
  if (lookup.active !== null) {
    await recordCacheHit(deps.db, hit);
    return respondWith(ctx, lookup.active.searchId, 202);
  }

  const inp: CreateInput = { sKey, qKey, queryNormalized, queryDisplay, pages, previousSearchId: null };

  if (lookup.latestFinished !== null) {
    const prev = await getSearch(deps.db, lookup.latestFinished.searchId, { includePages: true });
    if (prev === null) return errorResult("service_unavailable", { requestId, nowMs: now as number });
    const c = await classify(ctx, prev);
    if (c.f === "fresh") {
      await recordCacheHit(deps.db, hit);
      return respondView(ctx, prev, c);
    }
    if (c.cap.staleReason !== null) {
      // decideRefresh declined (budget or demand reason): serve the labelled previous list, read-only but for H4.
      await recordCacheHit(deps.db, hit);
      return respondView(ctx, prev, c);
    }
    // Refresh admitted. A refused refresh (cooldown / per-client limit) still serves the stale list rather than a 429.
    const serveStale = async (): Promise<HandlerResult> => {
      await recordCacheHit(deps.db, hit);
      return respondView(ctx, prev, c);
    };
    if (lookup.cooldownUntil !== null) return serveStale();
    return createAndEnqueue(ctx, request, { ...inp, previousSearchId: prev.searchId }, serveStale);
  }

  // Uncached key: public_new pages rule, cooldown, kill switch / boundary / headroom (read-only), then H1 and H3.
  const stats = await deps.queryStats(qKey).catch(() => null);
  const curated = curatedHint || stats?.curated === true;
  if (!pagesAllowedForPublic(false, curated, pages)) {
    return errorResult("invalid_request", { requestId, details: [{ field: "pages", problem: "first_query_single_page" }] });
  }
  if (lookup.cooldownUntil !== null) return rateLimited(ctx, lookup.cooldownUntil as number);
  const refused = await createGate(ctx, curated, pages);
  if (refused !== null) {
    const suggestions = await suggestionsOf(ctx, SUGGESTIONS_MAX);
    return errorResult("search_capacity_reached", {
      requestId, nowMs: now as number, capacity: { reason: refused.reason, resetsAt: refused.resetsAt, suggestions },
    });
  }
  return createAndEnqueue(ctx, request, inp, async () => rateLimited(ctx, nextUtcMidnight(now as number)));
}

// ------------------------------------------------------------------------------------------------ GET /api/products/{id}

function oneOf<T extends string>(values: readonly T[], v: unknown): T | null {
  return typeof v === "string" && (values as readonly string[]).includes(v) ? (v as T) : null;
}

const METHOD_TO_EXTRACTION: Readonly<Record<MatchMethod, ExtractionMethod>> = {
  listing_embedded: "structured_field", barcode_exact: "barcode_exact", fuzzy_title_brand: "fuzzy_match", label_extraction: "text_parse",
};

/**
 * Explicit allowlist projection of H16. Never copied: nutrition/match ids, matcher version, gtin, asin source, packaging,
 * label/extraction internals. `sourceRef` and provenance `ref` are null (no source identifiers on this route).
 * DECISION: ProductSummary.page = null and position = 0 (no listing context on a product route).
 * Verified only when the stored match is verified AND not listing_embedded (data-contracts.md section 8).
 */
export function toProductResponse(
  d: ProductDetail, now: EpochMs, deps: Pick<HttpAppDeps, "freshness">, nutrientRows?: ReadNutrientRows | null,
): GetProductResponse {
  const marketplace = oneOf(MARKETPLACES, d.marketplace) ?? "US";
  const product = {
    productId: d.productId as ProductId, marketplace, asin: (d.asin ?? null) as GetProductResponse["product"]["asin"],
    identityConfidence: oneOf(IDENTITY_CONFIDENCES, d.identityConfidence) ?? "low",
    title: d.title, brand: d.brand, imageUrl: d.imageUrl, productUrl: d.productUrl, page: null, position: 0,
  };
  const l = d.latest;
  const priceState = l === null ? "missing" : l.priceState === "verified" ? "verified" : l.priceState === "missing" ? "missing" : "unverified";
  const price: GetProductResponse["price"] = {
    amountMinor: l?.priceMinor ?? null,
    currency: (l?.currency ?? null) as CurrencyCode | null,
    listPriceMinor: l?.listPriceMinor ?? null,
    availability: oneOf(AVAILABILITY_STATES, l?.availability) ?? "unknown",
    state: priceState,
    observedAt: l === null ? null : iso(l.observedAt),
    freshness: l === null ? null : classifyFreshness(l.observedAt as EpochMs, now, deps.freshness.offerPrice),
  };

  let nutrition: GetProductResponse["nutrition"] = null;
  let nutritionFacts: GetProductResponse["nutritionFacts"] = null;
  const n = d.nutrition;
  const source = n === null ? null : oneOf<NutritionSource>(NUTRITION_SOURCES, n.match.source);
  const method = n === null ? null : oneOf<MatchMethod>(MATCH_METHODS, n.match.method);
  const conf = n === null ? null : oneOf<MatchConfidence>(MATCH_CONFIDENCES, n.match.confidence);
  if (n !== null && source !== null && method !== null && conf !== null) {
    const verified = n.match.verified === true && conf === "verified" && source !== "listing_embedded";
    const matchConfidence: MatchConfidence = conf === "verified" && !verified ? "high" : conf;
    const r = n.record;
    const basis = oneOf(NUTRIENT_BASIS_KINDS, r.basisKind);
    nutrition = {
      source, sourceRef: null, method, matchConfidence, matchScore: n.match.score, verified, matchedName: n.match.matchedName, basis,
      proteinGPerBasis: r.proteinG, servingSizeText: r.servingHouseholdText,
      freshness: classifyFreshness(n.match.matchedAt as EpochMs, now, deps.freshness.nutritionMatched),
    };
    // nutrition_records.extraction_method is the label-extraction vocabulary (ocr, vision_model, ...), not ExtractionMethod.
    const extraction = METHOD_TO_EXTRACTION[method];
    const provenance = { source, method: extraction, observedAt: iso(r.fetchedAt), ref: null };
    const field = (v: number | null): PublicField<number> => {
      if (v === null || !Number.isFinite(v)) return { state: "missing", reason: null };
      return verified ? { state: "verified", value: v, provenance: { ...provenance } } : { state: "unverified", value: v, provenance: { ...provenance }, why: "low_match_confidence" };
    };
    const unit = oneOf(UNITS, r.servingUnit);
    const quantity = r.servingAmount !== null && Number.isFinite(r.servingAmount) && r.servingAmount > 0 && unit !== null ? { value: r.servingAmount, unit } : null;
    const serving = quantity !== null || r.servingHouseholdText !== null || r.piecesPerServing !== null
      ? { quantity, householdText: r.servingHouseholdText, piecesPerServing: r.piecesPerServing }
      : null;
    nutritionFacts = {
      basis, serving, proteinG: field(r.proteinG), caloriesKcal: field(r.caloriesKcal), fatG: field(r.fatG), carbsG: field(r.carbsG),
      fiberG: field(r.fiberG), sugarG: field(r.sugarG), sodiumMg: field(r.sodiumMg),
    };
  }
  const priceHistory = d.priceHistory.slice(0, 30).map((h) => ({
    observedAt: iso(h.observedAt), amountMinor: h.priceMinor, currency: (h.currency ?? null) as CurrencyCode | null,
    availability: oneOf(AVAILABILITY_STATES, h.availability) ?? "unknown",
  }));
  const out: GetProductResponse = { product, price, nutrition, nutritionFacts, priceHistory };
  // M15 additive `nutrients`: only when the matched record has per-nutrient TABLE rows (source table|merged); legacy-only
  // records (and stale row sets, which read as legacy_columns) omit the key. Allowlist projection, no ids/source ids.
  if (nutrientRows != null && nutrientRows.source !== "legacy_columns" && nutrientRows.rows.length > 0) {
    out.nutrients = nutrientRows.rows.map((r): ProductNutrientView => ({
      key: r.nutrientKey, state: r.state, amount: r.amount, unit: r.unit, originalName: r.originalName, originalValue: r.originalValue,
      originalUnit: r.originalUnit, approximate: r.qualifier === "approximate", reason: r.note,
    }));
  }
  return out;
}

export async function handleGetProduct(ctx: Ctx, productId: string): Promise<HandlerResult> {
  const d = await getProductDetail(ctx.deps.db, productId);
  if (d === null) return errorResult("not_found", { requestId: ctx.requestId });
  // A nutrient-row read failure degrades to omitting `nutrients`; it must not fail the product route.
  let rows: ReadNutrientRows | null = null;
  if (d.nutrition !== null) {
    try {
      rows = await readNutrientRows(ctx.deps.db, d.nutrition.match.nutritionId);
    } catch (e) {
      // Bounded diagnostic only (route + DbError code): never the message (it may carry SQL), ids or payload. `nutrients` stays omitted.
      ctx.deps.logger.log("http_product_nutrients_read_failed", e instanceof DbError ? { route: "get_product", code: e.code } : { route: "get_product" });
      rows = null;
    }
  }
  const body = toProductResponse(d, ctx.now, ctx.deps, rows);
  // M33 additive `label`: only when a label_evidence row exists. A read failure degrades to omitting it (never fabricated).
  try {
    const lr = await readProductLabel(ctx.deps.db, productId);
    if (lr !== null) body.label = toProductLabelView(lr);
  } catch (e) {
    ctx.deps.logger.log("http_product_label_read_failed", e instanceof DbError ? { route: "get_product", code: e.code } : { route: "get_product" });
  }
  return jsonResult(200, body);
}

// ------------------------------------------------------------------------------------------------ recent queries, health

export async function handleRecentQueries(ctx: Ctx): Promise<HandlerResult> {
  return jsonResult(200, { queries: await suggestionsOf(ctx, RECENT_MAX) });
}

export function handleHealth(ctx: Ctx): HandlerResult {
  return jsonResult(200, { ok: true, time: iso(ctx.now as number), version: ctx.deps.version });
}
