import { describe, expect, it } from "vitest";
import type { ProductId } from "@valuescope/contracts";
import { fanOutNutrition } from "../../../src/queue/fanout";
import type { FanOutIds } from "../../../src/queue/fanout";
import type { NutritionLookupMessage } from "../../../src/internal/queue";
import { validateQueueMessage } from "../../../src/internal/validate-queue";
import { insert } from "../db/schema-helpers";
import { CTX, DAY, db, makeClock, NOW, product, search, searchRow } from "./nutrition-helpers";

function ids(): FanOutIds {
  let n = 0;
  return { messageId: () => `msg-${++n}`, traceId: () => "trace-fanout" };
}
function producer(failAt: number | null = null) {
  const sent: NutritionLookupMessage[] = [];
  return {
    sent,
    send(body: NutritionLookupMessage): Promise<void> {
      if (failAt !== null && sent.length >= failAt) return Promise.reject(new Error("queue unavailable"));
      sent.push(body);
      return Promise.resolve();
    },
  };
}
const lookupCount = async (): Promise<number> =>
  (await db.prepare("SELECT COUNT(*) AS n FROM nutrition_lookups").first<{ n: number }>())?.n ?? -1;

async function members(n: number): Promise<ProductId[]> {
  const out: ProductId[] = [];
  for (let i = 0; i < n; i++) out.push(await product({ gtin: null, title: `Fan Out Item ${i}` }));
  return out;
}

describe("fanOutNutrition", () => {
  it("chunks products needing lookups into <= 5 per message with deterministic keys; all messages validate", async () => {
    const ps = await members(12);
    const s = await search(ps);
    const before = await lookupCount();
    const p = producer();
    const clock = makeClock();
    const r = await fanOutNutrition(db, clock, s, p, ids());
    expect(r).toEqual({ selected: 12, messages: 3, sent: 3, producerFailed: false, invalid: 0 });
    expect(p.sent.map((m) => m.productIds.length)).toEqual([5, 5, 2]);
    expect(p.sent.flatMap((m) => m.productIds)).toEqual(ps); // listing order, each product exactly once
    expect(p.sent.map((m) => m.idempotencyKey)).toEqual([0, 1, 2].map((i) => `nutrition.lookup:${s}:${i}:1`));
    expect(p.sent.map((m) => m.messageId)).toEqual(["msg-1", "msg-2", "msg-3"]);
    for (const m of p.sent) {
      expect(m).toMatchObject({ v: 1, type: "nutrition.lookup", searchId: s, resend: 0, origin: "consumer", round: 1, enqueuedAt: NOW });
      expect(validateQueueMessage(m).ok).toBe(true);
    }
    // the fan-out claims nothing and marks nothing (rows are created by the consumer's claim)
    expect(await lookupCount()).toBe(before);

    // re-running yields the same deterministic keys (replay-safe)
    const again = producer();
    await fanOutNutrition(db, clock, s, again, ids());
    expect(again.sent.map((m) => m.idempotencyKey)).toEqual(p.sent.map((m) => m.idempotencyKey));
  });

  it("skips fresh matches and in-flight lookups, honours batchSize", async () => {
    const ps = await members(5);
    const s = await search(ps);
    await insert("nutrition_lookups", { product_id: ps[1]!, status: "in_progress", round: 1, attempts: 1, lease_until: NOW + 60_000, wake_at: NOW + 60_000, updated_at: NOW });
    await insert("nutrition_lookups", { product_id: ps[2]!, status: "retry_wait", round: 1, attempts: 1, next_attempt_at: NOW + 60_000, wake_at: NOW + 60_000, updated_at: NOW });
    await insert("nutrition_lookups", { product_id: ps[3]!, status: "no_match", round: 1, attempts: 1, next_attempt_at: NOW - 1, wake_at: NOW - 1, updated_at: NOW });
    const p = producer();
    const r = await fanOutNutrition(db, makeClock(), s, p, ids(), { batchSize: 2 });
    expect(r.selected).toBe(3);
    expect(p.sent.map((m) => m.productIds)).toEqual([[ps[0], ps[3]], [ps[4]]]);
  });

  it("a producer failure stops sending, reports it, and leaves every lookup unclaimed", async () => {
    const ps = await members(11);
    const s = await search(ps);
    const before = await lookupCount();
    const p = producer(1);
    const r = await fanOutNutrition(db, makeClock(), s, p, ids());
    expect(r).toMatchObject({ messages: 3, sent: 1, producerFailed: true });
    expect(await lookupCount()).toBe(before);
    expect(await searchRow(s)).toMatchObject({ status: "enriching" });
  });

  it("nothing to look up: materialises once (when given a context) so a fully fresh search completes", async () => {
    const ps = await members(2);
    const s = await search(ps);
    for (const [i, pid] of ps.entries()) {
      await insert("nutrition_records", {
        nutrition_id: `usda_fdc:fan${i}-${pid.slice(-6)}`, source: "usda_fdc", source_ref: `fan${i}`, basis_kind: "per_100g", protein_g: 80,
        fetched_at: NOW, expires_at: NOW + 30 * DAY,
      });
      await insert("nutrition_matches", {
        product_id: pid, nutrition_id: `usda_fdc:fan${i}-${pid.slice(-6)}`, source: "usda_fdc", method: "fuzzy_title_brand", score: 95,
        confidence: "high", verified: 0, matcher_version: "x", matched_at: NOW, expires_at: NOW + 30 * DAY,
      });
      await insert("nutrition_lookups", { product_id: pid, status: "matched", round: 1, attempts: 1, wake_at: NOW + 30 * DAY, updated_at: NOW });
    }
    const p = producer();
    const r = await fanOutNutrition(db, makeClock(), s, p, ids(), { materialise: CTX });
    expect(r).toMatchObject({ selected: 0, messages: 0, sent: 0 });
    expect(p.sent).toHaveLength(0);
    expect(await searchRow(s)).toMatchObject({ status: "complete", nutrition_stage: "done" });
  });

  it("a message that fails local validation (bad id from the generator) is not sent", async () => {
    const ps = await members(1);
    const s = await search(ps);
    const p = producer();
    const r = await fanOutNutrition(db, makeClock(), s, p, { messageId: () => "", traceId: () => "t" });
    expect(r).toMatchObject({ messages: 1, sent: 0, invalid: 1, producerFailed: false });
    expect(p.sent).toHaveLength(0);
  });
});
