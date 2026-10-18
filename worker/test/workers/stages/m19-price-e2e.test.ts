// M19 end to end: SYNTHETIC listings and prices (fixtures/m19-synthetic-listings.json) + AUTHENTIC USDA nutrition (m18-usda-evidence.json).
// Real Bright Data adapter over a fake transport -> real trigger/ingest stages -> local D1 -> nutrition consumer with the real USDA
// adapter over the M18 captures -> materialiseSearch -> public GET /api/searches/{id}/metrics. No network. Prices prove the pipeline,
// NOT marketplace reality. No package quantity source exists (titles are never used; no structured field is mapped), so every
// package-dependent (price) metric is unrankable with an explicit reason.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { CurrencyCode, EpochMs, MetricItemResult, MetricRankingResponse, ProductId, SearchId } from "@valuescope/contracts";
import { materialiseSearch } from "../../../src/db/nutrition";
import { DEFAULT_FRESHNESS_POLICY } from "../../../src/domain/freshness";
import { handleNutritionLookup } from "../../../src/queue/nutrition-consumer";
import { createBrightDataProvider } from "../../../src/providers/search";
import type { HttpClient, HttpRequest } from "../../../src/providers/http-types";
import { runIngestStage, type IngestStageResult } from "../../../src/stages/ingest";
import { runTriggerStage } from "../../../src/stages/trigger";
import evidence from "../../fixtures/m18-usda-evidence.json";
import listings from "../../fixtures/m19-synthetic-listings.json";
import committed from "../../fixtures/m19-price-metrics.json";
import { at, cleanup, openReady, restoreFlags, SimClock } from "../db/ledger-helpers";
import { harness as httpHarness, rawDb } from "../http/http-fixtures";
import { ungatedMetrics } from "../http/ungated-metrics";
import { db as nDb, delivery, fakeHttp, harness as nHarness, lookupMessage, makeClock, matchRow, OFF_EMPTY, offProvider, ok, search as mkSearch, usdaProvider } from "../queue/nutrition-helpers";
import { claim, deps, ingestInput, mkJob, reclaim, type World } from "./stage-fixtures";

const SECRET = "BD-SECRET-M19-synthetic";
const T_OLD = at("2032-05-12T12:00:00Z");
const T_NEW = at("2032-09-20T12:00:00Z"); // 131 days later: the old snapshot's price is past the 90-day offerPrice staleMs
const T_NOW = T_NEW + 86_400_000;

type Food = { fdcId: number; gtinUpc: string };
const ev = evidence as unknown as { R1_pumpkin_seeds: { foods: Food[] }; R2_magnesium: { foods: Food[] }; R3_detail_2507022: unknown };
const strip = (s: string): string => s.replace(/^0+/, "");
const usdaBody = (q: string): string => {
  for (const foods of [ev.R1_pumpkin_seeds.foods, ev.R2_magnesium.foods]) {
    if (foods.some((f) => strip(f.gtinUpc) === strip(q))) return JSON.stringify({ totalHits: foods.length, foods });
  }
  // A text (name) query returns the R2 magnesium drinks: a tempting name-similar candidate that must never be joined as exact.
  if (!/^\d+$/.test(q)) return JSON.stringify({ totalHits: ev.R2_magnesium.foods.length, foods: ev.R2_magnesium.foods });
  return JSON.stringify({ totalHits: 0, foods: [] });
};

const bdRequests: HttpRequest[] = [];
const usdaReqs: HttpRequest[] = [];
let snapSeq = 0;
function bdProvider(w: World, body: unknown) {
  const ref = `s_m19_${++snapSeq}`;
  const http: HttpClient = {
    async request(req) {
      bdRequests.push(req);
      const r = req.method === "POST" && req.url.includes("/trigger") ? { snapshot_id: ref }
        : req.url.includes(`/progress/${ref}`) ? { status: "ready" }
        : req.url.includes(`/snapshot/${ref}`) ? body : null;
      return { ok: true, value: { status: r === null ? 404 : 200, body: r === null ? "" : JSON.stringify(r), retryAfterMs: null } };
    },
  };
  return createBrightDataProvider({ http, getCredential: () => SECRET, now: () => Number(w.clock.now()) });
}

