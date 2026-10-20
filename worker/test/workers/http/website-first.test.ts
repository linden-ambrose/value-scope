import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../../../src/index";
import { isWebsiteFirst } from "../../../src/http/website-first";

const BASE = "https://valuescope.test";
const boom = (name: string) => () => { throw new Error(`${name} accessed`); };

/** No DB, no queues; getters throw if anything touches them. */
function wfEnv(extra: Record<string, unknown> = {}): Env {
  const e: Record<string, unknown> = { SCRAPING_ENABLED: "false", VALUESCOPE_MODE: "website_first", ...extra };
  for (const k of ["SEARCH_QUEUE", "NUTRITION_QUEUE"]) Object.defineProperty(e, k, { get: boom(k), enumerable: true });
  return e as unknown as Env;
}

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => { fetchSpy = vi.spyOn(globalThis, "fetch"); });
afterEach(() => { expect(fetchSpy).not.toHaveBeenCalled(); fetchSpy.mockRestore(); });

const call = (path: string, init?: RequestInit, env: Env = wfEnv()) =>
  (worker.fetch as (r: Request, e: Env) => Promise<Response>)(new Request(BASE + path, init), env);
const post = (body: unknown, headers: Record<string, string> = { "Content-Type": "application/json" }) =>
  call("/api/searches", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });

async function code(res: Response): Promise<string> {
  return ((await res.json()) as { error: { code: string } }).error.code;
}
function common(res: Response): void {
  expect(res.headers.get("X-Request-Id")).toMatch(/^[\x21-\x7e]{1,128}$/);
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
}

describe("website-first mode", () => {
  it("isWebsiteFirst: explicit mode, or DB absent (fail closed)", () => {
    expect(isWebsiteFirst({ VALUESCOPE_MODE: "website_first", DB: {} })).toBe(true);
    expect(isWebsiteFirst({ DB: undefined })).toBe(true);
    expect(isWebsiteFirst({ DB: {} })).toBe(false);
    expect(isWebsiteFirst({ VALUESCOPE_MODE: "full", DB: {} })).toBe(false);
  });

  it("fail closed: full-mode vars without DB use website-first", async () => {
    const res = await call("/api/health", undefined, wfEnv({ VALUESCOPE_MODE: "full", SCRAPING_ENABLED: "true" }));
    expect(res.status).toBe(200);
  });

  it("GET /api/health 200", async () => {
    const res = await call("/api/health");
    expect(res.status).toBe(200);
    common(res);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const b = (await res.json()) as { ok: boolean; version: string; time: string };
    expect(b.ok).toBe(true);
    expect(b.version).toBe("m6");
    expect(new Date(b.time).toISOString()).toBe(b.time);
  });

  it("GET /api/metrics/registry 200, cacheable, ETag 304", async () => {
    const res = await call("/api/metrics/registry");
    expect(res.status).toBe(200);
    common(res);
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=60");
    const etag = res.headers.get("ETag")!;
    expect(etag).toMatch(/^"metrics-registry-/);
    expect(Object.keys((await res.json()) as object).length).toBeGreaterThan(0);
    const r2 = await call("/api/metrics/registry", { headers: { "If-None-Match": etag } });
    expect(r2.status).toBe(304);
  });

  it("POST /api/searches: valid => 429 search_capacity_reached / scraping_disabled", async () => {
    const res = await post({ query: "whey protein" });
    expect(res.status).toBe(429);
    common(res);
    const b = (await res.json()) as { error: { code: string; capacity: unknown } };
    expect(b.error.code).toBe("search_capacity_reached");
    expect(b.error.capacity).toEqual({ reason: "scraping_disabled", resetsAt: null, suggestions: [] });
    expect((b.error as unknown as { message: string }).message).toBe("New searches are switched off in this release; there are no saved results to show.");
  });

  it("POST validation errors: 400 / 413", async () => {
    const bad = await post({ query: "" });
    expect(bad.status).toBe(400);
    expect(await code(bad)).toBe("invalid_query");
    const notJson = await post("{nope");
    expect(notJson.status).toBe(400);
    const big = await post(JSON.stringify({ query: "x".repeat(20_000) }));
    expect(big.status).toBe(413);
    expect(await code(big)).toBe("payload_too_large");
    const ct = await post({ query: "whey" }, { "Content-Type": "text/plain" });
    expect(ct.status).toBe(400); // today's contract: a non-JSON content type is invalid_request, not 415
    expect(await code(ct)).toBe("invalid_request");
  });

  it.each([
    "/api/searches/srch_aaaaaaaaaaaaaaaaaaaa",
    "/api/searches/srch_aaaaaaaaaaaaaaaaaaaa/metrics",
    "/api/searches/srch_aaaaaaaaaaaaaaaaaaaa/nutrients",
    "/api/searches/not-an-id",
    "/api/products/asin:US:B0ABC12345",
    "/api/recent-queries",
    "/api/nothing-here",
  ])("GET %s => 404 not_found", async (p) => {
    const res = await call(p);
    expect(res.status).toBe(404);
    common(res);
    expect(await code(res)).toBe("not_found");
  });

  it("admin paths 404 with no-store and Vary", async () => {
    for (const method of ["GET", "POST"]) {
      const res = await call("/api/admin/budget", { method });
      expect(res.status).toBe(404);
      expect(await code(res)).toBe("not_found");
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("Vary")).toBe("Authorization");
    }
  });

  it.each([
    ["/api/health", "DELETE", "GET"],
    ["/api/metrics/registry", "POST", "GET"],
    ["/api/searches", "GET", "POST"],
    ["/api/searches/srch_aaaaaaaaaaaaaaaaaaaa", "POST", "GET"],
    ["/api/products/asin:US:B0ABC12345", "PUT", "GET"],
  ])("%s %s => 405 Allow %s", async (p, method, allow) => {
    const res = await call(p, { method });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe(allow);
    expect(await code(res)).toBe("method_not_allowed");
  });

  it("scheduled() and queue() resolve without touching DB or queues", async () => {
    const env = wfEnv();
    Object.defineProperty(env, "DB", { get: boom("DB"), enumerable: true });
    const acked = vi.fn();
    const batch = { queue: "vs-search", messages: [{ ack: acked, retry: acked, body: {} }], ackAll: acked, retryAll: acked };
    await expect(worker.queue!(batch as never, env, {} as ExecutionContext)).resolves.toBeUndefined();
    await expect(worker.scheduled!({ cron: "*/5 * * * *", scheduledTime: 0 } as never, env, {} as ExecutionContext)).resolves.toBeUndefined();
    expect(acked).not.toHaveBeenCalled();
  });
});

