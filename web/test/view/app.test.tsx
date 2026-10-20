import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "preact/test-utils";
import { createSearchController } from "../../src/state/search-machine";
import { sampleEstimate, sampleRanked, sampleResults, sampleSummary, sampleUnrankable } from "../../src/fixtures/sample";
import { NOW, REGISTRY, doneState, flush, fakeClient, fakeController, mount, mountSections, st } from "./helpers";

// Search lifecycle on the /search route of the site (M33). E2 item rendering (ResultSections/ItemCard, retained for
// offer-linked rankings) is exercised through mountSections; the site itself ranks only via E1 (see search-page.test.tsx).
let unmounters: Array<() => Promise<void>> = [];
async function m(...a: Parameters<typeof mount>) {
  const r = await mount(...a);
  unmounters.push(r.unmount);
  return r;
}
async function ms(...a: Parameters<typeof mountSections>) {
  const r = await mountSections(...a);
  unmounters.push(r.unmount);
  return r;
}
afterEach(async () => {
  for (const u of unmounters) await u();
  unmounters = [];
  vi.useRealTimers();
});

const q = (c: HTMLElement, sel: string) => c.querySelector(sel);
const qa = (c: HTMLElement, sel: string) => [...c.querySelectorAll(sel)];
const text = (c: HTMLElement) => c.textContent ?? "";

