// queue() shell: routing by queue name, exactly one ack/retry per message, exceptions => bounded retry, unknown queue =>
// retry + alert, and the F1 hold path end to end through the shell with production-shaped env (no live transport).
import { createExecutionContext } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../../src/index";
import { buildAppDeps, type AppDeps } from "../../../src/app/compose";
import { runQueueBatch, QUEUE_NAMES } from "../../../src/app/queue";
import { PROVIDER_DISABLED_CODE } from "../../../src/app/types";
import { handleSearchAdvance } from "../../../src/queue";
import { readProviderConfig } from "../../../src/providers/config";
import { createDenyRecorder } from "../../../src/providers/net-guard";
import { cleanup, entry, restoreFlags } from "../db/ledger-helpers";
import { KEY, fakeBody } from "../stages/stage-fixtures";
import { bdScenario, consumerDeps, info, jobOf, message, mkQJob, resetQWorld, snapOf, sqlLog, type QWorld } from "../queue/queue-fixtures";
import { collect, fakeBatch, fakeMessage, prodEnv, SECRET_BD, SECRET_FDC, settledOnce } from "./app-fixtures";

const BD = "brightdata" as const;
const fetchGuard = vi.mocked(globalThis.fetch);
let w: QWorld;
beforeEach(async () => {
  w = await resetQWorld(BD);
  fetchGuard.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  expect(fetchGuard).not.toHaveBeenCalled();
});
afterAll(async () => {
  await cleanup(BD);
  await restoreFlags();
});

function app(over: Record<string, unknown> = {}): { app: AppDeps; c: ReturnType<typeof collect>; recorder: ReturnType<typeof createDenyRecorder> } {
  const c = collect();
  const recorder = createDenyRecorder();
  return { app: buildAppDeps(prodEnv(over), { clock: w.clock, sink: c.sink, recorder }), c, recorder };
}

describe("router", () => {
  const cases: [string, unknown][] = [
    [QUEUE_NAMES.search, undefined],
    [QUEUE_NAMES.nutrition, "nutrition"],
    [QUEUE_NAMES.searchDlq, "vs-search-dlq"],
    [QUEUE_NAMES.nutritionDlq, "vs-nutrition-dlq"],
  ];
  for (const [queue, tag] of cases) {
    it(`${queue}: a poison body is acked once by the right handler (alert tagged ${String(tag)})`, async () => {
      const a = app();
      const m = fakeMessage({ junk: true }, 2);
      await runQueueBatch(fakeBatch(queue, [m]), a.app);
      expect(m.acks).toBe(1);
      expect(settledOnce(m)).toBe(true);
      const poison = a.c.records.filter((r) => r.event === "poison_message");
      expect(poison).toHaveLength(1);
      expect(poison[0]?.fields["queue"]).toBe(tag);
    });
  }

  it("unknown queue: every message retried once with backoff, alert, never acked", async () => {
    const a = app();
    const ms = [fakeMessage({}, 1), fakeMessage({}, 3)];
    await runQueueBatch(fakeBatch("vs-mystery", ms), a.app);
    for (const m of ms) {
      expect(m.acks).toBe(0);
      expect(settledOnce(m)).toBe(true);
    }
    expect(ms[0]?.retries[0]).toEqual({ delaySeconds: 5 });
    expect(ms[1]?.retries[0]).toEqual({ delaySeconds: 20 });
    expect(a.c.alerts()).toContain("unknown_queue");
  });

  for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    it(`queue named ${name}: unknown_queue alert + retry (no inherited route)`, async () => {
      const a = app();
      const m = fakeMessage({}, 1);
      await runQueueBatch(fakeBatch(name, [m]), a.app);
      expect(m.acks).toBe(0);
      expect(m.retries).toEqual([{ delaySeconds: 5 }]);
      expect(a.c.alerts()).toContain("unknown_queue");
    });
  }

  it("an exception escaping a handler becomes one retry with bounded backoff", async () => {
    const a = app();
    const broken: AppDeps = { ...a.app, searchDeps: () => { throw new Error("boom"); } };
    const m1 = fakeMessage({ any: 1 }, 4);
    const m2 = fakeMessage({ any: 2 }, 50);
    await runQueueBatch(fakeBatch(QUEUE_NAMES.search, [m1, m2]), broken);
    expect(m1.retries).toEqual([{ delaySeconds: 40 }]);
    expect(m2.retries).toEqual([{ delaySeconds: 300 }]);
    expect(settledOnce(m1) && settledOnce(m2)).toBe(true);
    expect(a.c.alerts().filter((x) => x === "queue_handler_exception")).toHaveLength(2);
  });

  it("a throwing ack() never escapes queue() and is alerted", async () => {
    const a = app();
    const m = fakeMessage({ junk: 1 });
    m.ack = () => { throw new Error("runtime"); };
    await expect(runQueueBatch(fakeBatch(QUEUE_NAMES.search, [m]), a.app)).resolves.toBeUndefined();
    expect(a.c.alerts()).toContain("queue_settle_failed");
  });

  it("malformed key: deny, and poison/ack paths still work", async () => {
    const a = app({ BRIGHT_DATA_API_KEY: ` ${SECRET_BD}` });
    expect(a.app.config).toBeNull();
    const m = fakeMessage("not-json-object");
    await runQueueBatch(fakeBatch(QUEUE_NAMES.nutrition, [m]), a.app);
    expect(m.acks).toBe(1);
    expect(JSON.stringify(a.c.records)).not.toContain(SECRET_BD);
  });
});

