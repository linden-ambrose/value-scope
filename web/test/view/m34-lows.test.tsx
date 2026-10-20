// M34 M33-lows: L1 truncated notice, L3 per-reason empty-state texts with counts, L4 MetricSelect attributes.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MetricReasonCode, MetricRankingResponse, SearchNutrientsResponse } from "@valuescope/contracts";
import { sampleSummary } from "../../src/fixtures/sample";
import { emptyReasonText, metricReasonText } from "../../src/lib";
import { REASON_EXPLAINED } from "../../src/pages/ContentPages";
import { REGISTRY, doneState, fakeClient, fakeController, mount, ok } from "./helpers";
import { E1_SID, availability, e1Body, rankedItem, unrankableItem } from "../fixtures/e1";

let unmounters: Array<() => Promise<void>> = [];
afterEach(async () => { for (const u of unmounters) await u(); unmounters = []; });
const q = (c: HTMLElement, s: string) => c.querySelector(s) as HTMLElement | null;
const qa = (c: HTMLElement, s: string) => [...c.querySelectorAll(s)] as HTMLElement[];

async function page(path: string, body: MetricRankingResponse, avail: SearchNutrientsResponse) {
  const client = fakeClient({
    getMetricRanking: vi.fn(async () => ok(body)),
    getSearchNutrients: vi.fn(async () => ok(avail)),
    getMetricRegistry: vi.fn(async () => ok(REGISTRY)),
  });
  const r = await mount({ client, controller: fakeController(doneState({ search: sampleSummary(E1_SID, "whey") })), path });
  unmounters.push(r.unmount);
  return r;
}

const ALL_CODES: MetricReasonCode[] = [
  "no_nutrition_match", "nutrition_pending", "missing_numerator", "missing_denominator", "zero_denominator", "incompatible_basis",
  "incomparable_currency", "price_unavailable", "package_quantity_unverified", "unverifiable", "invalid_input",
];

describe("L3 per-reason empty-state explanations", () => {
  it("every existing reason code has its own text (no generic fallback), and the codes are unchanged", () => {
    expect(Object.keys(REASON_EXPLAINED).sort()).toEqual([...ALL_CODES].sort());
    const fallback = emptyReasonText("not_a_code", "magnesium", "sodium");
    const texts = ALL_CODES.map((c) => emptyReasonText(c, "magnesium", "sodium"));
    for (const t of texts) {
      expect(t).not.toBe(fallback);
      expect(t).not.toMatch(/verified/i);
      expect(t).not.toContain("both values on a usable label");
    }
    expect(new Set(texts).size).toBe(ALL_CODES.length);
    expect(emptyReasonText("missing_numerator", "magnesium", "sodium")).toContain("magnesium");
    expect(emptyReasonText("missing_denominator", "magnesium", "sodium")).toContain("sodium");
    expect(emptyReasonText("zero_denominator", "magnesium", "sodium")).toMatch(/^Sodium is printed as zero/);
    expect(emptyReasonText("price_unavailable", "a", "b")).toBe(metricReasonText("price_unavailable"));
  });

  it("renders a count and the specific text for each reason, with mixed reasons and no generic sentence", async () => {
    const body = e1Body([], [
      unrankableItem(1, ["no_nutrition_match"]), unrankableItem(2, ["no_nutrition_match"]), unrankableItem(3, ["missing_numerator"]),
      unrankableItem(4, ["missing_denominator"]), unrankableItem(5, ["zero_denominator"]), unrankableItem(6, ["incompatible_basis"]),
      unrankableItem(7, ["invalid_input"]), unrankableItem(8, ["nutrition_pending"]),
    ]);
    const { container } = await page("/search?q=whey&num=magnesium&den=sodium", body, availability([["protein", 2]], 8, 5));
    const empty = q(container, ".empty-state")!;
    const rows = qa(empty, ".reason-counts li").map((li) => [li.getAttribute("data-reason"), li.textContent]);
    expect(rows).toEqual([
      ["no_nutrition_match", `2 products: ${emptyReasonText("no_nutrition_match", "magnesium", "sodium")}`],
      ...["incompatible_basis", "invalid_input", "missing_denominator", "missing_numerator", "nutrition_pending", "zero_denominator"]
        .map((c) => [c, `1 product: ${emptyReasonText(c, "magnesium", "sodium")}`]),
    ]);
    expect(empty.textContent).toContain("None of the 8 products in this search could be ranked.");
    expect(empty.textContent).not.toContain("both values on a usable label");
    expect(empty.textContent).toContain("No usable sodium value on the label");
    expect(empty.textContent).toContain("Sodium is printed as zero");
  });

  it("a single shared reason gets a singular lead", async () => {
    const body = e1Body([], [unrankableItem(1, ["missing_denominator"]), unrankableItem(2, ["missing_denominator"])]);
    const { container } = await page("/search?q=whey&num=magnesium&den=sodium", body, availability([], 2, 2));
    expect(q(container, ".empty-state")!.textContent).toContain("None of the 2 products in this search could be ranked, for this reason:");
  });

  it("says when the counts cover only the unranked products returned", async () => {
    const body = e1Body([], [unrankableItem(1, ["missing_numerator"])], { counts: { ranked: 0, unrankable: 30, total: 30 } });
    const { container } = await page("/search?q=whey&num=magnesium&den=sodium", body, availability([], 30, 30));
    expect(q(container, ".empty-state")!.textContent).toContain("Counts cover the 1 of 30 unranked products returned.");
  });
});

