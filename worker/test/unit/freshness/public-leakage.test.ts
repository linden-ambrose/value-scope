// Task L: toPublicResult must build output from an explicit allowlist; injected internal properties must never reach public JSON.
import { describe, expect, it } from "vitest";
import type { EpochMs, ProductId, ProductSummary, SearchId } from "@valuescope/contracts";
import { DEFAULT_FRESHNESS_POLICY as P, toPublicResult } from "../../../src/domain/freshness";
import type { MaterialisedItem, MaterialisedResult, RankOutcome } from "../../../src/internal/materialised";
import { findLeaks } from "../api/leakage.test";

const T0 = 1_700_000_000_000;
const ms = (n: number): EpochMs => n as EpochMs;
const S = (n: number) => `LEAK_SENTINEL_${n}`;

// Allowlists derived from packages/contracts/src/public/ranking.ts.
const KEYS = {
  result: ["searchId", "sourceSearchId", "servedFrom", "staleReason", "rankingVersion", "computedAt", "asOf", "freshness", "counts", "ranked", "rankedUnverified", "unrankable"],
  freshness: ["state", "asOf", "staleAt", "expiresAt"],
  counts: ["ranked", "rankedUnverified", "unrankable", "total"],
  product: ["productId", "marketplace", "asin", "identityConfidence", "title", "brand", "imageUrl", "productUrl", "page", "position"],
  price: ["amountMinor", "currency", "listPriceMinor", "availability", "state", "observedAt", "freshness"],
  nutrition: ["source", "sourceRef", "method", "matchConfidence", "matchScore", "verified", "matchedName", "basis", "proteinGPerBasis", "servingSizeText", "freshness"],
  verification: ["nutrition", "quantities", "price", "ranking", "allVerified"],
  metrics: ["totalProteinG", "proteinPerDollar", "costPerGramProteinMinor", "productGramsPerDollar"],
  computation: ["formula", "proteinGPerBasis", "netQuantityG", "netQuantityMl", "servingsTotal", "packCount", "packCountState", "quantityState", "notes"],
  ranked: ["productId", "product", "price", "nutrition", "warnings", "verification", "rankStatus", "rank", "metrics", "computation"],
  rankedUnverified: ["productId", "product", "price", "nutrition", "warnings", "verification", "rankStatus", "rank", "metrics", "computation", "unverifiedReasons"],
  unrankable: ["productId", "product", "price", "nutrition", "warnings", "verification", "rankStatus", "reasons"],
};
const sorted = (o: object) => Object.keys(o).sort();
const want = (k: keyof typeof KEYS) => [...KEYS[k]].sort();

const metrics = { totalProteinG: 50, proteinPerDollar: 5, costPerGramProteinMinor: 1, productGramsPerDollar: null };
const comp = { formula: "per_100g_x_net_mass", proteinGPerBasis: 20, netQuantityG: 100, netQuantityMl: null, servingsTotal: null, packCount: 1, packCountState: "verified", quantityState: "verified", notes: [], ledgerEntryId: S(10), internalNotes: S(11) };
const met = { ...metrics, snapshotId: S(12) };

function item(id: string, outcome: object, n: number): MaterialisedItem {
  return {
    productId: id as ProductId,
    product: {
      productId: id as ProductId, marketplace: "US", asin: "B000000001", identityConfidence: "high", title: id, brand: null,
      imageUrl: null, productUrl: null, page: 1, position: n,
      providerRaw: S(1), snapshotId: S(2), rawPayload: { x: S(3) }, apiKey: S(4), authorization: S(5),
    } as unknown as ProductSummary,
    price: {
      amountMinor: 1000, currency: "USD", listPriceMinor: null, availability: "in_stock", state: "verified", observedAt: ms(T0),
      ledger: S(6), providerCostUsd: S(7), reservedUnits: S(8), budgetPeriodId: S(9),
    } as never,
    nutrition: {
      source: "usda", sourceRef: null, method: "gtin", matchConfidence: "verified", matchScore: 100, verified: true, matchedName: null,
      basis: null, proteinGPerBasis: 20, servingSizeText: null, matchedAt: ms(T0), expiresAt: ms(T0 + 1000),
      sourcePayload: S(13), labelImage: S(14), matchEvidence: S(15),
    } as never,
    outcome: outcome as RankOutcome,
    pageAttributionUnknown: false,
    internalItemNote: S(16),
  } as never;
}

