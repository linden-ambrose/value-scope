// M29 end to end on the local migrated D1: SYNTHETIC label bundle -> ingestLabelBundle -> D1 -> GET /api/searches/{id}/metrics (E1)
// and GET /api/searches/{id} (E2), plus GET /api/products/{id}. No network, no provider.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CurrencyCode, EpochMs, GetSearchResponse, MetricItemResult, MetricRankingResponse } from "@valuescope/contracts";
import { ingestLabelBundle } from "../../../src/db/label-ingest";
import { materialiseSearch, readMaterialisedResult } from "../../../src/db/nutrition";
import { DEFAULT_FRESHNESS_POLICY } from "../../../src/domain/freshness";
import { harness, openPeriod, rawDb, seedSearch, T0 } from "./http-fixtures";
import { addProduct, addProviderMatches, addToSearch, BARE, bundle, clock, LABEL_IDS, LEGACY, P, resetM29, USDA_ONLY } from "./m29-fixtures";

let SID = "";
let fetchSpy: ReturnType<typeof vi.spyOn>;
const ALL = [...LABEL_IDS, USDA_ONLY, LEGACY, BARE];

beforeEach(async () => {
  await resetM29();
  await openPeriod();
  fetchSpy = vi.spyOn(globalThis, "fetch");
  for (const id of ALL) await addProduct(id, 1000, 500); // every listing is priced and has a verified net mass (blocked anyway)
  await addProviderMatches();
  SID = await seedSearch({ blob: false, status: "complete", query: "m29 label gate" });
  await addToSearch(SID, ALL);
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  fetchSpy.mockRestore();
});

const metrics = async (q: string, h = harness()): Promise<MetricRankingResponse> => {
  const r = await h.call(`/api/searches/${SID}/metrics?${q}`, {});
  expect(r.status).toBe(200);
  return (await r.json()) as MetricRankingResponse;
};
const find = (b: MetricRankingResponse, id: string): MetricItemResult => [...b.ranked, ...b.unrankable].find((x) => x.productId === id) as MetricItemResult;
const codes = (b: MetricRankingResponse, id: string): string[] => find(b, id).reasons.map((r) => r.code);
const order = (b: MetricRankingResponse): string[] => b.ranked.map((x) => x.productId);
const INELIGIBLE = [P(6), P(7), P(8), P(9), USDA_ONLY, LEGACY, BARE]; // no_safe_nutrients, label_unusable, no_label, extraction_unavailable, no evidence x3

describe("E1 before any ingest", () => {
  it("USDA-matched, legacy and evidence-less products never rank (no label evidence => fail closed)", async () => {
    const b = await metrics("numerator=magnesium&denominator=sodium");
    expect(b.counts).toEqual({ ranked: 0, unrankable: ALL.length, total: ALL.length });
    for (const id of ALL) expect(codes(b, id)).toEqual(["no_nutrition_match"]);
    expect(b.notices.map((n) => n.code)).toContain("partial_nutrition");
  });
});

