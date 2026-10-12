// Nutrition fan-out after a successful finalize (queue-lifecycle 6) through handleSearchAdvance. Fake search provider, real D1.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConsumerOutcome, SearchConsumerDeps } from "../../../src/app/types";
import type { NutritionLookupMessage } from "../../../src/internal/queue";
import { validateQueueMessage } from "../../../src/internal/validate-queue";
import { handleSearchAdvance } from "../../../src/queue";
import { restoreFlags } from "../db/ledger-helpers";
import { P, fakeBody, openConfig, recording, type Recording } from "../stages/stage-fixtures";
import { consumerDeps, db, info, jobOf, message, mkQJob, resetQWorld, searchOf, sqlLog, type QJob, type QWorld } from "./queue-fixtures";

const fetchGuard = vi.mocked(globalThis.fetch);
let w: QWorld;
beforeEach(async () => {
  w = await resetQWorld(P);
  fetchGuard.mockClear();
});
afterEach(() => expect(fetchGuard).not.toHaveBeenCalled());
afterAll(restoreFlags);

const bodies = (n: number) => Array.from({ length: n }, (_, i) => fakeBody(i + 1));

interface Producer { sent: NutritionLookupMessage[]; failAt: number | null; send(b: NutritionLookupMessage): Promise<void> }
function producer(failAt: number | null = null): Producer {
  const p: Producer = {
    sent: [], failAt,
    async send(b) {
      if (p.failAt !== null && p.sent.length + 1 === p.failAt) throw new Error("queue send failed");
      p.sent.push(b);
    },
  };
  return p;
}

let seq = 0;
function deps(prov: Recording, prod: Producer | undefined, log = sqlLog()): SearchConsumerDeps {
  return consumerDeps(w, prov, openConfig(), log.db, {
    ...(prod === undefined ? {} : { nutritionProducer: prod }),
    ids: { messageId: () => `msg-${++seq}`, traceId: () => "trace-fanout" },
  });
}

async function drive(j: QJob, prov: Recording, prod: Producer | undefined): Promise<{ outs: ConsumerOutcome[]; statements: number[] }> {
  const outs: ConsumerOutcome[] = [];
  const statements: number[] = [];
  for (let i = 0; i < 60; i++) {
    const log = sqlLog();
    const out = await handleSearchAdvance(message(j), info(w, i + 1), deps(prov, prod, log));
    outs.push(out);
    statements.push(log.sql.length);
    if (out.kind === "ack") break;
    w.clock.advance(out.delaySeconds * 1000 + 500);
  }
  return { outs, statements };
}

const lookupRows = async (searchId: string) =>
  (await db.prepare("SELECT COUNT(*) AS n FROM nutrition_lookups WHERE product_id IN (SELECT product_id FROM search_products WHERE search_id = ?1)").bind(searchId).first<{ n: number }>())?.n;

describe("nutrition fan-out after finalize", () => {
  it("finalize => lookups sent in valid messages of <= 5 products with deterministic keys; <= 45 statements; no lookup rows written", async () => {
    const prov = recording({ bodies: bodies(23) });
    const prod = producer();
    const j = await mkQJob(w);
    const { outs, statements } = await drive(j, prov, prod);
    expect(["completed", "job_terminal"]).toContain(outs.at(-1)?.reason);
    expect(Math.max(...statements)).toBeLessThanOrEqual(45);
    expect(await jobOf(j.jobId)).toMatchObject({ status: "succeeded" });
    expect(prod.sent.length).toBe(Math.ceil(23 / 5));
    const products = prod.sent.flatMap((m) => m.productIds);
    expect(new Set(products).size).toBe(23);
    prod.sent.forEach((m, i) => {
      expect(validateQueueMessage(m).ok).toBe(true);
      expect(m.productIds.length).toBeLessThanOrEqual(5);
      expect(m).toMatchObject({ type: "nutrition.lookup", searchId: j.searchId, origin: "consumer", idempotencyKey: `nutrition.lookup:${j.searchId}:${i}:1` });
    });
    expect(await lookupRows(j.searchId)).toBe(0); // created only by the nutrition consumer's claim
    expect(await searchOf(j.searchId)).toMatchObject({ status: "enriching" });
  });

  it("redelivery after completion re-sends only the SAME deterministic keys (dedupable); no lookup rows, job untouched", async () => {
    const prov = recording({ bodies: bodies(12) });
    const prod = producer();
    const j = await mkQJob(w);
    await drive(j, prov, prod);
    const firstKeys = prod.sent.map((m) => m.idempotencyKey);
    expect(firstKeys).toHaveLength(3);
    const job = await jobOf(j.jobId);
    w.clock.advance(120_000);
    const log = sqlLog();
    expect(await handleSearchAdvance(message(j), info(w, 30), deps(prov, prod, log))).toEqual({ kind: "ack", reason: "job_terminal" });
    expect(log.writes()).toEqual([]);
    const again = prod.sent.slice(3).map((m) => m.idempotencyKey);
    expect(again.every((k) => firstKeys.includes(k))).toBe(true);
    expect(await jobOf(j.jobId)).toEqual(job);
    expect(await lookupRows(j.searchId)).toBe(0);
    expect(prov.counts.start).toBe(1);
  });

  it("producer failure => job still succeeded, no partial marking (no lookup rows), alert; the sweeper re-sends", async () => {
    const prov = recording({ bodies: bodies(12) });
    const prod = producer(2);
    const j = await mkQJob(w);
    const { outs } = await drive(j, prov, prod);
    expect(["completed", "job_terminal"]).toContain(outs.at(-1)?.reason);
    expect(prod.sent).toHaveLength(1);
    expect(await jobOf(j.jobId)).toMatchObject({ status: "succeeded" });
    expect(await searchOf(j.searchId)).toMatchObject({ status: "enriching" });
    expect(await lookupRows(j.searchId)).toBe(0);
    expect(w.alerts.some((a) => a.code === "nutrition_fanout_failed")).toBe(true);
  });

  it("no producer wired => nothing sent, no throw; terminal redelivery stays one read with zero writes", async () => {
    const prov = recording({ bodies: bodies(4) });
    const j = await mkQJob(w);
    const { outs } = await drive(j, prov, undefined);
    expect(outs.at(-1)).toEqual({ kind: "ack", reason: "completed" });
    const log = sqlLog();
    expect(await handleSearchAdvance(message(j), info(w, 30), deps(prov, undefined, log))).toEqual({ kind: "ack", reason: "job_terminal" });
    expect(log.sql).toHaveLength(1);
  });

  it("an empty listing (nothing to look up) materialises once instead of sending", async () => {
    const prov = recording({ bodies: [] });
    const prod = producer();
    const j = await mkQJob(w);
    const { outs } = await drive(j, prov, prod);
    expect(["completed", "job_terminal"]).toContain(outs.at(-1)?.reason);
    expect(prod.sent).toEqual([]);
    expect(await jobOf(j.jobId)).toMatchObject({ status: "succeeded" });
    expect((await searchOf(j.searchId))?.status).not.toBe("failed");
  });
});
