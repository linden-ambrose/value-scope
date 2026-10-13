// M11 task Q: queue retry / dead-letter DRILL (local only).
//
// WHAT THIS IS: a deterministic REDELIVERY LOOP HARNESS. It emulates what the Cloudflare platform is configured to do with
// `max_retries` (wrangler.jsonc): it delivers the same message body again and again with message.attempts = 1..N through the
// REAL runQueueBatch (the real shell, consumers and local D1), and after the last allowed delivery it "moves" the body to the
// DLQ queue name and delivers it ONCE to the DLQ route, then once more (replay) to prove idempotency.
//
// WHAT THIS CANNOT PROVE: real platform semantics. That message.attempts is 1-based and counts deliveries (UNVERIFIED U9), that
// max_retries 80/20 yields exactly 81/21 deliveries, that retry({delaySeconds}) is honoured, that the DLQ receives the original
// body, DLQ retention, and consumer concurrency are all ASSUMED here, not observed. Only a staging drill can verify them.
// Providers are traps that throw when touched; the global fetch guard must stay uncalled.
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProductId } from "@valuescope/contracts";
import { buildAppDeps, NUTRITION_MAX_DELIVERIES, SEARCH_MAX_DELIVERIES, type AppDeps } from "../../../src/app/compose";
import { QUEUE_NAMES, runQueueBatch, shellBackoffSeconds } from "../../../src/app/queue";
import { claimNutritionLookups } from "../../../src/db/nutrition";
import { failJob, H6_SQL } from "../../../src/db/jobs";
import { readProviderConfig } from "../../../src/providers/config";
import { handleSearchAdvance } from "../../../src/queue";
import { cleanup, entry, restoreFlags } from "../db/ledger-helpers";
import { KEY, fakeBody } from "../stages/stage-fixtures";
import { bdScenario, consumerDeps, db, info, jobOf, message, mkQJob, resetQWorld, searchOf, snapOf, sqlLog, type QJob, type QWorld } from "../queue/queue-fixtures";
import { lookupMessage, lookupRow, product } from "../queue/nutrition-helpers";
import { collect, fakeBatch, fakeMessage, prodEnv, type FakeMessage } from "./app-fixtures";

const BD = "brightdata" as const;
const ADMIN_CANARY = "ADMIN-TOKEN-canary-7f3a91c2d4e85b60";
const SALT_CANARY = "salt-canary-0b9d4e17a3c8f625";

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

// ---------------------------------------------------------------- the drill app: real shell + consumers over local D1

interface Fault {
  /** the H6 claim statement rejects with an Error carrying `text` (D1 down for that statement only) */
  claim: boolean;
  /** searchDeps()/nutritionDeps() throw `text` (a handler exception escaping into the shell) */
  deps: boolean;
  text: string;
  /** runs right before the failJob UPDATE executes (a newer claim sneaking in between the DLQ read and the fenced write) */
  beforeFailJob: (() => Promise<void>) | null;
}
interface Drill {
  /** a FRESH AppDeps per access (the platform builds deps per invocation; per-invocation alert caps reset) */
  readonly app: AppDeps;
  readonly c: ReturnType<typeof collect>;
  readonly log: ReturnType<typeof sqlLog>;
  readonly fault: Fault;
  readonly providerCalls: string[];
}

/** Every function member throws (and is recorded); plain data members (`id`, `source`) pass through. */
function trap<T extends object>(p: T, calls: string[]): T {
  return new Proxy(p, {
    get(t, k) {
      const v = Reflect.get(t, k);
      if (typeof v !== "function") return v;
      return () => {
        calls.push(String(k));
        throw new Error(`provider method called: ${String(k)}`);
      };
    },
  });
}

