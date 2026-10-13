// Admin budget, stats, scraping flag and curated query seed (M6 A6/A7). Provider 'fake'; fakes only; no network.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdminBudgetSummary, AdminStatsResponse, CreateSearchResponse } from "@valuescope/contracts";
import { readProviderConfig } from "../../../src/providers/config";
import { adminHarness, expectAdminHeaders, json } from "./admin-fixtures";
import { LEAK_RE, openPeriod, rawDb, resetDb, rows, seedSearch, setFlags } from "./http-fixtures";

const fetchGuard = vi.mocked(globalThis.fetch);
const PK = "2033-04";
type Op = { changed: boolean; budget: AdminBudgetSummary };

beforeEach(async () => {
  await resetDb();
  await openPeriod();
  fetchGuard.mockClear();
});
afterEach(() => expect(fetchGuard).not.toHaveBeenCalled());

const periodRow = async () => (await rows<{ tripped: number; trip_reason: string | null }>("SELECT tripped, trip_reason FROM budget_periods WHERE provider = 'fake' AND period_key = ?1", PK))[0];
const flagRows = () => rows<{ flag: string; value: number }>("SELECT flag, value FROM runtime_flags WHERE flag IN ('scraping_enabled','external_trip') ORDER BY flag");
const ledgerRows = () => rows("SELECT entry_id, kind, state, units_consumed, units_adjust, units_uncertain FROM budget_ledger WHERE provider = 'fake' ORDER BY entry_id");

describe("GET /api/admin/budget and /api/admin/stats", () => {
  it("budget: AdminBudgetSummary of the current period, read only (zero writes)", async () => {
    const h = adminHarness();
    const before = await ledgerRows();
    const res = await h.admin("/api/admin/budget");
    expect(res.status).toBe(200);
    expectAdminHeaders(res);
    const b = await json<AdminBudgetSummary>(res);
    expect(b).toEqual({
      periodKey: PK, unit: "delivered_record", allowance: 5000, ceiling: 4500, reserved: 0, consumed: 0, uncertain: 0, adjust: 0, used: 0, usedFraction: 0,
      tripped: false, externalTrip: false, scrapingEnabled: true, proposedRecordsPerPageEstimate: null,
    });
    expect(await ledgerRows()).toEqual(before);
    expect(LEAK_RE.test(JSON.stringify(b).replace(/"periodKey"/, ""))).toBe(false);
  });

  it("budget: no period row => 503 service_unavailable (fail closed, nothing opened)", async () => {
    await rawDb.prepare("DELETE FROM budget_periods WHERE provider = 'fake'").run();
    const h = adminHarness();
    const res = await h.admin("/api/admin/budget");
    expect(res.status).toBe(503);
    expectAdminHeaders(res);
    expect(await rows("SELECT * FROM budget_periods WHERE provider = 'fake'")).toEqual([]);
    expect((await h.admin("/api/admin/stats")).status).toBe(503);
  });

  it("stats: AdminStatsResponse with counters by status, USDA budget and the budget summary", async () => {
    await seedSearch({ status: "complete" });
    await seedSearch({ status: "failed", query: "xx bars" });
    await seedSearch({ status: "queued", query: "yy bars", asOf: null });
    const h = adminHarness();
    const res = await h.admin("/api/admin/stats");
    expect(res.status).toBe(200);
    expectAdminHeaders(res);
    const b = await json<AdminStatsResponse>(res);
    expect(b.day).toBe("2033-04-10");
    expect(b.budget.periodKey).toBe(PK);
    expect(b.searchesByStatus).toMatchObject({ complete: 1, failed: 1, queued: 1, fetching: 0 });
    expect(Object.keys(b.nutritionLookupsByStatus).length).toBeGreaterThan(0);
    expect(b).toMatchObject({ usdaCallsThisHour: 0, usdaHourlyBudget: 800 });
    expect(Object.keys(b).sort()).toEqual(["budget", "day", "nutritionLookupsByStatus", "searchesByStatus", "usdaCallsThisHour", "usdaHourlyBudget"]);
  });
});

