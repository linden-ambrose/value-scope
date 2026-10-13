// The client's response guard must ACCEPT every public response shape the worker's own typed fixtures can emit
// (worker/test/fixtures/platform/public/search.ts: every status, notice, coverage, capacity and failure shape), and keep
// rejecting malformed bodies. Regression for a guard that rejected pageCoverage strings.
import { describe, expect, it } from "vitest";
import { createApiClient } from "../../src/api/client";
import * as fx from "../../../worker/test/fixtures/platform/public/search";

const json = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ETag: '"e1"' } });

const CREATE = [fx.createCacheHit200, fx.createAccepted202, fx.createStaleRefreshing202, fx.createStaleCapacity200];
const GET = [fx.getQueued, fx.getFetching, fx.getFetchingRefreshing, fx.getEnriching, fx.getComplete, fx.getPartial, fx.getUnattributed, fx.getFailed, fx.getFailedCapacity, fx.getStaleWithCapacity];

describe("response guard vs real M6 fixtures", () => {
  it("accepts every createSearch fixture", async () => {
    for (const [i, body] of CREATE.entries()) {
      const c = createApiClient({ fetch: (async () => json(body, i === 1 ? 202 : 200)) as typeof fetch });
      const r = await c.createSearch({ query: "protein bars" });
      expect(r.kind, `create fixture ${i}`).toBe("ok");
    }
  });
  it("accepts every getSearch fixture (all pageCoverage values, failures, capacity with suggestions, previous_search)", async () => {
    const seen = new Set<string>();
    for (const [i, body] of GET.entries()) {
      const id = body.search.searchId;
      const c = createApiClient({ fetch: (async () => json(body, 200)) as typeof fetch });
      const r = await c.getSearch(id);
      expect(r.kind, `get fixture ${i}`).toBe("ok");
      if (body.search.pageCoverage !== null) seen.add(body.search.pageCoverage);
    }
    expect([...seen].sort()).toEqual(["full", "partial", "unattributed"]);
  });
  it("still rejects a malformed capacity suggestion and a non-enum pageCoverage", async () => {
    const bad1 = { ...fx.getStaleWithCapacity, search: { ...fx.getStaleWithCapacity.search, capacity: { ...fx.getStaleWithCapacity.search.capacity, suggestions: [null] } } };
    const bad2 = { ...fx.getComplete, search: { ...fx.getComplete.search, pageCoverage: "everything" } };
    for (const b of [bad1, bad2]) {
      const c = createApiClient({ fetch: (async () => json(b, 200)) as typeof fetch });
      expect(await c.getSearch(b.search.searchId)).toMatchObject({ kind: "network_error", reason: "bad_response" });
    }
  });
});
