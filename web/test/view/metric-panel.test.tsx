import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "preact";
import { act } from "preact/test-utils";
import type { MetricRankingResponse } from "@valuescope/contracts";
import { MetricPanel } from "../../src/view/MetricPanel";
import { createDemoClient, sampleMetricRanking, sampleMetricRegistry } from "../../src/fixtures/sample";
import type { ApiClient, ApiOutcome } from "../../src/types";
import { doneState, fakeClient, fakeController, mount } from "./helpers";

type MR = NonNullable<ApiClient["getMetricRanking"]>;
const SID = "srch_AAAAAAAAAAAAAAAAAAAA";
const ok = <T,>(body: T): ApiOutcome<T> => ({ kind: "ok", status: 200, body, etag: null, retryAfterMs: null });
const q = (c: HTMLElement, s: string) => c.querySelector(s);
const qa = (c: HTMLElement, s: string) => [...c.querySelectorAll(s)];

let cleanups: Array<() => void> = [];
afterEach(() => { cleanups.forEach((f) => f()); cleanups = []; });

async function panel(over: Partial<ApiClient> = {}, sample = false) {
  const ranking = vi.fn(async (_id: string, query: { numerator: string; denominator: string; direction?: "higher_is_better" | "lower_is_better" }) =>
    ok(sampleMetricRanking(SID, query.numerator, query.denominator, query.direction ?? "higher_is_better")));
  const client = fakeClient({
    getMetricRegistry: vi.fn(async () => ok(sampleMetricRegistry())),
    getMetricRanking: ranking as unknown as MR,
    ...over,
  });
  const c = document.createElement("div");
  document.body.appendChild(c);
  await act(async () => { render(<MetricPanel client={client} searchId={SID} sample={sample} />, c); });
  cleanups.push(() => { render(null, c); c.remove(); });
  return { c, client, ranking };
}
const submit = async (c: HTMLElement) => {
  await act(async () => { (q(c, "form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
};
const choose = async (c: HTMLElement, id: string, v: string) => {
  const s = q(c, `#${id}`) as HTMLSelectElement;
  s.value = v;
  await act(async () => { s.dispatchEvent(new Event("change", { bubbles: true })); });
};

describe("MetricPanel", () => {
  it("renders registry options, labelled selects, presets, direction radios", async () => {
    const { c } = await panel();
    const num = q(c, "#metric-numerator") as HTMLSelectElement;
    const opts = [...num.options].map((o) => o.value);
    expect(opts).toEqual(expect.arrayContaining(["magnesium_mg", "sodium_mg", "protein_g", "price", "net_mass_g"]));
    expect(q(c, "label[for=metric-numerator]")).not.toBeNull();
    expect(q(c, "label[for=metric-denominator]")).not.toBeNull();
    expect(qa(c, "[role=group] button").map((b) => b.textContent)).toContain("Magnesium per dollar");
    expect(qa(c, "fieldset input[type=radio]").length).toBe(2);
    expect(q(c, "fieldset legend")).not.toBeNull();
    expect(q(c, "[role=status][aria-live=polite]")).not.toBeNull();
  });

  it("builds the request from selections: exactly numerator, denominator, direction", async () => {
    const { c, ranking } = await panel();
    await choose(c, "metric-numerator", "energy_kcal");
    await choose(c, "metric-denominator", "protein_g");
    await submit(c);
    expect(ranking).toHaveBeenCalledTimes(1);
    const [id, query] = ranking.mock.calls[0]!;
    expect(id).toBe(SID);
    expect(query).toEqual({ numerator: "energy_kcal", denominator: "protein_g", direction: "lower_is_better" });
    expect(Object.keys(query)).toEqual(["numerator", "denominator", "direction"]);
  });

  it("a preset button sets the selects and direction and runs once", async () => {
    const { c, ranking } = await panel();
    const b = qa(c, "[role=group] button").find((x) => x.textContent === "Calories per protein") as HTMLButtonElement;
    await act(async () => { b.click(); });
    expect(ranking.mock.calls[0]![1]).toEqual({ numerator: "energy_kcal", denominator: "protein_g", direction: "lower_is_better" });
    expect((q(c, "#metric-numerator") as HTMLSelectElement).value).toBe("energy_kcal");
    expect((q(c, "input[value=lower_is_better]") as HTMLInputElement).checked).toBe(true);
  });

  it("direction can be overridden and is sent; the UI does not re-sort what the server returned", async () => {
    const base = sampleMetricRanking(SID, "magnesium_mg", "price", "higher_is_better");
    const reversed: MetricRankingResponse = { ...base, ranked: [...base.ranked].reverse().map((r, i) => ({ ...r, rank: i + 1 })) };
    const { c, ranking } = await panel({ getMetricRanking: vi.fn(async () => ok(reversed)) as MR });
    await act(async () => { (q(c, "input[value=lower_is_better]") as HTMLInputElement).click(); });
    await submit(c);
    const titles = qa(c, ".metric-row-ranked .metric-title").map((t) => t.textContent);
    expect(titles).toEqual(reversed.ranked.map((r) => r.product.title));
    void ranking;
  });

  it("lower-is-better request carries lower_is_better", async () => {
    const { c, ranking } = await panel();
    await act(async () => { (q(c, "input[value=lower_is_better]") as HTMLInputElement).click(); });
    await submit(c);
    expect(ranking.mock.calls[0]![1].direction).toBe("lower_is_better");
  });

  it("shows values with units, ranks, per-operand chips, weakest operand; never a bare 'Verified'", async () => {
    const { c } = await panel();
    await submit(c);
    const t = c.textContent ?? "";
    expect(t).toMatch(/Rank 1: [\d,.]+ mg per USD/);
    expect(t).toContain("Numerator verified");
    expect(t).toContain("Denominator verified");
    expect(t).toContain("Weakest operand: verified");
    expect(t).toContain("Weakest operand: estimated");
    expect(t).toContain("Amazon listing price");
    expect(/\bVerified\b/.test(t)).toBe(false);
    expect(/\ball verified\b/i.test(t)).toBe(false);
    expect(q(c, "ol[aria-label='Ranked products']")).not.toBeNull();
  });

  it("unrankable: friendly reasons, no number, no price invented", async () => {
    const { c } = await panel();
    await submit(c);
    const un = qa(c, ".metric-row-unrankable");
    expect(un.length).toBe(2);
    const t = un.map((x) => x.textContent).join(" | ");
    expect(t).toContain("No usable price for this product (missing, unreadable, out of stock or too old).");
    expect(t).not.toMatch(/USD|currenc/i);
    expect(t).not.toContain("No price available");
    expect(t).toContain("Not rankable");
    for (const row of un) expect(row.textContent).not.toMatch(/\d/);
  });

  it("zero denominator is explained", async () => {
    const { c } = await panel();
    await choose(c, "metric-numerator", "magnesium_mg");
    await choose(c, "metric-denominator", "sodium_mg");
    await submit(c);
    expect(c.textContent).toContain("dividing by zero");
    expect(c.textContent).toContain("Weakest operand");
  });

  it("empty (no priced products) state shows the notice and a status line", async () => {
    const empty: MetricRankingResponse = {
      ...sampleMetricRanking(SID, "magnesium_mg", "price", "higher_is_better"),
      ranked: [], unrankable: [], counts: { ranked: 0, unrankable: 0, total: 0 },
      notices: [{ code: "no_priced_products", message: "x" }],
    };
    const { c } = await panel({ getMetricRanking: vi.fn(async () => ok(empty)) as MR });
    await submit(c);
    expect(q(c, "[role=status]")!.textContent).toContain("No products could be ranked");
    expect(c.textContent).toContain("usable price (in stock, current and in USD)");
    expect(c.textContent).not.toMatch(/have a price|have no price|no products? (in this search )?(have|has) a price/i);
    expect(c.textContent).not.toMatch(/\bno price\b/i);
    expect(q(c, "ol")).toBeNull();
  });

  it("results_truncated says only the first 100 products were considered, not that the page is short", async () => {
    const body: MetricRankingResponse = {
      ...sampleMetricRanking(SID, "magnesium_mg", "price", "higher_is_better"),
      notices: [{ code: "results_truncated", message: "server text" }],
    };
    const { c } = await panel({ getMetricRanking: vi.fn(async () => ok(body)) as MR });
    await submit(c);
    const notice = qa(c, ".metric-notices li").map((n) => n.textContent ?? "");
    expect(notice).toEqual(["Only the first 100 products of this search were considered for this ranking."]);
    expect(c.textContent).not.toContain("keep the page short");
    expect(c.textContent).not.toContain("server text");
  });

  it("other notices render (results_truncated, partial_nutrition)", async () => {
    const body: MetricRankingResponse = {
      ...sampleMetricRanking(SID, "magnesium_mg", "price", "higher_is_better"),
      notices: [{ code: "results_truncated", message: "t" }, { code: "partial_nutrition", message: "p" }],
    };
    const { c } = await panel({ getMetricRanking: vi.fn(async () => ok(body)) as MR });
    await submit(c);
    expect(qa(c, ".metric-notices li").length).toBe(2);
  });

  it("shows a polite 'Showing X of Y' line under each list only when the server limit hid entries", async () => {
    const base = sampleMetricRanking(SID, "magnesium_mg", "price", "higher_is_better");
    const { c: full } = await panel({ getMetricRanking: vi.fn(async () => ok(base)) as MR });
    await submit(full);
    expect(full.textContent).not.toContain("Showing");
    expect(qa(full, ".metric-showing").length).toBe(0);

    const limited: MetricRankingResponse = {
      ...base,
      counts: { ranked: 40, unrankable: 3, total: 43 },
    };
    const { c } = await panel({ getMetricRanking: vi.fn(async () => ok(limited)) as MR });
    await submit(c);
    const lines = qa(c, ".metric-showing").map((n) => n.textContent);
    expect(lines).toEqual([
      `Showing ${base.ranked.length} of 40 ranked products.`,
      `Showing ${base.unrankable.length} of 3 products that are not rankable.`,
    ]);
    expect(c.textContent).not.toMatch(/\bVerified\b/);
  });

  it("ranking error shows an alert; registry error shows alert with retry", async () => {
    const a = await panel({ getMetricRanking: vi.fn(async () => ({ kind: "network_error", reason: "offline" }) as ApiOutcome<never>) });
    await submit(a.c);
    expect(q(a.c, "[role=alert]")!.textContent).toContain("could not be loaded");
    let n = 0;
    const b = await panel({
      getMetricRegistry: vi.fn(async () => (n++ === 0 ? ({ kind: "network_error", reason: "timeout" } as ApiOutcome<never>) : ok(sampleMetricRegistry()))),
    });
    expect(q(b.c, "[role=alert]")).not.toBeNull();
    expect(q(b.c, "form")).toBeNull();
    await act(async () => { (q(b.c, "[role=alert] button") as HTMLButtonElement).click(); });
    await act(async () => { await Promise.resolve(); });
    expect(q(b.c, "form")).not.toBeNull();
  });

  it("identical numerator and denominator disables submit with a hint", async () => {
    const { c, ranking } = await panel();
    await choose(c, "metric-numerator", "protein_g");
    await choose(c, "metric-denominator", "protein_g");
    const btn = q(c, "form button[type=submit]") as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    expect(btn.getAttribute("aria-describedby")).toBe("metric-same-hint");
    expect(ranking).not.toHaveBeenCalled();
  });

  it("sample banner only when sample", async () => {
    const s = await panel({}, true);
    expect(s.c.textContent).toContain("Demo mode: nutrition values are real reference and label data; no marketplace prices are available");
    const l = await panel({}, false);
    expect(l.c.textContent).not.toContain("Demo mode");
    expect(l.c.textContent).not.toContain("synthetic");
  });

  it("escapes hostile titles and units (no markup injected) and builds no unsafe link", async () => {
    const base = sampleMetricRanking(SID, "magnesium_mg", "price", "higher_is_better");
    const evil = {
      ...base.ranked[0]!, unit: "<img src=x onerror=alert(1)> per USD",
      product: { ...base.ranked[0]!.product, title: "<script>alert(1)</script><b>x</b>", productUrl: "javascript:alert(1)", asin: null },
    };
    const { c } = await panel({ getMetricRanking: vi.fn(async () => ok({ ...base, ranked: [evil] })) as MR });
    await submit(c);
    expect(q(c, ".metric-results script")).toBeNull();
    expect(q(c, ".metric-results img")).toBeNull();
    expect(q(c, ".metric-results b")).toBeNull();
    expect(qa(c, "a").length).toBe(0);
    expect(c.textContent).toContain("<script>alert(1)</script>");
  });
});

describe("App integration", () => {
  it("panel appears with results; hidden when the client has no metric API; banner follows demo", async () => {
    const withApi = fakeClient({ getMetricRegistry: vi.fn(async () => ok(sampleMetricRegistry())) });
    const ctl = fakeController(doneState());
    const m = await mount({ client: withApi, controller: ctl, demo: false });
    expect(q(m.container, ".metric-panel")).not.toBeNull();
    expect(m.container.textContent).not.toContain("Demo mode");
    await m.unmount();

    const m2 = await mount({ client: fakeClient(), controller: fakeController(doneState()) });
    expect(q(m2.container, ".metric-panel")).toBeNull();
    await m2.unmount();

    const m3 = await mount({ client: createDemoClient(), controller: fakeController(doneState()), demo: true });
    expect(q(m3.container, ".metric-sample-banner")).not.toBeNull();
    await m3.unmount();
  });
});
