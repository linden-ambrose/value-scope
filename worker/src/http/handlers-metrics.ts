// M15 metric handlers: GET /api/metrics/registry and GET /api/searches/{id}/metrics. Read-only (no writes, no provider
// access, no queue). Bodies are the frozen public contracts (packages/contracts/src/public/metrics.ts); every item is
// built by buildLabelGatedMetricRanking (allowlist summaries, no stored row serialised).
// M29 label gate (E1): each item's label_evidence decides eligibility (missing => excluded); eligible items are ranked on their
// own label record only (USDA / OFF matches ignored), nutrient-only ratios on the same per-serving basis; price and net-mass
// operands are blocked for every item (no verified offer linkage exists). Label operands are always 'unverified'.
//
// ETag (metrics): "<searchId>-v<version>-m<numerator>.<denominator>.<direction>.<limit>-<fnv1a8(JSON body)>". The body digest
// makes it change with the formula, direction, limit AND any underlying data / price-freshness change; `computedAt` in the
// body is the search's as_of (not the request time) so an unchanged search yields a stable tag.
// Not-ready convention: unknown search => 404 not_found; queued/fetching => 503 service_unavailable (retryable, Retry-After 5);
// failed (nothing will ever be readable) => 404 not_found. Cache-Control is no-store (prices age with the clock); 304 still works.
import type { CurrencyCode, EpochMs, IsoTimestamp, SearchId, SearchNutrientsResponse } from "@valuescope/contracts";
import { readSearchNutrientInputs } from "../db/label-view-read";
import { MAX_METRIC_PRODUCTS, readMetricInputs } from "../db/metric-read";
import { getSearch } from "../db/search";
import { buildLabelGatedMetricRanking, buildMetricRegistry, parseMetricQuery } from "../domain/metric-ranking";
import type { LabelGateItemInput } from "../domain/metric-ranking";
import { rankItem } from "../domain/ranking";
import { labelEligible, trustedNutrientKeys } from "./label-view";
import type { HandlerResult } from "./contracts";
import { fnv1a8, ifNoneMatchMatches } from "./etag";
import { errorResult, jsonResult } from "./headers";
import type { Ctx } from "./handlers-public";

const USD = "USD" as CurrencyCode;
const PUBLIC_CACHE = "public, max-age=60";
const NO_STORE = "no-store";
const FIELD_OF: Readonly<Record<string, string>> = {
  invalid_operand: "numerator", same_operand: "denominator", invalid_direction: "direction", invalid_limit: "limit",
};

export function handleMetricRegistry(ctx: Pick<Ctx, "requestId" | "now">, request: Request): HandlerResult {
  const body = buildMetricRegistry();
  const etag = `"metrics-registry-${fnv1a8(JSON.stringify(body))}"`;
  const headers = { ETag: etag, "Cache-Control": PUBLIC_CACHE };
  if (ifNoneMatchMatches(request.headers.get("If-None-Match"), etag)) return { status: 304, headers, body: null };
  void ctx;
  return jsonResult(200, body, headers);
}

export async function handleSearchMetrics(ctx: Ctx, request: Request, searchId: string, url: URL): Promise<HandlerResult> {
  const { deps, requestId } = ctx;
  const params: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const k of new Set(url.searchParams.keys())) {
    const all = url.searchParams.getAll(k);
    if (all.length > 1) return errorResult("invalid_request", { requestId, details: [{ field: k, problem: "duplicate" }] });
    params[k] = all[0] as string;
  }
  const q = parseMetricQuery(params);
  if (!q.ok) return errorResult("invalid_request", { requestId, details: [{ field: FIELD_OF[q.code] ?? "numerator", problem: q.code }] });

  const inputs = await readMetricInputs(deps.db, searchId);
  if (inputs === null) {
    const v = await getSearch(deps.db, searchId);
    if (v === null || v.status === "failed") return errorResult("not_found", { requestId });
    return errorResult("service_unavailable", { requestId, nowMs: ctx.now });
  }

  const rctx = {
    now: ctx.now, policy: deps.freshness, expectedCurrency: USD, rankingVersion: "metrics", asOf: inputs.asOf,
  };
  const labels = new Map<string, LabelGateItemInput>();
  for (const [pid, l] of inputs.labels) {
    labels.set(pid, { eligibility: l.eligibility, facts: l.facts, rows: l.facts === null ? null : (inputs.rows.get(l.facts.nutritionId) ?? null) });
  }
  const out = buildLabelGatedMetricRanking({
    numerator: q.numerator, denominator: q.denominator, direction: q.direction, limit: q.limit,
    searchId: searchId as SearchId, computedAt: new Date(inputs.asOf).toISOString() as IsoTimestamp,
    items: inputs.items.map((item) => ({ item, rows: item.match === null ? null : (inputs.rows.get(item.match.nutritionId) ?? null) })),
    expectedCurrency: USD,
    summarize: (item) => rankItem(item, rctx).product,
    freshness: { now: ctx.now as EpochMs, policy: deps.freshness },
    labels,
  });
  const body = inputs.truncated
    ? { ...out, notices: [...out.notices, { code: "results_truncated" as const, message: `Only the first ${MAX_METRIC_PRODUCTS} products of this search were considered.` }] }
    : out;

  const etag = `"${searchId}-v${inputs.searchVersion}-m${q.numerator}.${q.denominator}.${q.direction}.${q.limit}-${fnv1a8(JSON.stringify(body))}"`;
  const headers = { ETag: etag, "Cache-Control": NO_STORE };
  if (ifNoneMatchMatches(request.headers.get("If-None-Match"), etag)) return { status: 304, headers, body: null };
  return jsonResult(200, body, headers);
}

/**
 * M33 GET /api/searches/{id}/nutrients: per registry nutrient, how many label-eligible products (M29 gate) carry a trusted
 * present/zero value on their own label record. USDA / OFF / listing data never counts. Read-only; <= 5 D1 statements
 * (search+total, considered-set order, label inputs, <= 2 bulk nutrient-row reads), no per-product queries. Not-ready convention as the metrics route.
 */
export async function handleSearchNutrients(ctx: Ctx, request: Request, searchId: string): Promise<HandlerResult> {
  const { deps, requestId } = ctx;
  const { status, inputs } = await readSearchNutrientInputs(deps.db, searchId);
  if (inputs === null) {
    if (status === null || status === "failed") return errorResult("not_found", { requestId });
    return errorResult("service_unavailable", { requestId, nowMs: ctx.now });
  }
  const counts = new Map<string, number>();
  let eligibleProducts = 0;
  for (const [pid, l] of inputs.labels) {
    if (!labelEligible(l.eligibility)) continue;
    eligibleProducts += 1;
    const f = l.facts;
    if (f === null || f.source !== "label_extraction" || f.sourceRef !== pid) continue;
    for (const k of trustedNutrientKeys(f, inputs.rows.get(f.nutritionId) ?? null)) counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const nutrients = [...counts].map(([key, products]) => ({ key, products })).filter((n) => n.products > 0)
    .sort((a, b) => b.products - a.products || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const body: SearchNutrientsResponse = {
    searchId: searchId as SearchId, totalProducts: inputs.totalProducts, eligibleProducts,
    consideredProducts: inputs.consideredProducts, truncated: inputs.truncated, nutrients,
  };
  const etag = `"${searchId}-v${inputs.searchVersion}-n-${fnv1a8(JSON.stringify(body))}"`;
  const headers = { ETag: etag, "Cache-Control": NO_STORE };
  if (ifNoneMatchMatches(request.headers.get("If-None-Match"), etag)) return { status: 304, headers, body: null };
  return jsonResult(200, body, headers);
}
