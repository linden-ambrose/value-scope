// M6 admin HTTP layer (data-contracts.md section 14 table; provider-budget.md sections 10 and 17; queue-lifecycle.md recovery).
// Every /api/admin/* request: bearer auth FIRST (admin-auth.ts: 404 while ADMIN_TOKEN is unset, 401/403, 429 lockout),
// then exact route + method (405 + Allow), then a strict body (<= 2,048 bytes, unknown keys rejected). EVERY admin
// response (all statuses) carries `Cache-Control: no-store` and `Vary: Authorization`. Errors are the sanitised envelope
// (no stack, no SQL); the token/Authorization header is never logged, echoed or alerted.
// F1: no route here wires a transport or calls a provider directly. The only provider-capable path is late-ingest, through
// the injected deps.lateIngestDeps(signal) into the gated M5 library (production: deny transport while unwired).
// failJob(..., null) is reachable from this layer ONLY through db/admin.adminCancelSearch.
import {
  NUTRITION_LOOKUP_STATUSES, SEARCH_STATUSES, type AdminBudgetSummary, type AdminStatsResponse, type CancelSearchResponse, type EpochMs,
  type NutritionLookupStatus, type SearchStatus,
} from "@valuescope/contracts";
import { readJsonBody } from "../api/body";
import { parseSearchId, validateAdminScrapingBody, type ValidationDetailItem } from "../api/validate";
import { adminCancelSearch, markQueryCurated, setScrapingFlag } from "../db/admin";
import { createReadRepo } from "../db/read";
import { DbError } from "../db/core";
import {
  clearExternalTrip, ensurePeriod, l2Summary, manualReconcile, readFlags, resolveUncertain, seed, setExternalTrip, tripPeriod, untripPeriod,
  type BudgetSummary,
} from "../db/ledger";
import { periodKey as periodKeyOf } from "../domain/budget";
import { queryKey } from "../domain/query";
import { adminLateIngest, type LateIngestResult } from "../queue/late-ingest";
import { evaluateEffectiveSwitch, evaluateLiveGate } from "../stages/gate";
import { createD1RunStore } from "../stages/run-store";
import { authenticateAdmin } from "./admin-auth";
import {
  validateEmptyBody, validateQuerySeedBody, validateReconcileBody, validateResolveBody, validateSeedBody, validateTripBody, type Valid,
} from "./admin-validate";
import type { HttpAppDeps } from "./app-deps";
import type { HandlerResult } from "./contracts";
import { createSearch, readSearchSummary } from "./handlers-public";
import { errorResult, jsonResult, NO_STORE, toResponse } from "./headers";

export interface AdminCtx {
  readonly deps: HttpAppDeps;
  readonly requestId: string;
  readonly now: EpochMs;
}

/** Stable, non-secret audit label for library calls (never derived from the token). */
export const ADMIN_ACTOR = "admin";
/** queue/nutrition-consumer.ts BUDGETS.usda_fdc.limit (USDA 800/hour). NEEDS: export it there; duplicated here until then. */
export const USDA_HOURLY_BUDGET = 800;
/** Budget mutation response (documented addition): `changed:false` on a replay; `budget` is the fresh AdminBudgetSummary. */
export interface AdminBudgetOpResponse { changed: boolean; budget: AdminBudgetSummary }
export interface AdminScrapingResponse { enabled: boolean; changed: boolean; effective: boolean; blockedBy: string[] }
export interface AdminLateIngestResponse { outcome: LateIngestResult["kind"]; countedUnits?: number; reason?: string }
export interface AdminQuerySeedResponse { query: string; marketplace: string; curated: true; changed: boolean }

/**
 * The search's job id + snapshot id (one PK read on the UNIQUE idempotency key, same statement shape as db/admin.ts).
 * NEEDS (data-developer): move to db/read.ts as `readSearchJobRef`; no repo function returns these ids today.
 */
export const JOB_REF_SQL = "SELECT job_id, snapshot_id FROM jobs WHERE idempotency_key = 'search_fetch:' || ?1";

const ADMIN_HEADERS = { "Cache-Control": NO_STORE, Vary: "Authorization" } as const;