function drill(envOver: Record<string, unknown> = {}): Drill {
  const c = collect();
  const log = sqlLog();
  const fault: Fault = { claim: false, deps: false, text: "injected failure", beforeFailJob: null };
  const providerCalls: string[] = [];
  const failing = (): never => { throw new Error(fault.text); };
  const rejecting = { all: failing, first: failing, run: failing, raw: failing };
  const dbw = {
    prepare: (sql: string) => (fault.claim && sql === H6_SQL
      ? { bind: () => ({ ...rejecting, all: () => Promise.reject(new Error(fault.text)) }) }
      : fault.beforeFailJob !== null && /^\s*UPDATE jobs SET status = 'failed'/i.test(sql)
        ? { bind: (...a: unknown[]) => ({ run: async () => { await fault.beforeFailJob?.(); return log.db.prepare(sql).bind(...a).run(); } }) }
        : log.db.prepare(sql)),
    batch: (s: D1PreparedStatement[]) => log.db.batch(s),
    exec: (q: string) => log.db.exec(q),
    dump: () => log.db.dump(),
  } as unknown as AppDeps["db"];
  const build = (): AppDeps => {
    const base = buildAppDeps(prodEnv(envOver), { clock: w.clock, sink: c.sink });
    const provider = trap(base.searchProvider, providerCalls);
    const ledgerCtx = { db: dbw, clock: w.clock };
    return {
      ...base, db: dbw, searchProvider: provider, ledgerCtx,
      nutritionProviders: base.nutritionProviders.map((p) => trap(p, providerCalls)),
      searchDeps: (signal) => {
        if (fault.deps) throw new Error(fault.text);
        return { ...base.searchDeps(signal), db: dbw, provider, ledgerCtx };
      },
      nutritionDeps: (signal) => {
        if (fault.deps) throw new Error(fault.text);
        return { ...base.nutritionDeps(signal), db: dbw, providers: base.nutritionProviders.map((p) => trap(p, providerCalls)) };
      },
    };
  };
  return { get app() { return build(); }, c, log, fault, providerCalls };
}

// ---------------------------------------------------------------- the redelivery loop harness

interface LoopResult {
  /** one entry per delivery, attempts 1..n */
  readonly deliveries: FakeMessage[];
  /** true when the body would be dead-lettered (every allowed delivery was retried) */
  readonly exhausted: boolean;
}

/** Delivers `body` with attempts 1..maxDeliveries until a delivery is acked. Hard-bounded: never more than maxDeliveries. */
async function redeliver(d: Drill, queue: string, body: unknown, maxDeliveries: number): Promise<LoopResult> {
  const deliveries: FakeMessage[] = [];
  for (let attempt = 1; attempt <= maxDeliveries; attempt++) {
    const m = fakeMessage(body, attempt);
    await runQueueBatch(fakeBatch(queue, [m]), d.app); // must never throw out of queue()
    deliveries.push(m);
    expect(m.acks + m.retries.length, `delivery ${attempt} settled exactly once`).toBe(1);
    if (m.acks === 1) return { deliveries, exhausted: false };
  }
  return { deliveries, exhausted: true };
}

const delays = (r: LoopResult): number[] => r.deliveries.map((m) => m.retries[0]?.delaySeconds ?? -1);
const failedJobWrites = (sql: string[]): string[] => sql.filter((s) => /^\s*UPDATE jobs SET status = 'failed'/i.test(s));

const BACKOFF_1_12 = [5, 10, 20, 40, 80, 160, 300, 300, 300, 300, 300, 300];

/** A queued search job + a drill app whose claim statement always fails (the persistent-failure fixture). */
async function persistentClaimFailure(): Promise<{ j: QJob; d: Drill; body: Record<string, unknown> }> {
  const j = await mkQJob(w);
  const d = drill();
  d.fault.claim = true;
  return { j, d, body: message(j) };
}

// ---------------------------------------------------------------- scenario 1