describe("real worker.queue export routes the DLQ batches", () => {
  for (const queue of [QUEUE_NAMES.searchDlq, QUEUE_NAMES.nutritionDlq]) {
    it(`${queue}: poison body acked once by its DLQ handler`, async () => {
      const lines: string[] = [];
      const logSpy = vi.spyOn(console, "log").mockImplementation((s: unknown) => void lines.push(String(s)));
      const m = fakeMessage({ junk: true }, 1);
      try {
        await worker.queue(fakeBatch(queue, [m]) as never, prodEnv(), createExecutionContext());
      } finally {
        logSpy.mockRestore();
      }
      expect(m.acks).toBe(1);
      expect(settledOnce(m)).toBe(true);
      const recs = lines.map((l) => JSON.parse(l) as { event: string; fields: Record<string, unknown> });
      expect(recs.filter((r) => r.event === "poison_message").map((r) => r.fields["queue"])).toEqual([queue]);
    });
  }
});

// ---------------------------------------------------------------- F1 through the shell

const objs = (n: number) => Array.from({ length: n }, (_, i) => fakeBody(i + 1));

/** Open config over a scripted HttpClient (test-only) -> trigger -> ready; download answers 503. */
async function readyRun() {
  const sc = bdScenario(w, objs(5));
  sc.downloadStatus = 503;
  const open = readProviderConfig({ SCRAPING_ENABLED: "true" }, { liveTransportEnabled: true });
  const j = await mkQJob(w);
  const msg = message(j);
  expect(await handleSearchAdvance(msg, info(w), consumerDeps(w, sc.provider, open, sqlLog().db))).toMatchObject({ kind: "retry", reason: "triggered" });
  w.clock.advance(11_000);
  const p = await handleSearchAdvance(msg, info(w, 2), consumerDeps(w, sc.provider, open, sqlLog().db));
  expect(p).toMatchObject({ kind: "retry", reason: "ingest_continue" });
  const snapshotId = (await jobOf(j.jobId))?.snapshot_id as string;
  expect(await snapOf(snapshotId)).toMatchObject({ status: "ready" });
  w.clock.advance(Math.max(1, (p as { delaySeconds: number }).delaySeconds) * 1000 + 1_000);
  return { j, msg, snapshotId, sc };
}

describe("F1 hold path through the queue shell (production-shaped env, no live transport)", () => {
  it("runQueueBatch: zero transport attempts, entry held (never released), job failed, one ack", async () => {
    const { j, msg, snapshotId, sc } = await readyRun();
    const before = sc.requests.length;
    const a = app();
    expect(a.app.config?.scrapingEnabled).toBe(true);
    const m = fakeMessage(msg, 3);
    await runQueueBatch(fakeBatch(QUEUE_NAMES.search, [m]), a.app);
    expect(m.acks).toBe(1);
    expect(settledOnce(m)).toBe(true);
    expect(a.recorder.attempts).toEqual([]);
    expect(sc.requests.length).toBe(before);
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "uncertain_held", reason: PROVIDER_DISABLED_CODE, units_reserved: 0 });
    expect((await jobOf(j.jobId))?.status).toBe("failed");
    expect((await snapOf(snapshotId))?.provider_ref).toBe(`${sc.providerSnapshotId}~p1`);
    expect(a.c.alerts()).toContain("provider_disabled_hold");
    const text = JSON.stringify(a.c.records);
    expect(text).not.toContain(SECRET_BD);
    expect(text).not.toContain(SECRET_FDC);
  });

  it("the real worker.queue export (no injection at all): same hold, zero fetch, non-secret JSON lines", async () => {
    const { j, msg, snapshotId, sc } = await readyRun();
    const before = sc.requests.length;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Number(w.clock.now()));
    const lines: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((s: unknown) => void lines.push(String(s)));
    const m = fakeMessage(msg, 3);
    try {
      await worker.queue(fakeBatch(QUEUE_NAMES.search, [m]) as never, prodEnv(), createExecutionContext());
    } finally {
      logSpy.mockRestore();
      vi.useRealTimers();
    }
    expect(m.acks).toBe(1);
    expect(settledOnce(m)).toBe(true);
    expect(sc.requests.length).toBe(before);
    expect(await entry(BD, KEY, snapshotId)).toMatchObject({ state: "uncertain_held", reason: PROVIDER_DISABLED_CODE });
    expect((await jobOf(j.jobId))?.status).toBe("failed");
    expect(lines.some((l) => JSON.parse(l).event === "provider_disabled_hold")).toBe(true);
    expect(lines.join("\n")).not.toContain(SECRET_BD);
    expect(lines.join("\n")).not.toContain(SECRET_FDC);
  });
});