/** Final admin response: no-store + Vary: Authorization on every status, whatever the handler set. */
export function adminResponse(r: HandlerResult, requestId: string): Response {
  return toResponse({ status: r.status, headers: { ...r.headers, ...ADMIN_HEADERS }, body: r.body }, requestId);
}

export async function handleAdmin(request: Request, ctx: AdminCtx): Promise<Response> {
  let r: HandlerResult;
  try {
    r = await dispatch(request, ctx);
  } catch (e) {
    r = failure(e, ctx);
  }
  return adminResponse(r, ctx.requestId);
}

function failure(e: unknown, ctx: AdminCtx): HandlerResult {
  try {
    ctx.deps.logger.log("admin_error", { kind: e instanceof DbError ? `db_${e.code}` : "exception" });
  } catch {
    /* logging never breaks a response */
  }
  const { requestId, now } = ctx;
  if (e instanceof DbError && e.code === "invalid_input") return errorResult("invalid_request", { requestId, details: [{ field: "body", problem: "rejected" }] });
  if (e instanceof DbError && (e.code === "unavailable" || e.code === "corrupt_state")) return errorResult("service_unavailable", { requestId, nowMs: now as number });
  return errorResult("internal_error", { requestId });
}

// ------------------------------------------------------------------------------------------------ dispatch

type Route = { readonly method: "GET" | "POST"; readonly run: (request: Request, ctx: AdminCtx) => Promise<HandlerResult> };

const STATIC: Readonly<Record<string, Route>> = {
  "/api/admin/stats": { method: "GET", run: (_r, c) => handleStats(c) },
  "/api/admin/budget": { method: "GET", run: (_r, c) => handleBudget(c) },
  "/api/admin/budget/seed": { method: "POST", run: handleSeed },
  "/api/admin/budget/reconcile": { method: "POST", run: handleReconcile },
  "/api/admin/budget/resolve": { method: "POST", run: handleResolve },
  "/api/admin/budget/trip": { method: "POST", run: (r, c) => handleTrip(r, c, true) },
  "/api/admin/budget/untrip": { method: "POST", run: (r, c) => handleTrip(r, c, false) },
  "/api/admin/scraping": { method: "POST", run: handleScraping },
  "/api/admin/queries/seed": { method: "POST", run: handleQuerySeed },
};

const SEARCH_ACTION_RE = /^\/api\/admin\/searches\/([^/]+)\/(cancel|late-ingest)$/;

async function dispatch(request: Request, ctx: AdminCtx): Promise<HandlerResult> {
  const { deps, requestId, now } = ctx;
  const auth = await authenticateAdmin(request, deps, now);
  if (!auth.ok) {
    if (auth.code === "rate_limited") {
      return errorResult("rate_limited", {
        requestId, retryAfterSeconds: auth.retryAfterSeconds, nowMs: now as number,
        retry: { attempt: 1, maxAttempts: 1, nextRetryAt: new Date(auth.untilMs).toISOString() as never, lastError: null },
      });
    }
    return errorResult(auth.code, { requestId });
  }

  const path = new URL(request.url).pathname;
  const stat = STATIC[path];
  if (stat !== undefined) {
    if (request.method !== stat.method) return errorResult("method_not_allowed", { requestId, allow: [stat.method] });
    return stat.run(request, ctx);
  }
  const m = SEARCH_ACTION_RE.exec(path);
  if (m !== null) {
    if (request.method !== "POST") return errorResult("method_not_allowed", { requestId, allow: ["POST"] });
    let raw: string | null = null;
    try {
      raw = decodeURIComponent(m[1] as string);
    } catch {
      raw = null;
    }
    const id = raw === null ? null : parseSearchId(raw);
    if (id === null) return errorResult("not_found", { requestId });
    return m[2] === "cancel" ? handleCancel(request, ctx, id) : handleLateIngest(request, ctx, id);
  }
  return errorResult("not_found", { requestId });
}

// ------------------------------------------------------------------------------------------------ bodies

type Body<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly result: HandlerResult };

function invalid(ctx: AdminCtx, details: readonly ValidationDetailItem[]): HandlerResult {
  return errorResult("invalid_request", { requestId: ctx.requestId, details });
}

