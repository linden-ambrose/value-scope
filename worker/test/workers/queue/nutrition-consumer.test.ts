import { beforeEach, describe, expect, it } from "vitest";
import type { EpochMs, Gtin14, NutritionId, ProductId } from "@valuescope/contracts";
import { handleNutritionLookup } from "../../../src/queue/nutrition-consumer";
import { getFailureCooldown } from "../../../src/db/search";
import { countingDb } from "../../../src/stages/statements";
import { createFakeNutritionProvider } from "../../../src/providers/nutrition/fake";
import { createListingProvider } from "../../../src/providers/nutrition/listing";
import type { ListingNutritionRow } from "../../../src/providers/nutrition/listing";
import type { NutritionCandidate } from "../../../src/internal/providers";
import { count, insert } from "../db/schema-helpers";
import {
  DAY, db, delivery, fakeHttp, G_A, harness, HOUR, lookupMessage, lookupRow, makeClock, matchRow, newGtin, NOW, OFF_EMPTY, offProductBody,
  offProvider, ok, product, search, searchRow, sections, usdaBody, usdaProvider,
} from "./nutrition-helpers";

const WHEY_FOODS = [
  { fdcId: 1001, description: "ACME WHEY CONCENTRATE CHOCOLATE", brand: "ACME", gtinUpc: "036000291452", protein: 80 },
  { fdcId: 1002, description: "WHEY PROTEIN ISOLATE", protein: 70 },
];

async function listingRecord(pid: ProductId): Promise<void> {
  await insert("nutrition_records", {
    nutrition_id: `listing_embedded:${pid}`, source: "listing_embedded", source_ref: pid, basis_kind: "per_100g", protein_g: 20,
    fetched_at: NOW, expires_at: NOW + 30 * DAY,
  });
}

const per100g = (pid: ProductId, gtin: Gtin14 | null = null) => ({
  nutritionId: `listing_embedded:${pid}` as NutritionId, source: "listing_embedded" as const, sourceRef: pid, basisIssue: null,
  basis: { kind: "per_100g" as const },
  amounts: { proteinG: 20, caloriesKcal: 380, fatG: 5, carbsG: 10, fiberG: null, sugarG: null, sodiumMg: null },
  servingsPerPackage: null, name: null, brand: null, gtin, fetchedAt: NOW as EpochMs, expiresAt: (NOW + 30 * DAY) as EpochMs,
});

// Cooldown and window counters are global D1 state: isolate each test from the provider cooldown armed by another.
beforeEach(async () => {
  // only this file's counters: provider hour/minute windows and provider cooldowns
  await db.prepare("DELETE FROM rate_limit_counters WHERE counter_key LIKE 'usda_fdc:%' OR counter_key LIKE 'off_search:%' OR counter_key LIKE 'fail:provider:%'").run();
});