describe("E1 after ingest: label-only nutrient ratios", () => {
  beforeEach(async () => {
    await ingestLabelBundle(rawDb, clock, bundle());
  });

  it("magnesium / sodium: per-serving ratio of the label record only; flavor / net-weight warnings still rank", async () => {
    const h = harness();
    const b = await metrics("numerator=magnesium&denominator=sodium", h);
    expect(h.lastCount).toBeLessThanOrEqual(7);
    expect(order(b)).toEqual([P(2), P(4), P(1)]); // 100/50 = 2, 60/100 = 0.6, 80/160 = 0.5 (P1 flavor, P2 net_weight warnings)
    expect(b.ranked.map((x) => x.value)).toEqual([2, 0.6, 0.5]);
    for (const x of b.ranked) {
      expect(x.verification).toBe("unverified");
      for (const o of x.operands) expect(o).toMatchObject({ source: "label_extraction", verification: "unverified", basis: "per_serving", unit: "mg" });
    }
    expect(find(b, P(1)).operands.map((o) => o.amount)).toEqual([80, 160]); // the label values, never the USDA 300 / 100
    expect(codes(b, P(3))).toEqual(["zero_denominator"]); // printed 0 mg sodium: never infinity
    expect(find(b, P(3)).value).toBeNull();
    expect(codes(b, P(5))).toEqual(["missing_numerator"]); // duplicate magnesium rows: fail closed
    for (const id of INELIGIBLE) expect(codes(b, id)).toEqual(["no_nutrition_match"]);
    expect(b.counts).toEqual({ ranked: 3, unrankable: ALL.length - 3, total: ALL.length });
  });

  it("potassium / energy: P2 300/100 = 3, P1 400/200 = 2; IU potassium is never converted; absent potassium is missing", async () => {
    const b = await metrics("numerator=potassium&denominator=energy");
    expect(order(b)).toEqual([P(2), P(1)]);
    expect(b.ranked.map((x) => x.value)).toEqual([3, 2]);
    expect(b.ranked[0]?.unit).toBe("mg per kcal");
    expect(codes(b, P(4))).toEqual(["missing_numerator"]); // potassium printed in IU: stored invalid, not an operand
    expect(find(b, P(4)).reasons[0]?.message).toContain("invalid");
    expect(codes(b, P(3))).toEqual(["missing_numerator"]);
    expect(codes(b, USDA_ONLY)).toEqual(["no_nutrition_match"]); // USDA has potassium 500 / energy 400: ignored
  });

  it("selenium / sodium (new registry id, ug per mg): P2 10/50 = 0.2, P1 20/160 = 0.125", async () => {
    const b = await metrics("numerator=selenium&denominator=sodium");
    expect(b.metric.unit).toBe("ug per mg");
    expect(order(b)).toEqual([P(2), P(1)]);
    expect(b.ranked[0]?.value).toBeCloseTo(0.2, 12);
    expect(b.ranked[1]?.value).toBeCloseTo(0.125, 12);
    expect(codes(b, P(4))).toEqual(["missing_numerator"]);
  });

  it("untrusted and unmapped rows are stored but never operands", async () => {
    const iron = await metrics("numerator=iron&denominator=sodium"); // P1 iron untrusted
    expect(codes(iron, P(1))).toEqual(["missing_numerator"]);
    expect(iron.counts.ranked).toBe(0);
    const fiber = await metrics("numerator=fiber&denominator=energy"); // P1 '<1 g' => trace
    expect(codes(fiber, P(1))).toEqual(["missing_numerator"]);
    const mn = await metrics("numerator=manganese&denominator=sodium"); // 'Copper' with a 'manganese' hint => unmapped
    expect(codes(mn, P(4))).toEqual(["missing_numerator"]);
    const cu = await metrics("numerator=copper&denominator=sodium");
    expect(codes(cu, P(4))).toEqual(["missing_numerator"]);
    const a = await metrics("numerator=vitamin_a&denominator=sodium"); // bare 'Vitamin A' => unmapped
    expect(codes(a, P(1))).toEqual(["missing_numerator"]);
  });

  it("price and package operands are blocked for every item with the gate's codes; nothing gets a value", async () => {
    const mp = await metrics("numerator=magnesium&denominator=price");
    expect(mp.counts.ranked).toBe(0);
    for (const id of [P(1), P(2), P(3), P(4), P(5)]) expect(codes(mp, id)).toEqual(["unverifiable"]);
    for (const id of INELIGIBLE) expect(codes(mp, id)).toEqual(["no_nutrition_match", "unverifiable"]);
    expect(mp.notices.map((n) => n.code)).toContain("no_priced_products");
    const msg = mp.notices.find((n) => n.code === "no_priced_products")?.message ?? "";
    expect(msg).toMatch(/blocked until offer and package linkage is verified/);
    expect(msg).not.toMatch(/usable USD price/);
    const pp = await metrics("numerator=price&denominator=net_mass_g");
    expect(pp.counts.ranked).toBe(0);
    for (const id of ALL) expect(codes(pp, id)).toEqual(["unverifiable", "package_quantity_unverified"]);
    const mm = await metrics("numerator=magnesium&denominator=net_mass_g");
    for (const id of [P(1), P(2)]) expect(codes(mm, id)).toEqual(["package_quantity_unverified"]);
    expect(codes(mm, USDA_ONLY)).toEqual(["no_nutrition_match", "package_quantity_unverified"]);
    for (const b of [mp, pp, mm]) for (const x of b.unrankable) {
      expect(x.value).toBeNull();
      expect(x.operands.every((o) => o.amount === null && o.verification === null)).toBe(true);
    }
  });

  it("the body never carries internal ids, hashes or image references", async () => {
    const r = await harness().call(`/api/searches/${SID}/metrics?numerator=magnesium&denominator=sodium`, {});
    const text = await r.text();
    expect(text).not.toMatch(/label_extraction:|image_sha256|bundle_hash|payload_hash|PP-OCR|m29-synthetic|crop/);
  });

  it("ETag moves when label evidence changes (same search version)", async () => {
    const h = harness();
    const path = `/api/searches/${SID}/metrics?numerator=magnesium&denominator=sodium`;
    const e1 = (await h.call(path, {})).headers.get("ETag") as string;
    expect((await h.call(path, { headers: { "If-None-Match": e1 } })).status).toBe(304);
    await rawDb.prepare("UPDATE label_evidence SET state = 'label_unusable', reasons_json = '[\"panel_ambiguity\"]' WHERE product_id = ?1").bind(P(2)).run();
    const r = await h.call(path, { headers: { "If-None-Match": e1 } });
    expect(r.status).toBe(200);
    const b = (await r.json()) as MetricRankingResponse;
    expect(order(b)).toEqual([P(4), P(1)]);
  });

  it("a malformed stored evidence row fails closed", async () => {
    await rawDb.prepare("UPDATE label_evidence SET reasons_json = '[1]' WHERE product_id = ?1").bind(P(2)).run();
    const b = await metrics("numerator=magnesium&denominator=sodium");
    expect(codes(b, P(2))).toEqual(["no_nutrition_match"]);
    expect(order(b)).toEqual([P(4), P(1)]);
  });
});

