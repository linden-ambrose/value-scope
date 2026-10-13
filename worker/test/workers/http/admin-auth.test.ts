// Admin bearer auth, routing, headers, body limits and structural scans (M6 A6). Fakes only; global fetch is never called.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADMIN_FAIL_LIMIT, digestEquals, parseBearer } from "../../../src/http/admin-auth";
import { auditText } from "../../../src/http/admin-validate";
import { AUTH, TOKEN, adminHarness, expectAdminHeaders, expectNoToken, json } from "./admin-fixtures";
import { openPeriod, resetDb, rows, T0 } from "./http-fixtures";

declare global {
  interface ImportMeta {
    glob(pattern: string | string[], opts: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
  }
}

const fetchGuard = vi.mocked(globalThis.fetch);
beforeEach(async () => {
  await resetDb();
  await openPeriod();
  fetchGuard.mockClear();
});
afterEach(() => expect(fetchGuard).not.toHaveBeenCalled());

/** Every admin route with its method and one wrong method. */
const ROUTES: [string, string, string][] = [
  ["/api/admin/stats", "GET", "POST"],
  ["/api/admin/budget", "GET", "DELETE"],
  ["/api/admin/budget/seed", "POST", "GET"],
  ["/api/admin/budget/reconcile", "POST", "PUT"],
  ["/api/admin/budget/resolve", "POST", "GET"],
  ["/api/admin/budget/trip", "POST", "GET"],
  ["/api/admin/budget/untrip", "POST", "PATCH"],
  ["/api/admin/scraping", "POST", "GET"],
  ["/api/admin/queries/seed", "POST", "GET"],
  ["/api/admin/searches/srch_aaaaaaaaaaaaaaaaaaaa/cancel", "POST", "GET"],
  ["/api/admin/searches/srch_aaaaaaaaaaaaaaaaaaaa/late-ingest", "POST", "DELETE"],
];

const failRows = () => rows<{ counter_key: string; count: number }>("SELECT counter_key, count FROM rate_limit_counters WHERE counter_key LIKE 'admin_fail:%'");

describe("ADMIN_TOKEN unset => 404 everywhere", () => {
  it.each(ROUTES)("%s (%s and %s): 404, no D1 statement, no digest, no counter, no-store + Vary", async (path, method, wrong) => {
    const digest = vi.spyOn(crypto.subtle, "digest");
    try {
      const h = adminHarness({ adminToken: null });
      for (const m of [method, wrong]) {
        for (const headers of [AUTH, {}, { Authorization: "Basic abc" }]) {
          const res = await h.call(path, { method: m, headers });
          expect(res.status).toBe(404);
          expectAdminHeaders(res);
          expect((await json<{ error: { code: string } }>(res)).error.code).toBe("not_found");
          expect(h.lastCount).toBe(0);
        }
      }
      expect(digest).not.toHaveBeenCalled();
      expect(await failRows()).toEqual([]);
    } finally {
      digest.mockRestore();
    }
  });

  it("an empty-string secret counts as unset", async () => {
    const h = adminHarness({ adminToken: "" });
    const res = await h.call("/api/admin/stats", { headers: { Authorization: "Bearer " } });
    expect(res.status).toBe(404);
  });
});

describe("bearer check", () => {
  it("digestEquals hashes BOTH sides (2 SHA-256 digests per check) and compares without a length shortcut", async () => {
    expect(await digestEquals("abc", "abc")).toBe(true);
    expect(await digestEquals("abc", "abd")).toBe(false);
    expect(await digestEquals("ab", "abc")).toBe(false);
    expect(await digestEquals("", "abc")).toBe(false);
    expect(await digestEquals(`${TOKEN}x`, TOKEN)).toBe(false);
    const digest = vi.spyOn(crypto.subtle, "digest");
    try {
      const h = adminHarness();
      for (const t of ["x", TOKEN.slice(0, -1), `${TOKEN}0`, "a".repeat(900), TOKEN]) {
        digest.mockClear();
        await h.call("/api/admin/budget", { headers: { Authorization: `Bearer ${t}` }, ip: `192.0.2.${t.length % 200}` });
        expect(digest).toHaveBeenCalledTimes(2);
      }
    } finally {
      digest.mockRestore();
    }
  });

  it("auditText: unusable input is a validation detail, never the literal value 'invalid_reason'; usable text is reduced to the ledger charset", () => {
    for (const v of ["", 5, null, "x".repeat(201), "a\u0000b"]) {
      const r = auditText(v, "reason", true);
      expect(typeof r === "object" && r !== null && "problem" in r, String(v)).toBe(true);
    }
    expect(auditText(undefined, "reason", true)).toEqual({ field: "reason", problem: "missing" });
    expect(auditText(undefined, "reason", false)).toBeNull();
    for (const v of ["!!!", "\u00e9\u00e9", " ", "ok reason"]) {
      const r = auditText(v, "reason", true);
      expect(typeof r).toBe("string");
      expect(r).not.toBe("invalid_reason");
      expect(r).toMatch(/^[A-Za-z0-9_.:-]{1,100}$/);
    }
  });

  it("parseBearer: case-insensitive scheme, token68 only, length cap", () => {
    expect(parseBearer(`bearer ${TOKEN}`)).toBe(TOKEN);
    expect(parseBearer(`Bearer ${TOKEN}`)).toBe(TOKEN);
    for (const bad of [null, "", "Bearer", "Bearer ", `Basic ${TOKEN}`, `Bearer  ${TOKEN}`, `Bearer ${TOKEN} x`, `Bearer a"b`, `Bearer ${"a".repeat(1100)}`]) {
      expect(parseBearer(bad)).toBeNull();
    }
  });

  it("correct token => 200; missing/malformed => 401; wrong/short/long => 403; oversized header => 401; all no-store + Vary", async () => {
    const h = adminHarness();
    const ok = await h.admin("/api/admin/budget");
    expect(ok.status).toBe(200);
    expectAdminHeaders(ok);
    const cases: [Record<string, string>, number, string][] = [
      [{}, 401, "unauthorized"],
      [{ Authorization: `Basic ${TOKEN}` }, 401, "unauthorized"],
      [{ Authorization: "Bearer" }, 401, "unauthorized"],
      [{ Authorization: `Bearer ${"a".repeat(2000)}` }, 401, "unauthorized"],
      [{ Authorization: "Bearer x" }, 403, "forbidden"],
      [{ Authorization: `Bearer ${TOKEN.slice(0, -1)}` }, 403, "forbidden"],
      [{ Authorization: `Bearer ${TOKEN}Z` }, 403, "forbidden"],
      [{ Authorization: `Bearer ${"b".repeat(900)}` }, 403, "forbidden"],
    ];
    let ip = 1;
    for (const [headers, status, code] of cases) {
      const res = await h.call("/api/admin/stats", { headers, ip: `203.0.113.${ip++}` });
      expect(res.status).toBe(status);
      expectAdminHeaders(res);
      expect((await json<{ error: { code: string; retryable: boolean } }>(res)).error).toMatchObject({ code, retryable: false });
      await expectNoToken(res, h);
    }
  });

  it("failed attempts are counted per client and hour (admin_fail:<hmac>:<yyyymmddhh>); after 5 the client gets 429 even with the right token", async () => {
    const h = adminHarness();
    for (let i = 0; i < ADMIN_FAIL_LIMIT; i++) {
      const res = await h.call("/api/admin/stats", { headers: { Authorization: "Bearer wrong" }, ip: "198.51.100.77" });
      expect(res.status).toBe(403);
    }
    const fr = await failRows();
    expect(fr).toHaveLength(1);
    expect(fr[0]?.counter_key).toMatch(/^admin_fail:[0-9a-f]{32}:2033041012$/);
    expect(fr[0]?.counter_key).not.toContain("198.51");
    expect(fr[0]?.count).toBe(5);

    const locked = await h.call("/api/admin/stats", { headers: AUTH, ip: "198.51.100.77" });
    expect(locked.status).toBe(429);
    expectAdminHeaders(locked);
    expect(Number(locked.headers.get("Retry-After"))).toBe(30 * 60);
    expect((await json<{ error: { code: string } }>(locked)).error.code).toBe("rate_limited");
    // a different client is unaffected; the same client is unlocked in the next hour
    expect((await h.call("/api/admin/budget", { headers: AUTH, ip: "198.51.100.78" })).status).toBe(200);
    h.clock.t = T0 + 3_600_000;
    expect((await h.call("/api/admin/budget", { headers: AUTH, ip: "198.51.100.77" })).status).toBe(200);
  });

  it("no IP_HASH_SALT: distinct addresses get distinct UNSALTED buckets (no shared lockout) + alert ip_hash_salt_missing (no value)", async () => {
    const h = adminHarness({ ipHashSalt: null });
    for (let i = 0; i < 5; i++) expect((await h.call("/api/admin/stats", { ip: "192.0.2.10" })).status).toBe(401);
    expect((await h.call("/api/admin/stats", { headers: AUTH, ip: "192.0.2.10" })).status).toBe(429);
    // the operator on another address is NOT locked out by that client
    expect((await h.call("/api/admin/budget", { headers: AUTH, ip: "192.0.2.11" })).status).toBe(200);
    const keys = (await failRows()).map((r) => r.counter_key);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^admin_fail:u[0-9a-f]{32}:2033041012$/);
    expect(keys[0]).not.toContain("192.0.2");
    const codes = h.alertsSeen.map((a) => a.code);
    expect(codes.length).toBeGreaterThan(0);
    expect(new Set(codes)).toEqual(new Set(["ip_hash_salt_missing"]));
    expect(h.alertsSeen[0]?.fields).toEqual({ path: "admin" });
    expect(JSON.stringify(h.alertsSeen)).not.toMatch(/192\.0\.2|u[0-9a-f]{32}/);
  });

  it("no client address at all => the shared fail-safe bucket admin_fail:unknown:<hour>, still limited; salt present => no alert", async () => {
    const h = adminHarness();
    for (let i = 0; i < 6; i++) expect((await h.call("/api/admin/stats")).status).toBe(i < 5 ? 401 : 429);
    expect((await failRows()).map((r) => r.counter_key)).toEqual(["admin_fail:unknown:2033041012"]);
    expect(h.alertsSeen).toEqual([]);
  });

  it("successful requests do not touch the failure counter", async () => {
    const h = adminHarness();
    for (let i = 0; i < 7; i++) expect((await h.admin("/api/admin/budget")).status).toBe(200);
    expect(await failRows()).toEqual([]);
  });
});

