// M33 client additions: GET /api/searches/{id}/nutrients and the optional `label` on GET /api/products/{id}.
import { describe, expect, it, vi } from "vitest";
import { createApiClient, isProductId, isSearchId } from "../../src/api/client";

const SID = "srch_AAAAAAAAAAAAAAAAAAAA";
const PID = "asin:US:B000000001";
const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
function setup(res: Response[]) {
  const calls: string[] = [];
  const fetchFn = vi.fn(async (url: string | URL | Request) => { calls.push(String(url)); return res.shift()!; });
  return { calls, client: createApiClient({ baseUrl: "https://api.test", fetch: fetchFn as unknown as typeof fetch }) };
}
const product = (extra: Record<string, unknown> = {}) => ({
  product: { productId: PID, title: "t" }, price: { amountMinor: null }, nutrition: null, nutritionFacts: null, priceHistory: [], ...extra,
});
const LABEL = {
  state: "label_usable", eligible: true, reasons: [], warnings: ["variant_discrepancy:flavor"], verified: false, offerLink: "not_linked",
  serving: { amount: 30, unit: "g", householdText: "1 scoop", servingsPerContainer: null }, basis: "per_serving",
  nutrients: [{ key: "protein", state: "present", amount: 24, unit: "g", originalName: null, originalValue: 24, originalUnit: "g", approximate: false, reason: null }],
};

describe("getSearchNutrients", () => {
  it("GETs the nutrients route and accepts the frozen shape", async () => {
    const body = { searchId: SID, totalProducts: 4, eligibleProducts: 2, consideredProducts: 4, truncated: false, nutrients: [{ key: "protein", products: 2 }] };
    const { client, calls } = setup([json(body)]);
    const o = await client.getSearchNutrients!(SID);
    expect(o).toMatchObject({ kind: "ok", body });
    expect(calls).toEqual([`https://api.test/api/searches/${SID}/nutrients`]);
  });
  it("rejects bad ids before any request and bad shapes as bad_response", async () => {
    const { client, calls } = setup([json({ searchId: SID, totalProducts: 1, eligibleProducts: 1, consideredProducts: 1, truncated: false, nutrients: [{ key: "Bad Key", products: 1 }] })]);
    expect(await client.getSearchNutrients!("nope")).toEqual({ kind: "network_error", reason: "bad_response" });
    expect(calls).toEqual([]);
    expect(await client.getSearchNutrients!(SID)).toEqual({ kind: "network_error", reason: "bad_response" });
  });
});

describe("getProduct with label", () => {
  it("accepts a product without label and with a valid label", async () => {
    const { client } = setup([json(product()), json(product({ label: LABEL }))]);
    expect((await client.getProduct(PID)).kind).toBe("ok");
    const o = await client.getProduct(PID);
    expect(o.kind === "ok" && o.body.label?.verified).toBe(false);
  });
  it("rejects a label claiming verified, an unknown state or a malformed nutrient", async () => {
    for (const bad of [{ ...LABEL, verified: true }, { ...LABEL, state: "ocr_ok" }, { ...LABEL, nutrients: [{ key: "protein", state: "present", amount: "24" }] }]) {
      const { client } = setup([json(product({ label: bad }))]);
      expect(await client.getProduct(PID)).toEqual({ kind: "network_error", reason: "bad_response" });
    }
  });
  it("route id validators", () => {
    expect(isSearchId(SID)).toBe(true);
    expect(isSearchId("srch_x")).toBe(false);
    expect(isProductId(PID)).toBe(true);
    expect(isProductId("../../etc")).toBe(false);
  });
});
