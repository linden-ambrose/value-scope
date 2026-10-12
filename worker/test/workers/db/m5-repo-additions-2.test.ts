import { describe, expect, it } from "vitest";
import type { EpochMs } from "@valuescope/contracts";
import { CAPACITY_REASONS } from "@valuescope/contracts";
import { failSearchForCapacity } from "../../../src/db/ingest";
import { readJob } from "../../../src/db/jobs";
import { QUERY_CLASS_SQL, readQueryClass } from "../../../src/db/search";
import { db, insert, NOW, uid } from "./schema-helpers";

const clock = { now: () => (NOW + 1000) as EpochMs };

async function mkSearch(status: string, query = uid("q"), over: Record<string, string | number | null> = {}): Promise<{ id: string; query: string }> {
  const id = uid("search");
  const terminal = status === "failed";
  await insert("searches", {
    search_id: id, search_key: `US|${query}|1`, marketplace: "US", query_normalized: query, query_display: query, pages_requested: 1,
    status, failure_code: terminal ? "upstream_failed" : null, listing_stage: "pending", nutrition_stage: "pending",
    requested_at: NOW, updated_at: NOW, as_of: status === "complete" || status === "partial" ? NOW : null, ...over,
  });
  return { id, query };
}
async function mkJob(searchId: string, status: string): Promise<string> {
  const id = uid("job");
  const done = status === "failed" || status === "succeeded";
  await insert("jobs", {
    job_id: id, type: "search_fetch", search_id: searchId, idempotency_key: `k:${id}`, status, stage: "trigger", deadline_at: NOW + 100_000,
    wake_at: done ? null : NOW, created_at: NOW, updated_at: NOW, finished_at: done ? NOW : null,
  });
  return id;
}
const row = (id: string) =>
  db.prepare("SELECT status, failure_code, capacity_reason, version, listing_stage, completed_at FROM searches WHERE search_id = ?").bind(id).first<Record<string, unknown>>();

describe("failSearchForCapacity", () => {
  it("fails a queued/fetching search for a failed job, once; replay is a no-op", async () => {
    for (const st of ["queued", "fetching"]) {
      const s = await mkSearch(st);
      const j = await mkJob(s.id, "failed");
      const before = await row(s.id);
      const input = { searchId: s.id, jobId: j, reason: "allowance_exhausted" as const, resetsAt: (NOW + 9) as EpochMs };
      expect(await failSearchForCapacity(db, clock, input)).toEqual({ changed: true });
      expect(await row(s.id)).toMatchObject({
        status: "failed", failure_code: "search_capacity_reached", capacity_reason: "allowance_exhausted", version: (before!.version as number) + 1,
      });
      expect(await failSearchForCapacity(db, clock, input)).toEqual({ changed: false, reason: "search_not_active" });
      expect((await row(s.id))!.version).toBe((before!.version as number) + 1);
    }
  });
  it("accepts every capacity reason and null resetsAt", async () => {
    for (const reason of CAPACITY_REASONS) {
      const s = await mkSearch("queued");
      const j = await mkJob(s.id, "failed");
      expect(await failSearchForCapacity(db, clock, { searchId: s.id, jobId: j, reason, resetsAt: null })).toEqual({ changed: true });
      expect((await row(s.id))!.capacity_reason).toBe(reason);
    }
  });
  it("refuses: job not failed, other job, finalized search, unknown search, bad input", async () => {
    const mk = { reason: "headroom_reserved" as const, resetsAt: null };
    const s = await mkSearch("queued");
    const live = await mkJob(s.id, "running");
    expect(await failSearchForCapacity(db, clock, { ...mk, searchId: s.id, jobId: live })).toEqual({ changed: false, reason: "job_not_failed" });
    const other = await mkSearch("queued");
    const foreign = await mkJob(other.id, "failed");
    expect(await failSearchForCapacity(db, clock, { ...mk, searchId: s.id, jobId: foreign })).toEqual({ changed: false, reason: "job_not_failed" });
    expect((await row(s.id))!.status).toBe("queued");
    const done = await mkSearch("complete");
    const dj = await mkJob(done.id, "failed");
    expect(await failSearchForCapacity(db, clock, { ...mk, searchId: done.id, jobId: dj })).toEqual({ changed: false, reason: "search_not_active" });
    expect((await row(done.id))!.status).toBe("complete");
    expect(await failSearchForCapacity(db, clock, { ...mk, searchId: "nope", jobId: dj })).toEqual({ changed: false, reason: "not_found" });
    await expect(failSearchForCapacity(db, clock, { ...mk, searchId: s.id, jobId: live, reason: "bogus" as never })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(failSearchForCapacity(db, clock, { ...mk, searchId: "", jobId: live })).rejects.toMatchObject({ code: "invalid_input" });
  });
});

describe("readJob searchId", () => {
  it("projects the job's search_id", async () => {
    const s = await mkSearch("queued");
    const j = await mkJob(s.id, "queued");
    expect(await readJob(db, j)).toMatchObject({ jobId: j, searchId: s.id });
  });
});

describe("readQueryClass", () => {
  it("public_new for a first query, repeat after an earlier finished search of the same key, curated wins", async () => {
    const q = uid("q");
    const first = await mkSearch("queued", q);
    expect(await readQueryClass(db, first.id)).toBe("public_new");
    const failedOnly = await mkSearch("failed", q);
    expect(await readQueryClass(db, first.id)).toBe("public_new");
    expect(failedOnly.id).not.toBe(first.id);
    await mkSearch("complete", q);
    expect(await readQueryClass(db, first.id)).toBe("repeat");
    await insert("recent_queries", { query_key: `US|${q}`, marketplace: "US", query_display: q, last_requested_at: NOW, curated: 1, request_count: 1 });
    expect(await readQueryClass(db, first.id)).toBe("curated");
  });
  it("a finished search is not its own repeat; recent_queries without curated stays public_new", async () => {
    const q = uid("q");
    const only = await mkSearch("complete", q);
    await insert("recent_queries", { query_key: `US|${q}`, marketplace: "US", query_display: q, last_requested_at: NOW, request_count: 5 });
    expect(await readQueryClass(db, only.id)).toBe("public_new");
  });
  it("fails closed for an unknown search and invalid input", async () => {
    await expect(readQueryClass(db, "missing")).rejects.toMatchObject({ code: "corrupt_state" });
    await expect(readQueryClass(db, "")).rejects.toMatchObject({ code: "invalid_input" });
  });
  it("is index-served", async () => {
    const r = await db.prepare(`EXPLAIN QUERY PLAN ${QUERY_CLASS_SQL}`).bind("x").all<{ detail: string }>();
    const plan = r.results.map((x) => x.detail).join("\n");
    expect(plan).not.toMatch(/SCAN (s|e|q|searches|recent_queries)\b(?! USING)/);
    expect(plan).toMatch(/idx_searches_key_done|sqlite_autoindex_recent_queries/);
  });
});