describe("form", () => {
  it("is labelled, submits on form submit, ignores while submitting", async () => {
    const ctl = fakeController();
    const { container } = await m({ controller: ctl, path: "/search" });
    const input = q(container, "#query-input") as HTMLInputElement;
    const label = q(container, 'label[for="query-input"]');
    expect(label?.textContent).toMatch(/search/i);
    input.value = "whey protein";
    await act(async () => { input.dispatchEvent(new Event("input", { bubbles: true })); });
    const form = q(container, "form") as HTMLFormElement;
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(ctl.start).toHaveBeenCalledWith("whey protein");
    expect(window.location.search).toBe("?q=whey+protein");
    await ctl.set(st({ phase: "submitting", query: "whey protein" }));
    expect((q(container, 'button[type="submit"]') as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(ctl.start).toHaveBeenCalledTimes(1);
  });

  it("shows inline validation text for too short / too long with the real controller", async () => {
    const controller = createSearchController({ client: fakeClient() });
    const { container } = await m({ controller, path: "/search" });
    const input = q(container, "#query-input") as HTMLInputElement;
    input.value = "a";
    await act(async () => { input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { (q(container, "form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(text(container)).toContain("Enter at least 2 characters");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    input.value = "x".repeat(101);
    await act(async () => { input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { (q(container, "form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(text(container)).toContain("Enter at most 100 characters");
  });

  it("has no autocomplete affordances: no suggestion list, datalist or aria-autocomplete on the query", async () => {
    const { container } = await m({ controller: fakeController(), path: "/search" });
    const input = q(container, "#query-input") as HTMLInputElement;
    expect(input.getAttribute("autocomplete")).toBe("off");
    expect(input.hasAttribute("list")).toBe(false);
    expect(input.hasAttribute("aria-autocomplete")).toBe(false);
    expect(input.getAttribute("role")).toBeNull();
    expect(qa(container, "datalist").length).toBe(0);
    input.value = "whe";
    await act(async () => { input.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(qa(container, '[role="listbox"]').length).toBe(0);
    expect(qa(container, '[role="option"]').length).toBe(0);
  });
});

describe("phases", () => {
  it("renders the status region for each phase", async () => {
    const ctl = fakeController();
    const { container } = await m({ controller: ctl });
    const status = q(container, '[role="status"]') as HTMLElement;
    expect(status.getAttribute("aria-live")).toBe("polite");
    expect(status.textContent).toBe("");
    await ctl.set(st({ phase: "submitting", query: "whey" }));
    expect(status.textContent).toMatch(/Starting/);
    await ctl.set(st({
      phase: "polling", query: "whey",
      search: sampleSummary("s1", "whey", { status: "enriching", progress: { listing: "done", nutrition: "running", productsTotal: 12, nutritionResolved: 5 } }),
    }));
    expect(status.textContent).toMatch(/Looking up nutrition/);
    expect(status.textContent).toMatch(/5 of 12/);
    await ctl.set(doneState());
    expect(status.textContent).toMatch(/Search complete: 6 products/);
    await ctl.set(doneState({ phase: "partial", search: sampleSummary("s1", "whey", { status: "partial", pageCoverage: "partial" }) }));
    expect(status.textContent).toMatch(/Partial results/);
    expect(text(container)).toMatch(/Only some of the requested result pages/);
  });

  it("never renders results in failed phase even if results are present", async () => {
    const ctl = fakeController(st({
      phase: "failed", query: "whey", search: sampleSummary("s1", "whey", { status: "failed" }), results: sampleResults("s1"),
      failure: { code: "upstream_failed", capacityReason: null, message: "Listing fetch failed.", retryable: true, retryAfter: null },
    }));
    const { container } = await m({ controller: ctl });
    expect(q(container, ".results")).toBeNull();
    expect(q(container, ".item")).toBeNull();
    expect(text(container)).toContain("The search failed");
    expect(text(container)).toContain("Listing fetch failed.");
  });

  it("shows capacity panel with reason and reset time and no implied retry", async () => {
    const capacity = { reason: "scraping_disabled", resetsAt: null, suggestions: [] } as any;
    const ctl = fakeController(st({
      phase: "capacity_limited", capacity, error: { code: "search_capacity_reached", message: "Capacity reached.", retryable: false },
    }));
    const { container } = await m({ controller: ctl });
    expect(text(container)).toMatch(/switched off/);
    expect(text(container)).toMatch(/No reset date/);
    expect(q(container, ".panel-capacity")).not.toBeNull();
    expect(text(container)).not.toMatch(/Try again/);
    await ctl.set(st({
      phase: "capacity_limited", capacity: ({ reason: "allowance_exhausted", resetsAt: "2026-07-01T00:00:00.000Z", suggestions: [{ query: "oats", marketplace: "US", lastRequestedAt: "2026-05-01T00:00:00Z", requestCount: 1 }] } as any),
      error: { code: "search_capacity_reached", message: "Capacity reached.", retryable: true },
    }));
    expect(text(container)).toMatch(/Capacity resets on Jul 1, 2026 UTC/);
    // Suggestions were removed: even a response that wrongly carries them renders no query text.
    expect(text(container)).not.toContain("oats");
    expect(text(container)).not.toMatch(/recently completed searches|look at instead/i);
    expect(q(container, ".panel-capacity .chip")).toBeNull();
    expect(qa(container, ".panel-capacity a").map((a) => a.getAttribute("href"))).toEqual(["/learn", "/methodology"]);
  });

  it("scraping_disabled refusal lists registry nutrient names only (no price/net mass) and no rankings", async () => {
    const capacity = { reason: "scraping_disabled", resetsAt: null, suggestions: [] } as any;
    const ctl = fakeController(st({ phase: "capacity_limited", capacity, error: { code: "search_capacity_reached", message: "Capacity reached.", retryable: false } }));
    const client = fakeClient({ getMetricRegistry: vi.fn(async () => ({ kind: "ok", status: 200, body: REGISTRY, etag: null }) as any) });
    const { container } = await m({ controller: ctl, client });
    const panel = q(container, ".panel-capacity")!;
    expect(panel.textContent).toContain("Nutrients ValueScope can compare");
    expect(qa(panel as HTMLElement, "ul.chips li").map((e) => e.textContent)).toEqual(REGISTRY.nutrients.map((n) => n.label));
    expect(panel.textContent).not.toMatch(/Price|Net weight|\bmg\b/);
    expect(panel.textContent).toMatch(/catalog is currently empty/);
    expect(q(container, ".results")).toBeNull();
    expect(q(container, ".result-card")).toBeNull();
    expect(qa(panel as HTMLElement, "a").map((a) => a.getAttribute("href"))).toEqual(["/learn", "/methodology"]);
    const failing = await m({ controller: ctl, client: fakeClient({ getMetricRegistry: vi.fn(async () => ({ kind: "network_error", reason: "offline" }) as any) }) });
    expect(text(failing.container)).not.toContain("Nutrients ValueScope can compare");
    expect(q(failing.container, ".panel-capacity")).not.toBeNull();
  });

  it("regression: real website-first 429 body never renders the API 'Saved results' message; other reasons still do", async () => {
    const MSG = "New searches are temporarily unavailable. Saved results can still be viewed."; // worker/src/api/errors.ts:23
    const refusal = (capacity: any) => ({
      kind: "api_error", status: 429, retryAfterMs: 3_600_000,
      error: { code: "search_capacity_reached", message: MSG, retryable: true, requestId: "req-1",
        retry: { attempt: 1, maxAttempts: 1, nextRetryAt: "2026-10-20T01:00:00.000Z", lastError: null }, capacity },
    }) as any;
    const run = async (capacity: any) => {
      const client = fakeClient({ createSearch: vi.fn(async () => refusal(capacity)) as any, getMetricRegistry: vi.fn(async () => ({ kind: "ok", status: 200, body: REGISTRY, etag: null }) as any) });
      const { container } = await m({ controller: createSearchController({ client }), client, path: "/search?q=whey+protein" });
      const form = q(container, "form") as HTMLFormElement;
      await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
      await flush();
      return text(container);
    };
    const t = await run({ reason: "scraping_disabled", resetsAt: null, suggestions: [] });
    expect(t).toMatch(/switched off/);
    expect(t).toMatch(/catalog is currently empty/);
    expect(t).toContain("Nutrients ValueScope can compare");
    expect(t).not.toContain("Saved results");
    expect(t).not.toContain("temporarily unavailable");
    const t2 = await run({ reason: "allowance_exhausted", resetsAt: null, suggestions: [] });
    expect(t2).toContain(MSG);
  });

  it("rate_limited shows countdown then Try again that restarts the search", async () => {
    vi.useFakeTimers();
    let now = NOW;
    const ctl = fakeController(st({
      phase: "rate_limited", query: "whey", retryAt: NOW + 3000,
      error: { code: "rate_limited", message: "Slow down.", retryable: true },
    }));
    const { container } = await m({ controller: ctl, now: () => now });
    expect(text(container)).toMatch(/try again in 3 seconds/);
    expect(qa(container, "button").some((b) => b.textContent === "Try again")).toBe(false);
    now = NOW + 3500;
    await act(async () => { vi.advanceTimersByTime(1000); });
    const btn = qa(container, "button").find((b) => b.textContent === "Try again") as HTMLButtonElement;
    expect(btn).toBeDefined();
    await act(async () => { btn.click(); });
    expect(ctl.start).toHaveBeenCalledWith("whey");
  });

  it("recoverable error offers Try again; non-recoverable does not", async () => {
    const ctl = fakeController(st({
      phase: "error", query: "whey", error: { code: "network_error", message: "We could not reach ValueScope.", retryable: true },
    }));
    const { container } = await m({ controller: ctl });
    const btn = qa(container, "button").find((b) => b.textContent === "Try again") as HTMLButtonElement;
    await act(async () => { btn.click(); });
    expect(ctl.start).toHaveBeenCalledWith("whey");
    await ctl.set(st({ phase: "error", query: "whey", error: { code: "invalid_query", message: "Bad query.", retryable: false } }));
    expect(qa(container, "button").some((b) => b.textContent === "Try again")).toBe(false);
  });

  it("moves focus to the error panel and to the results heading", async () => {
    const ctl = fakeController();
    const { container } = await m({ controller: ctl });
    await ctl.set(st({ phase: "error", error: { code: "network_error", message: "x", retryable: true } }));
    expect(document.activeElement).toBe(q(container, ".panel-error"));
    await ctl.set(doneState());
    expect(document.activeElement).toBe(q(container, "#metric-controls-title"));
  });
});

describe("notices and freshness", () => {
  it("renders all notice codes, stale freshness and stale reason", async () => {
    const codes = ["results_refreshing", "pages_incomplete", "pages_unattributed", "nutrition_deadline_passed"] as const;
    const stale = { state: "stale", asOf: new Date(NOW - 3 * 3_600_000).toISOString(), staleAt: new Date(NOW - 1000).toISOString(), expiresAt: new Date(NOW + 1e7).toISOString() };
    const ctl = fakeController(doneState({
      search: sampleSummary("s1", "whey", {
        notices: codes.map((c) => ({ code: c, message: `msg ${c}` })), freshness: stale, pageCoverage: "unattributed",
      }),
      results: sampleResults("s1", { staleReason: "allowance_exhausted", servedFrom: "previous_search", freshness: stale }),
    }));
    const { container } = await m({ controller: ctl });
    const t = text(container);
    for (const c of codes) expect(t).toContain(`msg ${c}`);
    expect(t).toMatch(/Stale \(price may have changed\), updated 3 hours ago/);
    expect(t).toMatch(/data allowance for this period/);
    expect(t).toMatch(/earlier search/);
    expect(t).toMatch(/page coverage is unknown/);
  });

  it("expired freshness is labelled", async () => {
    const exp = { state: "expired", asOf: new Date(NOW - 9e8).toISOString(), staleAt: new Date(NOW - 8e8).toISOString(), expiresAt: new Date(NOW - 1000).toISOString() };
    const ctl = fakeController(doneState({ search: sampleSummary("s1", "whey", { freshness: exp }) }));
    const { container } = await m({ controller: ctl });
    expect(text(container)).toMatch(/Expired \(do not rely on this price\)/);
  });

  it("shows capacity notice inline when a stale list is served", async () => {
    const cap = { reason: "period_boundary", resetsAt: "2026-07-01T00:00:00.000Z", suggestions: [] };
    const ctl = fakeController(doneState({ search: sampleSummary("s1", "whey", { capacity: cap }) }));
    const { container } = await m({ controller: ctl });
    expect(q(container, ".panel-capacity")).not.toBeNull();
    expect(text(container)).toMatch(/Capacity resets on Jul 1, 2026 UTC/);
  });
});

describe("items", () => {
  const verifiedBadges = (c: HTMLElement) => qa(c, ".badge-verified");

  it("allVerified true => exactly one Verified badge per item; false => none even with other aspects true", async () => {
    const ranked = sampleRanked(1);
    const almost = { ...sampleRanked(2), verification: { nutrition: true, quantities: true, price: true, ranking: true, allVerified: false } } as any;
    const ctl = fakeController(doneState({
      results: sampleResults("s1", { ranked: [ranked], rankedUnverified: [], unrankable: [], counts: { ranked: 1, rankedUnverified: 0, unrankable: 0, total: 1 } }),
    }));
    const a = await ms({ controller: ctl });
    expect(verifiedBadges(a.container).length).toBe(1);
    expect((text(a.container).match(/Nutrition, quantity and price inputs verified/g) ?? []).length).toBe(1);
    expect(/\bVerified\b/.test(text(a.container))).toBe(false);
    await ctl.set(doneState({
      results: sampleResults("s1", { ranked: [almost], rankedUnverified: [], unrankable: [], counts: { ranked: 1, rankedUnverified: 0, unrankable: 0, total: 1 } }),
    }));
    expect(verifiedBadges(a.container).length).toBe(0);
    expect((text(a.container).match(/\bVerified\b/g) ?? []).length).toBe(0);
    expect(text(a.container)).toContain("Estimate");
  });

  it("ranked_unverified is never labelled Verified or Rank n and is explained", async () => {
    const ctl = fakeController(doneState({
      results: sampleResults("s1", { ranked: [], rankedUnverified: [sampleEstimate(1)], unrankable: [], counts: { ranked: 0, rankedUnverified: 1, unrankable: 0, total: 1 } }),
    }));
    const { container } = await ms({ controller: ctl });
    const t = text(container);
    expect(t).not.toMatch(/\bVerified\b/);
    expect(t).not.toMatch(/Rank \d/);
    expect(t).toMatch(/not comparable to the verified ranking/);
    expect(t).toMatch(/pack count assumed/);
    expect(t).toMatch(/Estimated \(unverified inputs\)/);
    expect(t).toMatch(/Warning: Price may be out of date/);
  });

  it("unrankable reasons are shown and no metrics", async () => {
    const ctl = fakeController(doneState({
      results: sampleResults("s1", { ranked: [], rankedUnverified: [], unrankable: [sampleUnrankable(1)], counts: { ranked: 0, rankedUnverified: 0, unrankable: 1, total: 1 } }),
    }));
    const { container } = await ms({ controller: ctl });
    expect(text(container)).toContain("No nutrition data was found for this product.");
    expect(text(container)).toMatch(/Not rankable/);
    expect(text(container)).not.toMatch(/g\/\$/);
  });

  it("renders a malicious title as text and drops unsafe link and image", async () => {
    const evil = {
      ...sampleRanked(1),
      product: {
        ...sampleRanked(1).product, asin: null, title: '<img src=x onerror=alert(1)><script>alert(2)</script>',
        brand: "<b>bad</b>", productUrl: "javascript:alert(1)", imageUrl: "https://evil.example/x.png",
      },
    } as any;
    const ctl = fakeController(doneState({
      results: sampleResults("s1", { ranked: [evil], rankedUnverified: [], unrankable: [], counts: { ranked: 1, rankedUnverified: 0, unrankable: 0, total: 1 } }),
    }));
    const { container } = await ms({ controller: ctl });
    expect(q(container, ".item script")).toBeNull();
    expect(q(container, ".item b")).toBeNull();
    expect(qa(container, "img").length).toBe(0);
    expect(q(container, "a.item-link")).toBeNull();
    expect(text(container)).toContain("<script>alert(2)</script>");
  });

  it("renders safe link attributes and decorative lazy image", async () => {
    const good = {
      ...sampleRanked(1),
      product: { ...sampleRanked(1).product, asin: "B012345678", imageUrl: "https://m.media-amazon.com/images/I/a.jpg?x=1" },
    } as any;
    const ctl = fakeController(doneState({
      results: sampleResults("s1", { ranked: [good], rankedUnverified: [], unrankable: [], counts: { ranked: 1, rankedUnverified: 0, unrankable: 0, total: 1 } }),
    }));
    const { container } = await ms({ controller: ctl });
    const a = q(container, "a.item-link") as HTMLAnchorElement;
    expect(a.getAttribute("href")).toBe("https://www.amazon.com/dp/B012345678");
    expect(a.getAttribute("rel")).toBe("noopener noreferrer nofollow");
    expect(a.getAttribute("target")).toBe("_blank");
    expect(a.textContent).toMatch(/opens Amazon/);
    const img = q(container, "img") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("https://m.media-amazon.com/images/I/a.jpg");
    expect(img.getAttribute("alt")).toBe("");
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
  });

  it("shows missing price/protein as not available, not zero", async () => {
    const item = sampleRanked(1) as any;
    const noPrice = { ...item, price: { ...item.price, amountMinor: null, freshness: null, observedAt: null }, nutrition: null };
    const ctl = fakeController(doneState({
      results: sampleResults("s1", { ranked: [noPrice], rankedUnverified: [], unrankable: [], counts: { ranked: 1, rankedUnverified: 0, unrankable: 0, total: 1 } }),
    }));
    const { container } = await ms({ controller: ctl });
    expect(text(container)).toContain("Price not available");
    expect(text(container)).toContain("price age not available");
    expect(text(container)).toContain("Protein not available");
  });
});

describe("load more", () => {
  it("fetches the section, appends and de-dupes by productId, then uses the cursor", async () => {
    const getSearch = vi.fn()
      .mockResolvedValueOnce({
        kind: "ok", status: 200, etag: null, retryAfterMs: null,
        body: { search: sampleSummary("s1", "whey"), nextCursor: "c1", poll: null,
          results: sampleResults("s1", { ranked: [sampleRanked(1), sampleRanked(2), sampleRanked(3)] }) },
      })
      .mockResolvedValueOnce({
        kind: "ok", status: 200, etag: null, retryAfterMs: null,
        body: { search: sampleSummary("s1", "whey"), nextCursor: null, poll: null,
          results: sampleResults("s1", { ranked: [sampleRanked(3), sampleRanked(4)] }) },
      });
    const ctl = fakeController(doneState());
    const { container } = await ms({ controller: ctl, client: fakeClient({ getSearch }) });
    const more = () => qa(container, ".section-ranked button").find((b) => (b.textContent ?? "").startsWith("Show more")) as HTMLButtonElement | undefined;
    expect(qa(container, ".section-ranked .item").length).toBe(2);
    await act(async () => { more()!.click(); });
    expect(getSearch.mock.calls[0]![1]).toMatchObject({ section: "ranked" });
    expect(qa(container, ".section-ranked .item").length).toBe(3);
    await act(async () => { more()!.click(); });
    expect(getSearch.mock.calls[1]![1]).toMatchObject({ section: "ranked", cursor: "c1" });
    expect(qa(container, ".section-ranked .item").length).toBe(4);
    expect(more()).toBeUndefined();
    const ids = qa(container, ".section-ranked .item").map((e) => e.getAttribute("data-product-id"));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("shows an error and keeps the button when loading fails", async () => {
    const getSearch = vi.fn().mockResolvedValue({ kind: "network_error", reason: "offline" });
    const { container } = await ms({ controller: fakeController(doneState()), client: fakeClient({ getSearch }) });
    const btn = qa(container, ".section-ranked button").find((b) => (b.textContent ?? "").startsWith("Show more")) as HTMLButtonElement;
    await act(async () => { btn.click(); });
    expect(text(container)).toMatch(/Could not load more results/);
    expect(qa(container, ".section-ranked button").some((b) => (b.textContent ?? "").startsWith("Show more"))).toBe(true);
  });
});

describe("structure", () => {
  it("has landmarks, one h1, labelled inputs, unique ids, safe external links", async () => {
    const { container } = await m({ controller: fakeController(doneState()) });
    expect(q(container, "header")).not.toBeNull();
    expect(q(container, "main")).not.toBeNull();
    expect(q(container, "footer")).not.toBeNull();
    expect(q(container, "a.skip-link")?.getAttribute("href")).toBe("#main");
    expect(qa(container, "h1").length).toBe(1);
    expect(q(container, '[role="status"]')).not.toBeNull();
    for (const i of qa(container, "input")) {
      const id = i.getAttribute("id");
      expect(id && container.querySelector(`label[for="${id}"]`)).toBeTruthy();
    }
    const ids = qa(container, "[id]").map((e) => e.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const a of qa(container, "a[href]")) {
      const href = a.getAttribute("href") ?? "";
      if (/^https?:/.test(href) || a.getAttribute("target") === "_blank") expect(a.getAttribute("rel")).toMatch(/noopener/);
      else expect(href.startsWith("/") || href.startsWith("#")).toBe(true);
    }
    expect(text(container)).toContain("Label values are read from images and are unverified");
    expect(text(container)).not.toMatch(/Bright Data|USDA|Fastino/i);
    expect(qa(container, "div[onclick]").length).toBe(0);
    expect(q(container, ".preview-banner")).toBeNull();
  });
});