describe("routing, bodies, headers", () => {
  it.each(ROUTES)("%s: wrong method %s/%s => 405 with Allow, no-store + Vary", async (path, method, wrong) => {
    const h = adminHarness();
    const res = await h.call(path, { method: wrong, headers: AUTH });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe(method);
    expectAdminHeaders(res);
  });

  it.each(["/api/admin", "/api/admin/", "/api/admin/nope", "/api/admin/searches/srch_short/cancel", "/api/admin/searches/srch_aaaaaaaaaaaaaaaaaaaa/x", "/api/admin/stats/"])(
    "%s => 404 (after auth) with no-store + Vary",
    async (path) => {
      const h = adminHarness();
      const res = await h.call(path, { method: "POST", headers: AUTH });
      expect(res.status).toBe(404);
      expectAdminHeaders(res);
    },
  );

  it("an unauthenticated request to an unknown admin path is 401 (routes are not revealed)", async () => {
    const h = adminHarness();
    expect((await h.call("/api/admin/nope")).status).toBe(401);
  });

  it.each([
    ["/api/admin/budget/seed", { periodKey: "2033-04", consumedExternally: 1, note: "n", extra: 1 }],
    ["/api/admin/budget/reconcile", { periodKey: "2033-04", remainingCredits: 1, x: true }],
    ["/api/admin/budget/resolve", { entryId: "snap_aaaaaaaaaaaaaaaaaaaa", consumed: 1, why: "x" }],
    ["/api/admin/budget/trip", { scope: "period", reason: "r", force: true }],
    ["/api/admin/budget/untrip", { scope: "external", all: true }],
    ["/api/admin/scraping", { enabled: true, live: true }],
    ["/api/admin/queries/seed", { query: "whey", priority: 1 }],
    ["/api/admin/searches/srch_aaaaaaaaaaaaaaaaaaaa/cancel", { force: true }],
    ["/api/admin/searches/srch_aaaaaaaaaaaaaaaaaaaa/late-ingest", { snapshotId: "snap_aaaaaaaaaaaaaaaaaaaa" }],
  ])("%s rejects unknown keys (400 unknown_key, key not echoed)", async (path, body) => {
    const h = adminHarness();
    const res = await h.admin(path, { body });
    expect(res.status).toBe(400);
    expectAdminHeaders(res);
    const b = await json<{ error: { code: string; details: { field: string; problem: string }[] } }>(res);
    expect(b.error.code).toBe("invalid_request");
    expect(b.error.details).toEqual([{ field: "body", problem: "unknown_key" }]);
    expect(JSON.stringify(b)).not.toMatch(/extra|force|priority|snapshotId|live|why|"all"/);
  });

  it.each([
    ["/api/admin/budget/seed", { opId: "op-1", periodKey: "2033-4", consumedExternally: 1, note: "n" }, "periodKey"],
    ["/api/admin/budget/seed", { opId: "op-1", periodKey: "2033-04", consumedExternally: 1.5, note: "n" }, "consumedExternally"],
    ["/api/admin/budget/seed", { opId: "op-1", periodKey: "2033-04", consumedExternally: -1, note: "n" }, "consumedExternally"],
    ["/api/admin/budget/seed", { opId: "op-1", periodKey: "2033-04", consumedExternally: 1_000_001, note: "n" }, "consumedExternally"],
    ["/api/admin/budget/seed", { opId: "op-1", periodKey: "2033-04", consumedExternally: "5", note: "n" }, "consumedExternally"],
    ["/api/admin/budget/seed", { opId: "op-1", periodKey: "2033-04", consumedExternally: 1, note: "x".repeat(201) }, "note"],
    ["/api/admin/budget/seed", { opId: "op-1", periodKey: "2033-04", consumedExternally: 1, note: "a\nb" }, "note"],
    ["/api/admin/budget/seed", { opId: "op-1", periodKey: "2033-04", consumedExternally: 1 }, "note"],
    ["/api/admin/budget/reconcile", { opId: "op-1", periodKey: "2033-04", remainingCredits: 1e21 }, "remainingCredits"],
    ["/api/admin/budget/resolve", { entryId: "x", consumed: 1 }, "entryId"],
    ["/api/admin/budget/resolve", { entryId: "snap_aaaaaaaaaaaaaaaaaaaa", consumed: "all" }, "consumed"],
    ["/api/admin/budget/trip", { scope: "global", reason: "r" }, "scope"],
    ["/api/admin/budget/trip", { scope: "period" }, "reason"],
    ["/api/admin/scraping", { enabled: "true" }, "enabled"],
    ["/api/admin/queries/seed", { query: "whey", run: "yes" }, "run"],
    ["/api/admin/queries/seed", { query: "whey", pages: 9 }, "pages"],
    ["/api/admin/budget/seed", { periodKey: "2033-04", consumedExternally: 1, note: "n" }, "opId"],
    ["/api/admin/budget/seed", { opId: "bad id!", periodKey: "2033-04", consumedExternally: 1, note: "n" }, "opId"],
    ["/api/admin/budget/reconcile", { opId: "x".repeat(65), periodKey: "2033-04", remainingCredits: 1 }, "opId"],
    ["/api/admin/budget/reconcile", { opId: 7, periodKey: "2033-04", remainingCredits: 1 }, "opId"],
])("%s %j => 400 on field %s", async (path, body, field) => {
    const h = adminHarness();
    const res = await h.admin(path, { body });
    expect(res.status).toBe(400);
    expectAdminHeaders(res);
    expect((await json<{ error: { details: { field: string }[] } }>(res)).error.details[0]?.field).toBe(field);
  });

  it.each(["/api/admin/budget/seed", "/api/admin/scraping", "/api/admin/searches/srch_aaaaaaaaaaaaaaaaaaaa/cancel"])("%s: malformed JSON 400, array 400, wrong content type 400, > 2,048 bytes 413", async (path) => {
    const h = adminHarness();
    for (const raw of ["{", "[]", "null"]) {
      const r = await h.admin(path, { raw });
      expect(r.status).toBe(400);
      expectAdminHeaders(r);
    }
    const ct = await h.call(path, { method: "POST", headers: { ...AUTH, "Content-Type": "text/plain" }, body: "{}" });
    expect(ct.status).toBe(400);
    const big = await h.admin(path, { raw: JSON.stringify({ note: "x".repeat(2100) }) });
    expect(big.status).toBe(413);
    expectAdminHeaders(big);
    // a lying Content-Length is not trusted: the stream is counted
    const stream = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(`{"a":"${"y".repeat(3000)}"}`)); c.close(); } });
    const lie = await h.call(path, { method: "POST", headers: { ...AUTH, "Content-Type": "application/json", "Content-Length": "10" }, body: stream, duplex: "half" } as RequestInit);
    expect(lie.status).toBe(413);
  });

  it("an unexpected exception inside an admin route is a redacted 500 with no-store + Vary (no SQL, no stack)", async () => {
    const h = adminHarness({ readRepo: { readAdminCounters: () => Promise.reject(new Error("SELECT secret FROM x; stack")) } as never });
    const res = await h.admin("/api/admin/stats");
    expect(res.status).toBe(500);
    expectAdminHeaders(res);
    expect(await res.clone().text()).not.toMatch(/SELECT|stack|secret/);
    await expectNoToken(res, h);
  });

  it("the token never appears in any response, log or alert across every status", async () => {
    const h = adminHarness();
    const resps: Response[] = [];
    resps.push(await h.admin("/api/admin/stats"));
    resps.push(await h.admin("/api/admin/budget"));
    resps.push(await h.admin("/api/admin/scraping", { body: { enabled: true } }));
    resps.push(await h.admin("/api/admin/budget/trip", { body: { scope: "period", reason: "maintenance" } }));
    resps.push(await h.admin("/api/admin/queries/seed", { body: { query: "whey isolate" } }));
    resps.push(await h.admin("/api/admin/nope"));
    resps.push(await h.admin("/api/admin/scraping", { body: { enabled: true, token: TOKEN } }));
    resps.push(await h.call("/api/admin/stats", { headers: { Authorization: `Bearer ${TOKEN}x` }, ip: "192.0.2.50" }));
    resps.push(await h.call("/api/admin/stats", { headers: { Authorization: `Basic ${TOKEN}` }, ip: "192.0.2.51" }));
    expect(new Set(resps.map((r) => r.status))).toEqual(new Set([200, 404, 400, 403, 401]));
    for (const r of resps) {
      expectAdminHeaders(r);
      let all = await r.clone().text();
      r.headers.forEach((v, k) => (all += `${k}:${v}`));
      expect(all).not.toContain(TOKEN);
      expect(all).not.toMatch(/Bearer/);
    }
    expect(JSON.stringify(h.alertsSeen)).not.toContain("CANARY");
    expect(h.records.length).toBeGreaterThan(0);
    expect(h.records.join("\n")).not.toMatch(/CANARY|tok3n|Bearer|authorization/i);
  });
});