describe("1 persistent failure: retry to the DLQ boundary, then fenced failJob once", () => {
  it("D1 claim failure: 81 retries (never ack/throw), capped backoff series, then DLQ fails the job once; replay is a no-op. Does NOT prove platform delivery semantics", async () => {
    const { j, d, body } = await persistentClaimFailure();
    const r = await redeliver(d, QUEUE_NAMES.search, body, SEARCH_MAX_DELIVERIES);
    expect(r.exhausted).toBe(true);
    expect(r.deliveries).toHaveLength(SEARCH_MAX_DELIVERIES);
    expect(r.deliveries.every((m) => m.acks === 0 && m.retries.length === 1)).toBe(true);
    const series = delays(r);
    expect(series.slice(0, 12)).toEqual(BACKOFF_1_12);
    expect(series[80]).toBe(300);
    expect(series).toEqual(r.deliveries.map((_, i) => shellBackoffSeconds(i + 1)));
    // the job was never claimed: still queued, no attempt consumed, no provider call, no failure alert yet
    expect(await jobOf(j.jobId)).toMatchObject({ status: "queued", attempts: 0, last_error_code: null });
    expect(d.providerCalls).toEqual([]);
    expect(d.log.writes()).toEqual([]);

    // harness DLQ hand-off: the same body, once, on the DLQ queue name
    d.fault.claim = false;
    d.log.reset();
    const dlq = fakeMessage(body, 1);
    await runQueueBatch(fakeBatch(QUEUE_NAMES.searchDlq, [dlq]), d.app);
    expect(dlq.acks).toBe(1);
    expect(dlq.retries).toEqual([]);
    expect(await jobOf(j.jobId)).toMatchObject({ status: "failed", last_error_code: "internal_error" });
    expect(await searchOf(j.searchId)).toMatchObject({ status: "failed", failure_code: "internal_error" });
    expect(failedJobWrites(d.log.sql)).toHaveLength(1);
    expect(d.log.sql.length).toBeLessThanOrEqual(45);
    expect(d.c.alerts()).toEqual(expect.arrayContaining(["dead_letter", "dead_letter_handled"]));
    expect(d.providerCalls).toEqual([]);

    // replay of the DLQ message: ack, zero writes, bounded statements, state unchanged
    const before = { job: await jobOf(j.jobId), search: await searchOf(j.searchId) };
    d.log.reset();
    const again = fakeMessage(body, 2);
    await runQueueBatch(fakeBatch(QUEUE_NAMES.searchDlq, [again]), d.app);
    expect(again.acks).toBe(1);
    expect(again.retries).toEqual([]);
    expect(d.log.writes()).toEqual([]);
    expect(d.log.sql.length).toBeLessThanOrEqual(45);
    expect({ job: await jobOf(j.jobId), search: await searchOf(j.searchId) }).toEqual(before);
  });

  it("handler exception escaping into the shell: same loop, shell backoff, still no ack and no throw out of queue()", async () => {
    const j = await mkQJob(w);
    const d = drill();
    d.fault.deps = true;
    const r = await redeliver(d, QUEUE_NAMES.search, message(j), SEARCH_MAX_DELIVERIES);
    expect(r.exhausted).toBe(true);
    expect(r.deliveries.every((m) => m.acks === 0 && m.retries.length === 1)).toBe(true);
    expect(delays(r).slice(0, 12)).toEqual(BACKOFF_1_12);
    expect(delays(r)[80]).toBe(300);
    expect(d.c.alerts().filter((a) => a === "queue_handler_exception")).toHaveLength(SEARCH_MAX_DELIVERIES);
    expect((await jobOf(j.jobId))?.status).toBe("queued");
  });

  it("DLQ holds (never releases) a reserved entry and fails the job through the fenced failJob once; replay is a no-op", async () => {
    // a run with a persisted provider_ref and a reserved ledger entry (scripted client, setup only)
    const sc = bdScenario(w, [fakeBody(1), fakeBody(2)]);
    sc.downloadStatus = 503;
    const open = readProviderConfig({ SCRAPING_ENABLED: "true" }, { liveTransportEnabled: true });
    const j = await mkQJob(w);
    const body = message(j);
    await handleSearchAdvance(body, info(w), consumerDeps(w, sc.provider, open, sqlLog().db));
    w.clock.advance(11_000);
    const p = await handleSearchAdvance(body, info(w, 2), consumerDeps(w, sc.provider, open, sqlLog().db));
    w.clock.advance(Math.max(1, (p as { delaySeconds: number }).delaySeconds) * 1000 + 61_000);
    const snapshotId = (await jobOf(j.jobId))?.snapshot_id as string;
    expect((await snapOf(snapshotId))?.provider_ref).not.toBeNull();
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "reserved" });
    const requestsBefore = sc.requests.length;

    const d = drill();
    d.fault.claim = true;
    const r = await redeliver(d, QUEUE_NAMES.search, body, SEARCH_MAX_DELIVERIES);
    expect(r.exhausted).toBe(true);
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "reserved" }); // retries alone never touch the ledger
    d.fault.claim = false;
    d.log.reset();
    const dlq = fakeMessage(body, 1);
    await runQueueBatch(fakeBatch(QUEUE_NAMES.searchDlq, [dlq]), d.app);
    expect(dlq.acks).toBe(1);
    expect(failedJobWrites(d.log.sql)).toHaveLength(1);
    const held = await entry(BD, KEY, snapshotId);
    expect(held).toMatchObject({ state: "uncertain_held", reason: "dead_letter" });
    expect(held?.state).not.toBe("released");
    expect(await jobOf(j.jobId)).toMatchObject({ status: "failed", last_error_code: "internal_error" });
    expect(d.log.sql.length).toBeLessThanOrEqual(45);

    d.log.reset();
    const again = fakeMessage(body, 2);
    await runQueueBatch(fakeBatch(QUEUE_NAMES.searchDlq, [again]), d.app);
    expect(again.acks).toBe(1);
    expect(d.log.writes()).toEqual([]);
    expect(await entry(BD, KEY, snapshotId)).toEqual(held);
    expect(d.providerCalls).toEqual([]);
    expect(sc.requests.length).toBe(requestsBefore); // the drill itself made no provider request
  });

  it("DLQ fence: a newer claim appearing between the DLQ read and the failJob write is NOT failed (stale_claim, acked, job still running)", async () => {
    const j = await mkQJob(w);
    const now = Number(w.clock.now());
    await db.prepare("UPDATE jobs SET status = 'running', attempts = 1, lease_until = ?2, wake_at = ?2 WHERE job_id = ?1").bind(j.jobId, now - 1_000).run();
    const d = drill();
    d.fault.beforeFailJob = async () => {
      await db.prepare("UPDATE jobs SET attempts = 2, lease_until = ?2, wake_at = ?2 WHERE job_id = ?1").bind(j.jobId, now + 30_000).run();
    };
    const dlq = fakeMessage(message(j), 1);
    await runQueueBatch(fakeBatch(QUEUE_NAMES.searchDlq, [dlq]), d.app);
    expect(dlq).toMatchObject({ acks: 1, retries: [] });
    expect(await jobOf(j.jobId)).toMatchObject({ status: "running", attempts: 2, last_error_code: null });
    expect(d.c.alerts()).toContain("dlq_job_stale");
    expect(await searchOf(j.searchId)).toMatchObject({ status: "queued" });
  });

  it("a job already settled by capacity: the loop acks it (job_terminal) and a forced DLQ delivery leaves job and search untouched", async () => {
    const j = await mkQJob(w);
    await failJob(db, w.clock, j.jobId, "search_capacity_reached", "refused:allowance_exhausted", null);
    const before = { job: await jobOf(j.jobId), search: await searchOf(j.searchId) };
    const d = drill();
    d.fault.claim = true;
    const r = await redeliver(d, QUEUE_NAMES.search, message(j), SEARCH_MAX_DELIVERIES);
    expect(r.deliveries).toHaveLength(1);
    expect(r.deliveries[0]?.acks).toBe(1);
    d.log.reset();
    const dlq = fakeMessage(message(j), 1);
    await runQueueBatch(fakeBatch(QUEUE_NAMES.searchDlq, [dlq]), d.app);
    expect(dlq.acks).toBe(1);
    expect(d.log.writes()).toEqual([]);
    expect({ job: await jobOf(j.jobId), search: await searchOf(j.searchId) }).toEqual(before);
    expect(before.job).toMatchObject({ last_error_code: "search_capacity_reached" });
  });
});

