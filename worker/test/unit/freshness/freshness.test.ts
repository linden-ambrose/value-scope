import { describe, expect, it } from "vitest";
import type { EpochMs, FreshnessWindow, ProductId, ProductSummary, SearchId } from "@valuescope/contracts";
import {
  classifyFreshness, DEFAULT_FRESHNESS_POLICY as P, effectiveSearchWindow, toFreshnessInfo, toPublicResult,
} from "../../../src/domain/freshness";
import type { MaterialisedItem, MaterialisedResult, RankOutcome } from "../../../src/internal/materialised";

const H = 3_600_000, D = 86_400_000;
const ms = (n: number): EpochMs => n as EpochMs;
const W: FreshnessWindow = { freshMs: 1000, staleMs: 5000 };
const T0 = 1_700_000_000_000;

describe("classifyFreshness boundaries", () => {
  it.each([
    [0, "fresh"], [999, "fresh"], [1000, "fresh"], [1001, "stale"],
    [4999, "stale"], [5000, "stale"], [5001, "expired"], [-50, "fresh"],
  ])("age %i -> %s", (age, want) => {
    expect(classifyFreshness(ms(T0), ms(T0 + age), W)).toBe(want);
  });
  it("null asOf has no classification", () => {
    expect(classifyFreshness(null, ms(T0), W)).toBeNull();
  });
  it("default policy numbers", () => {
    expect(P.searchList).toEqual({ freshMs: 7 * D, staleMs: 90 * D });
    expect(P.offerPrice).toEqual({ freshMs: 7 * D, staleMs: 90 * D });
    expect(P.productMetadata).toEqual({ freshMs: 30 * D, staleMs: 180 * D });
    expect(P.nutritionMatched).toEqual({ freshMs: 90 * D, staleMs: 180 * D });
    expect(P.nutritionNoMatch).toEqual({ baseRetryMs: 7 * D, backoffFactor: 2, maxRetryMs: 28 * D });
    expect(P.nutritionFailedRetryMs).toBe(24 * H);
    expect(P.maxLookupRounds).toBe(5);
    expect(P.emptyPageFreshMs).toBe(24 * H);
  });
  it("default search window boundaries 7 d / 90 d", () => {
    const c = (age: number) => classifyFreshness(ms(T0), ms(T0 + age), P.searchList);
    expect([c(7 * D), c(7 * D + 1), c(90 * D), c(90 * D + 1)]).toEqual(["fresh", "stale", "stale", "expired"]);
  });
});

describe("effectiveSearchWindow (rule SX)", () => {
  it("shortens for empty searches or fetched_empty pages", () => {
    const short = { freshMs: 24 * H, staleMs: 48 * H };
    expect(effectiveSearchWindow(P, { productsTotal: 0, anyPageFetchedEmpty: false })).toEqual(short);
    expect(effectiveSearchWindow(P, { productsTotal: 9, anyPageFetchedEmpty: true })).toEqual(short);
    expect(effectiveSearchWindow(P, { productsTotal: 9, anyPageFetchedEmpty: false })).toBe(P.searchList);
  });
  it("never lengthens a shorter list window", () => {
    const p = { ...P, searchList: { freshMs: H, staleMs: 3 * H } };
    expect(effectiveSearchWindow(p, { productsTotal: 0, anyPageFetchedEmpty: false })).toEqual({ freshMs: H, staleMs: 3 * H });
  });
});

describe("toFreshnessInfo", () => {
  it("computes staleAt/expiresAt as ISO", () => {
    const i = toFreshnessInfo(ms(0), ms(8 * D), P.searchList);
    expect(i).toEqual({
      state: "stale", asOf: "1970-01-01T00:00:00.000Z", staleAt: "1970-01-08T00:00:00.000Z", expiresAt: "1970-04-01T00:00:00.000Z",
    });
  });
});

const metrics = (ppd: number, grams = 50) => ({ totalProteinG: grams, proteinPerDollar: ppd, costPerGramProteinMinor: 1, productGramsPerDollar: null });
const comp = (qs: "verified" | "unverified" = "verified") => ({
  formula: "per_100g_x_net_mass", proteinGPerBasis: 20, netQuantityG: 100, netQuantityMl: null, servingsTotal: null,
  packCount: 1, packCountState: "verified", quantityState: qs, notes: [],
}) as never;
const item = (id: string, pos: number, outcome: RankOutcome, o: Partial<{ priceAt: number | null; matchedAt: number; page: number | null; asin: string | null; amount: number | null }> = {}): MaterialisedItem => ({
  productId: id as ProductId,
  product: { productId: id as ProductId, marketplace: "US", asin: ("asin" in o ? o.asin : "B000000001") as never, identityConfidence: "high", title: id, brand: null, imageUrl: null, productUrl: null, page: "page" in o ? (o.page as number | null) : 1, position: pos } as ProductSummary,
  price: { amountMinor: "amount" in o ? (o.amount as number | null) : 1000, currency: "USD" as never, listPriceMinor: null, availability: "in_stock" as never, state: "verified", observedAt: "priceAt" in o ? (o.priceAt === null ? null : ms(o.priceAt!)) : ms(T0) },
  nutrition: { source: "usda" as never, sourceRef: null, method: "gtin" as never, matchConfidence: "verified" as never, matchScore: 100, verified: true, matchedName: null, basis: null, proteinGPerBasis: 20, servingSizeText: null, matchedAt: ms("matchedAt" in o ? o.matchedAt! : T0), expiresAt: ms(T0 + 180 * D) },
  outcome,
  pageAttributionUnknown: o.page === null,
});
const ranked = (ppd: number, grams = 50): RankOutcome => ({ rankStatus: "ranked", metrics: metrics(ppd, grams), computation: comp() });
const result = (items: MaterialisedItem[], asOf = T0): MaterialisedResult => ({ rankingVersion: "v1", computedAt: ms(asOf), asOf: ms(asOf), items });
const ctx = (now: number, extra = {}) => ({
  now: ms(now), policy: P, searchId: "srch_a" as SearchId, sourceSearchId: "srch_a" as SearchId, servedFrom: "this_search" as const,
  effectiveSearchWindow: P.searchList, ...extra,
});