describe("shared label images (marketplace association is the product association)", () => {
  const sha = (b: { products: Record<string, unknown>[] }, n: number): string =>
    ((b.products.find((x) => x["product_id"] === P(n)) as { image: { image_sha256: string } }).image.image_sha256);

  it("same image_sha256 under two products in one bundle: both label_usable and both ranked", async () => {
    const b = bundle();
    expect(sha(b, 1)).not.toBe(sha(b, 2));
    (b.products.find((x) => x["product_id"] === P(1)) as { image: { image_sha256: string } }).image.image_sha256 = sha(b, 2);
    await ingestLabelBundle(rawDb, clock, b);
    for (const n of [1, 2]) expect((await rawDb.prepare("SELECT state FROM label_evidence WHERE product_id = ?1").bind(P(n)).first<{ state: string }>())?.state).toBe("label_usable");
    const m = await metrics("numerator=magnesium&denominator=sodium");
    expect(order(m)).toEqual([P(2), P(4), P(1)]);
  });

  it("same hash across two separate imports; a product omitted from the later bundle keeps its evidence and eligibility", async () => {
    const full = bundle();
    await ingestLabelBundle(rawDb, clock, full);
    const later = bundle();
    const p1 = later.products.find((x) => x["product_id"] === P(1)) as { image: { image_sha256: string } };
    p1.image.image_sha256 = sha(later, 2);
    later.products = [p1 as unknown as Record<string, unknown>];
    await ingestLabelBundle(rawDb, { now: () => (clock.now() + 1000) as never }, later);
    const st = async (n: number) => rawDb.prepare("SELECT state, image_sha256 FROM label_evidence WHERE product_id = ?1").bind(P(n)).first<{ state: string; image_sha256: string }>();
    expect((await st(1))?.image_sha256).toBe(sha(full, 2));
    expect((await st(2))?.image_sha256).toBe(sha(full, 2));
    expect((await st(1))?.state).toBe("label_usable");
    expect((await st(2))?.state).toBe("label_usable");
    expect((await st(4))?.state).toBe("label_usable"); // omitted from the later bundle: untouched
    const m = await metrics("numerator=magnesium&denominator=sodium");
    expect(order(m)).toEqual([P(2), P(4), P(1)]);
  });
});