// ---------------------------------------------------------------- scenario 2

describe("2 attempts handling (U9: message.attempts is an UNVERIFIED contract; this proves the defensive read, not the platform)", () => {
  const reads1: [string, (m: FakeMessage) => void][] = [
    ["missing", (m) => void delete (m as { attempts?: unknown }).attempts],
    ["0", (m) => void ((m as { attempts: unknown }).attempts = 0)],
    ["negative", (m) => void ((m as { attempts: unknown }).attempts = -4)],
    ["NaN", (m) => void ((m as { attempts: unknown }).attempts = Number.NaN)],
    ["float", (m) => void ((m as { attempts: unknown }).attempts = 2.5)],
    ["string '3'", (m) => void ((m as { attempts: unknown }).attempts = "3")],
    ["Infinity", (m) => void ((m as { attempts: unknown }).attempts = Number.POSITIVE_INFINITY)],
    ["unsafe 1e300", (m) => void ((m as { attempts: unknown }).attempts = 1e300)],
    ["null", (m) => void ((m as { attempts: unknown }).attempts = null)],
  ];
  for (const [name, mutate] of reads1) {
    it(`attempts ${name} reads as 1: deliveryAttempt 1, delay 5`, async () => {
      const d = drill();
      d.fault.deps = true;
      const m = fakeMessage({ any: "body-not-validated-because-deps-throw" }, 1);
      mutate(m);
      await runQueueBatch(fakeBatch(QUEUE_NAMES.search, [m]), d.app);
      expect(m.acks).toBe(0);
      expect(m.retries).toEqual([{ delaySeconds: 5 }]);
      const rec = d.c.records.find((r) => r.event === "queue_handler_exception");
      expect(rec?.fields["deliveryAttempt"]).toBe(1);
    });
  }

  it("a valid attempts value is passed through; a huge safe integer is capped at 300 s (no overflow, no NaN)", async () => {
    for (const [attempts, delay] of [[3, 20], [10, 300], [81, 300], [Number.MAX_SAFE_INTEGER, 300]] as const) {
      const d = drill();
      d.fault.deps = true;
      const m = fakeMessage({ any: 1 }, attempts);
      await runQueueBatch(fakeBatch(QUEUE_NAMES.search, [m]), d.app);
      expect(m.retries).toEqual([{ delaySeconds: delay }]);
      expect(d.c.records.find((r) => r.event === "queue_handler_exception")?.fields["deliveryAttempt"]).toBe(attempts);
    }
  });

  it("the consumer-level backoff agrees with the shell series (job path, D1 failure)", async () => {
    const { d, body } = await persistentClaimFailure();
    for (const attempts of [1, 2, 7, 12, 81, Number.MAX_SAFE_INTEGER]) {
      const m = fakeMessage(body, attempts);
      await runQueueBatch(fakeBatch(QUEUE_NAMES.search, [m]), d.app);
      expect(m.retries).toEqual([{ delaySeconds: shellBackoffSeconds(attempts) }]);
    }
  });
});

