import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { API_ERROR_CODES } from "@valuescope/contracts";
import type { CapacityNotice, IsoTimestamp } from "@valuescope/contracts";
import { API_ERROR_TABLE, buildApiError } from "../../../src/api/errors";

const REQ = "req_test_1";
const NOW = Date.parse("2026-10-10T08:00:00.000Z");
const iso = (s: string) => s as IsoTimestamp;

function docRows(): { code: string; status: number; retryable: boolean }[] {
  const text = readFileSync("../docs/data-contracts.md", "utf8");
  const start = text.indexOf("| `ApiErrorCode` | HTTP | `retryable`");
  expect(start).toBeGreaterThan(-1);
  const rows: { code: string; status: number; retryable: boolean }[] = [];
  for (const line of text.slice(start).split("\n").slice(2)) {
    if (!line.startsWith("|")) break;
    const m = /^\| `([a-z_]+)` \| (\d{3}) \| (true|false) \|/.exec(line);
    if (m) rows.push({ code: m[1]!, status: Number(m[2]), retryable: m[3] === "true" });
  }
  return rows;
}

describe("docs drift: ApiErrorCode table", () => {
  it("matches data-contracts.md for every code, both directions", () => {
    const rows = docRows();
    expect(rows.length).toBe(12);
    for (const r of rows) {
      const spec = (API_ERROR_TABLE as Record<string, { status: number; retryable: boolean }>)[r.code];
      expect(spec, r.code).toBeDefined();
      expect({ status: spec!.status, retryable: spec!.retryable }, r.code).toEqual({ status: r.status, retryable: r.retryable });
    }
    expect(new Set(rows.map((r) => r.code))).toEqual(new Set(API_ERROR_CODES));
    expect(Object.keys(API_ERROR_TABLE).sort()).toEqual([...API_ERROR_CODES].sort());
  });
});