async function strictBody<T>(request: Request, ctx: AdminCtx, validate: (v: unknown) => Valid<T>): Promise<Body<T>> {
  const b = await readJsonBody(request);
  if (!b.ok) {
    return {
      ok: false,
      result: b.code === "payload_too_large" ? errorResult("payload_too_large", { requestId: ctx.requestId }) : invalid(ctx, [{ field: "body", problem: b.problem }]),
    };
  }
  const v = validate(b.value);
  return v.ok ? { ok: true, value: v.value } : { ok: false, result: invalid(ctx, v.details) };
}

/** Action routes: no body, an empty body, or exactly `{}` (still capped at 2,048 bytes on the stream). */
async function emptyBody(request: Request, ctx: AdminCtx): Promise<Body<null>> {
  if (request.body === null || request.headers.get("content-length") === "0") return { ok: true, value: null };
  const b = await readJsonBody(request);
  if (!b.ok && b.code === "invalid_request" && b.problem === "empty_body") return { ok: true, value: null };
  if (!b.ok) {
    return {
      ok: false,
      result: b.code === "payload_too_large" ? errorResult("payload_too_large", { requestId: ctx.requestId }) : invalid(ctx, [{ field: "body", problem: b.problem }]),
    };
  }
  const v = validateEmptyBody(b.value);
  return v.ok ? { ok: true, value: null } : { ok: false, result: invalid(ctx, v.details) };
}

// ------------------------------------------------------------------------------------------------ budget summary

function toAdminSummary(s: BudgetSummary, flags: { scrapingEnabled: boolean | null; externalTrip: boolean | null }): AdminBudgetSummary {
  return {
    periodKey: s.period.periodKey,
    unit: s.period.unit,
    allowance: s.period.allowance,
    ceiling: s.period.ceiling,
    reserved: s.reserved,
    consumed: s.consumed,
    uncertain: s.uncertain,
    adjust: s.adjust,
    used: s.used,
    // null only for a zero ceiling: reported as full (fail closed), never as 0 % used.
    usedFraction: s.usedFraction ?? 1,
    tripped: s.period.tripped,
    // unreadable flags fail closed: external trip assumed on, scraping assumed off
    externalTrip: flags.externalTrip !== false,
    scrapingEnabled: flags.scrapingEnabled === true,
    // NEEDS (data-developer): a reader of the max observed records per page (domain proposeRecordsPerPageEstimate input).
    proposedRecordsPerPageEstimate: null,
  };
}

/** Read-only summary of one period; null when the period row is missing (callers answer 503, never an invented figure). */
async function readBudget(deps: HttpAppDeps, periodKey: string): Promise<AdminBudgetSummary | null> {
  const s = await l2Summary(deps.db, deps.providerId, periodKey);
  if (s === null) return null;
  return toAdminSummary(s, await readFlags(deps.db));
}

function unavailable(ctx: AdminCtx): HandlerResult {
  return errorResult("service_unavailable", { requestId: ctx.requestId, nowMs: ctx.now as number });
}

async function budgetOp(ctx: AdminCtx, periodKey: string, changed: boolean, action: string): Promise<HandlerResult> {
  const budget = await readBudget(ctx.deps, periodKey);
  if (budget === null) return unavailable(ctx);
  ctx.deps.logger.log("admin_budget_op", { action, changed, periodKey });
  const body: AdminBudgetOpResponse = { changed, budget };
  return jsonResult(200, body);
}

const currentKey = (ctx: AdminCtx): string => periodKeyOf(ctx.now as number);

/** Mutations may open the CURRENT period (idempotent L1, the same call the consumer makes); any other period must exist. */
async function requireWritablePeriod(ctx: AdminCtx, periodKey: string): Promise<BudgetSummary | null> {
  const { deps } = ctx;
  if (periodKey === currentKey(ctx)) return ensurePeriod({ ...deps.ledgerCtx, db: deps.db }, deps.providerId);
  return l2Summary(deps.db, deps.providerId, periodKey);
}

const ledgerCtxOf = (deps: HttpAppDeps) => ({ ...deps.ledgerCtx, db: deps.db });

// ------------------------------------------------------------------------------------------------ GET routes