async function ingest(startMs: number, body: unknown): Promise<void> {
  const clock = new SimClock(startMs);
  const ctx = { db: rawDb, clock };
  await openReady(ctx, "brightdata");
  const w: World = { clock, ctx, logs: [] };
  const provider = bdProvider(w, body);
  const j = await mkJob(w, 1);
  const trig = await runTriggerStage(deps(w, provider, { }), { claim: await claimOf(w, j), searchId: j.searchId, newSnapshotId: j.snapshotId, pages: 1, queryClass: "curated", marketplace: "US", query: "m19 synthetic" });
  expect(trig).toMatchObject({ kind: "triggered" });
  let r: IngestStageResult = await runIngestStage(deps(w, provider), ingestInput(await reclaim(w, j, 10_000)));
  for (let i = 0; i < 20 && (r.kind === "poll_again" || r.kind === "ingest_continue"); i++) {
    r = await runIngestStage(deps(w, provider), ingestInput(await reclaim(w, j, 61_000)));
  }
  expect(r.kind).toBe("completed");
}
async function claimOf(w: World, j: Awaited<ReturnType<typeof mkJob>>) {
  const c = await claim(w, j);
  return { jobId: c.jobId, attempts: c.attempts, leaseUntil: c.leaseUntil, snapshotId: c.snapshotId };
}

const L = listings as unknown as { snapshots: { old: { asin: string }[]; current: { asin: string }[] } };
const ASINS = [...L.snapshots.current, ...L.snapshots.old].map((x) => x.asin).sort();
const pidOf = (a: string): ProductId => `asin:US:${a}` as ProductId;
const idx = (id: string): string => id.split(":")[2] as string;
let SID = "";

beforeAll(async () => {
  await cleanup("brightdata");
  await ingest(T_OLD, L.snapshots.old);
  await ingest(T_NEW, L.snapshots.current);

  const usdaHttp = fakeHttp((req) => {
    usdaReqs.push(req);
    if (req.method === "GET" && req.url.includes("/food/2507022")) return ok(JSON.stringify(ev.R3_detail_2507022));
    if (req.method === "POST" && req.url.includes("foods/search")) return ok(usdaBody((JSON.parse(req.body ?? "{}") as { query: string }).query));
    throw new Error(`unexpected USDA request ${req.method} ${req.url}`);
  });
  const offHttp = fakeHttp((req) => {
    if (!req.url.includes("openfoodfacts")) throw new Error(`unexpected request ${req.url}`);
    return OFF_EMPTY(req);
  });
  SID = await mkSearch(ASINS.map(pidOf));
  const h = nHarness([usdaProvider(usdaHttp, T_NEW), offProvider(offHttp, T_NEW)], makeClock(T_NEW));
  const ids = ASINS.map(pidOf);
  for (let i = 0; i * 4 < ids.length; i++) {
    const out = await handleNutritionLookup(lookupMessage(SID, ids.slice(i * 4, i * 4 + 4), 1, i), delivery(1, T_NEW), h.deps);
    expect(out.kind).toBe("ack");
  }
  const m = await materialiseSearch(rawDb, { now: () => T_NOW as EpochMs }, SID, { policy: DEFAULT_FRESHNESS_POLICY, expectedCurrency: "USD" as CurrencyCode, rankingVersion: "m19" });
  expect(m.materialised).toBe(true);
});
afterAll(async () => {
  await cleanup("brightdata");
  await restoreFlags();
});

const web = httpHarness();
web.clock.t = T_NOW;
const route = async (q: string): Promise<MetricRankingResponse> => {
  const r = await web.call(`/api/searches/${SID}/metrics?${q}`, {});
  expect(r.status).toBe(200);
  return (await r.json()) as MetricRankingResponse;
};
// M29: the route is label-gated (no listing here has label evidence: nothing ranks, price operands are blocked; see the gate
// test). The M19 engine semantics and the committed snapshot are asserted on the ungated engine view (same read model, T_NOW).
const get = async (q: string): Promise<MetricRankingResponse> => ungatedMetrics(rawDb, SID, q, T_NOW);
const find = (b: MetricRankingResponse, asin: string): MetricItemResult => [...b.ranked, ...b.unrankable].find((x) => x.productId === pidOf(asin)) as MetricItemResult;
const codes = (b: MetricRankingResponse, asin: string): string[] => find(b, asin).reasons.map((r) => r.code);
const QUERIES = ["numerator=magnesium&denominator=price", "numerator=potassium&denominator=price", "numerator=magnesium&denominator=sodium", "numerator=price&denominator=magnesium"];

const A = (n: number): string => `B0M19SYN${String(n).padStart(2, "0")}`;
const [BASIL, MOOD, WATER6, SEEDS, IU, NOGTIN, BADGTIN, BASIL4, VARIETY, EUR, STALE, NOPRICE, MOOD1] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13].map(A) as [string, string, string, string, string, string, string, string, string, string, string, string, string];
// M19 decision: titles never supply package quantities, and no structured package field is evidenced, so EVERY listing has
// no package quantity and every package-dependent (price) metric is unrankable with an explicit reason.
const PRICED_MATCHED = [BASIL, MOOD, WATER6, SEEDS, BASIL4, MOOD1]; // fresh USD price + exact-GTIN nutrition
const ranking = (b: MetricRankingResponse): string[] => b.ranked.map((x) => idx(x.productId));