describe("handleNutritionLookup: end to end", () => {
  it("happy path: verified -> ranked, fuzzy medium -> unverified, no match -> unrankable; replay is harmless", async () => {
    const p1 = await product({ gtin: G_A });
    const p2 = await product({ title: "Whey Protein Isolate Vanilla", brand: null });
    const p3 = await product({ title: "Completely Unrelated Garden Gadget", brand: null });
    const s = await search([p1, p2, p3]);
    const usdaHttp = fakeHttp(() => ok(usdaBody(WHEY_FOODS)));
    const offHttp = fakeHttp(OFF_EMPTY);
    const clock = makeClock();
    const h = harness([usdaProvider(usdaHttp), offProvider(offHttp)], clock);

    const out = await handleNutritionLookup(lookupMessage(s, [p1, p2, p3]), delivery(), h.deps);
    expect(out).toEqual({ kind: "ack", reason: "settled" });

    expect(await matchRow(p1)).toMatchObject({ source: "usda_fdc", method: "barcode_exact", confidence: "verified", verified: 1 });
    expect(await matchRow(p2)).toMatchObject({ method: "fuzzy_title_brand", verified: 0 });
    expect((await matchRow(p2))?.confidence).not.toBe("verified");
    expect(await matchRow(p3)).toBeNull();
    expect(await lookupRow(p3)).toMatchObject({ status: "no_match" });
    expect((await lookupRow(p3))?.next_attempt_at).toBeGreaterThan(NOW);
    expect(await count("nutrition_records", "nutrition_id = 'usda_fdc:1001'")).toBe(1);

    expect(await searchRow(s)).toMatchObject({ status: "complete", nutrition_stage: "done" });
    const sec = await sections(s);
    expect(sec.ranked).toEqual([p1]);
    expect(sec.unverified).toEqual([p2]);
    expect(sec.unrankable[p3]).toBe("nutrition_not_found");

    // duplicate delivery: nothing claimed, no provider traffic, no state change
    const calls = usdaHttp.requests.length + offHttp.requests.length;
    const before = await searchRow(s);
    const again = await handleNutritionLookup(lookupMessage(s, [p1, p2, p3]), delivery(2), h.deps);
    expect(again).toMatchObject({ kind: "ack" });
    expect(usdaHttp.requests.length + offHttp.requests.length).toBe(calls);
    expect(await searchRow(s)).toEqual(before);
    // verified is only ever produced by barcode_exact
    expect(await count("nutrition_matches", "verified = 1 AND method <> 'barcode_exact'")).toBe(0);
  });

  it("stale message (product already settled at a later round): acked with no calls and no writes", async () => {
    const p = await product({ gtin: G_A });
    const s = await search([p]);
    await insert("nutrition_records", {
      nutrition_id: "usda_fdc:stale1", source: "usda_fdc", source_ref: "stale1", basis_kind: "per_100g", gtin: G_A, protein_g: 80,
      fetched_at: NOW, expires_at: NOW + 30 * DAY,
    });
    await insert("nutrition_matches", {
      product_id: p, nutrition_id: "usda_fdc:stale1", source: "usda_fdc", method: "barcode_exact", score: 100, confidence: "verified",
      verified: 1, matcher_version: "x", matched_at: NOW, expires_at: NOW + 30 * DAY,
    });
    await insert("nutrition_lookups", { product_id: p, status: "matched", round: 3, attempts: 1, wake_at: NOW + 30 * DAY, updated_at: NOW });
    const http = fakeHttp(() => ok(usdaBody([])));
    const h = harness([usdaProvider(http)], makeClock());
    const out = await handleNutritionLookup(lookupMessage(s, [p], 1), delivery(), h.deps);
    expect(out).toEqual({ kind: "ack", reason: "nothing_claimed" });
    expect(http.requests).toHaveLength(0);
    expect(await lookupRow(p)).toMatchObject({ status: "matched", round: 3 });
  });

  it("USDA 429 arms the cooldown, defers the rest of the message and later messages WITHOUT more USDA calls", async () => {
    const ps = [await product({ title: "Alpha Protein Bar" }), await product({ title: "Beta Protein Bar" }), await product({ title: "Gamma Protein Bar" })];
    const s = await search(ps);
    const usda = fakeHttp(() => ({ status: 429, body: "{}", retryAfterMs: null }));
    const off = fakeHttp(OFF_EMPTY);
    const h = harness([usdaProvider(usda), offProvider(off)], makeClock());
    const out = await handleNutritionLookup(lookupMessage(s, ps), delivery(), h.deps);
    expect(out).toMatchObject({ kind: "retry", delaySeconds: 3600, reason: "retry_wait" });
    expect(usda.requests).toHaveLength(1);
    expect(off.requests).toHaveLength(0);
    for (const p of ps) expect(await lookupRow(p)).toMatchObject({ status: "retry_wait" });
    expect((await lookupRow(ps[0]!))?.next_attempt_at).toBe(NOW + 65 * 60_000);
    expect(await getFailureCooldown(db, "provider:usda_fdc", NOW as EpochMs)).toBe(NOW + 65 * 60_000);
    for (const p of ps) expect(await matchRow(p)).toBeNull();

    // a different message while the cooldown is active: no USDA call at all
    const q = await product({ title: "Delta Protein Bar" });
    const s2 = await search([q]);
    const out2 = await handleNutritionLookup(lookupMessage(s2, [q]), delivery(), h.deps);
    expect(out2).toMatchObject({ kind: "retry", reason: "retry_wait" });
    expect(usda.requests).toHaveLength(1);
    expect(await lookupRow(q)).toMatchObject({ status: "retry_wait", last_error_code: "provider_cooldown" });
  });

  it("OFF down: retry_wait first, then failed (never no_match); the failed row is not a stored match", async () => {
    const p = await product({ title: "Obscure Protein Cookie" });
    const s = await search([p]);
    const usda = fakeHttp(() => ok(usdaBody([])));
    const off = fakeHttp(() => ({ status: 503, body: "", retryAfterMs: null }));
    const clock = makeClock();
    const h = harness([usdaProvider(usda), offProvider(off)], clock);

    const first = await handleNutritionLookup(lookupMessage(s, [p]), delivery(), h.deps);
    expect(first).toMatchObject({ kind: "retry", delaySeconds: 30 });
    expect(await lookupRow(p)).toMatchObject({ status: "retry_wait", attempts: 1, last_error_code: "upstream_error" });

    clock.t = NOW + 31_000;
    const second = await handleNutritionLookup(lookupMessage(s, [p]), delivery(2, clock.t), h.deps);
    expect(second.kind).toBe("ack");
    const row = await lookupRow(p);
    expect(row).toMatchObject({ status: "failed", attempts: 2, last_error_code: "upstream_error" });
    expect(row?.next_attempt_at).toBe(clock.t + DAY);
    expect(await matchRow(p)).toBeNull();
    expect((await sections(s, clock.t)).unrankable[p]).toBe("nutrition_lookup_failed");
  });

  it("listing_embedded is never verified, even with a GTIN-bearing panel from the provider, and no external call is made", async () => {
    const p = await product({ gtin: G_A });
    await listingRecord(p);
    const s = await search([p]);
    const cand: NutritionCandidate = { facts: per100g(p, G_A), candidateName: null, candidateBrand: null, gtinMatch: true };
    const listing = createFakeNutritionProvider({ source: "listing_embedded", script: [{ kind: "matches", candidates: [cand] }], callsPerLookup: 0 });
    const usda = fakeHttp(() => ok(usdaBody(WHEY_FOODS)));
    const h = harness([listing, usdaProvider(usda)], makeClock());
    const out = await handleNutritionLookup(lookupMessage(s, [p]), delivery(), h.deps);
    expect(out.kind).toBe("ack");
    expect(await matchRow(p)).toMatchObject({ source: "listing_embedded", method: "listing_embedded", confidence: "high", verified: 0 });
    expect(usda.requests).toHaveLength(0);
    const sec = await sections(s);
    expect(sec.ranked).toEqual([p]); // high + verified inputs; the claim itself stays unverified
  });

  it("an ambiguous multi-number panel is rejected (no listing match); a clean one is accepted", async () => {
    const bad = await product({ title: "Ambiguous Panel Thing", gtin: null });
    const good = await product({ title: "Clean Panel Thing", gtin: null });
    await listingRecord(bad);
    await listingRecord(good);
    const s = await search([bad, good]);
    const panels = new Map<string, ListingNutritionRow>([
      [bad, { facts: null, panelText: "Nutrition facts per 100g\nProtein: 20 g 25 g\nCalories: 380 kcal\nFat: 5 g" }],
      [good, { facts: null, panelText: "Nutrition facts per 100g\nProtein: 20 g\nCalories: 380 kcal\nFat: 5 g" }],
    ]);
    const listing = createListingProvider({ reader: { read: (id) => Promise.resolve(panels.get(id) ?? null) }, now: () => NOW });
    const usda = fakeHttp(() => ok(usdaBody([])));
    const off = fakeHttp(OFF_EMPTY);
    const h = harness([listing, usdaProvider(usda), offProvider(off)], makeClock());
    await handleNutritionLookup(lookupMessage(s, [bad, good]), delivery(), h.deps);
    expect(await matchRow(bad)).toBeNull();
    expect(await lookupRow(bad)).toMatchObject({ status: "no_match" });
    expect(await matchRow(good)).toMatchObject({ method: "listing_embedded", confidence: "high", verified: 0 });
    expect(usda.requests.length).toBeGreaterThan(0); // only the ambiguous product went outside
  });

  it("GTIN reuse: an unexpired external record with the product's exact GTIN is verified barcode_exact with no provider call", async () => {
    const g = newGtin();
    const p = await product({ gtin: g });
    const s = await search([p]);
    await insert("nutrition_records", {
      nutrition_id: "open_food_facts:reuse-1", source: "open_food_facts", source_ref: "reuse-1", basis_kind: "per_100g",
      gtin: g, protein_g: 20, fetched_at: NOW - DAY, expires_at: NOW + 20 * DAY,
    });
    const usda = fakeHttp(() => ok(usdaBody([])));
    const h = harness([usdaProvider(usda)], makeClock());
    expect((await handleNutritionLookup(lookupMessage(s, [p]), delivery(), h.deps)).kind).toBe("ack");
    expect(usda.requests).toHaveLength(0);
    expect(await matchRow(p)).toMatchObject({ source: "open_food_facts", method: "barcode_exact", confidence: "verified", verified: 1 });
  });

  it("a candidate flagged gtinMatch whose GTIN differs from the product's is NOT verified", async () => {
    const p = await product({ gtin: newGtin(), title: "Whey Protein Isolate", brand: "Acme" });
    const s = await search([p]);
    const cand: NutritionCandidate = {
      facts: {
        nutritionId: "usda_fdc:forged" as NutritionId, source: "usda_fdc", sourceRef: "forged", basisIssue: null, basis: { kind: "per_100g" },
        amounts: { proteinG: 80, caloriesKcal: 380, fatG: null, carbsG: null, fiberG: null, sugarG: null, sodiumMg: null },
        servingsPerPackage: null, name: "Whey Protein Isolate", brand: "Acme", gtin: newGtin(),
        fetchedAt: NOW as EpochMs, expiresAt: (NOW + 30 * DAY) as EpochMs,
      },
      candidateName: "Whey Protein Isolate", candidateBrand: "Acme", gtinMatch: true,
    };
    const usda = createFakeNutritionProvider({ source: "usda_fdc", script: [{ kind: "matches", candidates: [cand] }] });
    const h = harness([usda], makeClock());
    await handleNutritionLookup(lookupMessage(s, [p]), delivery(), h.deps);
    const m = await matchRow(p);
    expect(m).toMatchObject({ method: "fuzzy_title_brand", verified: 0 });
    expect(m?.confidence).not.toBe("verified");
  });

  it("provider deny (live_calls_disabled): retry_wait, never no_match or failed, even after many attempts", async () => {
    const p = await product({ title: "Deny Me Protein" });
    const s = await search([p]);
    await insert("nutrition_lookups", { product_id: p, status: "retry_wait", round: 1, attempts: 7, next_attempt_at: NOW - 1, wake_at: NOW - 1, updated_at: NOW });
    const deny = fakeHttp(() => ({ ok: false as const, error: { kind: "permanent" as const, code: "live_calls_disabled", retryAfterMs: null, httpStatus: null } }));
    const off = fakeHttp(() => ({ ok: false as const, error: { kind: "permanent" as const, code: "live_calls_disabled", retryAfterMs: null, httpStatus: null } }));
    const h = harness([usdaProvider(deny), offProvider(off)], makeClock());
    const out = await handleNutritionLookup(lookupMessage(s, [p]), delivery(), h.deps);
    expect(out).toMatchObject({ kind: "retry", reason: "retry_wait" });
    expect(await lookupRow(p)).toMatchObject({ status: "retry_wait", attempts: 8, last_error_code: "live_calls_disabled" });
    expect(await matchRow(p)).toBeNull();
    expect(off.requests).toHaveLength(0);
    expect(await searchRow(s)).toMatchObject({ status: "enriching" });
  });

  it("poison / invalid messages are acked with an alert and perform no writes", async () => {
    const p = await product();
    const h = harness([], makeClock());
    const cases: unknown[] = [
      null, "x", { v: 2 }, lookupMessage(null, []), lookupMessage("srch_bad", [p]),
      { ...(lookupMessage(null, [p]) as object), productIds: [p, p] },
      { ...(lookupMessage(null, [p]) as object), extra: 1 },
      { v: 1, type: "search.advance", messageId: "m", idempotencyKey: "k", enqueuedAt: NOW, origin: "api", traceId: "t", resend: 0 },
    ];
    for (const c of cases) {
      const out = await handleNutritionLookup(c, delivery(), h.deps);
      expect(out).toEqual({ kind: "ack", reason: "poison_message" });
    }
    expect(h.alerts).toHaveLength(cases.length);
    expect(h.alerts.every((a) => a.code === "poison_message")).toBe(true);
    expect(await lookupRow(p)).toBeNull();
  });

  it("stays within 45 statements for a 5-product message with USDA + OFF fallbacks, persists and materialises", async () => {
    const gtins = [newGtin(), newGtin(), newGtin(), newGtin(), newGtin()];
    const ps: ProductId[] = [];
    for (let i = 0; i < 5; i++) ps.push(await product({ gtin: gtins[i]!, title: `Statement Probe Item ${i}`, brand: "Probe" }));
    const s = await search(ps);
    const usda = fakeHttp(() => ok(usdaBody([])));
    const off = fakeHttp((r) => {
      const m = /product\/(\d+)\.json/.exec(r.url);
      if (m !== null) return ok(offProductBody(m[1]!, "Probe Item", "Probe"));
      return ok('{"products":[]}');
    });
    const c = countingDb(db);
    const h = harness([usdaProvider(usda), offProvider(off)], makeClock(), { db: c.db });
    const out = await handleNutritionLookup(lookupMessage(s, ps), delivery(), h.deps);
    expect(out.kind).toBe("ack");
    expect(c.count()).toBeLessThanOrEqual(45);
    expect(c.count()).toBeGreaterThan(15);
    for (const p of ps) expect(await matchRow(p)).toMatchObject({ source: "open_food_facts", method: "barcode_exact", verified: 1 });
    expect(await searchRow(s)).toMatchObject({ status: "complete" });
  });

  it("worst case: 5 fresh matches carrying nutrient rows stay within 45 statements and finalize", async () => {
    const gtins = [newGtin(), newGtin(), newGtin(), newGtin(), newGtin()];
    const ps: ProductId[] = [];
    for (let i = 0; i < 5; i++) ps.push(await product({ gtin: gtins[i]!, title: `Nutrient Probe Item ${i}`, brand: "Probe" }));
    const s = await search(ps);
    const usda = fakeHttp(() => ok(usdaBody([])));
    const off = fakeHttp((r) => {
      const m = /product\/(\d+)\.json/.exec(r.url);
      if (m !== null) return ok(offProductBody(m[1]!, "Probe Item", "Probe"));
      return ok('{"products":[]}');
    });
    const c = countingDb(db);
    const h = harness([usdaProvider(usda), offProvider(off)], makeClock(), { db: c.db });
    expect((await handleNutritionLookup(lookupMessage(s, ps), delivery(), h.deps)).kind).toBe("ack");
    expect(c.count()).toBeLessThanOrEqual(45);
    for (const p of ps) {
      const m = await matchRow(p);
      expect(m).toMatchObject({ method: "barcode_exact", verified: 1 });
      expect(await count("nutrition_nutrients", "nutrition_id = ?1", m!.nutrition_id)).toBeGreaterThan(0);
    }
    expect(await searchRow(s)).toMatchObject({ status: "complete" });
    expect(h.alerts).toHaveLength(0);
  });

  it("two products with the same GTIN in one 5-product message persist in one pass within budget", async () => {
    const shared = newGtin();
    const gt = [shared, shared, newGtin(), newGtin(), newGtin()];
    const ps: ProductId[] = [];
    for (let i = 0; i < 5; i++) ps.push(await product({ gtin: gt[i]!, title: `Shared Gtin Item ${i}`, brand: "Probe" }));
    const s = await search(ps);
    const usda = fakeHttp(() => ok(usdaBody([])));
    const off = fakeHttp((r) => {
      const m = /product\/(\d+)\.json/.exec(r.url);
      if (m !== null) return ok(offProductBody(m[1]!, "Probe Item", "Probe"));
      return ok('{"products":[]}');
    });
    const c = countingDb(db);
    const h = harness([usdaProvider(usda), offProvider(off)], makeClock(), { db: c.db });
    expect((await handleNutritionLookup(lookupMessage(s, ps), delivery(), h.deps)).kind).toBe("ack");
    expect(c.count()).toBeLessThanOrEqual(45);
    const m0 = await matchRow(ps[0]!);
    const m1 = await matchRow(ps[1]!);
    expect(m0).toMatchObject({ method: "barcode_exact", verified: 1 });
    expect(m1?.nutrition_id).toBe(m0?.nutrition_id);
    expect(await count("nutrition_nutrients", "nutrition_id = ?1", m0!.nutrition_id)).toBeGreaterThan(0);
    for (const p of ps) expect(await matchRow(p)).not.toBeNull();
    expect(await searchRow(s)).toMatchObject({ status: "complete" });
    expect(h.alerts).toHaveLength(0);
  });

  it("a late lookup completing after the deadline upgrades partial -> complete, marks the query and re-materialises", async () => {
    const done = await product({ gtin: G_A });
    const late = await product({ title: "Whey Protein Isolate Vanilla", brand: null });
    await insert("nutrition_records", {
      nutrition_id: "usda_fdc:late1", source: "usda_fdc", source_ref: "late1", basis_kind: "per_100g", gtin: G_A, protein_g: 80,
      fetched_at: NOW, expires_at: NOW + 30 * DAY,
    });
    await insert("nutrition_matches", {
      product_id: done, nutrition_id: "usda_fdc:late1", source: "usda_fdc", method: "barcode_exact", score: 100, confidence: "verified",
      verified: 1, matcher_version: "x", matched_at: NOW, expires_at: NOW + 30 * DAY,
    });
    await insert("nutrition_lookups", { product_id: done, status: "matched", round: 1, attempts: 1, wake_at: NOW + 30 * DAY, updated_at: NOW });
    await insert("nutrition_lookups", { product_id: late, status: "retry_wait", round: 1, attempts: 1, next_attempt_at: NOW - 1, wake_at: NOW - 1, updated_at: NOW });
    const s = await search([done, late], { status: "partial", nutrition_resolved: 1, nutrition_deadline_at: NOW - 60_000 });
    const marks: string[] = [];
    const usda = fakeHttp(() => ok(usdaBody(WHEY_FOODS)));
    const h = harness([usdaProvider(usda)], makeClock(), { markSearchCompleted: (id) => { marks.push(id); return Promise.resolve(); } });
    const out = await handleNutritionLookup(lookupMessage(s, [late]), delivery(), h.deps);
    expect(out.kind).toBe("ack");
    expect(await searchRow(s)).toMatchObject({ status: "complete", nutrition_stage: "done" });
    expect(marks).toEqual([s]);
    const sec = await sections(s);
    expect([...sec.ranked, ...sec.unverified].sort()).toEqual([done, late].sort());
  });

  it("superseded materialisation: a retry outcome (never done), a later delivery re-materialises and completes", async () => {
    const g = newGtin();
    const ps = [await product({ gtin: g })];
    const s = await search(ps);
    const usda = fakeHttp(() => ok(usdaBody([{ fdcId: 7001, description: "WHEY", gtinUpc: g }])));
    // Concurrent writer: bumps searches.version just before each materialise write (first try AND the internal retry).
    let bumps = 2;
    const sqlOf = new WeakMap<object, string>();
    const real = db;
    const wrap = (st: D1PreparedStatement, sql: string): D1PreparedStatement => {
      const w = {
        bind: (...a: unknown[]) => wrap(st.bind(...a), sql),
        first: (c?: string) => (c === undefined ? st.first() : st.first(c)),
        run: () => st.run(),
        all: () => st.all(),
        raw: (o?: { columnNames?: boolean }) => st.raw(o as never),
      } as unknown as D1PreparedStatement;
      sqlOf.set(w, sql);
      (w as unknown as { real: D1PreparedStatement }).real = st;
      return w;
    };
    const intercept = {
      prepare: (sql: string) => wrap(real.prepare(sql), sql),
      batch: async (stmts: D1PreparedStatement[]) => {
        if (bumps > 0 && stmts.some((x) => /INSERT INTO search_results/.test(sqlOf.get(x) ?? ""))) {
          bumps--;
          await real.prepare("UPDATE searches SET version = version + 1 WHERE search_id = ?1").bind(s).run();
        }
        return real.batch(stmts.map((x) => (x as unknown as { real?: D1PreparedStatement }).real ?? x));
      },
      exec: (q: string) => real.exec(q),
    } as unknown as D1Database;
    const h = harness([usdaProvider(usda)], makeClock(), { db: intercept });

    const first = await handleNutritionLookup(lookupMessage(s, ps), delivery(1), h.deps);
    expect(first).toMatchObject({ kind: "retry", reason: "materialise_superseded" });
    expect((first as { delaySeconds: number }).delaySeconds).toBeGreaterThanOrEqual(1);
    expect(await searchRow(s)).toMatchObject({ status: "enriching" });
    expect(await lookupRow(ps[0]!)).toMatchObject({ status: "matched" }); // outcomes were persisted exactly once
    const callsAfterFirst = usda.requests.length;

    const second = await handleNutritionLookup(lookupMessage(s, ps), delivery(2), h.deps);
    expect(second.kind).toBe("ack");
    expect(usda.requests.length).toBe(callsAfterFirst); // no provider traffic on the re-materialising delivery
    expect(await searchRow(s)).toMatchObject({ status: "complete", nutrition_stage: "done" });
    expect((await sections(s)).ranked).toEqual(ps);
  });

  it("superseded on the last delivery is bounded: acked with an alert (left to the sweeper), never silently done", async () => {
    const g = newGtin();
    const ps = [await product({ gtin: g })];
    const s = await search(ps);
    const usda = fakeHttp(() => ok(usdaBody([{ fdcId: 7002, description: "WHEY", gtinUpc: g }])));
    const real = db;
    const sqlOf = new WeakMap<object, string>();
    const wrap = (st: D1PreparedStatement, sql: string): D1PreparedStatement => {
      const w = {
        bind: (...a: unknown[]) => wrap(st.bind(...a), sql),
        first: (c?: string) => (c === undefined ? st.first() : st.first(c)),
        run: () => st.run(), all: () => st.all(), raw: (o?: { columnNames?: boolean }) => st.raw(o as never),
      } as unknown as D1PreparedStatement;
      sqlOf.set(w, sql);
      (w as unknown as { real: D1PreparedStatement }).real = st;
      return w;
    };
    const intercept = {
      prepare: (sql: string) => wrap(real.prepare(sql), sql),
      batch: async (stmts: D1PreparedStatement[]) => {
        if (stmts.some((x) => /INSERT INTO search_results/.test(sqlOf.get(x) ?? ""))) {
          await real.prepare("UPDATE searches SET version = version + 1 WHERE search_id = ?1").bind(s).run();
        }
        return real.batch(stmts.map((x) => (x as unknown as { real?: D1PreparedStatement }).real ?? x));
      },
    } as unknown as D1Database;
    const h = harness([usdaProvider(usda)], makeClock(), { db: intercept });
    const out = await handleNutritionLookup(lookupMessage(s, ps), { deliveryAttempt: 5, maxDeliveries: 5, now: NOW as EpochMs }, h.deps);
    expect(out).toEqual({ kind: "ack", reason: "superseded_left_to_sweeper" });
    expect(h.alerts.map((a) => a.code)).toContain("materialise_superseded_exhausted");
    expect(await searchRow(s)).toMatchObject({ status: "enriching" });
  });
});

