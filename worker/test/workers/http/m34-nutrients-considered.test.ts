// M34: the nutrients route considers EXACTLY the metrics route's product set (MATERIALISE_INPUT_SQL order, MAX_METRIC_PRODUCTS cap).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SearchNutrientsResponse } from "@valuescope/contracts";
import { ingestLabelBundle } from "../../../src/db/label-ingest";
import { readSearchNutrientInputs } from "../../../src/db/label-view-read";
import { MAX_METRIC_PRODUCTS, readMetricInputs } from "../../../src/db/metric-read";
import { harness, openPeriod, rawDb, seedSearch } from "./http-fixtures";
import { addProduct, addToSearch, bundle, clock, LABEL_IDS, resetM29 } from "./m29-fixtures";

let fetchSpy: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  await resetM29();
  await openPeriod();
  fetchSpy = vi.spyOn(globalThis, "fetch");
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

const nutrients = async (id: string): Promise<SearchNutrientsResponse> => {
  const r = await harness().call(`/api/searches/${id}/nutrients`, {});
  expect(r.status).toBe(200);
  return (await r.json()) as SearchNutrientsResponse;
};

async function seed(fillers: number): Promise<string> {
  const fill = Array.from({ length: fillers }, (_, i) => `asin:US:B0M34F${String(i).padStart(4, "0")}`);
  for (const id of [...fill, ...LABEL_IDS]) await addProduct(id, 1000, 500);
  const sid = await seedSearch({ blob: false, status: "complete", query: "m34 considered" });
  await addToSearch(sid, [...fill, ...LABEL_IDS]); // label products sit LAST in metrics order, but sort FIRST by id
  await ingestLabelBundle(rawDb, clock, bundle());
  return sid;
}

describe("GET /api/searches/{id}/nutrients considered set (M34)", () => {
  it("over the cap: same product ids as the metrics route, including ids that sort first but fall outside metrics order", async () => {
    const fillers = MAX_METRIC_PRODUCTS - 4; // positions 97..100 = P1..P4 are in; P5..P9 (positions 101..105) are out
    const sid = await seed(fillers);
    const m = await readMetricInputs(rawDb, sid);
    const n = await readSearchNutrientInputs(rawDb, sid);
    expect(m?.truncated).toBe(true);
    expect(n.inputs?.truncated).toBe(true);
    const metricIds = new Set(m!.items.map((i) => i.product.identity.productId as string));
    expect(metricIds.size).toBe(MAX_METRIC_PRODUCTS);
    const expected = LABEL_IDS.filter((id) => metricIds.has(id)).sort();
    expect(expected).toEqual(LABEL_IDS.slice(0, 4).sort());
    expect([...n.inputs!.labels.keys()].sort()).toEqual(expected);
    expect([...m!.labels.keys()].sort()).toEqual(expected);

    const b = await nutrients(sid);
    expect(b.totalProducts).toBe(fillers + LABEL_IDS.length);
    expect(b.consideredProducts).toBe(MAX_METRIC_PRODUCTS);
    expect(b.truncated).toBe(true);
    expect(b.eligibleProducts).toBe(4);
  });

  it("at or under the cap: not truncated, considered equals total, all label products counted", async () => {
    const sid = await seed(MAX_METRIC_PRODUCTS - LABEL_IDS.length);
    const b = await nutrients(sid);
    expect(b.totalProducts).toBe(MAX_METRIC_PRODUCTS);
    expect(b.consideredProducts).toBe(MAX_METRIC_PRODUCTS);
    expect(b.truncated).toBe(false);
    expect(b.eligibleProducts).toBe(5);
    const m = await readMetricInputs(rawDb, sid);
    expect(m?.truncated).toBe(false);
  });

  it("a search_products row without a products row: consideredProducts is the considered set size, no crash", async () => {
    const sid = await seed(3);
    // FK constraints forbid a real orphan row, so the total-count statement is made to count one extra search_products row.
    const orphanDb = {
      prepare: (sql: string) => {
        const st = rawDb.prepare(sql);
        if (!sql.includes("AS total")) return st;
        return { bind: (...a: unknown[]) => ({ first: async () => {
          const r = await st.bind(...a).first<{ total: number }>();
          return r === null ? null : { ...r, total: r.total + 1 };
        } }) };
      },
      batch: rawDb.batch.bind(rawDb),
    } as unknown as typeof rawDb;
    const r = await harness({}, orphanDb).call(`/api/searches/${sid}/nutrients`, {});
    expect(r.status).toBe(200);
    const b = (await r.json()) as SearchNutrientsResponse;
    const m = await readMetricInputs(rawDb, sid);
    expect(b.totalProducts).toBe(3 + LABEL_IDS.length + 1);
    expect(b.consideredProducts).toBe(m!.items.length);
    expect(b.consideredProducts).toBe(3 + LABEL_IDS.length);
    expect(b.truncated).toBe(m!.truncated);
    expect(b.truncated).toBe(false);
  });
});