describe("E2 (GET /api/searches/{id}) read-time gate", () => {
  async function materialise(): Promise<void> {
    const m = await materialiseSearch(rawDb, { now: () => T0 as EpochMs }, SID, { policy: DEFAULT_FRESHNESS_POLICY, expectedCurrency: "USD" as CurrencyCode, rankingVersion: "r1" });
    expect(m.materialised).toBe(true);
  }

  it("a blob materialised before M29 (USDA product ranked inside) is served with 0 ranked items and existing reasons", async () => {
    await materialise();
    const stored = await readMaterialisedResult(rawDb, SID);
    expect(stored?.items.find((i) => i.productId === USDA_ONLY)?.outcome.rankStatus).not.toBe("unrankable"); // ranked pre-gate
    const h = harness();
    const r0 = await h.call(`/api/searches/${SID}`, {});
    expect(r0.status).toBe(200);
    const e0 = r0.headers.get("ETag") as string;
    const b0 = (await r0.json()) as GetSearchResponse;
    expect(b0.results?.counts).toEqual({ ranked: 0, rankedUnverified: 0, unrankable: ALL.length, total: ALL.length });
    for (const u of b0.results?.unrankable ?? []) {
      expect(u.reasons.map((x) => x.code)).toEqual(["nutrition_not_found"]);
      expect(u.nutrition).toBeNull();
    }
    expect(e0).toMatch(/-g[0-9a-f]{8}"$/);
    expect((await h.call(`/api/searches/${SID}`, { headers: { "If-None-Match": e0 } })).status).toBe(304);

    await ingestLabelBundle(rawDb, clock, bundle());
    const r1 = await h.call(`/api/searches/${SID}`, { headers: { "If-None-Match": e0 } });
    expect(r1.status).toBe(200); // label eligibility changed without a search version bump: the G token moved
    const e1 = r1.headers.get("ETag") as string;
    expect(e1).not.toBe(e0);
    const b1 = (await r1.json()) as GetSearchResponse;
    expect(b1.results?.counts.ranked).toBe(0);
    expect(b1.results?.counts.rankedUnverified).toBe(0);
    const reason = (id: string) => b1.results?.unrankable.find((x) => x.productId === id)?.reasons.map((x) => x.code);
    for (const id of [P(1), P(2), P(3), P(4), P(5)]) expect(reason(id)).toEqual(["servings_per_package_missing"]);
    for (const id of INELIGIBLE) expect(reason(id)).toEqual(["nutrition_not_found"]);
    expect((await h.call(`/api/searches/${SID}`, { headers: { "If-None-Match": e1 } })).status).toBe(304);
  });
});

describe("GET /api/products/{id}", () => {
  it("never presents label values: a label-only product has no nutrition; a USDA-matched one shows only its USDA match", async () => {
    await ingestLabelBundle(rawDb, clock, bundle());
    const h = harness();
    const lab = (await (await h.call(`/api/products/${P(1)}`, {})).json()) as Record<string, unknown>;
    expect(lab["nutrition"]).toBeNull();
    expect("nutrients" in lab).toBe(false);
    expect(JSON.stringify(lab)).not.toMatch(/label_extraction/);
    const usda = (await (await h.call(`/api/products/${USDA_ONLY}`, {})).json()) as { nutrition: { source: string } | null };
    expect(usda.nutrition?.source).toBe("usda_fdc");
  });
});
