// DLQ consumers: idempotent, bounded, never release an accepted scrape, lookups failed (never no_match).
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProductId } from "@valuescope/contracts";
import { buildAppDeps, type AppDeps } from "../../../src/app/compose";
import { DLQ_NUTRITION_RETRY_BACKOFF_MS, handleNutritionDeadLetter, handleSearchDeadLetter } from "../../../src/app/dlq";
import { QUEUE_NAMES, runQueueBatch } from "../../../src/app/queue";
import { claimNutritionLookups } from "../../../src/db/nutrition";
import { failJob } from "../../../src/db/jobs";
import { handleSearchAdvance } from "../../../src/queue";
import { readProviderConfig } from "../../../src/providers/config";
import { cleanup, entry, restoreFlags } from "../db/ledger-helpers";
import { KEY, fakeBody } from "../stages/stage-fixtures";
import { bdScenario, consumerDeps, db, info, jobOf, message, mkQJob, resetQWorld, searchOf, snapOf, sqlLog, type QWorld } from "../queue/queue-fixtures";
import { lookupMessage, lookupRow, product } from "../queue/nutrition-helpers";
import { collect, fakeBatch, fakeMessage, prodEnv, settledOnce } from "./app-fixtures";

const BD = "brightdata" as const;

const fetchGuard = vi.mocked(globalThis.fetch);
let w: QWorld;
beforeEach(async () => {
  w = await resetQWorld(BD);
  fetchGuard.mockClear();
});
afterEach(() => {
  expect(fetchGuard).not.toHaveBeenCalled();
});
afterAll(async () => {
  await cleanup(BD);
  await restoreFlags();
});

function mkApp(): { app: AppDeps; c: ReturnType<typeof collect> } {
  const c = collect();
  return { app: buildAppDeps(prodEnv(), { clock: w.clock, sink: c.sink }), c };
}
const delivery = (attempt = 1) => info(w, attempt, 4);
const statementsOf = (c: ReturnType<typeof collect>): number[] =>
  c.records.filter((r) => typeof r.fields["statements"] === "number").map((r) => r.fields["statements"] as number);

/** Open config over a scripted client: trigger -> ref persisted -> ready (download 503). */
async function readyRun() {
  const sc = bdScenario(w, [fakeBody(1), fakeBody(2)]);
  sc.downloadStatus = 503;
  const open = readProviderConfig({ SCRAPING_ENABLED: "true" }, { liveTransportEnabled: true });
  const j = await mkQJob(w);
  const msg = message(j);
  await handleSearchAdvance(msg, info(w), consumerDeps(w, sc.provider, open, sqlLog().db));
  w.clock.advance(11_000);
  const p = await handleSearchAdvance(msg, info(w, 2), consumerDeps(w, sc.provider, open, sqlLog().db));
  w.clock.advance(Math.max(1, (p as { delaySeconds: number }).delaySeconds) * 1000 + 61_000);
  const snapshotId = (await jobOf(j.jobId))?.snapshot_id as string;
  return { j, msg, snapshotId };
}

