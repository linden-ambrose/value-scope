// M33 /search: selectors from registry + availability, E1-only rankings, cards/table, direction, load more, Apply-only filters,
// empty explanations without metric switching, compare (max 4, one search) and URL state.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "preact/test-utils";
import type { MetricRankingQuery, MetricRankingResponse, SearchNutrientsResponse } from "@valuescope/contracts";
import type { ApiClient, ApiOutcome } from "../../src/types";
import { sampleSummary } from "../../src/fixtures/sample";
import { buildOptionGroups } from "../../src/search/options";
import { parseSearchUrl, serializeSearchUrl, type SearchUrlState } from "../../src/search/url-state";
import { compareReduce, EMPTY_COMPARE } from "../../src/compare/store";
import { readRecentNutrients, rememberNutrients } from "../../src/site/storage";
import { emptyReasonText, metricNoticeText, metricReasonText } from "../../src/lib";
import { REGISTRY, doneState, fakeClient, fakeController, flush, mount, ok } from "./helpers";
import { E1_SID, availability, e1Body, pid, rankedItem, unrankableItem } from "../fixtures/e1";

let unmounters: Array<() => Promise<void>> = [];
afterEach(async () => { for (const u of unmounters) await u(); unmounters = []; });
const q = (c: HTMLElement, s: string) => c.querySelector(s) as HTMLElement | null;
const qa = (c: HTMLElement, s: string) => [...c.querySelectorAll(s)] as HTMLElement[];

type RankFn = (query: MetricRankingQuery) => MetricRankingResponse | ApiOutcome<MetricRankingResponse>;

async function page(path: string, opts: {
  rank?: RankFn; avail?: SearchNutrientsResponse | null; registryFails?: boolean; client?: Partial<ApiClient>;
  storage?: { getItem(k: string): string | null; setItem(k: string, v: string): void } | null;
} = {}) {
  const rank = opts.rank ?? (() => e1Body([rankedItem(1, 4), rankedItem(2, 2)]));
  const getMetricRanking = vi.fn(async (_id: string, query: MetricRankingQuery) => {
    const r = rank(query);
    return ("kind" in r ? r : ok(r)) as ApiOutcome<MetricRankingResponse>;
  });
  const getSearchNutrients = vi.fn(async () => ok(opts.avail ?? availability([["magnesium", 4], ["sodium", 6], ["epa", 2]])));
  const getMetricRegistry = vi.fn(async () => (opts.registryFails === true ? { kind: "network_error", reason: "offline" } as const : ok(REGISTRY)));
  const client = fakeClient({ getMetricRanking, getSearchNutrients, getMetricRegistry, ...opts.client });
  const ctl = fakeController(doneState({ search: sampleSummary(E1_SID, "whey") }));
  const r = await mount({ client, controller: ctl, path, storage: opts.storage ?? null });
  unmounters.push(r.unmount);
  return { ...r, getMetricRanking, getSearchNutrients, ctl };
}
const click = async (el: HTMLElement | null) => { expect(el).not.toBeNull(); await act(async () => { el!.click(); }); await flush(); };
const option = (c: HTMLElement, side: "num" | "den", key: string) => q(c, `#${side}-listbox [role="option"][data-key="${key}"]`);
const openFilters = async (c: HTMLElement) => {
  const t = q(c, "button.filters-toggle")!;
  expect(t.getAttribute("aria-expanded")).toBe("false");
  expect(q(c, "#filters-panel")).toBeNull(); // collapsed by default
  await click(t);
  expect(t.getAttribute("aria-expanded")).toBe("true");
};
const cards = (c: HTMLElement) => qa(c, ".result-card").map((e) => e.getAttribute("data-product-id"));

