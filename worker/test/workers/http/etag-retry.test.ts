// M6 closeout C: a 304 never hides failure.retryAfter (failed) or retry metadata (non-terminal) that changed without a version bump.
import { beforeEach, describe, expect, it } from "vitest";
import type { GetSearchResponse } from "@valuescope/contracts";
import { buildEtag, failedEtagToken, labelGateEtagToken, retryEtagToken } from "../../../src/http/etag";
import { harness, openPeriod, resetDb, rows, seedJob, seedSearch, T0 } from "./http-fixtures";

beforeEach(async () => {
  await resetDb();
  await openPeriod();
});

const get = async (h: ReturnType<typeof harness>, id: string, inm?: string) =>
  h.call(`/api/searches/${id}`, inm === undefined ? {} : { headers: { "If-None-Match": inm } });

describe("ETag R token", () => {
  it("pure: R segment appended only when given; failed token encodes the reset or 0; retry digest is 8 hex", () => {
    const base = { searchId: "srch_x", version: 4, limit: 25, section: undefined, f: "none", c: "0" } as const;
    expect(buildEtag(base)).toBe('"srch_x-v4-25-all-none-0"');
    expect(buildEtag({ ...base, r: "rf0" })).toBe('"srch_x-v4-25-all-none-0-rf0"');
    expect(failedEtagToken("2033-05-01T00:00:00.000Z")).toBe(`rf${Date.parse("2033-05-01T00:00:00.000Z") / 1000}`);
    expect(failedEtagToken(null)).toBe("rf0");
    expect(retryEtagToken(null)).toBeUndefined();
    const a = retryEtagToken({ attempt: 1, maxAttempts: 60, nextRetryAt: "2033-04-10T12:31:00.000Z", lastError: null });
    const b = retryEtagToken({ attempt: 1, maxAttempts: 60, nextRetryAt: "2033-04-10T12:32:00.000Z", lastError: null });
    expect(a).toMatch(/^r[0-9a-f]{8}$/);
    expect(a).not.toBe(b);
  });

  it("failed search: retryAfter in the future, then past => different ETag and 200 (not 304) with the same version", async () => {
    const h = harness();
    const id = await seedSearch({ status: "failed", asOf: null, failureCode: "search_capacity_reached", capacityReason: "allowance_exhausted" });
    await seedJob(id, { status: "failed", last_error_code: "search_capacity_reached", last_error_at: T0 - 1000 });
    const r1 = await get(h, id);
    expect(((await r1.json()) as GetSearchResponse).search.failure?.retryAfter).toBe("2033-05-01T00:00:00.000Z");
    const e1 = r1.headers.get("ETag")!;
    expect(e1).toBe(`"${id}-v3-25-all-none-0-rf${Date.parse("2033-05-01T00:00:00.000Z") / 1000}"`);
    expect((await get(h, id, e1)).status).toBe(304);
    expect(h.lastCount).toBe(2); // search row + jobs PK read
    h.clock.t = Date.parse("2033-05-02T00:00:00.000Z");
    const r2 = await get(h, id, e1);
    expect(r2.status).toBe(200);
    expect(((await r2.json()) as GetSearchResponse).search.failure?.retryAfter).toBeNull();
    expect(r2.headers.get("ETag")).toBe(`"${id}-v3-25-all-none-0-rf0"`);
  });

  it("non-terminal: retry metadata changes with the same version => new ETag and 200; unchanged => 304", async () => {
    const h = harness();
    const id = await seedSearch({ status: "fetching", asOf: null });
    const jobId = await seedJob(id, { status: "waiting", attempts: 2, next_attempt_at: T0 + 5000, last_error_code: "download_failed", last_error_at: T0 - 1000 });
    const r1 = await get(h, id);
    const b1 = (await r1.json()) as GetSearchResponse;
    expect(b1.search.retry).not.toBeNull();
    const e1 = r1.headers.get("ETag")!;
    expect(e1).toMatch(new RegExp(`^"${id}-v3-25-all-none-0-r[0-9a-f]{8}"$`));
    expect((await get(h, id, e1)).status).toBe(304);
    await rows("UPDATE jobs SET attempts = 3, next_attempt_at = ?1 WHERE job_id = ?2", T0 + 60_000, jobId);
    const r2 = await get(h, id, e1);
    expect(r2.status).toBe(200);
    expect(r2.headers.get("ETag")).not.toBe(e1);
    expect(((await r2.json()) as GetSearchResponse).search.retry?.nextRetryAt).toBe(new Date(T0 + 60_000).toISOString());
  });

  it("terminal fresh result keeps the cheap 304 path and its ETag has no R segment (M29: + the G token and its one read)", async () => {
    const h = harness();
    const id = await seedSearch();
    const e = (await get(h, id)).headers.get("ETag")!;
    expect(e).toBe(`"${id}-v3-25-all-fresh-0-${labelGateEtagToken([])}"`);
    expect((await get(h, id, e)).status).toBe(304);
    expect(h.lastCount).toBe(2); // search row + label_evidence read (a blob is served)
  });
});
