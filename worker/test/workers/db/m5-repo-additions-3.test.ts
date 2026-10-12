import { describe, expect, it } from "vitest";
import type { EpochMs } from "@valuescope/contracts";
import { EXPIRE_NUTRITION_DEADLINE_SQL, expireNutritionDeadline } from "../../../src/db/nutrition";
import { db, insert, NOW, uid } from "./schema-helpers";

const clockAt = (t: number) => ({ now: () => t as EpochMs });
const DEADLINE = NOW + 500;

async function mk(status: string, over: Record<string, string | number | null> = {}): Promise<string> {
  const id = uid("search");
  await insert("searches", {
    search_id: id, search_key: `US|${id}|1`, marketplace: "US", query_normalized: id, query_display: id, pages_requested: 1,
    status, failure_code: status === "failed" ? "upstream_failed" : null, listing_stage: "done", nutrition_stage: "running",
    requested_at: NOW, updated_at: NOW, as_of: status === "queued" || status === "fetching" || status === "failed" ? null : NOW,
    nutrition_deadline_at: DEADLINE, ...over,
  });
  return id;
}
const row = (id: string) =>
  db.prepare("SELECT status, version, completed_at, updated_at, nutrition_stage FROM searches WHERE search_id = ?").bind(id).first<Record<string, unknown>>();

describe("expireNutritionDeadline", () => {
  it("flips an enriching search past its deadline to partial once; replay is a no-op", async () => {
    const id = await mk("enriching");
    const t = DEADLINE + 1;
    expect(await expireNutritionDeadline(db, clockAt(t), { searchId: id })).toEqual({ changed: true });
    expect(await row(id)).toMatchObject({ status: "partial", version: 2, completed_at: t, updated_at: t });
    const after = await row(id);
    expect(await expireNutritionDeadline(db, clockAt(t + 99), { searchId: id })).toEqual({ changed: false, reason: "not_enriching" });
    expect(await row(id)).toEqual(after);
  });
  it("keeps an existing completed_at", async () => {
    const id = await mk("enriching", { completed_at: NOW + 7 });
    expect(await expireNutritionDeadline(db, clockAt(DEADLINE + 1), { searchId: id })).toEqual({ changed: true });
    expect((await row(id))!.completed_at).toBe(NOW + 7);
  });
  it("refuses at or before the deadline (strict, as H15) and without a deadline", async () => {
    const id = await mk("enriching");
    expect(await expireNutritionDeadline(db, clockAt(DEADLINE), { searchId: id })).toEqual({ changed: false, reason: "before_deadline" });
    expect(await expireNutritionDeadline(db, clockAt(NOW), { searchId: id })).toEqual({ changed: false, reason: "before_deadline" });
    expect(await row(id)).toMatchObject({ status: "enriching", version: 1 });
    const none = await mk("enriching", { nutrition_deadline_at: null });
    expect(await expireNutritionDeadline(db, clockAt(DEADLINE + 9e6), { searchId: none })).toEqual({ changed: false, reason: "before_deadline" });
  });
  it("never touches non-enriching searches; unknown and invalid input", async () => {
    for (const st of ["queued", "fetching", "complete", "partial", "failed"]) {
      const id = await mk(st);
      const before = await row(id);
      expect(await expireNutritionDeadline(db, clockAt(DEADLINE + 1), { searchId: id })).toEqual({ changed: false, reason: "not_enriching" });
      expect(await row(id)).toEqual(before);
    }
    expect(await expireNutritionDeadline(db, clockAt(DEADLINE + 1), { searchId: "nope" })).toEqual({ changed: false, reason: "not_found" });
    await expect(expireNutritionDeadline(db, clockAt(DEADLINE), { searchId: "" })).rejects.toMatchObject({ code: "invalid_input" });
  });
  it("is served by the primary key", async () => {
    const r = await db.prepare(`EXPLAIN QUERY PLAN ${EXPIRE_NUTRITION_DEADLINE_SQL}`).bind("x", NOW).all<{ detail: string }>();
    const plan = r.results.map((x) => x.detail).join("\n");
    expect(plan).toMatch(/SEARCH searches USING (PRIMARY KEY|INDEX|COVERING)/i);
    expect(plan).not.toMatch(/SCAN/);
  });
});
