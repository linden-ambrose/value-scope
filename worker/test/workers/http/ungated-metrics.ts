// M29 test helper: the PRE-M29 (ungated) metric body for a search, computed with the same read model, summaries and freshness
// as the route but with buildMetricRanking (any matched record feeds the engine). The public route is label-gated since M29
// (buildLabelGatedMetricRanking); the golden engine values over real USDA / OFF data are kept on this view so their coverage is
// not lost. Tests that assert route behaviour (status, ETag, statement counts, the gate itself) still call the route.
import type { CurrencyCode, EpochMs, IsoTimestamp, MetricRankingResponse, SearchId } from "@valuescope/contracts";
import { MAX_METRIC_PRODUCTS, readMetricInputs } from "../../../src/db/metric-read";
import type { Db } from "../../../src/db/core";
import { DEFAULT_FRESHNESS_POLICY } from "../../../src/domain/freshness";
import { buildMetricRanking, parseMetricQuery } from "../../../src/domain/metric-ranking";
import { rankItem } from "../../../src/domain/ranking";

const USD = "USD" as CurrencyCode;

export async function ungatedMetrics(db: Db, searchId: string, qs: string, now: number): Promise<MetricRankingResponse> {
  const q = parseMetricQuery(Object.fromEntries(new URLSearchParams(qs)));
  if (!q.ok) throw new Error(`bad metric query: ${q.code}`);
  const inputs = await readMetricInputs(db, searchId);
  if (inputs === null) throw new Error("search not readable");
  const rctx = { now: now as EpochMs, policy: DEFAULT_FRESHNESS_POLICY, expectedCurrency: USD, rankingVersion: "metrics", asOf: inputs.asOf };
  const out = buildMetricRanking({
    numerator: q.numerator, denominator: q.denominator, direction: q.direction, limit: q.limit,
    searchId: searchId as SearchId, computedAt: new Date(inputs.asOf).toISOString() as IsoTimestamp,
    items: inputs.items.map((item) => ({ item, rows: item.match === null ? null : (inputs.rows.get(item.match.nutritionId) ?? null) })),
    expectedCurrency: USD,
    summarize: (item) => rankItem(item, rctx).product,
    freshness: { now: now as EpochMs, policy: DEFAULT_FRESHNESS_POLICY },
  });
  const body = inputs.truncated
    ? { ...out, notices: [...out.notices, { code: "results_truncated" as const, message: `Only the first ${MAX_METRIC_PRODUCTS} products of this search were considered.` }] }
    : out;
  return JSON.parse(JSON.stringify(body)) as MetricRankingResponse; // same JSON shape as the route body
}
