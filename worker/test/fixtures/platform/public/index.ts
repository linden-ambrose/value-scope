// Every public endpoint response fixture, keyed by name, for the leakage test.
import * as search from "./search";
import * as misc from "./misc";
import { errorFixtures } from "./errors";

export const PUBLIC_FIXTURES: Record<string, unknown> = {
  createCacheHit200: search.createCacheHit200,
  createAccepted202: search.createAccepted202,
  createStaleRefreshing202: search.createStaleRefreshing202,
  createStaleCapacity200: search.createStaleCapacity200,
  getQueued: search.getQueued,
  getFetching: search.getFetching,
  getFetchingRefreshing: search.getFetchingRefreshing,
  getEnriching: search.getEnriching,
  getComplete: search.getComplete,
  getPartial: search.getPartial,
  getUnattributed: search.getUnattributed,
  getFailed: search.getFailed,
  getFailedCapacity: search.getFailedCapacity,
  getStaleWithCapacity: search.getStaleWithCapacity,
  productDetail: misc.productDetail,
  recentQueries: misc.recentQueries,
  health: misc.health,
  adminBudget: misc.adminBudget,
  adminStats: misc.adminStats,
  cancelResponse: misc.cancelResponse,
  ...Object.fromEntries(Object.entries(errorFixtures).map(([k, v]) => [`error_${k}`, v.body])),
};