describe("buildApiError", () => {
  it("builds the common envelope for every code and never leaks forbidden tokens", () => {
    for (const code of API_ERROR_CODES) {
      const e = buildApiError(code, { requestId: REQ });
      expect(e.status).toBe(API_ERROR_TABLE[code].status);
      expect(e.headers["X-Request-Id"]).toBe(REQ);
      expect(e.body.error).toMatchObject({ code, requestId: REQ, retryable: API_ERROR_TABLE[code].retryable });
      expect(e.body.error.message).not.toMatch(/bright|snapshot|provider|stack|token|secret|at \S+:\d+/i);
    }
  });
  it("method_not_allowed carries Allow", () => {
    expect(buildApiError("method_not_allowed", { requestId: REQ, allow: ["POST", "OPTIONS"] }).headers["Allow"]).toBe("POST, OPTIONS");
  });
  it("service_unavailable always has Retry-After: 5 and retry metadata when now is given", () => {
    const e = buildApiError("service_unavailable", { requestId: REQ, retryAfterSeconds: 999, nowMs: NOW });
    expect(e.headers["Retry-After"]).toBe("5");
    expect(e.body.error.retry).toEqual({ attempt: 1, maxAttempts: 1, nextRetryAt: "2026-10-10T08:00:05.000Z", lastError: null });
  });
  it("rate_limited has Retry-After and retry.nextRetryAt", () => {
    const e = buildApiError("rate_limited", { requestId: REQ, retryAfterSeconds: 30, nowMs: NOW });
    expect(e.status).toBe(429);
    expect(e.headers["Retry-After"]).toBe("30");
    expect(e.body.error.retry?.nextRetryAt).toBe("2026-10-10T08:00:30.000Z");
    expect(buildApiError("rate_limited", { requestId: REQ }).headers["Retry-After"]).toBe("60");
  });
  it("search_capacity_reached without nowMs never exposes resetsAt as nextRetryAt (header is the 60 s default)", () => {
    const capacity: CapacityNotice = { reason: "allowance_exhausted", resetsAt: iso("2026-10-10T08:10:00.000Z"), suggestions: [] };
    const e = buildApiError("search_capacity_reached", { requestId: REQ, capacity });
    expect(e.headers["Retry-After"]).toBe("60");
    expect(e.body.error.retry).toBeNull();
    const nan = buildApiError("search_capacity_reached", { requestId: REQ, capacity, nowMs: Number.NaN });
    expect(nan.headers["Retry-After"]).toBe("60");
    expect(nan.body.error.retry).toBeNull();
  });
  it("search_capacity_reached carries capacity, Retry-After derived from resetsAt and nextRetryAt = resetsAt", () => {
    const capacity: CapacityNotice = { reason: "allowance_exhausted", resetsAt: iso("2026-10-10T08:10:00.000Z"), suggestions: [] };
    const e = buildApiError("search_capacity_reached", { requestId: REQ, capacity, nowMs: NOW });
    expect(e.status).toBe(429);
    expect(e.headers["Retry-After"]).toBe("600");
    expect(e.body.error.capacity).toEqual(capacity);
    expect(e.body.error.retry?.nextRetryAt).toBe(capacity.resetsAt);
    const noReset = buildApiError("search_capacity_reached", { requestId: REQ, capacity: { reason: "scraping_disabled", resetsAt: null, suggestions: [] } });
    expect(noReset.headers["Retry-After"]).toBe("60");
    expect(noReset.body.error.retry).toBeNull();
  });
  it("search_capacity_reached always has a bounded Retry-After", () => {
    const ra = (o: Parameters<typeof buildApiError>[1]) => buildApiError("search_capacity_reached", o);
    const cap = (resetsAt: string | null): CapacityNotice => ({ reason: "allowance_exhausted", resetsAt: resetsAt === null ? null : iso(resetsAt), suggestions: [] });
    expect(ra({ requestId: REQ }).headers["Retry-After"]).toBe("60");
    expect(ra({ requestId: REQ, capacity: cap(null) }).headers["Retry-After"]).toBe("60");
    const past = ra({ requestId: REQ, nowMs: NOW, capacity: cap("2026-10-01T00:00:00.000Z") });
    expect(past.headers["Retry-After"]).toBe("60");
    expect(past.body.error.retry?.nextRetryAt).toBe("2026-10-10T08:01:00.000Z");
    expect(ra({ requestId: REQ, nowMs: NOW, capacity: cap("2026-10-10T08:00:00.400Z") }).headers["Retry-After"]).toBe("1");
    const far = ra({ requestId: REQ, nowMs: NOW, capacity: cap("2099-01-01T00:00:00.000Z") });
    expect(far.headers["Retry-After"]).toBe(String(35 * 24 * 3600));
    expect(far.body.error.retry?.nextRetryAt).toBe(new Date(NOW + 35 * 24 * 3600 * 1000).toISOString());
    expect(ra({ requestId: REQ, retryAfterSeconds: 10 ** 12 }).headers["Retry-After"]).toBe(String(35 * 24 * 3600));
    expect(ra({ requestId: REQ, nowMs: NaN, capacity: cap("garbage") }).headers["Retry-After"]).toBe("60");
  });
  it("sanitises requestId in header and body", () => {
    for (const bad of ["a\r\nSet-Cookie: x", "a\u0000b", "id-é", "", "x".repeat(129), "has space", "tab\t"]) {
      const e = buildApiError("not_found", { requestId: bad });
      expect(e.headers["X-Request-Id"]).toBe("invalid-request-id");
      expect(e.body.error.requestId).toBe("invalid-request-id");
    }
    const ok = "x".repeat(128);
    expect(buildApiError("not_found", { requestId: ok }).headers["X-Request-Id"]).toBe(ok);
    expect(buildApiError("not_found", { requestId: "req_01-AB.z" }).body.error.requestId).toBe("req_01-AB.z");
  });
  it("details only for validation codes; internal_error has none; capacity only for capacity code", () => {
    const details = [{ field: "pages", problem: "too_large" }];
    expect(buildApiError("invalid_request", { requestId: REQ, details }).body.error.details).toEqual(details);
    expect(buildApiError("invalid_request", { requestId: REQ }).body.error).not.toHaveProperty("details");
    for (const code of ["internal_error", "not_found", "rate_limited", "unauthorized"] as const) {
      expect(buildApiError(code, { requestId: REQ, details }).body.error).not.toHaveProperty("details");
    }
    const capacity: CapacityNotice = { reason: "period_boundary", resetsAt: null, suggestions: [] };
    expect(buildApiError("rate_limited", { requestId: REQ, capacity }).body.error).not.toHaveProperty("capacity");
  });
  it("is JSON-serialisable and ignores hostile numeric options", () => {
    const e = buildApiError("rate_limited", { requestId: REQ, retryAfterSeconds: NaN, nowMs: Infinity });
    expect(e.headers["Retry-After"]).toBe("60");
    expect(() => JSON.stringify(e.body)).not.toThrow();
  });
  it("CapacityNotice.reason can never be low_demand (compile-time)", () => {
    // @ts-expect-error low_demand is not a budget reason
    const bad: CapacityNotice = { reason: "low_demand", resetsAt: null, suggestions: [] };
    expect(bad.reason).toBe("low_demand");
  });
});