const m: MaterialisedResult = {
  rankingVersion: "v1", computedAt: ms(T0), asOf: ms(T0),
  items: [
    item("r", { rankStatus: "ranked", metrics: met, computation: comp, extraOutcome: S(17) }, 1),
    item("u", { rankStatus: "ranked_unverified", metrics: met, computation: comp, unverifiedReasons: ["x"], extraOutcome: S(18) }, 2),
    item("n", { rankStatus: "unrankable", reasons: [{ code: "no_price", message: "m", providerCode: S(19) }], extraOutcome: S(20) }, 3),
  ],
  budget: S(21), ledger: S(22), switches: S(23),
} as never;

const out = toPublicResult(m, {
  now: ms(T0 + 1000), policy: P, searchId: "srch_a" as SearchId, sourceSearchId: "srch_a" as SearchId,
  servedFrom: "this_search", effectiveSearchWindow: P.searchList,
});
const R = out.ranked[0]!, U = out.rankedUnverified[0]!, N = out.unrankable[0]!;
const json = JSON.stringify(out);

describe("toPublicResult output allowlist", () => {
  it("sanity: all three item kinds present", () => {
    expect(out.counts.total).toBe(3);
    expect(R.rankStatus).toBe("ranked");
    expect(U.rankStatus).toBe("ranked_unverified");
    expect(N.rankStatus).toBe("unrankable");
  });
  it("result-level, freshness, counts and verification keys equal the allowlist", () => {
    expect(sorted(out)).toEqual(want("result"));
    expect(sorted(out.freshness)).toEqual(want("freshness"));
    expect(sorted(out.counts)).toEqual(want("counts"));
    for (const x of [R, U, N]) expect(sorted(x.verification)).toEqual(want("verification"));
  });
  it("item envelopes equal the allowlist", () => {
    expect(sorted(R)).toEqual(want("ranked"));
    expect(sorted(U)).toEqual(want("rankedUnverified"));
    expect(sorted(N)).toEqual(want("unrankable"));
  });
  it("nutrition internal matchedAt/expiresAt are stripped", () => {
    expect(json).not.toContain("matchedAt");
    expect(json).not.toContain("expiresAt\":\"" + new Date(T0 + 1000).toISOString());
  });
  it("sentinels injected at result, item, metrics and outcome level never appear", () => {
    for (const n of [16, 17, 18, 20, 21, 22, 23, 12]) expect(json).not.toContain(S(n));
    for (const x of [R, U]) expect(sorted(x.metrics)).toEqual(want("metrics"));
  });
  it("shared leakage helper (worker/test/unit/api/leakage.test.ts) finds nothing", () => {
    expect(findLeaks({ publicResult: out })).toEqual([]);
  });

  // toPublicResult builds every public object field by field; unknown keys on materialised input never survive.
  const objs: Array<[string, (x: typeof R | typeof U) => object, keyof typeof KEYS]> = [
    ["product", (x) => x.product, "product"],
    ["price", (x) => x.price, "price"],
    ["nutrition", (x) => x.nutrition!, "nutrition"],
    ["computation", (x) => x.computation, "computation"],
  ];
  for (const [name, pick, k] of objs) {
    it(`${name} keys equal the allowlist`, () => {
      expect(sorted(pick(R))).toEqual(want(k));
      expect(sorted(pick(U))).toEqual(want(k));
    });
  }
  it("unrankable reason objects contain only code and message", () => {
    for (const r of N.reasons) expect(sorted(r)).toEqual(["code", "message"]);
  });
  it("no LEAK_SENTINEL_ string anywhere in the serialised result", () => {
    expect(json).not.toMatch(/LEAK_SENTINEL_/);
  });
  it("no sentinel leaks (set is empty)", () => {
    const found = [...json.matchAll(/LEAK_SENTINEL_(\d+)/g)].map((x) => Number(x[1]));
    expect([...new Set(found)].sort((a, b) => a - b)).toEqual([]);
  });
});
