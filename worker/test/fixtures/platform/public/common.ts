// Shared helpers for typed public fixtures. Brand casts live here only.
import type {
  Asin, CurrencyCode, FreshnessInfo, IsoTimestamp, ProductId, RecentQuery, SearchId,
} from "@valuescope/contracts";

export const iso = (s: string): IsoTimestamp => s as IsoTimestamp;
export const searchId = (s: string): SearchId => s as SearchId;
export const productId = (s: string): ProductId => s as ProductId;
export const asin = (s: string): Asin => s as Asin;
export const USD = "USD" as CurrencyCode;

export const REQUEST_ID = "req_01HZX3K9Q2";
export const SEARCH_A = searchId("srch_0123456789abcdefghij");
export const SEARCH_PREV = searchId("srch_prevPREVprevPREVprev");

export const FRESH: FreshnessInfo = {
  state: "fresh",
  asOf: iso("2026-10-09T12:00:00.000Z"),
  staleAt: iso("2026-10-10T12:00:00.000Z"),
  expiresAt: iso("2026-10-16T12:00:00.000Z"),
};
export const STALE: FreshnessInfo = {
  state: "stale",
  asOf: iso("2026-10-01T12:00:00.000Z"),
  staleAt: iso("2026-10-02T12:00:00.000Z"),
  expiresAt: iso("2026-10-08T12:00:00.000Z"),
};

export const RECENT: RecentQuery[] = [
  { query: "protein bars", marketplace: "US", lastRequestedAt: iso("2026-10-09T18:30:00.000Z"), requestCount: 42 },
  { query: "whey protein", marketplace: "US", lastRequestedAt: iso("2026-10-08T09:15:00.000Z"), requestCount: 17 },
];