describe("toPublicResult", () => {
  it("fresh result read soon after", () => {
    const r = toPublicResult(result([item("a", 1, ranked(2))]), ctx(T0 + H));
    expect(r.freshness.state).toBe("fresh");
    expect(r.ranked[0]!.price.freshness).toBe("fresh");
    expect(r.ranked[0]!.warnings).toEqual([]);
    expect(r.ranked[0]!.verification.allVerified).toBe(true);
  });
  it("a defaulted (unverified) pack count clears verification.quantities and allVerified even when quantityState is verified (nutrition-normalization 9.1 g)", () => {
    const c = { ...(comp() as object), packCountState: "unverified" } as never;
    const o: RankOutcome = { rankStatus: "ranked", metrics: metrics(2), computation: c } as never;
    const r = toPublicResult(result([item("a", 1, o)]), ctx(T0 + H));
    expect(r.ranked[0]!.verification.quantities).toBe(false);
    expect(r.ranked[0]!.verification.allVerified).toBe(false);
  });
  it("public metrics are display-rounded after sorting on unrounded values; unrankable order tolerates NaN positions", () => {
    const m = (ppd: number) => ({ totalProteinG: 50.04, proteinPerDollar: ppd, costPerGramProteinMinor: 1.005, productGramsPerDollar: 33.349 });
    const a: RankOutcome = { rankStatus: "ranked", metrics: m(10.0004), computation: comp() } as never;
    const b: RankOutcome = { rankStatus: "ranked", metrics: m(10.0003), computation: comp() } as never;
    const r = toPublicResult(result([item("b", 1, b), item("a", 2, a)]), ctx(T0 + H));
    expect(r.ranked.map((x) => x.productId)).toEqual(["a", "b"]); // order from unrounded values although both display 10
    expect(r.ranked[0]!.metrics).toEqual({ totalProteinG: 50, proteinPerDollar: 10, costPerGramProteinMinor: 1.01, productGramsPerDollar: 33.3 });
    const un: RankOutcome = { rankStatus: "unrankable", reasons: [] } as never;
    const u = toPublicResult(result([item("z", Number.NaN, un), item("m", 1, un), item("a", Number.NaN, un)]), ctx(T0 + H));
    expect(u.unrankable.map((x) => x.productId)).toEqual(["m", "a", "z"]);
  });
  it("result computed 60 h earlier is stale under a 24 h/72 h window and not frozen fresh", () => {
    const w = { freshMs: 24 * H, staleMs: 72 * H };
    const r = toPublicResult(result([item("a", 1, ranked(2))]), ctx(T0 + 60 * H, { effectiveSearchWindow: w }));
    expect(r.freshness.state).toBe("stale");
    const r2 = toPublicResult(result([item("a", 1, ranked(2))]), ctx(T0 + 73 * H, { effectiveSearchWindow: w }));
    expect(r2.freshness.state).toBe("expired");
  });
  it("empty-search window: 60 h old is expired", () => {
    const w = effectiveSearchWindow(P, { productsTotal: 0, anyPageFetchedEmpty: false });
    expect(toPublicResult(result([]), ctx(T0 + 60 * H, { effectiveSearchWindow: w })).freshness.state).toBe("expired");
  });
  it("price stale -> warning, still ranked; expired -> demoted to unrankable price_expired", () => {
    const items = [item("a", 1, ranked(2)), item("b", 2, ranked(3))];
    const stale = toPublicResult(result(items), ctx(T0 + 8 * D));
    expect(stale.ranked).toHaveLength(2);
    expect(stale.ranked[0]!.warnings).toContain("price_stale");
    const edge = toPublicResult(result(items), ctx(T0 + 90 * D));
    expect(edge.counts.ranked).toBe(2);
    const exp = toPublicResult(result(items), ctx(T0 + 90 * D + 1));
    expect(exp.counts).toEqual({ ranked: 0, rankedUnverified: 0, unrankable: 2, total: 2 });
    expect(exp.unrankable[0]!.reasons.map((x) => x.code)).toEqual(["price_expired"]);
    expect(exp.unrankable[0]!.price.freshness).toBe("expired");
    expect(exp.unrankable[0]!.verification).toMatchObject({ ranking: false, allVerified: false });
    expect(exp.unrankable[0]!.warnings).toEqual([]);
  });
  it("ranked_unverified with expired price is demoted too", () => {
    const o: RankOutcome = { rankStatus: "ranked_unverified", metrics: metrics(1), computation: comp("unverified"), unverifiedReasons: ["quantity_inferred"] };
    const r = toPublicResult(result([item("a", 1, o)]), ctx(T0 + 91 * D));
    expect(r.unrankable).toHaveLength(1);
  });
  it("never promotes: unrankable stays unrankable even with fresh data", () => {
    const o: RankOutcome = { rankStatus: "unrankable", reasons: [{ code: "protein_missing", message: "x" }] };
    const r = toPublicResult(result([item("a", 1, o)]), ctx(T0));
    expect(r.counts).toEqual({ ranked: 0, rankedUnverified: 0, unrankable: 1, total: 1 });
    expect(r.unrankable[0]!.reasons[0]!.code).toBe("protein_missing");
  });
  it("ranked_unverified stays in its own section and is never allVerified", () => {
    const o: RankOutcome = { rankStatus: "ranked_unverified", metrics: metrics(1), computation: comp("unverified"), unverifiedReasons: ["quantity_inferred"] };
    const r = toPublicResult(result([item("a", 1, o)]), ctx(T0));
    expect(r.rankedUnverified).toHaveLength(1);
    expect(r.ranked).toHaveLength(0);
    expect(r.rankedUnverified[0]!.verification.allVerified).toBe(false);
  });
  it("nutrition_stale boundary at matchedAt + 90 d", () => {
    const it0 = item("a", 1, ranked(2), { priceAt: T0 + 100 * D });
    const at = (now: number) => toPublicResult(result([it0]), ctx(now)).ranked[0]!;
    expect(at(T0 + 90 * D).warnings).not.toContain("nutrition_stale");
    expect(at(T0 + 90 * D + 1).warnings).toContain("nutrition_stale");
    expect(at(T0 + 90 * D + 1).nutrition!.freshness).toBe("stale");
    expect(at(T0 + 180 * D + 1).nutrition!.freshness).toBe("expired");
    expect(at(T0 + 180 * D + 1).rankStatus).toBe("ranked"); // expired nutrition is not hidden
  });
  it("null price observedAt -> freshness null, no price warnings; attribution warning; nutrition null", () => {
    const i = item("a", 1, ranked(2), { priceAt: null, page: null });
    const r = toPublicResult(result([{ ...i, nutrition: null }]), ctx(T0 + 400 * D));
    expect(r.ranked[0]!.price.freshness).toBeNull();
    expect(r.ranked[0]!.price.observedAt).toBeNull();
    expect(r.ranked[0]!.warnings).toEqual(["page_attribution_unknown"]);
    expect(r.ranked[0]!.nutrition).toBeNull();
    expect(r.ranked[0]!.verification.nutrition).toBe(false);
  });
  it("sorts and renumbers; tie-breaks deterministic; unrankable by position", () => {
    const u: RankOutcome = { rankStatus: "unrankable", reasons: [{ code: "price_missing", message: "x" }] };
    const r = toPublicResult(result([
      item("c", 1, ranked(1)), item("b", 2, ranked(2, 40), { amount: 900 }), item("a", 3, ranked(2, 40), { amount: 900 }),
      item("d", 4, ranked(2, 60), { amount: 900 }), item("e", 5, ranked(2, 40), { amount: 800 }),
      item("z", 9, u), item("y", 6, u),
    ]), ctx(T0));
    expect(r.ranked.map((x) => x.productId)).toEqual(["e", "d", "a", "b", "c"]);
    expect(r.ranked.map((x) => x.rank)).toEqual([1, 2, 3, 4, 5]);
    expect(r.unrankable.map((x) => x.productId)).toEqual(["y", "z"]);
    expect(r.counts.total).toBe(7);
  });
  it("capacity state is separate from freshness", () => {
    const old = result([item("a", 1, ranked(2))]);
    const r = toPublicResult(old, ctx(T0 + 100 * D, { staleReason: "allowance_exhausted", servedFrom: "previous_search", sourceSearchId: "srch_old" }));
    expect(r.freshness.state).toBe("expired");
    expect(r.staleReason).toBe("allowance_exhausted");
    expect(r.servedFrom).toBe("previous_search");
    expect(r.sourceSearchId).toBe("srch_old");
    expect(toPublicResult(old, ctx(T0)).staleReason).toBeNull();
  });
  it("does not mutate input", () => {
    const m = result([item("a", 1, ranked(2))]);
    const snap = JSON.stringify(m);
    toPublicResult(m, ctx(T0 + 100 * D));
    expect(JSON.stringify(m)).toBe(snap);
  });
});
