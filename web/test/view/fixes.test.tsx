import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "preact/test-utils";
import { createDemoClient, sampleRanked, sampleResults, sampleSummary } from "../../src/fixtures/sample";
import { NOW, doneState, fakeClient, fakeController, mount, st } from "./helpers";

let unmounters: Array<() => Promise<void>> = [];
async function m(...a: Parameters<typeof mount>) {
  const r = await mount(...a);
  unmounters.push(r.unmount);
  return r;
}
afterEach(async () => {
  for (const u of unmounters) await u();
  unmounters = [];
  vi.useRealTimers();
});
const q = (c: HTMLElement, s: string) => c.querySelector(s);
const qa = (c: HTMLElement, s: string) => [...c.querySelectorAll(s)];
const text = (c: HTMLElement) => c.textContent ?? "";
const moreBtn = (c: HTMLElement) =>
  qa(c, ".section-ranked button").find((b) => (b.textContent ?? "").startsWith("Show") || (b.textContent ?? "").startsWith("Loading")) as HTMLButtonElement | undefined;

describe("fix 1: demo data never links out", () => {
  it("demo mode renders no item link, no amazon href, no image; banner is inside the header landmark", async () => {
    vi.useFakeTimers();
    const { container } = await m({ client: createDemoClient(), demo: true, now: () => Date.now() });
    const input = q(container, "#query-input") as HTMLInputElement;
    input.value = "whey";
    await act(async () => { input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { (q(container, "form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(qa(container, ".item").length).toBeGreaterThan(0);
    expect(qa(container, "a.item-link").length).toBe(0);
    expect(qa(container, "a[href*='amazon.com']").length).toBe(0);
    expect(qa(container, "img").length).toBe(0);
    const banner = q(container, ".demo-banner") as HTMLElement;
    expect(banner.closest("header")).not.toBeNull();
    expect(q(container, "header")!.className).toContain("site-header-demo");
  });
});

describe("fix 2: list identity resets load-more state", () => {
  it("extras are dropped when a different list (computedAt/sourceSearchId) arrives", async () => {
    const getSearch = vi.fn().mockResolvedValue({
      kind: "ok", status: 200, etag: null, retryAfterMs: null,
      body: { search: sampleSummary("s1", "whey"), nextCursor: "c", poll: null,
        results: sampleResults("s1", { computedAt: "2026-06-01T12:00:00.000Z", ranked: [sampleRanked(1), sampleRanked(2), sampleRanked(3)] }) },
    });
    const first = sampleResults("s1", { computedAt: "2026-06-01T12:00:00.000Z" });
    const ctl = fakeController(st({ phase: "polling", query: "whey", search: sampleSummary("s1", "whey", { status: "enriching" }), results: first,
      poll: { intervalMs: 1000 } as any }));
    const { container } = await m({ controller: ctl, client: fakeClient({ getSearch }) });
    await act(async () => { moreBtn(container)!.click(); });
    expect(qa(container, ".section-ranked .item").length).toBe(3);
    const second = sampleResults("s1", { computedAt: "2026-06-01T12:00:05.000Z", ranked: [sampleRanked(1, "other1"), sampleRanked(2)] });
    await ctl.set(doneState({ results: second }));
    const ids = qa(container, ".item").map((e) => e.getAttribute("data-product-id"));
    expect(ids).not.toContain("rk3");
    expect(new Set(ids).size).toBe(ids.length);
    expect(qa(container, ".section-ranked .item").length).toBe(2);
  });
});

describe("fix 3: error panel alert is static; countdown is aria-live off and stops", () => {
  it("alert text does not change per second and the interval is cleared at zero", async () => {
    vi.useFakeTimers();
    let now = NOW;
    const ctl = fakeController(st({ phase: "rate_limited", query: "whey", retryAt: NOW + 3000, error: { code: "rate_limited", message: "Slow down.", retryable: true } }));
    const { container } = await m({ controller: ctl, now: () => now });
    const alert = q(container, '[role="alert"]') as HTMLElement;
    const before = alert.textContent;
    expect(alert.textContent).not.toMatch(/second/);
    const cd = q(container, ".countdown") as HTMLElement;
    expect(cd.getAttribute("aria-live")).toBe("off");
    expect(cd.closest('[role="alert"]')).toBeNull();
    now = NOW + 1000;
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(cd.textContent).toMatch(/in 2 seconds/);
    expect(alert.textContent).toBe(before);
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    now = NOW + 3000;
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(q(container, ".countdown")).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("fix 5: results only in polling|complete|partial", () => {
  for (const phase of ["error", "capacity_limited", "rate_limited"] as const) {
    it(`${phase} with results+search in state renders no rows, notices or data age`, async () => {
      const stale = { state: "stale", asOf: new Date(NOW - 1e7).toISOString(), staleAt: new Date(NOW - 1000).toISOString(), expiresAt: new Date(NOW + 1e7).toISOString() };
      const ctl = fakeController(st({
        phase, query: "whey",
        search: sampleSummary("s1", "whey", { freshness: stale, notices: [{ code: "results_refreshing", message: "refreshing now" }], capacity: { reason: "period_boundary", resetsAt: null, suggestions: [] } }),
        results: sampleResults("s1", { freshness: stale }),
        capacity: phase === "capacity_limited" ? { reason: "allowance_exhausted", resetsAt: null, suggestions: [] } : null,
        error: { code: phase === "rate_limited" ? "rate_limited" : "x", message: "boom", retryable: true },
      }));
      const { container } = await m({ controller: ctl });
      expect(qa(container, ".item").length).toBe(0);
      expect(q(container, ".results")).toBeNull();
      expect(q(container, ".notices")).toBeNull();
      expect(text(container)).not.toMatch(/Data age/);
      expect(text(container)).not.toMatch(/refreshing now/);
      expect(qa(container, ".panel-capacity").length).toBe(phase === "capacity_limited" ? 1 : 0);
    });
  }
});

describe("fix 6: Show more stays mounted while loading and manages focus", () => {
  it("aria-disabled while loading, name contains visible text, focus goes to first new item then heading", async () => {
    let resolve!: (v: unknown) => void;
    const pending = new Promise((r) => { resolve = r; });
    const base6 = sampleResults("s1");
    const body = (ranked: unknown[], cursor: string | null) => ({
      kind: "ok", status: 200, etag: null, retryAfterMs: null,
      body: { search: sampleSummary("s1", "whey"), nextCursor: cursor, poll: null, results: sampleResults("s1", { computedAt: base6.computedAt, ranked }) },
    });
    const getSearch = vi.fn()
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(body([sampleRanked(3), sampleRanked(4)], null));
    const { container } = await m({ controller: fakeController(doneState({ results: base6 })), client: fakeClient({ getSearch }) });
    const btn = moreBtn(container)!;
    btn.focus();
    await act(async () => { btn.click(); });
    const loading = moreBtn(container)!;
    expect(loading).toBe(btn);
    expect(loading.getAttribute("aria-disabled")).toBe("true");
    expect(loading.disabled).toBe(false);
    expect(loading.textContent).toMatch(/^Loading/);
    expect(document.activeElement).toBe(btn);
    await act(async () => { resolve(body([sampleRanked(1), sampleRanked(2), sampleRanked(3)], "c")); });
    expect((document.activeElement as HTMLElement).getAttribute("data-product-id")).toBe("rk3");
    await act(async () => { moreBtn(container)!.click(); });
    expect((document.activeElement as HTMLElement).getAttribute("data-product-id")).toBe("rk4");
    expect(moreBtn(container)).toBeUndefined();
  });
});

describe("fix 8: labels follow the item's currency", () => {
  it("non-USD items never say per $", async () => {
    const it = sampleRanked(1) as any;
    const eur = { ...it, price: { ...it.price, currency: "EUR" } };
    const ctl = fakeController(doneState({ results: sampleResults("s1", { ranked: [eur], rankedUnverified: [], unrankable: [], counts: { ranked: 1, rankedUnverified: 0, unrankable: 0, total: 1 } }) }));
    const { container } = await m({ controller: ctl });
    const t = text(container);
    expect(t).not.toContain("g/$");
    expect(t).not.toContain("per $");
    expect(t).toContain("per 1 EUR");
  });
});