// ---------------------------------------------------------------- scenario 3

describe("3 disabled scraping: the redelivery loop never reaches a provider or the network", () => {
  it("SCRAPING_ENABLED false: zero provider calls, zero fetches, only claim/lease/failJob/search-repair writes, no ledger or snapshot rows", async () => {
    const j = await mkQJob(w);
    const d = drill({ SCRAPING_ENABLED: "false" });
    const body = message(j);
    const r = await redeliver(d, QUEUE_NAMES.search, body, SEARCH_MAX_DELIVERIES);
    // the closed gate is a SETTLED outcome (job failed search_capacity_reached via the closed gate), not a retry loop
    expect(r.deliveries.length).toBeLessThanOrEqual(3);
    expect(r.exhausted).toBe(false);
    expect(d.providerCalls).toEqual([]);
    expect(fetchGuard).not.toHaveBeenCalled();
    expect(await jobOf(j.jobId)).toMatchObject({ status: "failed", last_error_code: "search_capacity_reached" });
    const writes = d.log.writes();
    const allowed = [
      /^\s*UPDATE jobs\b/i, // H6 claim / fenced failJob
      /^\s*UPDATE searches\b/i, // failSearchForTerminalJob (guarded by the failed job), not a listing rewrite
    ];
    for (const s of writes) expect(allowed.some((re) => re.test(s)), `unexpected write: ${s.slice(0, 80)}`).toBe(true);
    expect(writes.filter((s) => /fetch_snapshots/i.test(s))).toEqual([]);
    expect(writes.filter((s) => /budget_ledger/i.test(s))).toEqual([]);
    expect(writes.filter((s) => /INSERT/i.test(s))).toEqual([]);
    expect(writes.filter((s) => /^\s*UPDATE jobs\b/i.test(s) && !/status = 'running'|status = 'failed'/i.test(s))).toEqual([]);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM fetch_snapshots WHERE search_id = ?1").bind(j.searchId).first<{ n: number }>()).toEqual({ n: 0 });
    // an extra redelivery after the settlement (lost ack) is a no-write ack
    d.log.reset();
    const late = fakeMessage(body, 4);
    await runQueueBatch(fakeBatch(QUEUE_NAMES.search, [late]), d.app);
    expect(late.acks).toBe(1);
    expect(d.log.writes()).toEqual([]);
    expect(d.providerCalls).toEqual([]);
  });

  it("SCRAPING_ENABLED false and D1 claim down: still only retries, still zero provider calls and zero writes", async () => {
    const { d, body } = await persistentClaimFailure();
    const d2 = drill({ SCRAPING_ENABLED: "false" });
    d2.fault.claim = true;
    const r = await redeliver(d2, QUEUE_NAMES.search, body, SEARCH_MAX_DELIVERIES);
    expect(r.exhausted).toBe(true);
    expect(d2.providerCalls).toEqual([]);
    expect(d2.log.writes()).toEqual([]);
    expect(d.providerCalls).toEqual([]);
  });
});