async function handleBudget(ctx: AdminCtx): Promise<HandlerResult> {
  const budget = await readBudget(ctx.deps, currentKey(ctx));
  return budget === null ? unavailable(ctx) : jsonResult(200, budget);
}

async function handleStats(ctx: AdminCtx): Promise<HandlerResult> {
  const { deps, now } = ctx;
  const budget = await readBudget(deps, currentKey(ctx));
  if (budget === null) return unavailable(ctx);
  const c = await deps.readRepo.readAdminCounters(now);
  const searchesByStatus = Object.fromEntries(SEARCH_STATUSES.map((s) => [s, num(c.searchesByStatus[s])])) as Record<SearchStatus, number>;
  const nutritionLookupsByStatus = Object.fromEntries(NUTRITION_LOOKUP_STATUSES.map((s) => [s, num(c.nutritionLookupsByStatus[s])])) as Record<NutritionLookupStatus, number>;
  const body: AdminStatsResponse = {
    day: new Date(now as number).toISOString().slice(0, 10),
    budget,
    searchesByStatus,
    nutritionLookupsByStatus,
    usdaCallsThisHour: num(c.usdaCallsThisHour),
    usdaHourlyBudget: USDA_HOURLY_BUDGET,
  };
  return jsonResult(200, body);
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0;
}

// ------------------------------------------------------------------------------------------------ budget mutations

// ------------------------------------------------------------------------------------------------ opId conflict detection

/** Ledger audit text limit (db/ledger.ts REASON_RE: [A-Za-z0-9_.:-], <= 100 characters). */
const LEDGER_REASON_MAX = 100;
/**
 * Request digest prefix stored in the ledger reason: `d:<16 hex>:`. DEVIATION from the planned `d:<16hex>|`: '|' is outside
 * the ledger reason charset (db/ledger.ts REASON_RE) and seed() would reject it, so ':' (in the charset) is the separator.
 */
const DIGEST_PREFIX_RE = /^d:([0-9a-f]{16}):/;
const OP_CONFLICT = [{ field: "opId", problem: "reused_with_different_request" }] as const;

function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v !== null && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(v);
}

/** Canonical request meaning: SHA-256 hex (first 16) of the sorted-key JSON of the VALIDATED body without opId. */
export async function requestDigest(validated: Readonly<Record<string, unknown>>): Promise<string> {
  const { opId: _op, ...rest } = validated;
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalJson(rest))));
  let hex = "";
  for (const b of bytes.subarray(0, 8)) hex += b.toString(16).padStart(2, "0");
  return hex;
}

const storedDigest = (reason: string | null): string | null => (reason === null ? null : (DIGEST_PREFIX_RE.exec(reason)?.[1] ?? null));

type OpCheck = "absent" | "same" | "conflict" | "undigested";
/** One PK read of the ledger entry for this opId, compared with the request digest (never echoed anywhere). */
async function checkOperation(ctx: AdminCtx, periodKey: string, entryId: string, digest: string): Promise<OpCheck> {
  const { deps } = ctx;
  const prior = await createReadRepo(deps.db, deps.providerId).readLedgerOperation(deps.providerId, periodKey, entryId);
  if (prior === null) return "absent";
  const d = storedDigest(prior.reason);
  if (d === null) return "undigested";
  return d === digest ? "same" : "conflict";
}

function opConflict(ctx: AdminCtx, action: string): HandlerResult {
  ctx.deps.logger.log("admin_op_conflict", { action });
  return invalid(ctx, OP_CONFLICT);
}