describe("L1 truncated availability", () => {
  it("selectors and results say availability and ranking cover the first N of M products", async () => {
    const avail = availability([["magnesium", 40], ["sodium", 60]], 250, 70);
    expect(avail).toMatchObject({ consideredProducts: 100, truncated: true });
    const { container } = await page("/search?q=whey&num=magnesium&den=sodium", e1Body([rankedItem(1, 4)]), avail);
    const sel = q(container, '[data-truncated="selectors"]')!;
    expect(sel.textContent).toBe("This search has 250 products. Nutrient availability and rankings are based on the first 100 of them only.");
    expect(sel.closest(".metric-controls")).not.toBeNull();
    expect(q(container, '[data-truncated="results"]')?.textContent).toBe(sel.textContent);
  });
  it("is absent when not truncated", async () => {
    const { container } = await page("/search?q=whey&num=magnesium&den=sodium", e1Body([rankedItem(1, 4)]), availability([["magnesium", 4]], 10, 6));
    expect(q(container, "[data-truncated]")).toBeNull();
  });
  it("the empty state's no-label sentence names the considered set when truncated", async () => {
    const { container } = await page("/search?q=whey&num=magnesium&den=sodium", e1Body([], [unrankableItem(1, ["no_nutrition_match"])]), availability([], 300, 0));
    expect(container.textContent).toContain("None of the first 100 of 300 products in this search has a usable Nutrition Facts label yet");
  });
});

describe("L4 MetricSelect input", () => {
  it("has autocomplete=off and aria-autocomplete=list and keeps the combobox semantics", async () => {
    const { container } = await page("/search?q=whey", e1Body([]), availability([["magnesium", 4]]));
    for (const side of ["num", "den"]) {
      const f = q(container, `#${side}-filter`) as HTMLInputElement;
      expect(f.getAttribute("autocomplete")).toBe("off");
      expect(f.getAttribute("aria-autocomplete")).toBe("list");
      expect(f.getAttribute("role")).toBe("combobox");
      expect(f.getAttribute("aria-expanded")).toBe("true");
      expect(f.getAttribute("aria-controls")).toBe(`${side}-listbox`);
      expect(q(container, `#${side}-listbox`)?.getAttribute("role")).toBe("listbox");
    }
    // The product query input is still free of autocomplete affordances.
    const query = q(container, "#query-input") as HTMLInputElement;
    expect(query.getAttribute("autocomplete")).toBe("off");
    expect(query.hasAttribute("aria-autocomplete")).toBe(false);
  });
});