describe("budget mutations (idempotent; fresh summary each time)", () => {
  it("seed: idempotent per opId (entry seed:<opId>); same opId replay changed:false; the same amount under another opId applies again; unknown period 400", async () => {
    const h = adminHarness();
    const body = { opId: "seed-2033-04-a", periodKey: PK, consumedExternally: 193, note: "prototype run (Oct), 193 records" };
    const r1 = await json<Op>(await h.admin("/api/admin/budget/seed", { body }));
    expect(r1).toMatchObject({ changed: true, budget: { consumed: 193, used: 193 } });
    const r2 = await h.admin("/api/admin/budget/seed", { body });
    expect(r2.status).toBe(200);
    expectAdminHeaders(r2);
    expect(await json<Op>(r2)).toEqual({ ...r1, changed: false });
    expect(await rows("SELECT entry_id FROM budget_ledger WHERE provider = 'fake' AND kind = 'seed'")).toEqual([{ entry_id: "seed:seed-2033-04-a" }]);
    // a duplicate seed (identical body) under a different opId is a different operation: it applies
    const r3 = await json<Op>(await h.admin("/api/admin/budget/seed", { body: { ...body, opId: "seed-2033-04-b" } }));
    expect(r3).toMatchObject({ changed: true, budget: { consumed: 386 } });
    const nope = await h.admin("/api/admin/budget/seed", { body: { ...body, opId: "seed-x", periodKey: "2032-01" } });
    expect(nope.status).toBe(400);
    expect((await json<{ error: { details: unknown[] } }>(nope)).error.details).toEqual([{ field: "periodKey", problem: "not_open" }]);
  });

  it("seed: a reused opId with a DIFFERENT body is refused (400 opId reused_with_different_request, nothing written)", async () => {
    const h = adminHarness();
    await h.admin("/api/admin/budget/seed", { body: { opId: "op-1", periodKey: PK, consumedExternally: 10, note: "a" } });
    const before = await ledgerRows();
    const r = await h.admin("/api/admin/budget/seed", { body: { opId: "op-1", periodKey: PK, consumedExternally: 999, note: "b" } });
    expect(r.status).toBe(400);
    expect((await json<{ error: { details: unknown[] } }>(r)).error.details).toEqual([{ field: "opId", problem: "reused_with_different_request" }]);
    expect(await ledgerRows()).toEqual(before);
  });

  it("reconcile: authoritative = allowance - remaining (L8) keyed adj:<opId>; same-opId replay changed:false; A-B-A (900 -> 990 -> 900) with 3 opIds applies all three", async () => {
    const h = adminHarness();
    const rec = async (opId: string, remainingCredits: number) => json<Op>(await h.admin("/api/admin/budget/reconcile", { body: { opId, periodKey: PK, remainingCredits } }));
    const r1 = await rec("rec-1", 900);
    expect(r1).toMatchObject({ changed: true, budget: { used: 4100, tripped: false } });
    expect(await rec("rec-1", 900)).toEqual({ ...r1, changed: false });
    expect(await rec("rec-2", 990)).toMatchObject({ changed: true, budget: { used: 4010 } });
    expect(await rec("rec-3", 900)).toMatchObject({ changed: true, budget: { used: 4100 } });
    expect((await rows<{ entry_id: string }>("SELECT entry_id FROM budget_ledger WHERE provider = 'fake' AND kind = 'manual_adjustment' ORDER BY entry_id")).map((r) => r.entry_id)).toEqual([
      "adj:rec-1", "adj:rec-2", "adj:rec-3",
    ]);
    // a reused opId with a different figure is an explicit conflict (400, no write); an exact replay stays idempotent
    const before = await rows("SELECT entry_id, units_adjust, reason FROM budget_ledger WHERE provider = 'fake' ORDER BY entry_id");
    const res = await h.admin("/api/admin/budget/reconcile", { body: { opId: "rec-2", periodKey: PK, remainingCredits: 4000 } });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { details: { field: string; problem: string }[] } }).error.details).toEqual([{ field: "opId", problem: "reused_with_different_request" }]);
    expect(await rows("SELECT entry_id, units_adjust, reason FROM budget_ledger WHERE provider = 'fake' ORDER BY entry_id")).toEqual(before);
    expect(await rec("rec-2", 990)).toMatchObject({ changed: false, budget: { used: 4100 } });
    expect((await rows<{ reason: string }>("SELECT reason FROM budget_ledger WHERE entry_id = 'adj:rec-1'"))[0]!.reason).toMatch(/^d:[0-9a-f]{16}:authoritative$/);
  });

  it("reconcile: above allowance 400; a figure above the ceiling trips the period through the library autoTrip (rule d)", async () => {
    const h = adminHarness();
    expect((await h.admin("/api/admin/budget/reconcile", { body: { opId: "r0", periodKey: PK, remainingCredits: 5001 } })).status).toBe(400);
    const r3 = await json<Op>(await h.admin("/api/admin/budget/reconcile", { body: { opId: "r1", periodKey: PK, remainingCredits: 100 } }));
    expect(r3).toMatchObject({ changed: true, budget: { used: 4900, tripped: true } });
    expect(h.alertsSeen.map((a) => a.code)).toContain("ledger_tripped");
    expect((await periodRow())?.tripped).toBe(1);
  });

  it("resolve: unknown entry => 404 (no write)", async () => {
    const h = adminHarness();
    const res = await h.admin("/api/admin/budget/resolve", { body: { entryId: "snap_aaaaaaaaaaaaaaaaaaaa", consumed: 3 } });
    expect(res.status).toBe(404);
    expectAdminHeaders(res);
  });

  it("trip/untrip period: changed once, replay changed:false; reason sanitised; summary reflects the state", async () => {
    const h = adminHarness();
    const t1 = await json<Op>(await h.admin("/api/admin/budget/trip", { body: { scope: "period", reason: "billing <check> now" } }));
    expect(t1).toMatchObject({ changed: true, budget: { tripped: true } });
    expect((await periodRow())?.trip_reason).toBe("admin:billing__check__now");
    expect((await json<Op>(await h.admin("/api/admin/budget/trip", { body: { scope: "period", reason: "again" } }))).changed).toBe(false);
    expect((await periodRow())?.trip_reason).toBe("admin:billing__check__now");
    const u1 = await json<Op>(await h.admin("/api/admin/budget/untrip", { body: { scope: "period" } }));
    expect(u1).toMatchObject({ changed: true, budget: { tripped: false } });
    expect((await json<Op>(await h.admin("/api/admin/budget/untrip", { body: { scope: "period", reason: "done" } }))).changed).toBe(false);
  });

  it("trip/untrip external: the persistent runtime flag; replay changed:false; never touches the period", async () => {
    const h = adminHarness();
    const t1 = await json<Op>(await h.admin("/api/admin/budget/trip", { body: { scope: "external", reason: "funded account detected" } }));
    expect(t1).toMatchObject({ changed: true, budget: { externalTrip: true, tripped: false } });
    expect((await json<Op>(await h.admin("/api/admin/budget/trip", { body: { scope: "external", reason: "x" } }))).changed).toBe(false);
    const u = await json<Op>(await h.admin("/api/admin/budget/untrip", { body: { scope: "external" } }));
    expect(u).toMatchObject({ changed: true, budget: { externalTrip: false } });
    expect((await json<Op>(await h.admin("/api/admin/budget/untrip", { body: { scope: "external" } }))).changed).toBe(false);
    expect((await periodRow())?.tripped).toBe(0);
  });
});

