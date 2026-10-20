import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DbError } from "../../../src/db/core";
import { buildHttpDeps, handleHttp, handleRequest, lastResortResponse } from "../../../src/http/index";
import type { Env } from "../../../src/index";
import { BASE, harness, rawDb, resetDb, seedSearch, T0 } from "./http-fixtures";

const ROUTES: [string, string, string][] = [
  ["/api/health", "DELETE", "GET"],
  ["/api/searches", "GET", "POST"],
  ["/api/searches/srch_aaaaaaaaaaaaaaaaaaaa", "POST", "GET"],
  ["/api/products/asin:US:B0ABC12345", "PUT", "GET"],
];

function expectCommon(res: Response, json = true): void {
  expect(res.headers.get("X-Request-Id")).toMatch(/^req-\d+$/);
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("Cache-Control")).not.toBeNull();
  if (json) expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
  for (const h of ["Access-Control-Allow-Origin", "Set-Cookie"]) expect(res.headers.get(h)).toBeNull();
}

beforeEach(resetDb);

describe("router", () => {
  it("GET /api/health: no D1, HealthResponse, no-store", async () => {
    const h = harness();
    const res = await h.call("/api/health");
    expect(res.status).toBe(200);
    expect(h.lastCount).toBe(0);
    expectCommon(res);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(await res.json()).toEqual({ ok: true, time: new Date(T0).toISOString(), version: "test" });
  });

  it.each(ROUTES)("%s %s => 405 with Allow %s", async (path, method, allow) => {
    const h = harness();
    const res = await h.call(path, { method });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe(allow);
    expectCommon(res);
    const b = (await res.json()) as { error: { code: string; requestId: string; retryable: boolean } };
    expect(b.error).toMatchObject({ code: "method_not_allowed", retryable: false });
    expect(b.error.requestId).toBe(res.headers.get("X-Request-Id"));
  });

  it.each([
    "/", "/api", "/api/searches/", "/api/nope", "/api/recent-queries", "/api/health/", "/api/searches/srch_short", "/api/searches/srch_aaaaaaaaaaaaaaaaaaaa/x",
    "/api/products/not-an-id", "/api/products/asin%3AUS%3Ab0abc12345", "/api/products/%E0%A4%A", "/api/searches/srch_aaaaaaaaaaaaaaaaaaa%21",
  ])("%s => 404 not_found envelope", async (path) => {
    const h = harness();
    const res = await h.call(path);
    expect(res.status).toBe(404);
    expectCommon(res);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("not_found");
  });

  it("admin routes answer 404 (no-store, Vary: Authorization, no D1) while ADMIN_TOKEN is unset", async () => {
    const h = harness({ adminToken: null });
    for (const [p, m] of [["/api/admin/stats", "GET"], ["/api/admin/scraping", "POST"], ["/api/admin", "GET"]] as const) {
      const res = await h.call(p, { method: m, headers: { Authorization: "Bearer secret-token" } });
      expect(res.status).toBe(404);
      expectCommon(res);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("Vary")).toBe("Authorization");
      expect(h.lastCount).toBe(0);
    }
  });

  it("an unexpected exception is a 500 internal_error envelope (no message, no stack); DbError unavailable => 503 Retry-After 5", async () => {
    const sid = await seedSearch({ query: "boom", status: "queued", asOf: null });
    const h = harness({ readRepo: { readPublicJob: () => Promise.reject(new Error("SECRET stack detail")) } as never });
    const res = await h.call(`/api/searches/${sid}`);
    expect(res.status).toBe(500);
    expectCommon(res);
    const text = await res.text();
    expect(text).not.toMatch(/SECRET|stack/);
    expect(JSON.parse(text).error).toMatchObject({ code: "internal_error", retryable: true, requestId: res.headers.get("X-Request-Id") });

    const h2 = harness({ readRepo: { readPublicJob: () => Promise.reject(new DbError("unavailable", "d1 down SECRET")) } as never });
    const r2 = await h2.call(`/api/searches/${sid}`);
    expect(r2.status).toBe(503);
    expect(r2.headers.get("Retry-After")).toBe("5");
    expect(await r2.text()).not.toMatch(/SECRET/);
  });

  it("production composition wires queryStats to the D1 reader (F-b) and the late-ingest deps to the gated consumer deps", async () => {
    const deps = buildHttpDeps(env as unknown as Env);
    expect(await deps.queryStats("US|whey isolate")).toEqual({ curated: false, requestsSinceScrape: 0 });
    await rawDb.prepare("INSERT INTO recent_queries (query_key, marketplace, query_display, last_requested_at, curated, request_count, requests_since_scrape) VALUES ('US|whey isolate', 'US', 'whey isolate', 1, 1, 0, 4)").run();
    expect(await deps.queryStats("US|whey isolate")).toEqual({ curated: true, requestsSinceScrape: 4 });
    expect(deps.liveTransportWired).toBe(false);
    expect(deps.adminToken).toBeNull();
    const ld = deps.lateIngestDeps(new AbortController().signal);
    expect(ld.provider.id).toBe(deps.providerId);
  });

  it("outermost error paths: a deps-build failure and the last-resort 500 carry no-store + Vary: Authorization on admin paths", async () => {
    const res = await handleHttp(new Request(`${BASE}/api/admin/stats`), null as unknown as Env);
    expect(res.status).toBe(500);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Vary")).toBe("Authorization");
    const pub = await handleHttp(new Request(`${BASE}/api/health`), null as unknown as Env);
    expect(pub.status).toBe(500);
    expect(pub.headers.get("Vary")).toBeNull();
    const last = lastResortResponse(new Request(`${BASE}/api/admin/budget/trip`, { method: "POST" }));
    expect(last.status).toBe(500);
    expect(last.headers.get("Cache-Control")).toBe("no-store");
    expect(last.headers.get("Vary")).toBe("Authorization");
    expect(lastResortResponse(new Request(`${BASE}/api/health`)).headers.get("Vary")).toBeNull();
    // a throw inside handleRequest on an admin path (request-id generator) also gets the admin headers
    const h = harness({ adminToken: "t" });
    const deps = { ...h.deps, ids: { ...h.deps.ids, requestId: () => { throw new Error("x"); } } };
    const r2 = await handleRequest(new Request(`${BASE}/api/admin/stats`), deps);
    expect(r2.headers.get("Vary")).toBe("Authorization");
  });

  it("a throwing request-id generator still yields an envelope with X-Request-Id", async () => {
    const h = harness();
    const deps = { ...h.deps, ids: { ...h.deps.ids, requestId: () => { throw new Error("x"); } } };
    const res = await handleRequest(new Request(`${BASE}/api/health`), deps);
    expect(res.status).toBe(500);
    expect(res.headers.get("X-Request-Id")).toBe("invalid-request-id");
  });

  it("the Worker fetch export routes through production deps (health), and global fetch is never called", async () => {
    const before = vi.mocked(globalThis.fetch).mock.calls.length;
    const res = await exports.default.fetch(new Request(`${BASE}/api/health`));
    expect(res.status).toBe(200);
    const b = (await res.json()) as { ok: boolean; version: string };
    expect(b).toMatchObject({ ok: true, version: "m6" });
    expect(res.headers.get("X-Request-Id")).toMatch(/^[0-9a-f-]{36}$/);
    const nf = await exports.default.fetch(new Request(`${BASE}/nope`));
    expect(nf.status).toBe(404);
    expect(vi.mocked(globalThis.fetch).mock.calls.length).toBe(before);
  });
});
