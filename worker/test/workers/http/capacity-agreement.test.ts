// M6 closeout A: the POST create gate and the read-time capacity view agree for the same CapacityState (shared usageKnown).
import { beforeEach, describe, expect, it } from "vitest";
import type { EpochMs } from "@valuescope/contracts";
import { createReadRepo } from "../../../src/db/read";
import { DEFAULT_BUDGET_CONFIG, reservationUnits } from "../../../src/domain/budget";
import { computeCapacityOutcome } from "../../../src/http/capacity-view";
import type { CapacityState } from "../../../src/http/contracts";
import { harness, openPeriod, rawDb, resetDb, T0 } from "./http-fixtures";

type ErrBody = { error: { code: string; capacity?: { reason: string; resetsAt: string | null } } };

beforeEach(async () => {
  await resetDb();
  await openPeriod();
});

async function realState(): Promise<CapacityState> {
  const s = await createReadRepo(rawDb, "fake").readCapacityState(T0 as EpochMs);
  if (s === null) throw new Error("period not open");
  return s;
}

async function postWith(state: CapacityState): Promise<{ status: number; reason?: string | undefined; resetsAt?: string | null }> {
  const base = createReadRepo(rawDb, "fake");
  const h = harness({ readRepo: { ...base, readCapacityState: async () => state } });
  const r = await h.post({ query: "agreement probe" });
  if (r.status !== 429) return { status: r.status };
  const e = ((await r.json()) as ErrBody).error;
  return { status: r.status, reason: e.capacity?.reason, resetsAt: e.capacity?.resetsAt ?? null };
}

function viewOf(state: CapacityState): { reason: string | null; resetsAt: string | null } {
  const o = computeCapacityOutcome({
    freshness: "stale", capacity: state, configScrapingEnabled: true, now: T0 as EpochMs, curated: false, requestsSinceScrape: 1000,
    units: reservationUnits(1, DEFAULT_BUDGET_CONFIG.recordsPerPageEstimate), refreshInFlight: false, config: DEFAULT_BUDGET_CONFIG,
  });
  return { reason: o.view.reason, resetsAt: o.view.resetsAt };
}

describe("POST gate vs read view agreement (usageKnown)", () => {
  it.each([[-1], [Number.NaN], [1.5], [null], [Number.POSITIVE_INFINITY]] as const)("used=%s: POST refusal == view (period_boundary, resetsAt null)", async (used) => {
    const state = { ...(await realState()), used: used as number | null };
    const view = viewOf(state);
    expect(view).toEqual({ reason: "period_boundary", resetsAt: null });
    const post = await postWith(state);
    expect(post.status).toBe(429);
    expect({ reason: post.reason, resetsAt: post.resetsAt }).toEqual(view);
  });

  it("unknown usage with the runtime flag off: both report scraping_disabled (kill switch still wins on both paths)", async () => {
    const state = { ...(await realState()), used: Number.NaN, scrapingEnabled: false };
    const view = viewOf(state);
    expect(view.reason).toBe("scraping_disabled");
    const post = await postWith(state);
    expect({ reason: post.reason, resetsAt: post.resetsAt }).toEqual(view);
  });

  it("valid used at / over the ceiling: still allowance_exhausted with the derived reset on both paths", async () => {
    const s = await realState();
    for (const used of [s.ceiling, s.ceiling + 5]) {
      const state = { ...s, used };
      const view = viewOf(state);
      expect(view).toEqual({ reason: "allowance_exhausted", resetsAt: "2033-05-01T00:00:00.000Z" });
      const post = await postWith(state);
      expect({ reason: post.reason, resetsAt: post.resetsAt }).toEqual(view);
    }
  });

  it("valid known state with room: admitted exactly as before (202)", async () => {
    const post = await postWith({ ...(await realState()), used: 0 });
    expect(post.status).toBe(202);
  });
});