describe("search DLQ", () => {
  it("job with a persisted ref: failed internal_error (fenced), entry HELD not released, search failed; replay is a no-op", async () => {
    const { j, msg, snapshotId } = await readyRun();
    expect((await snapOf(snapshotId))?.provider_ref).not.toBeNull();
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "reserved" });
    const a = mkApp();
    expect(await handleSearchDeadLetter(msg, delivery(), a.app)).toEqual({ kind: "ack", reason: "dlq_job_failed" });
    expect(await jobOf(j.jobId)).toMatchObject({ status: "failed", last_error_code: "internal_error" });
    const held = await entry(BD, KEY, snapshotId);
    expect(held).toMatchObject({ state: "uncertain_held", reason: "dead_letter", units_reserved: 0 });
    expect(await searchOf(j.searchId)).toMatchObject({ status: "failed", failure_code: "internal_error" });
    expect(a.c.records.find((r) => r.event === "dead_letter_handled")?.fields["search"]).toBe("failed");
    expect(a.c.alerts()).toEqual(expect.arrayContaining(["dead_letter", "dead_letter_handled"]));
    expect(Math.max(...statementsOf(a.c))).toBeLessThanOrEqual(45);

    const b = mkApp();
    expect(await handleSearchDeadLetter(msg, delivery(2), b.app)).toMatchObject({ kind: "ack" });
    expect(await entry(BD, KEY, snapshotId)).toEqual(held);
    expect(await jobOf(j.jobId)).toMatchObject({ status: "failed", last_error_code: "internal_error" });
  });

  it("DLQ race: a job already settled by an authoritative path keeps its code; the DLQ never rewrites job or search", async () => {
    for (const [code, msg] of [["search_capacity_reached", "refused:allowance_exhausted"], ["provider_disabled", "provider_disabled"]] as const) {
      const j = await mkQJob(w);
      await failJob(db, w.clock, j.jobId, code, msg, null);
      const before = { job: await jobOf(j.jobId), search: await searchOf(j.searchId) };
      expect(before.job).toMatchObject({ status: "failed", last_error_code: code });
      const a = mkApp();
      expect(await handleSearchDeadLetter(message(j), delivery(), a.app)).toMatchObject({ kind: "ack" });
      expect(await jobOf(j.jobId)).toEqual(before.job);
      expect(await searchOf(j.searchId)).toEqual(before.search); // untouched: capacity repair / sweeper owns it
      expect(a.c.records.find((r) => r.event === "dead_letter_handled")?.fields["search"]).toBe("left_to_authoritative_path");
    }
  });

  it("search already enriching + non-terminal job: job failed, search untouched (refusal settled), single alert, replay no-op", async () => {
    const j = await mkQJob(w);
    await db.prepare("UPDATE searches SET status = 'enriching', listing_stage = 'done', nutrition_stage = 'running', as_of = ?2 WHERE search_id = ?1").bind(j.searchId, Number(w.clock.now())).run();
    const before = await db.prepare("SELECT * FROM searches WHERE search_id = ?1").bind(j.searchId).first();
    const a = mkApp();
    expect(await handleSearchDeadLetter(message(j), delivery(), a.app)).toEqual({ kind: "ack", reason: "dlq_job_failed" });
    expect((await jobOf(j.jobId))?.status).toBe("failed");
    expect(await db.prepare("SELECT * FROM searches WHERE search_id = ?1").bind(j.searchId).first()).toEqual(before);
    const handled = a.c.records.filter((r) => r.event === "dead_letter_handled");
    expect(handled).toHaveLength(1);
    expect(handled[0]?.fields["search"]).toBe("search_not_active");
    expect(a.c.alerts().filter((x) => x === "dead_letter_error")).toEqual([]);
    const b = mkApp();
    const again = await handleSearchDeadLetter(message(j), delivery(2), b.app);
    expect(again.kind).toBe("ack");
    expect(await db.prepare("SELECT * FROM searches WHERE search_id = ?1").bind(j.searchId).first()).toEqual(before);
    expect(b.c.alerts().filter((x) => x === "dead_letter_error")).toEqual([]);
  });

  it("job under a live lease: untouched (ack dlq_job_active)", async () => {
    const j = await mkQJob(w);
    await db.prepare("UPDATE jobs SET status = 'running', lease_until = ?2, wake_at = ?2 WHERE job_id = ?1").bind(j.jobId, Number(w.clock.now()) + 30_000).run();
    const a = mkApp();
    expect(await handleSearchDeadLetter(message(j), delivery(), a.app)).toEqual({ kind: "ack", reason: "dlq_job_active" });
    expect((await jobOf(j.jobId))?.status).toBe("running");
  });

  it("job without a snapshot: failed, nothing held or released; unknown job: ack", async () => {
    const j = await mkQJob(w);
    const a = mkApp();
    expect(await handleSearchDeadLetter(message(j), delivery(), a.app)).toEqual({ kind: "ack", reason: "dlq_job_failed" });
    expect((await jobOf(j.jobId))?.status).toBe("failed");
    expect(await handleSearchDeadLetter(message({ ...j, jobId: "job_qZZZZZZZZZZZZZZZZZZZ" }), delivery(), a.app)).toEqual({ kind: "ack", reason: "dlq_job_not_found" });
  });

  it("through the shell on vs-search-dlq: exactly one ack", async () => {
    const j = await mkQJob(w);
    const a = mkApp();
    const m = fakeMessage(message(j), 1);
    await runQueueBatch(fakeBatch(QUEUE_NAMES.searchDlq, [m]), a.app);
    expect(m.acks).toBe(1);
    expect(settledOnce(m)).toBe(true);
  });
});