async function handleSeed(request: Request, ctx: AdminCtx): Promise<HandlerResult> {
  const b = await strictBody(request, ctx, validateSeedBody);
  if (!b.ok) return b.result;
  const { opId, periodKey, consumedExternally, note } = b.value;
  if ((await requireWritablePeriod(ctx, periodKey)) === null) return invalid(ctx, [{ field: "periodKey", problem: "not_open" }]);
  // Idempotent per operation (provider-budget.md section 7.4): ledger entry 'seed:<opId>' in the period, reason
  // `d:<digest>:<note>` (truncated to the ledger limit; the digest covers the full validated note). Same opId + same
  // digest => changed:false, no write. Same opId + a different (or no stored) digest => 400, no write.
  const digest = await requestDigest({ opId, periodKey, consumedExternally, note });
  const entryId = `seed:${opId}`;
  const pre = await checkOperation(ctx, periodKey, entryId, digest);
  if (pre === "same") return budgetOp(ctx, periodKey, false, "seed");
  if (pre !== "absent") return opConflict(ctx, "seed");
  const reason = `d:${digest}:${note}`.slice(0, LEDGER_REASON_MAX);
  const changed = await seed(ledgerCtxOf(ctx.deps), ctx.deps.providerId, periodKey, opId, consumedExternally, reason);
  // A concurrent request with the same opId may have won the INSERT OR IGNORE: re-check its meaning.
  if (!changed && (await checkOperation(ctx, periodKey, entryId, digest)) !== "same") return opConflict(ctx, "seed");
  return budgetOp(ctx, periodKey, changed, "seed");
}

async function handleReconcile(request: Request, ctx: AdminCtx): Promise<HandlerResult> {
  const b = await strictBody(request, ctx, validateReconcileBody);
  if (!b.ok) return b.result;
  const { opId, periodKey, remainingCredits } = b.value;
  const s = await requireWritablePeriod(ctx, periodKey);
  if (s === null) return invalid(ctx, [{ field: "periodKey", problem: "not_open" }]);
  if (remainingCredits > s.period.allowance) return invalid(ctx, [{ field: "remainingCredits", problem: "above_allowance" }]);
  // manualReconcile = L8 fold + authoritative adjust (entry 'adj:<opId>', reason `d:<digest>:authoritative`) + autoTrip
  // (rules a-d, drift), the library path. Idempotent per opId: the entry is read first (one PK read); same digest =>
  // changed:false, different (or undigested) digest => 400, no write.
  const digest = await requestDigest({ opId, periodKey, remainingCredits });
  const pre = await checkOperation(ctx, periodKey, `adj:${opId}`, digest);
  if (pre === "conflict" || pre === "undigested") return opConflict(ctx, "reconcile");
  const r = await manualReconcile(ledgerCtxOf(ctx.deps), ctx.deps.providerId, periodKey, opId, s.period.allowance - remainingCredits, `d:${digest}:authoritative`);
  // A lost INSERT race (same opId written concurrently): the stored digest decides; a different request is a conflict.
  if (!r.adjusted && (await checkOperation(ctx, periodKey, `adj:${opId}`, digest)) !== "same") return opConflict(ctx, "reconcile");
  const changed = r.adjusted || r.foldedUncertain > 0;
  if (r.trip.trip && changed) {
    try {
      ctx.deps.alerts.alert({ code: "ledger_tripped", fields: { reasons: r.trip.reasons.join(",").slice(0, 200) } });
    } catch {
      /* an alert never breaks the response */
    }
  }
  return budgetOp(ctx, periodKey, changed, "reconcile");
}

async function handleResolve(request: Request, ctx: AdminCtx): Promise<HandlerResult> {
  const b = await strictBody(request, ctx, validateResolveBody);
  if (!b.ok) return b.result;
  const { deps } = ctx;
  const e = await createD1RunStore(deps.db, deps.clock).readReservation(deps.providerId, b.value.entryId);
  if (e === null) return errorResult("not_found", { requestId: ctx.requestId });
  // L7 is state-guarded (`uncertain_held` only): a replay, or an entry in any other state, changes nothing.
  const changed = await resolveUncertain(ledgerCtxOf(deps), { provider: deps.providerId, periodKey: e.periodKey, entryId: b.value.entryId }, b.value.outcome);
  return budgetOp(ctx, e.periodKey, changed, "resolve");
}