// ---------------------------------------------------------------- scenario 4

describe("4 poison and unknown bodies are acked once, never looped", () => {
  it("malformed body: one delivery, one ack, one poison_message alert, no D1 access", async () => {
    const d = drill();
    for (const q of [QUEUE_NAMES.search, QUEUE_NAMES.nutrition]) {
      const r = await redeliver(d, q, { junk: true, v: 1 }, SEARCH_MAX_DELIVERIES);
      expect(r.deliveries).toHaveLength(1);
      expect(r.deliveries[0]).toMatchObject({ acks: 1, retries: [] });
    }
    expect(d.c.alerts().filter((a) => a === "poison_message")).toHaveLength(2);
    expect(d.log.sql).toEqual([]);
  });

  it("unknown job: one delivery, one ack, job_not_found alert, zero writes; a DLQ copy is also a single ack", async () => {
    const j = await mkQJob(w);
    const body = message({ ...j, jobId: "job_qNOSUCHJOBNOSUCHJOB1" });
    const d = drill();
    const r = await redeliver(d, QUEUE_NAMES.search, body, SEARCH_MAX_DELIVERIES);
    expect(r.deliveries).toHaveLength(1);
    expect(r.deliveries[0]).toMatchObject({ acks: 1, retries: [] });
    expect(d.c.alerts()).toContain("job_not_found");
    const dlq = fakeMessage(body, 1);
    await runQueueBatch(fakeBatch(QUEUE_NAMES.searchDlq, [dlq]), d.app);
    expect(dlq).toMatchObject({ acks: 1, retries: [] });
    expect(d.log.writes()).toEqual([]);
  });
});

// ---------------------------------------------------------------- scenario 5

describe("5 no infinite loop", () => {
  it("total deliveries <= SEARCH_MAX_DELIVERIES + 2 DLQ deliveries and the harness gets no retry after the DLQ hand-off", async () => {
    const { j, d, body } = await persistentClaimFailure();
    const all: FakeMessage[] = [];
    const r = await redeliver(d, QUEUE_NAMES.search, body, SEARCH_MAX_DELIVERIES);
    all.push(...r.deliveries);
    d.fault.claim = false;
    const dlq: FakeMessage[] = [];
    for (const attempt of [1, 2]) {
      const m = fakeMessage(body, attempt);
      await runQueueBatch(fakeBatch(QUEUE_NAMES.searchDlq, [m]), d.app);
      dlq.push(m);
    }
    all.push(...dlq);
    expect(all.length).toBeLessThanOrEqual(SEARCH_MAX_DELIVERIES + 2);
    expect(dlq.every((m) => m.retries.length === 0 && m.acks === 1)).toBe(true);
    expect(r.deliveries.filter((m) => m.acks > 0)).toEqual([]);
    expect((await jobOf(j.jobId))?.status).toBe("failed");
  });
});