describe("M19 end to end (SYNTHETIC prices, AUTHENTIC nutrition, no network)", () => {
  it("M29 route gate: nothing ranks; price metrics report unverifiable for every listing; nutrient ratios no_nutrition_match", async () => {
    for (const q of QUERIES) {
      const b = await route(q);
      expect(b.ranked, q).toEqual([]);
      for (const x of b.unrankable) {
        expect(x.value).toBeNull();
        const c = x.reasons.map((r) => r.code);
        expect(c[0], q).toBe("no_nutrition_match");
        if (q.includes("price")) expect(c, q).toContain("unverifiable");
      }
    }
  });

  it("transport: only the fake Bright Data transport and GTIN-only USDA queries; no key or secret leaks", () => {
    expect(bdRequests.filter((r) => r.method === "POST")).toHaveLength(2); // one trigger per snapshot
    const qs = usdaReqs.filter((r) => r.method === "POST").map((r) => (JSON.parse(r.body ?? "{}") as { query: string }).query);
    expect(qs.filter((q) => /^\d{12}$/.test(q)).sort()).toEqual(["068274347368", "092825756699", "651433691565", "799137203728", "850013362035", "850019179767"]);
    expect(qs.filter((q) => !/^\d+$/.test(q))).toHaveLength(2); // the two listings without a valid GTIN fall back to a text query
    for (const r of usdaReqs) { expect(r.url).not.toMatch(/key/i); expect(r.body ?? "").not.toMatch(/test-key/); }
  });

  it("identity: listings with the same GTIN stay separate products; invalid and absent GTINs are not stored", async () => {
    const g = async (a: string) => (await nDb.prepare("SELECT gtin FROM products WHERE asin = ?").bind(a).first<{ gtin: string | null }>())?.gtin;
    expect(await g(BASIL)).toBe("00850013362035");
    expect(await g(BASIL4)).toBe("00850013362035");
    expect(await g(NOGTIN)).toBeNull();
    expect(await g(BADGTIN)).toBeNull(); // 850013362036: wrong GS1 check digit
    expect((await nDb.prepare("SELECT COUNT(*) AS n FROM products WHERE gtin = '00850013362035'").first<{ n: number }>())?.n).toBe(2);
    const price = async (a: string) => nDb.prepare("SELECT latest_price_minor AS p, latest_currency AS c FROM products WHERE asin = ?").bind(a).first();
    expect(await price(BASIL)).toEqual({ p: 250, c: "USD" });
    expect(await price(BASIL4)).toEqual({ p: 900, c: "USD" }); // each its own price
    expect(await price(NOPRICE)).toEqual({ p: null, c: null }); // missing, not 0
  });

  it("no name-similarity join: GTIN listings match barcode_exact; listings without a valid GTIN have no match row", async () => {
    for (const a of [BASIL, MOOD, WATER6, SEEDS, IU, BASIL4, VARIETY, EUR, STALE, NOPRICE, MOOD1]) {
      expect(await matchRow(pidOf(a))).toMatchObject({ source: "usda_fdc", method: "barcode_exact", confidence: "verified" });
    }
    expect((await matchRow(pidOf(BASIL)))?.nutrition_id).toBe((await matchRow(pidOf(BASIL4)))?.nutrition_id);
    // Even with name-similar candidates offered, a listing without a valid GTIN is never an exact or verified match.
    for (const a of [NOGTIN, BADGTIN]) {
      const m = await matchRow(pidOf(a));
      if (m !== null) { expect(m.method).not.toBe("barcode_exact"); expect(m.verified).toBe(0); expect(m.confidence).not.toBe("verified"); }
    }
  });

  it("price metrics: no package quantity exists, so nothing is ranked and nothing is synthesized", async () => {
    for (const q of QUERIES.filter((x) => x.includes("price"))) {
      for (const dir of ["higher_is_better", "lower_is_better"]) {
        const b = await get(`${q}&direction=${dir}`);
        expect(b.ranked, `${q} ${dir}`).toEqual([]);
        for (const a of PRICED_MATCHED) {
          expect(find(b, a).value, `${q} ${a}`).toBeNull();
          expect(find(b, a).rank).toBeNull();
          const c = codes(b, a);
          // the needed nutrient may be absent first (SEEDS has no magnesium, WATER6 no potassium); otherwise the package is the blocker
          expect(c.includes("package_quantity_unverified") || c.includes("missing_numerator") || c.includes("missing_denominator"), `${q} ${a} ${c}`).toBe(true);
        }
        for (const a of [BASIL, MOOD1]) expect(codes(b, a), `${q} ${a}`).toContain("package_quantity_unverified");
      }
    }
    const rows = await nDb.prepare("SELECT asin, packaging_json AS j FROM products WHERE asin LIKE 'B0M19SYN%'").all<{ asin: string; j: string | null }>();
    expect(rows.results.length).toBe(13);
    for (const r of rows.results) expect(r.j === null ? [] : (JSON.parse(r.j) as { cues: unknown[] }).cues, r.asin).toEqual([]);
  });

  it("magnesium / sodium needs no package: per_100ml ratios are verified; zero sodium -> zero_denominator", async () => {
    const b = await get("numerator=magnesium&denominator=sodium&direction=higher_is_better");
    expect(b.metric.unit).toBe("mg per mg");
    expect(new Set(ranking(b))).toEqual(new Set([BASIL, BASIL4, MOOD, EUR, MOOD1])); // package-free: multipacks rank here
    for (const x of b.ranked) expect(x.verification).toBe("verified");
    expect(find(b, BASIL).value).toBeCloseTo(10 / 3, 9);
    expect(find(b, MOOD).value).toBeCloseTo(15 / 9, 9);
    expect(codes(b, WATER6)).toEqual(["zero_denominator"]); // 23 / 0
    expect(codes(b, STALE)).toEqual(["zero_denominator"]); // a price problem does not affect a price-free metric
    expect(codes(b, NOGTIN)).toEqual(["no_nutrition_match"]);
    expect(codes(b, SEEDS)).toEqual(["missing_numerator"]); // R1 reports no magnesium: absent, not zero
    const lo = await get("numerator=magnesium&denominator=sodium&direction=lower_is_better");
    expect(ranking(lo).slice(0, 3).sort()).toEqual([EUR, MOOD, MOOD1].sort()); // all 15/9
  });

  it("price refusals: EUR -> incomparable_currency; stale and missing price -> price_unavailable (never 0); no match -> no_nutrition_match", async () => {
    for (const q of QUERIES.filter((x) => x.includes("price"))) {
      const b = await get(q);
      expect(codes(b, EUR)).toEqual(["incomparable_currency"]);
      expect(codes(b, STALE)).toContain("price_unavailable");
      expect(codes(b, NOPRICE)).toContain("price_unavailable");
      for (const a of [EUR, STALE, NOPRICE]) { expect(find(b, a).value).toBeNull(); expect(find(b, a).rank).toBeNull(); }
      expect(codes(b, NOGTIN)).toEqual(["no_nutrition_match"]);
      expect(codes(b, BADGTIN)).toEqual(["no_nutrition_match"]);
      expect(ranking(b)).not.toContain(EUR);
    }
  });

  it("incompatible/absent basis: the IU record (2507022) is never ranked", async () => {
    for (const q of QUERIES) expect(ranking(await get(q))).not.toContain(IU);
  });

  it("verification: price metrics rank nothing (no package source); package-free rankings are verified; unrankable carry none", async () => {
    for (const q of QUERIES) {
      const b = await get(q);
      if (q.includes("price")) expect(b.ranked, q).toEqual([]);
      else {
        expect(b.ranked.length, q).toBeGreaterThan(0);
        for (const x of b.ranked) expect(x.verification).toBe("verified");
      }
      for (const x of b.unrankable) expect(x.verification).toBeNull();
    }
  });

  it("snapshot fixtures/m19-price-metrics.json is an exact drift guard (VITE_UPDATE_FIXTURES=1 regenerates)", async () => {
    const out: Record<string, unknown> = { _label: "SYNTHETIC prices and listings, AUTHENTIC USDA nutrition (M18 captures); pipeline proof, not marketplace evidence" };
    for (const q of QUERIES) {
      for (const dir of ["higher_is_better", "lower_is_better"]) {
        const b = await get(`${q}&direction=${dir}`);
        const item = (x: MetricItemResult) => ({
          asin: idx(x.productId), status: x.status, rank: x.rank, value: x.value, unit: x.unit, verification: x.verification,
          operands: x.operands.map((o) => ({ role: o.role, key: o.key, amount: o.amount, unit: o.unit, basis: o.basis, verification: o.verification, source: o.source })),
          reasons: x.reasons.map((r) => r.code),
        });
        out[`${q}|${dir}`] = { metric: b.metric, counts: b.counts, ranked: b.ranked.map(item), unrankable: b.unrankable.map(item).sort((a, c) => a.asin.localeCompare(c.asin)) };
      }
    }
    // The workers runtime has no filesystem: the committed JSON is imported and compared exactly. To regenerate see the Demo section of
    // docs/m19-plan.md: VITE_UPDATE_FIXTURES=1 makes this test fail on purpose with the new snapshot on one marked line.
    if ((import.meta as unknown as { env: Record<string, string> }).env["VITE_UPDATE_FIXTURES"] === "1") throw new Error(`M19SNAPSHOT:${JSON.stringify(out)}`);
    expect(out).toEqual(committed);
  });
});
