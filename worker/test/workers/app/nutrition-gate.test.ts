// The nutrition consumer under the production composition root: the live gate is closed (no live transport wired), so an
// unresolved product needing USDA/OFF is NOT claimed: no attempts bump, no rate counter write, no provider/fetch call.
import { createExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProductId } from "@valuescope/contracts";
import worker from "../../../src/index";
import { buildAppDeps } from "../../../src/app/compose";
import { QUEUE_NAMES } from "../../../src/app/queue";
import { claimNutritionLookups } from "../../../src/db/nutrition";
import { db, lookupMessage, lookupRow, makeClock, NOW, product } from "../queue/nutrition-helpers";
import { fakeBatch, fakeMessage, prodEnv, settledOnce } from "./app-fixtures";

const fetchGuard = vi.mocked(globalThis.fetch);
beforeEach(() => {
  fetchGuard.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  expect(fetchGuard).not.toHaveBeenCalled();
});

const counters = async (): Promise<number> =>
  (await db.prepare("SELECT COUNT(*) AS n FROM rate_limit_counters").first<{ n: number }>())?.n ?? -1;

describe("nutrition live gate through handleQueueBatch (production-shaped env)", () => {
  it("composition passes the validated config to the nutrition consumer", () => {
    const app = buildAppDeps(prodEnv());
    expect(app.nutritionDeps(new AbortController().signal).config).toBe(app.config);
  });

  it("SCRAPING_ENABLED 'true' + keys, no live transport: no claim, no counter, no call, retry 600 s, attempts untouched", async () => {
    const fresh = await product();
    const due = await product();
    // a due lookup (expired lease) with attempts 1
    await claimNutritionLookups(db, makeClock(NOW - 600_000), [due] as ProductId[], 1_000);
    const dueBefore = await lookupRow(due);
    const countersBefore = await counters();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    const lines: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((s: unknown) => void lines.push(String(s)));
    const m = fakeMessage(lookupMessage(null, [fresh, due]), 1);
    try {
      await worker.queue(fakeBatch(QUEUE_NAMES.nutrition, [m]) as never, prodEnv(), createExecutionContext());
    } finally {
      logSpy.mockRestore();
      vi.useRealTimers();
    }
    expect(settledOnce(m)).toBe(true);
    expect(m.retries).toEqual([{ delaySeconds: 600 }]);
    expect(await lookupRow(fresh)).toBeNull();
    expect(await lookupRow(due)).toEqual(dueBefore);
    expect(await counters()).toBe(countersBefore);
    expect(lines.join("\n")).not.toMatch(/SECRET/);
  });
});
