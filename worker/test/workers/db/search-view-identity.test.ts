// M6 F2: getSearch carries the identity fields (queryNormalized, marketplace, pagesRequested) and the PERSISTED
// capacity_reason that the public mapper (http/map.ts) reads, end to end on local D1.
import { afterAll, describe, expect, it } from "vitest";
import type { EpochMs } from "@valuescope/contracts";
import { failSearchForCapacity } from "../../../src/db/ingest";
import { createSearchAndJob, getSearch, type CreateSearchParams } from "../../../src/db/search";
import { db, NOW, uid } from "./schema-helpers";

const t = (n: number) => n as EpochMs;
const clock = { now: () => t(NOW + 1000) };
const created: CreateSearchParams[] = [];

function params(over: Partial<CreateSearchParams> = {}): CreateSearchParams {
  const q = uid("greek yogurt");
  const p: CreateSearchParams = {
    searchId: uid("srch"), jobId: uid("job"), searchKey: `US|${q}|${over.pagesRequested ?? 3}`, queryKey: `US|${q}`, marketplace: "US",
    queryNormalized: q, queryDisplay: q, pagesRequested: 3, previousSearchId: null, now: t(NOW), deadlineAt: t(NOW + 3_600_000),
    ...over,
  };
  created.push(p);
  return p;
}

/** Test fixture: the job reached a terminal failure (the precondition failSearchForCapacity checks). */
async function failJob(jobId: string): Promise<void> {
  await db
    .prepare("UPDATE jobs SET status = 'failed', last_error_code = 'search_capacity_reached', finished_at = ?2, updated_at = ?2 WHERE job_id = ?1")
    .bind(jobId, NOW + 500)
    .run();
}

afterAll(async () => {
  for (const p of created) {
    await db.prepare("DELETE FROM jobs WHERE job_id = ?").bind(p.jobId).run();
    await db.prepare("DELETE FROM searches WHERE search_id = ?").bind(p.searchId).run();
    await db.prepare("DELETE FROM recent_queries WHERE query_key = ?").bind(p.queryKey).run();
  }
});

describe("getSearch identity and persisted capacity reason", () => {
  it("a capacity-failed search returns capacityReason allowance_exhausted and the identity exactly as created", async () => {
    const p = params();
    expect((await createSearchAndJob(db, p)).created).toBe(true);
    await failJob(p.jobId);
    expect(await failSearchForCapacity(db, clock, { searchId: p.searchId, jobId: p.jobId, reason: "allowance_exhausted", resetsAt: null })).toEqual({ changed: true });

    const v = await getSearch(db, p.searchId);
    expect(v).not.toBeNull();
    expect(v).toMatchObject({
      searchId: p.searchId, status: "failed", failureCode: "search_capacity_reached", capacityReason: "allowance_exhausted",
      queryNormalized: p.queryNormalized, marketplace: "US", pagesRequested: 3, requestedAt: NOW, completedAt: NOW + 1000,
    });
  });

  it("a non-failed search has capacityReason null and the same identity fields", async () => {
    const p = params({ pagesRequested: 2 });
    expect((await createSearchAndJob(db, p)).created).toBe(true);
    const v = await getSearch(db, p.searchId);
    expect(v).toMatchObject({ status: "queued", capacityReason: null, queryNormalized: p.queryNormalized, marketplace: "US", pagesRequested: 2 });
  });
});