async function handleTrip(request: Request, ctx: AdminCtx, trip: boolean): Promise<HandlerResult> {
  const b = await strictBody(request, ctx, (v) => validateTripBody(v, trip));
  if (!b.ok) return b.result;
  const { deps } = ctx;
  const lc = ledgerCtxOf(deps);
  const key = currentKey(ctx);
  let changed: boolean;
  if (b.value.scope === "period") {
    await ensurePeriod(lc, deps.providerId);
    changed = trip ? await tripPeriod(lc, deps.providerId, key, `admin:${b.value.reason ?? "trip"}`) : await untripPeriod(lc, deps.providerId, key);
  } else {
    const flags = await readFlags(deps.db);
    if (trip) {
      changed = flags.externalTrip !== true;
      if (changed) await setExternalTrip(lc, `admin:${b.value.reason ?? "trip"}`);
    } else {
      changed = flags.externalTrip !== false;
      if (changed) await clearExternalTrip(lc);
    }
  }
  deps.logger.log("admin_trip", { action: trip ? "trip" : "untrip", scope: b.value.scope, reason: b.value.reason, changed });
  return budgetOp(ctx, key, changed, trip ? "trip" : "untrip");
}

// ------------------------------------------------------------------------------------------------ scraping flag

/**
 * Writes ONLY runtime_flags.scraping_enabled. `effective` is stages/gate evaluateEffectiveSwitch (the evaluation every
 * stage uses) AND no listed blocker; `blockedBy` names every closed component: the gate's config reason
 * (config_unreadable | scraping_disabled | live_transport_disabled), `live_transport_disabled` while the transport is
 * unwired (this route cannot wire it), runtime_flag_off, external_trip, period_tripped / period_unknown, and the
 * deployment-readiness blockers `ip_hash_salt_missing` (IP_HASH_SALT unset: per-client limits would run on unsalted
 * buckets, so ENABLING scraping is REFUSED with no write (400 readiness_blocked) until it is set; the limiter's unsalted fallback + alert stays) and
 * `admin_token_missing` (defensive: unreachable while ADMIN_TOKEN gates this route). Secret values are never read here.
 */
async function handleScraping(request: Request, ctx: AdminCtx): Promise<HandlerResult> {
  const b = await strictBody(request, ctx, validateAdminScrapingBody);
  if (!b.ok) return b.result;
  const { deps } = ctx;
  // Readiness gate (fail closed): ENABLING is refused, with NO write, while a deployment-readiness blocker exists.
  // Disabling is always allowed (the kill switch must stay reachable).
  if (b.value.enabled) {
    const missing: string[] = [];
    if (deps.ipHashSalt === null || deps.ipHashSalt === "") missing.push("ip_hash_salt_missing");
    if (deps.adminToken === null || deps.adminToken === "") missing.push("admin_token_missing");
    if (missing.length > 0) return invalid(ctx, missing.map((m) => ({ field: "enabled", problem: `readiness_blocked:${m}` })));
  }
  const { changed } = await setScrapingFlag(deps.db, deps.clock, b.value.enabled);
  const blocked = new Set<string>();
  const gate = evaluateLiveGate(deps.providerConfig);
  if (!gate.open) blocked.add(gate.reason);
  if (!deps.liveTransportWired) blocked.add("live_transport_disabled");
  if (deps.ipHashSalt === null || deps.ipHashSalt === "") blocked.add("ip_hash_salt_missing");
  if (deps.adminToken === null || deps.adminToken === "") blocked.add("admin_token_missing");
  const flags = await readFlags(deps.db);
  if (flags.scrapingEnabled !== true) blocked.add("runtime_flag_off");
  if (flags.externalTrip !== false) blocked.add("external_trip");
  const key = currentKey(ctx);
  const s = await l2Summary(deps.db, deps.providerId, key);
  if (s === null) blocked.add("period_unknown");
  else if (s.period.tripped) blocked.add("period_tripped");
  const sw = await evaluateEffectiveSwitch(deps.db, deps.clock, deps.providerConfig, deps.providerId, key);
  if (!sw.open) blocked.add(sw.reason === "config_closed" ? (sw.configReason ?? "config_closed") : sw.reason);
  const blockedBy = [...blocked];
  deps.logger.log("admin_scraping", { enabled: b.value.enabled, changed, effective: sw.open && blockedBy.length === 0 });
  const body: AdminScrapingResponse = { enabled: flags.scrapingEnabled === true, changed, effective: sw.open && blockedBy.length === 0, blockedBy };
  return jsonResult(200, body);
}

// ------------------------------------------------------------------------------------------------ curated query seed