describe("handleNutritionLookup: live gate closed", () => {
  const counterRows = async (): Promise<number> =>
    (await db.prepare("SELECT COUNT(*) AS n FROM rate_limit_counters WHERE counter_key LIKE 'usda_fdc:%' OR counter_key LIKE 'off_search:%'").first<{ n: number }>())?.n ?? -1;

  it("makes no reservation and no provider call, leaves attempts unchanged on repeats, and a later open gate looks up normally", async () => {
    const g = newGtin();
    const p = await product({ title: "Gate Closed Whey", gtin: g });
    const s = await search([p]);
    const usda = fakeHttp(() => ok(usdaBody([{ fdcId: 9101, description: "GATE CLOSED WHEY", gtinUpc: g }])));
    const off = fakeHttp(OFF_EMPTY);
    const open = { v: false };
    const h = harness([usdaProvider(usda), offProvider(off)], makeClock(), { liveGate: () => open.v });
    const before = await counterRows();
    for (let i = 1; i <= 4; i++) {
      const out = await handleNutritionLookup(lookupMessage(s, [p]), delivery(i), h.deps);
      expect(out).toMatchObject({ kind: "retry", delaySeconds: 600, reason: "live_gate_closed" });
    }
    expect(usda.requests).toHaveLength(0);
    expect(off.requests).toHaveLength(0);
    expect(await counterRows()).toBe(before);
    expect(await lookupRow(p)).toBeNull(); // never claimed: attempts cannot have climbed, nothing failed, nothing no_match
    expect(await matchRow(p)).toBeNull();

    // gate opens: a single transient error is a normal first attempt (retry_wait), not failed
    open.v = true;
    const out = await handleNutritionLookup(lookupMessage(s, [p]), delivery(5), h.deps);
    expect(out.kind).toBe("ack");
    expect(usda.requests.length).toBeGreaterThan(0);
    expect(await matchRow(p)).toMatchObject({ source: "usda_fdc", method: "barcode_exact", verified: 1 });
    expect(await lookupRow(p)).toMatchObject({ status: "matched", attempts: 1 });
  });

  it("a transient error right after a closed period is retry_wait (attempts = 1), not failed", async () => {
    const p = await product({ title: "Gate Then Transient" });
    const s = await search([p]);
    const usda = fakeHttp(() => ({ status: 503, body: "", retryAfterMs: null }));
    const open = { v: false };
    const h = harness([usdaProvider(usda)], makeClock(), { liveGate: () => open.v });
    await handleNutritionLookup(lookupMessage(s, [p]), delivery(1), h.deps);
    await handleNutritionLookup(lookupMessage(s, [p]), delivery(2), h.deps);
    open.v = true;
    await handleNutritionLookup(lookupMessage(s, [p]), delivery(3), h.deps);
    expect(await lookupRow(p)).toMatchObject({ status: "retry_wait", attempts: 1 });
  });

  it("listing_embedded and GTIN reuse still resolve while closed; the external product waits untouched", async () => {
    const listed = await product({ title: "Listed Panel", gtin: null });
    await listingRecord(listed);
    const g = newGtin();
    const reused = await product({ gtin: g, title: "Reused Barcode" });
    await insert("nutrition_records", {
      nutrition_id: "usda_fdc:gate-reuse", source: "usda_fdc", source_ref: "gate-reuse", basis_kind: "per_100g", gtin: g, protein_g: 70,
      fetched_at: NOW - DAY, expires_at: NOW + 20 * DAY,
    });
    const needs = await product({ title: "Needs Network", gtin: null });
    const s = await search([listed, reused, needs]);
    const panel = new Map<string, ListingNutritionRow>([[listed, { facts: null, panelText: "Nutrition facts per 100g\nProtein: 20 g\nCalories: 380 kcal\nFat: 5 g" }]]);
    const listing = createListingProvider({ reader: { read: (id) => Promise.resolve(panel.get(id) ?? null) }, now: () => NOW });
    const usda = fakeHttp(() => ok(usdaBody([])));
    const before = await counterRows();
    const h = harness([listing, usdaProvider(usda)], makeClock(), { liveGate: () => false });
    const out = await handleNutritionLookup(lookupMessage(s, [listed, reused, needs]), delivery(), h.deps);
    expect(out).toMatchObject({ kind: "retry", delaySeconds: 600, reason: "live_gate_closed" });
    expect(await matchRow(listed)).toMatchObject({ method: "listing_embedded", verified: 0 });
    expect(await matchRow(reused)).toMatchObject({ method: "barcode_exact", source: "usda_fdc", verified: 1 });
    expect(await lookupRow(needs)).toBeNull();
    expect(usda.requests).toHaveLength(0);
    expect(await counterRows()).toBe(before);
  });

  it("fails closed when no gate and no config is supplied", async () => {
    const p = await product({ title: "Unknown Gate" });
    const s = await search([p]);
    const usda = fakeHttp(() => ok(usdaBody([])));
    const h = harness([usdaProvider(usda)], makeClock());
    const { liveGate: _omit, ...deps } = h.deps as typeof h.deps & { liveGate?: unknown };
    void _omit;
    const out = await handleNutritionLookup(lookupMessage(s, [p]), delivery(), deps);
    expect(out).toMatchObject({ kind: "retry", reason: "live_gate_closed" });
    expect(usda.requests).toHaveLength(0);
  });
});

