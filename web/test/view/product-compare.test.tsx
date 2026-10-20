// M33 /product/:id (A5) and /compare (A6).
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "preact/test-utils";
import type { GetProductResponse, ProductLabelView, ProductNutrientView, ProductId } from "@valuescope/contracts";
import type { ApiOutcome } from "../../src/types";
import { groupOf } from "../../src/product/groups";
import { REGISTRY, fakeClient, fakeController, flush, mount, ok } from "./helpers";
import { E1_SID, e1Body, pid, rankedItem, unrankableItem } from "../fixtures/e1";

let unmounters: Array<() => Promise<void>> = [];
afterEach(async () => { for (const u of unmounters) await u(); unmounters = []; });
const qa = (c: HTMLElement, s: string) => [...c.querySelectorAll(s)] as HTMLElement[];

const nut = (key: string, state: ProductNutrientView["state"], amount: number | null, unit: ProductNutrientView["unit"] = "mg"): ProductNutrientView =>
  ({ key, state, amount, unit: amount === null ? null : unit, originalName: key === "mystery_x" ? "Mystery blend" : null, originalValue: amount, originalUnit: null, approximate: false, reason: null });

function label(over: Partial<ProductLabelView> = {}): ProductLabelView {
  return {
    state: "label_usable", eligible: true, reasons: [], warnings: ["variant_discrepancy:flavor"], verified: false, offerLink: "not_linked",
    serving: { amount: 30, unit: "g", householdText: "1 scoop", servingsPerContainer: null }, basis: "per_serving",
    nutrients: [
      nut("protein", "present", 24, "g"), nut("energy", "present", 120, "kcal"), nut("magnesium", "present", 80),
      nut("sodium", "zero", 0), nut("calcium", "unavailable", null), nut("iron", "invalid", null), nut("epa", "present", 10),
      nut("vitamin_d", "present", 5, "ug"), nut("mystery_x", "unmapped", null),
    ],
    ...over,
  };
}
function product(n: number, l: ProductLabelView | undefined): GetProductResponse {
  const id = pid(n) as ProductId;
  return {
    product: { productId: id, marketplace: "US", asin: null, identityConfidence: "high", title: `Test product ${n}`, brand: "Test Brand", imageUrl: null, productUrl: null, page: 1, position: n },
    price: { amountMinor: 1999, currency: "USD" as never, listPriceMinor: null, availability: "in_stock", state: "verified", observedAt: null, freshness: "fresh" },
    nutrition: null, nutritionFacts: null, priceHistory: [],
    ...(l === undefined ? {} : { label: l }),
  };
}
async function at(path: string, products: Record<string, GetProductResponse>, rank = e1Body([rankedItem(1, 4), rankedItem(2, 2)], [unrankableItem(3, ["no_nutrition_match"])])) {
  const getProduct = vi.fn(async (id: string) => (products[id] !== undefined ? ok(products[id]!) : ({ kind: "api_error", status: 404, retryAfterMs: null, error: { code: "not_found", message: "Not found.", retryable: false, requestId: "r", retry: null } } as ApiOutcome<never>)));
  const getMetricRanking = vi.fn(async (_id: string, _q: unknown) => ok(rank));
  const client = fakeClient({ getProduct, getMetricRanking, getMetricRegistry: vi.fn(async () => ok(REGISTRY)) });
  const r = await mount({ client, controller: fakeController(), path });
  unmounters.push(r.unmount);
  return { ...r, getProduct, getMetricRanking };
}