async function handleQuerySeed(request: Request, ctx: AdminCtx): Promise<HandlerResult> {
  const b = await readJsonBody(request);
  if (!b.ok) return b.code === "payload_too_large" ? errorResult("payload_too_large", { requestId: ctx.requestId }) : invalid(ctx, [{ field: "body", problem: b.problem }]);
  const v = validateQuerySeedBody(b.value, ctx.deps.budget.maxPages);
  if (!v.ok) return "code" in v ? errorResult(v.code, { requestId: ctx.requestId, details: v.details }) : invalid(ctx, v.details);
  const { search, run } = v.value;
  const { changed } = await markQueryCurated(ctx.deps.db, ctx.deps.clock, {
    queryKey: queryKey(search.marketplace, search.queryNormalized), marketplace: search.marketplace, queryDisplay: search.query,
  });
  ctx.deps.logger.log("admin_query_seed", { changed, run });
  if (!run) {
    const body: AdminQuerySeedResponse = { query: search.query, marketplace: search.marketplace, curated: true, changed };
    return jsonResult(200, body);
  }
  // `run: true`: the SAME creation pipeline as POST /api/searches (class curated, same gate, limits, dedupe, enqueue).
  return createSearch(ctx, request, search, true);
}

// ------------------------------------------------------------------------------------------------ search actions

async function handleCancel(request: Request, ctx: AdminCtx, searchId: string): Promise<HandlerResult> {
  const b = await emptyBody(request, ctx);
  if (!b.ok) return b.result;
  const { deps } = ctx;
  // Idempotent: a terminal job (incl. a replay) is `already_terminal` with no writes; the ledger is never released here.
  const r = await adminCancelSearch(deps.db, deps.clock, ledgerCtxOf(deps), searchId, deps.providerId);
  const search = await readSearchSummary(ctx, searchId);
  if (search === null) return errorResult("not_found", { requestId: ctx.requestId });
  deps.logger.log("admin_cancel", { outcome: r.outcome });
  const body: CancelSearchResponse = { search };
  return jsonResult(200, body);
}

const REASON_TOKEN_RE = /^[a-z0-9_]{1,64}$/;

/** Allowlisted projection of a LateIngestResult: never a snapshot id, provider ref or ledger entry id. */
function lateIngestBody(r: LateIngestResult): AdminLateIngestResponse {
  const out: AdminLateIngestResponse = { outcome: r.kind };
  if (r.kind === "reconciled") out.countedUnits = r.countedUnits;
  const reason = r.kind === "refused" || r.kind === "noop" || r.kind === "incomplete" ? r.reason : r.kind === "provider_terminal" ? r.status : null;
  if (typeof reason === "string" && REASON_TOKEN_RE.test(reason)) out.reason = reason;
  return out;
}

/**
 * POST /api/admin/searches/{searchId}/late-ingest (documented addition, m6-plan D-late-ingest). DECISION: every library
 * outcome is 200 with `{ outcome, countedUnits?, reason? }` (ApiErrorCode has no 409; a refusal such as gate_closed is an
 * answer, not an error); a library d1_error is 503. Unknown search => 404.
 */
async function handleLateIngest(request: Request, ctx: AdminCtx, searchId: string): Promise<HandlerResult> {
  const b = await emptyBody(request, ctx);
  if (!b.ok) return b.result;
  const { deps } = ctx;
  const ref = await deps.db.prepare(JOB_REF_SQL).bind(searchId).first<{ job_id: unknown; snapshot_id: unknown }>();
  if (ref === null || typeof ref.job_id !== "string") return errorResult("not_found", { requestId: ctx.requestId });
  if (typeof ref.snapshot_id !== "string" || ref.snapshot_id.length === 0) {
    return jsonResult(200, { outcome: "refused", reason: "no_snapshot" } satisfies AdminLateIngestResponse);
  }
  const r = await adminLateIngest(deps.lateIngestDeps(request.signal), { jobId: ref.job_id, snapshotId: ref.snapshot_id, actor: ADMIN_ACTOR });
  deps.logger.log("admin_late_ingest", { outcome: r.kind, providerCalls: r.providerCalls });
  if (r.kind === "refused" && r.reason === "d1_error") return unavailable(ctx);
  return jsonResult(200, lateIngestBody(r));
}
