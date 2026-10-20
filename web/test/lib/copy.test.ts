import { describe, expect, it } from "vitest";
import type { CapacityReason, SearchFailure, SearchStatus } from "@valuescope/contracts";
import { capacityReasonText, capacityResetText, failureText, searchStatusText } from "../../src/lib/copy";

const REASONS: CapacityReason[] = ["allowance_exhausted", "headroom_reserved", "scraping_disabled", "period_boundary", "low_demand"];
const STATUSES: SearchStatus[] = ["queued", "fetching", "enriching", "complete", "partial", "failed"];
const NOW = Date.parse("2026-10-12T12:00:00Z");
const fail = (o: Partial<Omit<SearchFailure, "retryAfter">> & { retryAfter?: string | null } = {}): SearchFailure =>
  ({ code: "upstream_failed", capacityReason: null, message: "Provider trouble.", retryable: true, retryAfter: null, ...o }) as SearchFailure;

describe("capacityReasonText", () => {
  it("has distinct text for every reason", () => {
    const t = REASONS.map(capacityReasonText);
    expect(new Set(t).size).toBe(REASONS.length);
  });
  it("scraping_disabled does not imply a search can run now", () => {
    const t = capacityReasonText("scraping_disabled");
    expect(t).toMatch(/cannot run/);
    expect(t).toMatch(/switched off/);
    expect(t).toMatch(/catalog is currently empty/);
    expect(t).not.toMatch(/saved results/i);
    expect(t).not.toMatch(/try again|retry|shortly|soon/i);
  });
});

describe("capacityResetText", () => {
  it("null/invalid claims no reset", () => {
    expect(capacityResetText(null, NOW)).toBeNull();
    expect(capacityResetText("nope", NOW)).toBeNull();
  });
  it("future reset", () => {
    expect(capacityResetText("2026-11-01T00:00:00Z", NOW)).toBe("Capacity resets on Nov 1, 2026 UTC.");
  });
  it("past reset does not claim capacity is available", () => {
    const t = capacityResetText("2026-10-01T00:00:00Z", NOW);
    expect(t).toContain("was due to reset");
  });
});

describe("failureText", () => {
  it("includes API message and retry wording", () => {
    expect(failureText(fail({ retryable: false }))).toBe("Provider trouble. Trying again will not help right now.");
    expect(failureText(fail({}))).toBe("Provider trouble. You may try again later.");
    expect(failureText(fail({ retryAfter: "2026-11-01T00:00:00Z" }), NOW)).toContain("after Nov 1, 2026 UTC");
    expect(failureText(fail({ retryAfter: "2026-10-01T00:00:00Z" }), NOW)).toContain("now");
    expect(failureText(fail({ retryAfter: "bad" }))).toContain("later");
  });
  it("adds capacity reason text for capacity failures", () => {
    const t = failureText(fail({ code: "search_capacity_reached", capacityReason: "scraping_disabled", retryable: false }));
    expect(t).toContain("was switched off when this search ran");
    expect(t).not.toContain(capacityReasonText("scraping_disabled"));
  });
  it("falls back when message is empty", () => {
    expect(failureText(fail({ message: " ", retryable: false }))).toMatch(/^The search failed\./);
  });
});

describe("failureText capacity wording (F3, F9)", () => {
  it("is past tense per reason, no current-state or saved-results claim", () => {
    const texts = REASONS.map((r) => failureText(fail({ code: "search_capacity_reached", capacityReason: r, retryable: false, message: "x" })));
    expect(new Set(texts).size).toBe(REASONS.length);
    for (const t of texts) {
      expect(t).toMatch(/when this search ran/);
      expect(t).not.toMatch(/saved|currently|right now\. Prev|cannot run/i);
    }
  });
  it("scraping_disabled never says to try a new search now, even when retryAfter has passed", () => {
    const t = failureText(
      fail({ code: "search_capacity_reached", capacityReason: "scraping_disabled", retryable: true, retryAfter: "2026-10-01T00:00:00Z" }), NOW,
    );
    expect(t).not.toMatch(/try a new search now/);
    expect(t).toContain("You may try again later.");
  });
  it("dates within 24 h include UTC time, farther dates do not", () => {
    expect(capacityResetText("2026-10-12T18:30:00Z", NOW)).toBe("Capacity resets on Oct 12, 2026 18:30 UTC.");
    expect(capacityResetText("2026-10-12T06:05:00Z", NOW)).toContain("Oct 12, 2026 06:05 UTC");
    expect(capacityResetText("2026-10-14T18:30:00Z", NOW)).toBe("Capacity resets on Oct 14, 2026 UTC.");
    expect(failureText(fail({ retryAfter: "2026-10-12T13:45:00Z" }), NOW)).toContain("after Oct 12, 2026 13:45 UTC");
  });
});

describe("searchStatusText", () => {
  it("distinct for every status", () => {
    expect(new Set(STATUSES.map(searchStatusText)).size).toBe(STATUSES.length);
  });
});