describe("product page (A5)", () => {
  it("summary first, label provenance, OCR unverified wording, warnings, no price shown", async () => {
    const { container } = await at(`/product/${encodeURIComponent(pid(1))}`, { [pid(1)]: product(1, label()) });
    const main = container.querySelector("main")!;
    expect(main.querySelector(".product-summary h1")?.textContent).toBe("Test product 1");
    expect(main.textContent).toContain("Unverified (read from label image)");
    expect(main.textContent).toContain("OCR");
    expect(main.textContent).toContain("not linked to a specific offer");
    expect(main.textContent).toContain("Values are per serving (serving: 1 scoop, 30 g), as printed.");
    expect(main.textContent).toContain("different flavor");
    expect(main.textContent).toContain("2 nutrients are missing or unreadable");
    expect(main.textContent).not.toMatch(/\$19\.99|\bVerified\b/);
    expect(main.querySelector(".product-img-placeholder")).not.toBeNull();
  });

  it("summary shows the ASIN and up to 6 key measurements; full breakdown is collapsed by default", async () => {
    const p = product(1, label());
    const withAsin = { ...p, product: { ...p.product, asin: "B0TESTASIN" as never } };
    const { container } = await at(`/product/${encodeURIComponent(pid(1))}`, { [pid(1)]: withAsin });
    expect(container.querySelector('[data-testid="asin"]')?.textContent).toBe("B0TESTASIN");
    const keys = qa(container, ".key-measures li").map((li) => li.getAttribute("data-key"));
    expect(keys).toEqual(["energy", "protein", "sodium", "magnesium", "epa", "vitamin_d"]);
    expect(keys.length).toBeLessThanOrEqual(6);
    expect(container.querySelector('.key-measures li[data-key="sodium"]')?.textContent).toContain("0 mg");
    expect(container.querySelector('.key-measures li[data-key="calcium"]')).toBeNull(); // missing never summarised as a value
    const details = container.querySelector("details.breakdown") as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.querySelector("summary")?.textContent).toContain("full nutrient breakdown");
    expect(details.querySelector("#nutrient-filter")).not.toBeNull();
    const noAsin = await at(`/product/${encodeURIComponent(pid(2))}`, { [pid(2)]: product(2, label()) });
    expect(noAsin.container.querySelector('[data-testid="asin"]')).toBeNull();
  });

  it("grouped tables via the presentation map; unknown keys go to Other; missing is not zero; searchable", async () => {
    const { container } = await at(`/product/${encodeURIComponent(pid(1))}`, { [pid(1)]: product(1, label()) });
    const groups = qa(container, "table.nutrient-table").map((t) => t.getAttribute("data-group"));
    expect(groups).toEqual(["macros", "fats", "vitamins", "minerals", "other"]);
    expect(groupOf("mystery_x")).toBe("other");
    const row = (k: string) => container.querySelector(`tr[data-key="${k}"]`)!;
    expect(row("magnesium").closest("table")?.getAttribute("data-group")).toBe("minerals");
    expect(row("magnesium").textContent).toContain("80 mg");
    expect(row("sodium").textContent).toContain("0 mg");
    expect(row("calcium").textContent).toContain("not on the label");
    expect(row("calcium").textContent).toContain("Missing, not zero");
    expect(row("iron").textContent).toContain("unreadable");
    expect(row("mystery_x").textContent).toContain("Mystery blend");
    expect(qa(container, "table.nutrient-table th[scope=col]").length).toBeGreaterThan(0);
    expect(qa(container, "table.nutrient-table tbody th[scope=row]").length).toBe(9);
    const f = container.querySelector("#nutrient-filter") as HTMLInputElement;
    f.value = "vit";
    await act(async () => { f.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(qa(container, "tbody tr").map((r) => r.getAttribute("data-key"))).toEqual(["vitamin_d"]);
    expect(container.textContent).toContain("1 of 9 nutrients shown.");
  });

  it("no label: explains it is not ranked and lists no database nutrients", async () => {
    const p = { ...product(2, undefined), nutrients: [nut("protein", "present", 9, "g")] };
    const { container } = await at(`/product/${encodeURIComponent(pid(2))}`, { [pid(2)]: p });
    expect(container.textContent).toContain("No label evidence is stored for this product.");
    expect(container.textContent).toContain("Not ranked: no usable label.");
    expect(container.querySelector("table.nutrient-table")).toBeNull();
    const u = await at(`/product/${encodeURIComponent(pid(3))}`, { [pid(3)]: product(3, label({ state: "label_unusable", eligible: false, reasons: ["ocr_low_confidence"], warnings: [], nutrients: [], serving: null, basis: null })) });
    expect(u.container.textContent).toContain("could not be read reliably");
    expect(u.container.textContent).toContain("read with low confidence");
  });

  it("invalid id: not found without any request; 404 says not found", async () => {
    const a = await at("/product/not-a-real-id", {});
    expect(a.getProduct).not.toHaveBeenCalled();
    expect(a.container.querySelector("main h1")?.textContent).toBe("Product not found");
    const b = await at(`/product/${encodeURIComponent(pid(9))}`, {});
    expect(b.container.querySelector("main h1")?.textContent).toBe("Product not found");
  });
});

describe("compare page (A6)", () => {
  const per100 = (): ProductLabelView => ({ ...label(), basis: "per_100g", serving: null, warnings: [] });
  it("shows the ratio from E1 for this search, chosen nutrients by default, all on toggle, and flags basis differences", async () => {
    const path = `/compare?search=${E1_SID}&ids=${encodeURIComponent([pid(1), pid(2), pid(3), pid(7)].join(","))}&num=magnesium&den=sodium`;
    const { container, getMetricRanking } = await at(path, {
      [pid(1)]: product(1, label()), [pid(2)]: product(2, per100()), [pid(3)]: product(3, label()), [pid(7)]: product(7, label()),
    });
    expect(getMetricRanking.mock.calls[0]![0]).toBe(E1_SID);
    expect(getMetricRanking.mock.calls[0]![1]).toMatchObject({ numerator: "magnesium", denominator: "sodium" });
    const cols = qa(container, ".compare-table thead th a").map((t) => t.textContent);
    expect(cols).toEqual(["Test product 1", "Test product 2", "Test product 3", "Test product 7"]);
    const ratioRow = qa(container, ".compare-table tbody tr")[0]!;
    const cells = qa(ratioRow, "td").map((t) => t.textContent);
    expect(cells[0]).toBe("#1 4 mg per mg");
    expect(cells[2]).toContain("Not ranked");
    expect(cells[3]).toBe("Not part of this search");
    expect(container.querySelector('[data-testid="basis-warning"]')?.textContent).toContain("not converted");
    const keys = () => qa(container, ".compare-table tbody tr[data-key]").map((r) => r.getAttribute("data-key"));
    expect(keys().sort()).toEqual(["magnesium", "sodium"]);
    const toggle = container.querySelector(".switch input") as HTMLInputElement;
    await act(async () => { toggle.click(); });
    expect(keys().length).toBe(9);
  });

  it("at most 4 products; nothing to compare without a valid search id", async () => {
    const ids = [1, 2, 3, 4, 5].map(pid).join(",");
    const all = Object.fromEntries([1, 2, 3, 4, 5].map((n) => [pid(n), product(n, label())]));
    const { container, getProduct } = await at(`/compare?search=${E1_SID}&ids=${encodeURIComponent(ids)}&num=magnesium&den=sodium`, all);
    await flush();
    expect(getProduct).toHaveBeenCalledTimes(4);
    expect(container.textContent).toContain("Only the first 4 products are compared.");
    const bad = await at(`/compare?search=nope&ids=${encodeURIComponent(pid(1))}`, all);
    expect(bad.container.textContent).toContain("Nothing to compare yet");
    expect(bad.getProduct).not.toHaveBeenCalled();
  });
});
