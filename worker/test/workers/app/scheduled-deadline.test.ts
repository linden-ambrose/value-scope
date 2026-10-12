// The real scheduled() export wires the MaterialiseContext into the sweeper: an enriching search past its nutrition
// deadline is materialised and becomes partial exactly once.
import { createExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../../../src/index";
import { buildAppDeps } from "../../../src/app/compose";
import { CRONS } from "../../../src/app/scheduled";
import { db, NOW, product, search, searchRow } from "../queue/nutrition-helpers";
import { prodEnv } from "./app-fixtures";

const fetchGuard = vi.mocked(globalThis.fetch);
beforeEach(() => {
  fetchGuard.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  expect(fetchGuard).not.toHaveBeenCalled();
});

const results = async (sid: string): Promise<number> =>
  (await db.prepare("SELECT COUNT(*) AS c FROM search_results WHERE search_id = ?1").bind(sid).first<{ c: number }>())?.c ?? -1;

async function tick(): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
  try {
    await worker.scheduled({ cron: CRONS.fiveMinute, scheduledTime: NOW, noRetry() {} } as ScheduledController, prodEnv(), createExecutionContext());
  } finally {
    spy.mockRestore();
    vi.useRealTimers();
  }
}

describe("handleScheduled nutrition deadline", () => {
  it("compose builds one MaterialiseContext shared by the consumer and the sweeper", () => {
    const app = buildAppDeps(prodEnv());
    expect(app.sweepDeps().materialise).toBe(app.materialise);
    expect(app.nutritionDeps(new AbortController().signal).materialise).toBe(app.materialise);
    expect(app.materialise).toMatchObject({ expectedCurrency: "USD", rankingVersion: "ranking-v1" });
  });

  it("enriching past nutrition_deadline_at => materialised, partial, exactly once", async () => {
    const sid = await search([await product()], { nutrition_deadline_at: NOW - 60_000, listing_done_at: NOW - 600_000 });
    await tick();
    const first = await searchRow(sid);
    expect(first).toMatchObject({ status: "partial" });
    expect(await results(sid)).toBe(1);
    await tick();
    expect(await searchRow(sid)).toEqual(first);
    expect(await results(sid)).toBe(1);
  });
});
