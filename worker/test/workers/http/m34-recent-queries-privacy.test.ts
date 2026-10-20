// M34 privacy: other visitors' query texts are never public (no recent-queries route, capacity suggestions always []).
import { beforeEach, describe, expect, it } from "vitest";
import { harness, openPeriod, rawDb, resetDb, seedSearch, setFlags, T0 } from "./http-fixtures";

const OTHERS = ["zebra secret query", "quokka private text"];

beforeEach(async () => {
  await resetDb();
  await openPeriod();
  for (const q of OTHERS) await seedSearch({ query: q });
});

describe("M34 query-text privacy", () => {
  it("GET /api/recent-queries is the unknown-route 404, even with stored recent_queries rows", async () => {
    const h = harness();
    const stored = await rawDb.prepare("SELECT COUNT(*) AS n FROM recent_queries").first<{ n: number }>();
    expect(stored!.n).toBeGreaterThan(0);
    const r = await h.call("/api/recent-queries");
    const ref = await h.call("/api/nope");
    expect(r.status).toBe(404);
    const t = await r.text();
    expect(JSON.parse(t).error.code).toBe("not_found");
    expect(t.replace(/req-\d+/g, "")).toBe((await ref.text()).replace(/req-\d+/g, ""));
    for (const q of OTHERS) expect(t).not.toContain(q);
  });

  it("capacity-exhausted POST (429) and GET (stale + scraping disabled) carry suggestions [] and no other query text", async () => {
    const h = harness();
    await rawDb.prepare("UPDATE budget_periods SET ceiling = 10 WHERE provider = 'fake'").run();
    const r = await h.post({ query: "brand new thing" });
    expect(r.status).toBe(429);
    const text = await r.text();
    const e = JSON.parse(text).error;
    expect(e.capacity.reason).toBe("allowance_exhausted");
    expect(e.capacity.resetsAt).toBe("2033-05-01T00:00:00.000Z");
    expect(e.capacity.suggestions).toEqual([]);
    for (const q of OTHERS) expect(text).not.toContain(q);

    await setFlags(false, false);
    const sid = await seedSearch({ query: "my own stale query", asOf: T0 - 10 * 86_400_000 });
    h.stats.set("US|my own stale query", { curated: false, requestsSinceScrape: 50 });
    const g = await h.call(`/api/searches/${sid}`);
    expect(g.status).toBe(200);
    const gt = await g.text();
    const cap = JSON.parse(gt).search.capacity;
    expect(cap.reason).toBe("scraping_disabled");
    expect(cap.suggestions).toEqual([]);
    for (const q of OTHERS) expect(gt).not.toContain(q);
  });
});