describe("nutrition DLQ", () => {
  it("in_progress lookups reset to retry_wait at +24 h, attempts unchanged (never failed/no_match); replay changes nothing", async () => {
    const p1 = await product();
    const p2 = await product();
    await claimNutritionLookups(db, w.clock, [p1, p2] as ProductId[], 300_000);
    const attemptsBefore = (await lookupRow(p1))?.attempts;
    const a = mkApp();
    const out = await handleNutritionDeadLetter(lookupMessage(null, [p1, p2]), delivery(), a.app);
    expect(out).toEqual({ kind: "ack", reason: "dlq_lookups_reset" });
    for (const p of [p1, p2]) {
      expect(await lookupRow(p)).toMatchObject({ status: "retry_wait", attempts: attemptsBefore, last_error_code: "dead_letter", lease_until: null, next_attempt_at: Number(w.clock.now()) + DLQ_NUTRITION_RETRY_BACKOFF_MS });
    }
    const before = await lookupRow(p1);
    w.clock.advance(1_000);
    expect(await handleNutritionDeadLetter(lookupMessage(null, [p1, p2]), delivery(2), mkApp().app)).toMatchObject({ kind: "ack" });
    expect(await lookupRow(p1)).toEqual(before);
    expect(Math.max(...statementsOf(a.c))).toBeLessThanOrEqual(45);
  });

  it("the message's own EXPIRED-lease lookup still gets the +24 h backoff (not released to due-now); replay no-op", async () => {
    const p = await product();
    await claimNutritionLookups(db, w.clock, [p] as ProductId[], 1_000);
    w.clock.advance(5_000);
    const a = mkApp();
    expect(await handleNutritionDeadLetter(lookupMessage(null, [p]), delivery(), a.app)).toEqual({ kind: "ack", reason: "dlq_lookups_reset" });
    const row = await lookupRow(p);
    expect(row).toMatchObject({ status: "retry_wait", attempts: 1, next_attempt_at: Number(w.clock.now()) + DLQ_NUTRITION_RETRY_BACKOFF_MS });
    w.clock.advance(1_000);
    await handleNutritionDeadLetter(lookupMessage(null, [p]), delivery(2), mkApp().app);
    expect(await lookupRow(p)).toEqual(row);
  });

  it("expired leases elsewhere are released to retry_wait", async () => {
    const other = await product();
    await claimNutritionLookups(db, w.clock, [other] as ProductId[], 1_000);
    w.clock.advance(5_000);
    await handleNutritionDeadLetter(lookupMessage(null, [await product()]), delivery(), mkApp().app);
    expect((await lookupRow(other))?.status).toBe("retry_wait");
  });

  it("poison: ack + alert, no writes", async () => {
    const a = mkApp();
    expect(await handleNutritionDeadLetter({ v: 2 }, delivery(), a.app)).toEqual({ kind: "ack", reason: "poison_message" });
    expect(a.c.alerts()).toEqual(["poison_message"]);
  });
});