// ---------------------------------------------------------------- scenario 6

describe("6 redaction: canaries from env and from exception text never reach logs, alerts or retries", () => {
  it("D1 claim error text, handler exception text and DLQ run leak nothing", async () => {
    const env = { ADMIN_TOKEN: ADMIN_CANARY, IP_HASH_SALT: SALT_CANARY };
    const text = `D1_ERROR ${ADMIN_CANARY} near ${SALT_CANARY}`;
    const j = await mkQJob(w);
    const body = message(j);
    const d = drill(env);
    d.fault.text = text;
    d.fault.claim = true;
    const r1 = await redeliver(d, QUEUE_NAMES.search, body, 12);
    d.fault.claim = false;
    d.fault.deps = true;
    const r2 = await redeliver(d, QUEUE_NAMES.search, body, 12);
    d.fault.deps = false;
    const dlq = fakeMessage(body, 1);
    await runQueueBatch(fakeBatch(QUEUE_NAMES.searchDlq, [dlq]), d.app);
    // nutrition path too
    d.fault.deps = true;
    const nm = fakeMessage(lookupMessage(null, [await product()]), 1);
    await runQueueBatch(fakeBatch(QUEUE_NAMES.nutrition, [nm]), d.app);

    const seen = JSON.stringify({ records: d.c.records, retries: [...r1.deliveries, ...r2.deliveries, dlq, nm].map((m) => [m.retries, m.acks]) });
    expect(d.c.records.length).toBeGreaterThan(20); // the sink really observed the runs
    expect(seen).not.toContain(ADMIN_CANARY);
    expect(seen).not.toContain(SALT_CANARY);
    expect(seen).not.toMatch(/ADMIN-TOKEN|salt-canary|D1_ERROR/);
  });
});

// ---------------------------------------------------------------- scenario 7

describe("7 nutrition path", () => {
  it("throwing handler: 21 retries, DLQ resets the in_progress lookup to retry_wait (+24 h), never failed/no_match; replay no-op", async () => {
    const p = await product();
    await claimNutritionLookups(db, w.clock, [p] as ProductId[], 300_000);
    const claimed = await lookupRow(p);
    expect(claimed).toMatchObject({ status: "in_progress" });
    const d = drill();
    d.fault.deps = true;
    const body = lookupMessage(null, [p]);
    const r = await redeliver(d, QUEUE_NAMES.nutrition, body, NUTRITION_MAX_DELIVERIES);
    expect(r.exhausted).toBe(true);
    expect(r.deliveries).toHaveLength(NUTRITION_MAX_DELIVERIES);
    expect(r.deliveries.every((m) => m.acks === 0 && m.retries.length === 1)).toBe(true);
    expect(delays(r).slice(0, 12)).toEqual(BACKOFF_1_12);
    expect(delays(r)[20]).toBe(300);
    expect(await lookupRow(p)).toEqual(claimed); // retries alone change nothing
    expect(d.providerCalls).toEqual([]);

    d.fault.deps = false;
    d.log.reset();
    const dlq = fakeMessage(body, 1);
    await runQueueBatch(fakeBatch(QUEUE_NAMES.nutritionDlq, [dlq]), d.app);
    expect(dlq).toMatchObject({ acks: 1, retries: [] });
    const row = await lookupRow(p);
    expect(row).toMatchObject({
      status: "retry_wait", attempts: claimed?.attempts, last_error_code: "dead_letter", lease_until: null,
      next_attempt_at: Number(w.clock.now()) + 24 * 3_600_000,
    });
    expect(row?.status).not.toBe("failed");
    expect(row?.status).not.toBe("no_match");
    expect(d.log.sql.length).toBeLessThanOrEqual(45);

    d.log.reset();
    const again = fakeMessage(body, 2);
    await runQueueBatch(fakeBatch(QUEUE_NAMES.nutritionDlq, [again]), d.app);
    expect(again).toMatchObject({ acks: 1, retries: [] });
    expect(await lookupRow(p)).toEqual(row);
    expect(d.providerCalls).toEqual([]);
  });
});