describe("handleNutritionLookup: robustness", () => {
  it("a provider that throws becomes a retry_wait, not a no_match", async () => {
    const p = await product({ title: "Throwing Provider Item" });
    const s = await search([p]);
    const boom = { source: "usda_fdc" as const, lookup: () => Promise.reject(new Error("boom")) };
    const h = harness([boom], makeClock());
    const out = await handleNutritionLookup(lookupMessage(s, [p]), delivery(), h.deps);
    expect(out).toMatchObject({ kind: "retry" });
    expect(await lookupRow(p)).toMatchObject({ status: "retry_wait", last_error_code: "provider_exception" });
  });

  it("USDA key missing (permanent) fails the lookup instead of storing a no_match, and OFF is not consulted", async () => {
    const p = await product({ title: "Keyless Item" });
    const s = await search([p]);
    const off = fakeHttp(OFF_EMPTY);
    const noKey = createFakeNutritionProvider({ source: "usda_fdc", script: [{ kind: "error", error: { kind: "permanent", code: "usda_key_unavailable", retryAfterMs: null, httpStatus: null } }] });
    const h = harness([noKey, offProvider(off)], makeClock());
    await handleNutritionLookup(lookupMessage(s, [p]), delivery(), h.deps);
    expect(await lookupRow(p)).toMatchObject({ status: "failed", last_error_code: "usda_key_unavailable" });
    expect(off.requests).toHaveLength(0);
  });

  it("nutrition_lookups with a missing search id (sweeper messages) settle without touching search counters", async () => {
    const g = newGtin();
    const p = await product({ gtin: g });
    const usda = fakeHttp(() => ok(usdaBody([{ fdcId: 8001, description: "WHEY", gtinUpc: g }])));
    const h = harness([usdaProvider(usda)], makeClock());
    const out = await handleNutritionLookup(lookupMessage(null, [p]), delivery(), h.deps);
    expect(out.kind).toBe("ack");
    expect(await matchRow(p)).toMatchObject({ verified: 1 });
  });

  it("an hour-long cooldown delay is clamped to 3600 seconds and is never a sleep", async () => {
    const p = await product({ title: "Clamp Item" });
    const s = await search([p]);
    const usda = fakeHttp(() => ({ status: 429, body: "{}", retryAfterMs: 2 * HOUR }));
    const h = harness([usdaProvider(usda)], makeClock());
    const out = await handleNutritionLookup(lookupMessage(s, [p]), delivery(), h.deps);
    expect(out).toMatchObject({ kind: "retry", delaySeconds: 3600 });
    expect((await lookupRow(p))?.next_attempt_at).toBe(NOW + 2 * HOUR);
  });
});