describe("explicit website_first with a DB binding present", () => {
  const trap: unknown = new Proxy(function () {}, {
    get() { throw new Error("DB touched"); },
    apply() { throw new Error("DB touched"); },
    has() { throw new Error("DB touched"); },
    ownKeys() { throw new Error("DB touched"); },
  });
  const env = (): Env => ({ SCRAPING_ENABLED: "true", VALUESCOPE_MODE: "website_first", DB: trap } as unknown as Env);

  it("serves fail-closed website-first answers and never touches DB", async () => {
    expect((await call("/api/health", undefined, env())).status).toBe(200);
    const p = await call("/api/searches", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: "whey" }) }, env());
    expect(p.status).toBe(429);
    expect(((await p.json()) as { error: { capacity: { reason: string } } }).error.capacity.reason).toBe("scraping_disabled");
    for (const path of ["/api/searches/srch_aaaaaaaaaaaaaaaaaaaa", "/api/searches/srch_aaaaaaaaaaaaaaaaaaaa/metrics", "/api/searches/srch_aaaaaaaaaaaaaaaaaaaa/nutrients", "/api/products/asin:US:B0ABC12345"]) {
      expect((await call(path, undefined, env())).status).toBe(404);
    }
    await expect(worker.scheduled!({ cron: "0 * * * *", scheduledTime: 0 } as never, env(), {} as ExecutionContext)).resolves.toBeUndefined();
    const acked = vi.fn();
    const batch = { queue: "vs-search", messages: [{ ack: acked, retry: acked, body: {} }], ackAll: acked, retryAll: acked };
    await expect(worker.queue!(batch as never, env(), {} as ExecutionContext)).resolves.toBeUndefined();
    expect(acked).not.toHaveBeenCalled();
  });
});