describe("selectors (A3)", () => {
  it("are expanded after a search, built from the registry and availability, and never offer price or net mass", async () => {
    const { container } = await page("/search?q=whey");
    const lb = q(container, "#num-listbox")!;
    expect(lb.getAttribute("role")).toBe("listbox");
    const groups = qa(lb, '[role="group"]').map((g) => g.querySelector(".metric-group-label")?.textContent);
    expect(groups[0]).toBe("Available in this search");
    const firstKeys = qa(lb, '[role="group"]')[0]!.querySelectorAll('[role="option"]');
    expect([...firstKeys].map((o) => o.getAttribute("data-key"))).toEqual(["magnesium", "sodium", "epa"]);
    expect(lb.textContent).toContain("4 with label data");
    expect(q(container, '[data-key="price"]')).toBeNull();
    expect(q(container, '[data-key="net_mass_g"]')).toBeNull();
    // Browse all reveals every registry nutrient (still without price / net mass).
    const browse = qa(container, "button").find((b) => b.textContent === "Browse all nutrients" && b.closest(".metric-select")?.querySelector("#num-filter"));
    await click(browse!);
    const all = qa(q(container, "#num-listbox")!, '[role="option"]').map((o) => o.getAttribute("data-key"));
    expect(all.sort()).toEqual(REGISTRY.nutrients.map((n) => n.key).sort());
    // ARIA combobox pattern on the filter input.
    const filter = q(container, "#num-filter") as HTMLInputElement;
    expect(filter.getAttribute("role")).toBe("combobox");
    expect(filter.getAttribute("aria-controls")).toBe("num-listbox");
    expect(q(container, 'label[for="num-filter"]')).not.toBeNull();
  });

  it("option groups: available, then recents, then preset operands; unknown and hidden keys dropped", () => {
    const g = buildOptionGroups(REGISTRY, availability([["sodium", 3], ["unknown_x", 9], ["price", 5]]), ["epa", "sodium", "net_mass_g"]);
    expect(g.map((x) => x.id)).toEqual(["available", "recent", "common", "all"]);
    expect(g[0]!.options.map((o) => o.key)).toEqual(["sodium"]);
    expect(g[1]!.options.map((o) => o.key)).toEqual(["epa"]);
    expect(g[2]!.options.map((o) => o.key)).toEqual(["protein", "magnesium", "energy"]);
    expect(g[3]!.options.some((o) => o.key === "price" || o.key === "net_mass_g")).toBe(false);
  });

  it("no ranking is requested until both are chosen; then any pair (EPA per DHA) goes to E1 as chosen", async () => {
    const { container, getMetricRanking } = await page("/search?q=whey");
    await click(option(container, "num", "epa"));
    expect(getMetricRanking).not.toHaveBeenCalled();
    expect(q(container, ".result-card")).toBeNull();
    const filter = q(container, "#den-filter") as HTMLInputElement;
    filter.value = "dh";
    await act(async () => { filter.dispatchEvent(new Event("input", { bubbles: true })); });
    await click(option(container, "den", "dha"));
    expect(getMetricRanking).toHaveBeenCalledTimes(1);
    expect(getMetricRanking.mock.calls[0]![0]).toBe(E1_SID);
    expect(getMetricRanking.mock.calls[0]![1]).toEqual({ numerator: "epa", denominator: "dha", direction: "higher_is_better", limit: 100 });
    expect(window.location.search).toBe("?q=whey&num=epa&den=dha");
  });

  it("keyboard: arrow keys and Enter choose an option; the other side's nutrient is disabled", async () => {
    const { container } = await page("/search?q=whey&num=magnesium");
    const filter = q(container, "#den-filter") as HTMLInputElement;
    await act(async () => { filter.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    const active = filter.getAttribute("aria-activedescendant")!;
    expect(q(container, `#${active}`)?.getAttribute("data-key")).toBe("sodium");
    expect(option(container, "den", "magnesium")?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => { filter.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await flush();
    expect(window.location.search).toBe("?q=whey&num=magnesium&den=sodium");
  });

  it("registry failure shows an alert with retry; unknown nutrients in a link are not used", async () => {
    const a = await page("/search?q=whey", { registryFails: true });
    expect(a.container.textContent).toContain("The nutrient list could not be loaded");
    expect(qa(a.container, "button").some((b) => b.textContent === "Try again")).toBe(true);
    const b = await page("/search?q=whey&num=bogus_nutrient&den=sodium");
    expect(b.getMetricRanking).not.toHaveBeenCalled();
    expect(b.container.textContent).toContain("not recognised");
  });
});

describe("results come only from E1 (A3, A4, A9)", () => {
  it("renders the server's values and order verbatim; never computes a ratio from operand amounts", async () => {
    // amounts 10 / 5 would give 2; the server says 7.25 and that is what is shown.
    const { container } = await page("/search?q=whey&num=magnesium&den=sodium", {
      rank: () => e1Body([rankedItem(1, 7.25, {}, [10, 5]), rankedItem(2, 9, {}, [1, 1])]),
    });
    expect(qa(container, ".value-number").map((e) => e.textContent)).toEqual(["7.25", "9"]);
    expect(qa(container, ".rank-badge").map((e) => e.textContent)).toEqual(["#1", "#2"]);
    expect(container.textContent).toContain("Magnesium: 10 mg per serving");
    expect(container.textContent).toContain("Unverified (read from label image)");
    expect(container.textContent).not.toMatch(/\bVerified\b/);
  });

  it("unrankable items are never shown as ranked: no card, no rank, no value; reasons only", async () => {
    const { container } = await page("/search?q=whey&num=magnesium&den=sodium", {
      rank: () => e1Body([rankedItem(1, 3)], [unrankableItem(7, ["no_nutrition_match"]), unrankableItem(8, ["zero_denominator"])]),
    });
    expect(cards(container)).toEqual([pid(1)]);
    const rows = qa(container, ".unrankable-list li");
    expect(rows.map((r) => r.getAttribute("data-product-id"))).toEqual([pid(7), pid(8)]);
    for (const r of rows) expect(r.querySelector(".rank-badge, .value-number, input[type=checkbox]")).toBeNull();
    expect(rows[1]!.textContent).toContain(metricReasonText("zero_denominator"));
  });

  it("direction toggle sends lower_is_better and keeps the server's order", async () => {
    const { container, getMetricRanking } = await page("/search?q=whey&num=magnesium&den=sodium", {
      rank: (qy) => qy.direction === "lower_is_better"
        ? e1Body([rankedItem(2, 2), rankedItem(1, 4)].map((x, i) => ({ ...x, rank: i + 1 })), [], { metric: { ...e1Body([]).metric, direction: "lower_is_better" } })
        : e1Body([rankedItem(1, 4), rankedItem(2, 2)]),
    });
    expect(cards(container)).toEqual([pid(1), pid(2)]);
    await click(qa(container, "button").find((b) => b.textContent === "Lowest first")!);
    expect(getMetricRanking.mock.calls.at(-1)![1]).toMatchObject({ direction: "lower_is_better" });
    expect(cards(container)).toEqual([pid(2), pid(1)]);
    expect(window.location.search).toContain("dir=lower");
  });

  it("table view: thumbnails, scope headers, sortable columns; the rank header reverses via the API", async () => {
    const { container, getMetricRanking } = await page("/search?q=whey&num=magnesium&den=sodium&view=table", {
      rank: () => e1Body([rankedItem(1, 4, {}, [5, 1]), rankedItem(2, 2, {}, [20, 10])]),
    });
    const table = q(container, "table.results-table")!;
    expect(qa(table, "thead th").every((th) => th.getAttribute("scope") === "col")).toBe(true);
    expect(qa(table, "tbody th").every((th) => th.getAttribute("scope") === "row")).toBe(true);
    expect(qa(table, "tbody .thumb").length).toBe(2);
    const rowIds = () => qa(table, "tbody tr").map((r) => r.getAttribute("data-product-id"));
    const magnesiumHeader = qa(table, "thead th button").find((b) => b.textContent === "Magnesium")!;
    await click(magnesiumHeader);
    expect(rowIds()).toEqual([pid(1), pid(2)]); // 5 mg then 20 mg (ascending, display only)
    await click(magnesiumHeader);
    expect(rowIds()).toEqual([pid(2), pid(1)]);
    expect(magnesiumHeader.closest("th")?.getAttribute("aria-sort")).toBe("descending");
    expect(qa(table, "tbody strong").map((s) => s.textContent).sort()).toEqual(["2", "4"]);
    const calls = getMetricRanking.mock.calls.length;
    const rankHeader = qa(table, "thead th button")[0]!;
    await click(rankHeader); // first click: back to server order
    await click(qa(container, "table.results-table thead th button")[0]!); // second: reverse via the API
    expect(getMetricRanking.mock.calls.length).toBe(calls + 1);
    expect(getMetricRanking.mock.calls.at(-1)![1]).toMatchObject({ direction: "lower_is_better" });
  });

  it("load more reveals 24 at a time from the fetched results and records the page in the URL", async () => {
    const many = Array.from({ length: 30 }, (_, i) => rankedItem(i + 1, 100 - i));
    const { container, getMetricRanking } = await page("/search?q=whey&num=magnesium&den=sodium", {
      rank: () => e1Body(many, [], { counts: { ranked: 140, unrankable: 0, total: 140 }, notices: [{ code: "results_truncated", message: "x" }] }),
    });
    expect(cards(container).length).toBe(24);
    expect(container.textContent).toContain(metricNoticeText("results_truncated", ""));
    await click(qa(container, "button").find((b) => b.textContent === "Load more results")!);
    expect(cards(container).length).toBe(30);
    expect(window.location.search).toContain("page=2");
    expect(qa(container, "button").some((b) => b.textContent === "Load more results")).toBe(false);
    expect(getMetricRanking).toHaveBeenCalledTimes(1); // no refetch, no infinite scroll
  });

  it("ranking errors show an alert with a working retry", async () => {
    let fail = true;
    const { container, getMetricRanking } = await page("/search?q=whey&num=magnesium&den=sodium", {
      rank: () => (fail ? { kind: "network_error", reason: "offline" } : e1Body([rankedItem(1, 4)])),
    });
    expect(q(container, '.results-main [role="alert"]')?.textContent).toContain("could not be loaded");
    fail = false;
    await click(qa(container, ".results-main button").find((b) => b.textContent === "Try again")!);
    expect(getMetricRanking).toHaveBeenCalledTimes(2);
    expect(cards(container)).toEqual([pid(1)]);
  });

  it("hostile titles render as text", async () => {
    const evil = rankedItem(1, 4);
    const body = e1Body([{ ...evil, product: { ...evil.product, title: "<img src=x onerror=alert(1)>", imageUrl: "javascript:alert(1)" } }]);
    const { container } = await page("/search?q=whey&num=magnesium&den=sodium", { rank: () => body });
    expect(q(container, ".result-card img")).toBeNull();
    expect(q(container, ".card-title")?.textContent).toBe("<img src=x onerror=alert(1)>");
  });

  it("allowlisted images are hot-linked lazily with no referrer; others get a placeholder", async () => {
    const a = rankedItem(1, 4);
    const body = e1Body([{ ...a, product: { ...a.product, imageUrl: "https://m.media-amazon.com/images/I/x.jpg?tracking=1" } }, rankedItem(2, 3)]);
    const { container } = await page("/search?q=whey&num=magnesium&den=sodium", { rank: () => body });
    const img = q(container, ".result-card img") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe("https://m.media-amazon.com/images/I/x.jpg");
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(img.getAttribute("alt")).toBe("");
    expect(qa(container, ".product-img-placeholder").length).toBe(1);
  });
});

describe("empty explanations (A4)", () => {
  it("explain E1 reason counts and suggest available nutrients without switching the metric", async () => {
    const { container, getMetricRanking } = await page("/search?q=whey&num=magnesium&den=sodium", {
      rank: () => e1Body([], [unrankableItem(1, ["no_nutrition_match"]), unrankableItem(2, ["no_nutrition_match"]), unrankableItem(3, ["missing_denominator"])]),
      avail: availability([["protein", 3], ["energy", 2]]),
    });
    const empty = q(container, ".empty-state")!;
    expect(empty.textContent).toContain("No product could be ranked by magnesium per sodium");
    const counts = qa(empty, ".reason-counts li").map((li) => [li.getAttribute("data-reason"), li.textContent]);
    expect(counts[0]).toEqual(["no_nutrition_match", `2 products: ${emptyReasonText("no_nutrition_match", "magnesium", "sodium")}`]);
    expect(counts[1]).toEqual(["missing_denominator", `1 product: ${emptyReasonText("missing_denominator", "magnesium", "sodium")}`]);
    expect(counts[1]![1]).toContain("No usable sodium value");
    // L3: mixed reasons never get the old generic "both values on a usable label" sentence.
    expect(empty.textContent).not.toContain("both values on a usable label");
    expect(empty.textContent).toContain("a product can have more than one");
    expect(empty.textContent).toContain("Protein: 3 products");
    expect(empty.textContent).toContain("Calories: 2 products");
    expect(getMetricRanking).toHaveBeenCalledTimes(1);
    expect(window.location.search).toBe("?q=whey&num=magnesium&den=sodium");
    expect(q(container, ".metric-select-value")?.textContent).toContain("Magnesium (mg)");
  });

  it("a search with no label-eligible products says so", async () => {
    const { container } = await page("/search?q=whey&num=magnesium&den=sodium", {
      rank: () => e1Body([], [unrankableItem(1, ["no_nutrition_match"])]), avail: availability([], 5, 0),
    });
    expect(container.textContent).toContain("None of the 5 products in this search has a usable Nutrition Facts label yet");
  });
});

describe("filters (A4)", () => {
  it("apply only on Apply; thresholds act on E1 operand amounts; ranks unchanged; unsupported filters disabled", async () => {
    const { container, getMetricRanking } = await page("/search?q=whey&num=magnesium&den=sodium", {
      rank: () => e1Body([rankedItem(1, 4, {}, [200, 5]), rankedItem(2, 3, {}, [50, 10]), rankedItem(3, 2, {}, [null, 4])]),
    });
    await openFilters(container);
    const panel = q(container, "#filters-panel")!;
    expect(panel.getAttribute("role")).toBe("region");
    // Full-width panel ABOVE the results, not a sidebar.
    expect(panel.compareDocumentPosition(q(container, ".results-main")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(panel.closest(".results-layout")?.firstElementChild).toBe(panel);
    const min = q(container, "#f-nmin") as HTMLInputElement;
    min.value = "100";
    await act(async () => { min.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(cards(container)).toEqual([pid(1), pid(2), pid(3)]); // not applied yet
    expect(container.textContent).toContain("Changes are not applied until you press Apply");
    await act(async () => { (q(container, "#filters-panel form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await flush();
    expect(cards(container)).toEqual([pid(1)]); // missing amount never passes a threshold
    expect(qa(container, ".rank-badge").map((b) => b.textContent)).toEqual(["#1"]);
    expect(window.location.search).toContain("f.nmin=100");
    expect(q(container, "button.filters-toggle .count-badge")?.textContent).toBe("1 applied");
    expect(getMetricRanking).toHaveBeenCalledTimes(1);
    const disabled = qa(container, "#filters-panel fieldset[disabled] legend").map((l) => l.textContent);
    expect(disabled).toEqual(expect.arrayContaining(["Product form", "Dietary attributes", "Price range"]));
    expect(container.textContent).toContain("Not yet available");
  });

  it("rejects invalid input and min > max without applying", async () => {
    const { container } = await page("/search?q=whey&num=magnesium&den=sodium");
    await openFilters(container);
    const set = async (id: string, v: string) => {
      const el = q(container, id) as HTMLInputElement;
      el.value = v;
      await act(async () => { el.dispatchEvent(new Event("input", { bubbles: true })); });
    };
    await set("#f-nmin", "9");
    await set("#f-nmax", "1");
    await act(async () => { (q(container, "#filters-panel form") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(q(container, "#filters-panel [role=alert]")?.textContent).toContain("minimum cannot be larger");
    expect(window.location.search).not.toContain("f.");
  });
});

describe("compare (A6)", () => {
  const five = () => e1Body([1, 2, 3, 4, 5].map((n) => rankedItem(n, 10 - n)));
  it("at most 4; a bar links to /compare for this search; a new search clears the selection", async () => {
    const { container, ctl } = await page("/search?q=whey&num=magnesium&den=sodium", { rank: five });
    const boxes = () => qa(container, ".result-card input[type=checkbox]") as HTMLInputElement[];
    for (let i = 0; i < 4; i++) await click(boxes()[i]!);
    expect(boxes()[4]!.disabled).toBe(true);
    expect(container.textContent).toContain("4 of 4 selected");
    const link = q(container, ".compare-bar a") as HTMLAnchorElement;
    const href = new URL(link.getAttribute("href")!, "https://x");
    expect(href.pathname).toBe("/compare");
    expect(href.searchParams.get("search")).toBe(E1_SID);
    expect(href.searchParams.get("ids")!.split(",")).toEqual([pid(1), pid(2), pid(3), pid(4)]);
    // A different search id (new search) clears it.
    await ctl.set(doneState({ search: sampleSummary("srch_BBBBBBBBBBBBBBBBBBBB", "oats") }));
    expect(q(container, ".compare-bar")).toBeNull();
  });

  it("reducer: never mixes searches, caps at 4, toggles off", () => {
    let s = EMPTY_COMPARE;
    for (const n of [1, 2, 3, 4, 5]) s = compareReduce(s, { type: "toggle", searchId: "A", item: { productId: `p${n}`, title: "t" } });
    expect(s.items.map((i) => i.productId)).toEqual(["p1", "p2", "p3", "p4"]);
    s = compareReduce(s, { type: "toggle", searchId: "A", item: { productId: "p2", title: "t" } });
    expect(s.items.length).toBe(3);
    s = compareReduce(s, { type: "toggle", searchId: "B", item: { productId: "q1", title: "t" } });
    expect(s).toEqual({ searchId: "B", items: [{ productId: "q1", title: "t" }] });
    expect(compareReduce(s, { type: "search_changed", searchId: "C" }).items).toEqual([]);
    expect(compareReduce(s, { type: "search_changed", searchId: "B" })).toBe(s);
  });
});

describe("URL state (A7)", () => {
  it("round-trips q, num, den, dir, view, page and filters", () => {
    const full: SearchUrlState = {
      q: "magnesium supplement", num: "magnesium", den: "sodium", dir: "lower", view: "table", page: 3,
      filters: { nmin: 10, nmax: 500.5, dmin: null, dmax: 20 },
    };
    const href = serializeSearchUrl(full);
    expect(parseSearchUrl(href.slice("/search".length))).toEqual(full);
    expect(serializeSearchUrl(parseSearchUrl(""))).toBe("/search");
    const bad = parseSearchUrl("?num=price&den=net_mass_g&dir=up&view=grid&page=-1&f.nmin=abc");
    expect(bad).toMatchObject({ num: null, den: null, dir: null, view: "cards", page: 1, filters: { nmin: null } });
    expect(parseSearchUrl("?num=sodium&den=sodium").den).toBeNull();
  });

  it("a deep link restores selectors, direction, view, page and filters", async () => {
    const many = Array.from({ length: 30 }, (_, i) => rankedItem(i + 1, 100 - i, {}, [100, 10]));
    const { container, getMetricRanking } = await page("/search?q=whey&num=magnesium&den=sodium&dir=lower&view=table&page=2&f.dmin=5", {
      rank: () => e1Body(many),
    });
    expect(getMetricRanking.mock.calls[0]![1]).toEqual({ numerator: "magnesium", denominator: "sodium", direction: "lower_is_better", limit: 100 });
    expect(qa(container, ".metric-select-value strong").map((s) => s.textContent)).toEqual(["Magnesium (mg)", "Sodium (mg)"]);
    expect(qa(container, "table.results-table tbody tr").length).toBe(30);
    expect(q(container, "button.filters-toggle .count-badge")?.textContent).toBe("1 applied");
    await openFilters(container);
    expect((q(container, "#f-dmin") as HTMLInputElement).value).toBe("5");
    expect(q(container, '.seg-btn[aria-pressed="true"]')?.textContent).toBe("Table");
  });

  it("back/forward restores the previous metric", async () => {
    const { container, getMetricRanking } = await page("/search?q=whey&num=magnesium&den=sodium");
    await click(qa(container, "button").find((b) => b.textContent === "Swap top and bottom")!);
    expect(window.location.search).toBe("?q=whey&num=sodium&den=magnesium");
    window.history.back();
    await new Promise((r) => setTimeout(r, 20));
    await flush();
    expect(window.location.search).toBe("?q=whey&num=magnesium&den=sodium");
    expect(getMetricRanking.mock.calls.at(-1)![1]).toMatchObject({ numerator: "magnesium", denominator: "sodium" });
  });
});

describe("recently used nutrients (localStorage, try/catch)", () => {
  it("are remembered per browser and survive a throwing or corrupt storage", async () => {
    const mem = new Map<string, string>();
    const store = { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); } };
    await page("/search?q=whey&num=epa&den=dha", { storage: store });
    expect(readRecentNutrients(store)).toEqual(["epa", "dha"]);
    const throwing = { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); } };
    expect(readRecentNutrients(throwing)).toEqual([]);
    expect(() => rememberNutrients(["epa"], throwing)).not.toThrow();
    mem.set("valuescope.recentNutrients.v1", "{not json");
    expect(readRecentNutrients(store)).toEqual([]);
    mem.set("valuescope.recentNutrients.v1", JSON.stringify(["ok_key", "<script>", 5]));
    expect(readRecentNutrients(store)).toEqual(["ok_key"]);
    const { container } = await page("/search?q=whey", { storage: throwing });
    expect(q(container, "#num-listbox")).not.toBeNull();
  });
});

describe("filters panel toggle and consumer copy (Overseer fixes)", () => {
  it("toggles open and closed, Escape closes and returns focus; drawer only on small screens", async () => {
    const { container } = await page("/search?q=whey&num=magnesium&den=sodium");
    await openFilters(container);
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(q(container, "#filters-panel")).toBeNull();
    expect(document.activeElement).toBe(q(container, "button.filters-toggle"));
    const mm = vi.fn(() => ({ matches: true }));
    (window as unknown as { matchMedia: unknown }).matchMedia = mm;
    try {
      const m = await page("/search?q=whey&num=magnesium&den=sodium");
      await click(q(m.container, "button.filters-toggle"));
      const d = q(m.container, "#filters-panel")!;
      expect(d.getAttribute("role")).toBe("dialog");
      expect(d.getAttribute("aria-modal")).toBe("true");
    } finally {
      delete (window as unknown as { matchMedia?: unknown }).matchMedia;
    }
  });

  it("visible copy has no developer wording (server, API, E1, endpoint, fixture)", async () => {
    const body = e1Body([rankedItem(1, 4)], [unrankableItem(2, ["no_nutrition_match"])]);
    const { container } = await page("/search?q=whey&num=magnesium&den=sodium&view=table", { rank: () => body });
    await openFilters(container);
    expect(q(container, "caption")?.textContent).toBe("Magnesium per sodium, highest first");
    expect(container.textContent).not.toMatch(/\b(server|API|E1|endpoint|fixture)\b/i);
  });
});