describe("structural scans (worker/src/http)", () => {
  const sources = import.meta.glob("../../../src/http/*.ts", { query: "?raw", import: "default", eager: true });
  const strip = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  const files = Object.keys(sources);

  it("no global fetch, no transport or provider construction; providers only via deps.lateIngestDeps", () => {
    expect(files.length).toBeGreaterThanOrEqual(10);
    for (const f of files) {
      const s = strip(sources[f] ?? "");
      expect(s, f).not.toMatch(/\bfetch\s*\(/);
      expect(s, f).not.toMatch(/\b(createHttpClient|selectHttpClient|createBrightDataProvider|createUsdaProvider|createOffProvider|createListingProvider|createFakeSearchProvider)\b/);
      expect(s, f).not.toMatch(/\.(start|poll|fetchPart)\s*\(/);
      expect(s, f).not.toMatch(/from "\.\.\/providers\/(search|nutrition|net-guard|http)(\/[^"]*)?"/);
    }
    const admin = strip(sources["../../../src/http/handlers-admin.ts"] ?? "");
    expect(admin).toMatch(/deps\.lateIngestDeps\(request\.signal\)/);
  });

  it("failJob is never called under src/http (the unfenced cancel is reachable only through db/admin.adminCancelSearch)", () => {
    for (const f of files) expect(strip(sources[f] ?? ""), f).not.toMatch(/\bfailJob\b/);
    expect(strip(sources["../../../src/http/handlers-admin.ts"] ?? "")).toMatch(/adminCancelSearch\(/);
  });

  it("no admin route writes the SCRAPING_ENABLED config or the transport switch", () => {
    for (const f of files) {
      const s = strip(sources[f] ?? "");
      expect(s, f).not.toMatch(/liveTransportEnabled\s*[:=]\s*true/);
      expect(s, f).not.toMatch(/SCRAPING_ENABLED/);
    }
  });
});