describe("POST /api/admin/scraping (runtime flag only; effective state reported)", () => {
  it("enable while the config gate and live transport are closed: flag written, effective:false, blockers listed; replay changed:false", async () => {
    await setFlags(false, false);
    const h = adminHarness();
    const periodsBefore = await rows("SELECT * FROM budget_periods WHERE provider = 'fake'");
    const res = await h.admin("/api/admin/scraping", { body: { enabled: true } });
    expect(res.status).toBe(200);
    expectAdminHeaders(res);
    const b = await json<{ enabled: boolean; changed: boolean; effective: boolean; blockedBy: string[] }>(res);
    expect(b).toMatchObject({ enabled: true, changed: true, effective: false });
    expect(b.blockedBy).toEqual(expect.arrayContaining(["scraping_disabled", "live_transport_disabled"]));
    expect(b.blockedBy).not.toContain("runtime_flag_off");
    expect(await flagRows()).toEqual([{ flag: "external_trip", value: 0 }, { flag: "scraping_enabled", value: 1 }]);
    expect(await rows("SELECT * FROM budget_periods WHERE provider = 'fake'")).toEqual(periodsBefore);
    const again = await json<typeof b>(await h.admin("/api/admin/scraping", { body: { enabled: true } }));
    expect(again).toEqual({ ...b, changed: false });
  });

  it("open config but unwired transport => still effective:false with live_transport_disabled (enabling can never lift it)", async () => {
    const h = adminHarness({ providerConfig: readProviderConfig({ SCRAPING_ENABLED: "true" }, { liveTransportEnabled: true }), liveTransportWired: false });
    const b = await json<{ effective: boolean; blockedBy: string[] }>(await h.admin("/api/admin/scraping", { body: { enabled: true } }));
    expect(b).toEqual({ enabled: true, changed: false, effective: false, blockedBy: ["live_transport_disabled"] });
  });

  it("every component closed is listed; disabling reports runtime_flag_off; a tripped period and external trip are blockers", async () => {
    const open = readProviderConfig({ SCRAPING_ENABLED: "true" }, { liveTransportEnabled: true });
    const h = adminHarness({ providerConfig: open, liveTransportWired: true });
    // the gate evaluation itself (stages/gate evaluateEffectiveSwitch) opens only when everything is open
    expect(await json(await h.admin("/api/admin/scraping", { body: { enabled: true } }))).toEqual({ enabled: true, changed: false, effective: true, blockedBy: [] });
    await h.admin("/api/admin/budget/trip", { body: { scope: "period", reason: "t" } });
    await h.admin("/api/admin/budget/trip", { body: { scope: "external", reason: "t" } });
    const off = await json<{ effective: boolean; blockedBy: string[] }>(await h.admin("/api/admin/scraping", { body: { enabled: false } }));
    expect(off).toMatchObject({ enabled: false, changed: true, effective: false });
    expect(off.blockedBy).toEqual(expect.arrayContaining(["runtime_flag_off", "external_trip", "period_tripped"]));
    // the scraping route wrote only scraping_enabled: the trips stay
    expect(await flagRows()).toEqual([{ flag: "external_trip", value: 1 }, { flag: "scraping_enabled", value: 0 }]);
  });
});

