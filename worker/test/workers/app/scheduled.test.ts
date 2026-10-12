// scheduled() shell: cron dispatch, unknown cron alert, caught errors.
import { createExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../../src/index";
import { buildAppDeps, type AppDeps } from "../../../src/app/compose";
import { CRONS, runScheduled } from "../../../src/app/scheduled";
import { SimClock, at } from "../db/ledger-helpers";
import { collect, prodEnv } from "./app-fixtures";

const fetchGuard = vi.mocked(globalThis.fetch);
beforeEach(() => {
  fetchGuard.mockClear();
});
afterEach(() => {
  expect(fetchGuard).not.toHaveBeenCalled();
});

function mk(): { app: AppDeps; c: ReturnType<typeof collect>; sent: unknown[] } {
  const c = collect();
  const sent: unknown[] = [];
  const base = buildAppDeps(prodEnv(), { clock: new SimClock(at("2032-07-01T00:30:00Z")), sink: c.sink });
  const producer = { send: async (b: unknown) => void sent.push(b) };
  const app: AppDeps = { ...base, sweepDeps: () => ({ ...base.sweepDeps(), searchProducer: producer, nutritionProducer: producer }) };
  return { app, c, sent };
}

describe("runScheduled", () => {
  it("dispatches the three crons", async () => {
    const a = mk();
    expect(await runScheduled(CRONS.fiveMinute, a.app)).toBe("five_minute");
    expect(await runScheduled(CRONS.hourly, a.app)).toBe("hourly");
    expect(await runScheduled(CRONS.daily, a.app)).toBe("daily");
    expect(a.c.records.map((r) => r.event)).toEqual(expect.arrayContaining(["sweep_five_minute", "sweep_hourly"]));
  });

  it("unknown cron: alert, no work", async () => {
    const a = mk();
    let called = 0;
    const app: AppDeps = { ...a.app, sweepDeps: () => { called++; return a.app.sweepDeps(); } };
    expect(await runScheduled("*/7 * * * *", app)).toBe("unknown_cron");
    expect(called).toBe(0);
    expect(a.c.alerts()).toEqual(["unknown_cron"]);
  });

  it("errors are caught and alerted", async () => {
    const a = mk();
    const app: AppDeps = { ...a.app, sweepDeps: () => { throw new Error("boom"); } };
    expect(await runScheduled(CRONS.hourly, app)).toBe("error");
    expect(a.c.alerts()).toContain("scheduled_error");
  });

  it("the real worker.scheduled export never throws on an unknown cron and logs one JSON alert", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((s: unknown) => void lines.push(String(s)));
    try {
      await worker.scheduled({ cron: "bogus", scheduledTime: 0, noRetry() {} } as ScheduledController, prodEnv(), createExecutionContext());
    } finally {
      spy.mockRestore();
    }
    expect(lines.map((l) => JSON.parse(l).event)).toEqual(["unknown_cron"]);
  });
});