describe("POST /api/admin/queries/seed", () => {
  it("marks curated (normalised key), 200; replay changed:false; nothing created, nothing enqueued", async () => {
    const h = adminHarness();
    const r1 = await h.admin("/api/admin/queries/seed", { body: { query: "  Whey   Protein ", marketplace: "US" } });
    expect(r1.status).toBe(200);
    expectAdminHeaders(r1);
    expect(await json(r1)).toEqual({ query: "Whey Protein", marketplace: "US", curated: true, changed: true });
    expect(await rows("SELECT query_key, curated, last_completed_at FROM recent_queries WHERE query_key = 'US|whey protein'")).toEqual([
      { query_key: "US|whey protein", curated: 1, last_completed_at: null },
    ]);
    expect(await json(await h.admin("/api/admin/queries/seed", { body: { query: "whey protein" } }))).toMatchObject({ changed: false });
    expect(await rows("SELECT * FROM jobs")).toEqual([]);
    expect(h.producer.sent).toEqual([]);
    // never listed publicly until a search completes
    expect(await json(await h.call("/api/recent-queries"))).toEqual({ queries: [] });
  });

  it("run:true with the gate closed (runtime flag off) => the documented capacity refusal, nothing created, no enqueue", async () => {
    await setFlags(false, false);
    const h = adminHarness();
    const res = await h.admin("/api/admin/queries/seed", { body: { query: "casein", pages: 3, run: true } });
    expect(res.status).toBe(429);
    expectAdminHeaders(res);
    expect((await json<{ error: { code: string; capacity: { reason: string } } }>(res)).error).toMatchObject({ code: "search_capacity_reached", capacity: { reason: "scraping_disabled" } });
    expect(await rows("SELECT * FROM searches")).toEqual([]);
    expect(await rows("SELECT * FROM jobs")).toEqual([]);
    expect(h.producer.sent).toEqual([]);
    expect(await rows("SELECT curated FROM recent_queries WHERE query_key = 'US|casein'")).toEqual([{ curated: 1 }]);
  });

  it("run:true with the gate open => 202 through the SAME pipeline (curated class: 3 pages allowed), one job, one message; replay attaches", async () => {
    const h = adminHarness();
    const res = await h.admin("/api/admin/queries/seed", { body: { query: "casein", pages: 3, run: true } });
    expect(res.status).toBe(202);
    expectAdminHeaders(res);
    const b = await json<CreateSearchResponse>(res);
    expect(b.search).toMatchObject({ status: "queued", pagesRequested: 3 });
    expect(await rows("SELECT search_id FROM jobs")).toEqual([{ search_id: b.search.searchId }]);
    expect(h.producer.sent).toHaveLength(1);
    const again = await h.admin("/api/admin/queries/seed", { body: { query: "casein", pages: 3, run: true } });
    expect(again.status).toBe(202);
    expect((await json<CreateSearchResponse>(again)).search.searchId).toBe(b.search.searchId);
    expect(h.producer.sent).toHaveLength(1);
    // the public path for the same uncached 3-page key (not curated) is refused: the seed's class is the difference
    const pub = await h.post({ query: "pea isolate", pages: 3 });
    expect(pub.status).toBe(400);
  });
});
