import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "preact";
import { act } from "preact/test-utils";
import type {
  CurrencyCode, IsoTimestamp, MetricDirection, MetricItemResult, MetricNoticeCode, MetricOperandView, MetricRankingQuery,
  MetricRankingResponse, MetricRegistryResponse, MetricReasonCode, ProductId, SearchId,
} from "@valuescope/contracts";
import { MetricPanel } from "../../src/view/MetricPanel";
import { metricNoticeText, metricReasonText } from "../../src/lib/metric-copy";
import type { ApiOutcome } from "../../src/types";
import digestJson from "../../src/fixtures/m18-e2e-metrics.json";
import { fakeClient } from "./helpers";

// Digest produced by the worker end-to-end test from authentic USDA records. Read-only.
// Mapping below is 1:1 for every value, unit, reason, verification and basis. The only
// synthesized fields are identity/meta fields the digest does not carry (see toItem/toResponse).

interface DigestOperand {
  role: string; key: string; amount: number | null; unit: string; basis: string | null; verification: string | null; source: string | null;
}
interface DigestItem {
  fdcId: number; title: string; status: string; rank: number | null; value: number | null; unit: string;
  verification: string | null; operands: DigestOperand[]; reasons: { code: string; message: string }[];
}
interface DigestEntry {
  metric: { numerator: string; denominator: string; direction: string; unit: string; label: string };
  counts: { ranked: number; unrankable: number; total: number };
  notices: { code: string; message: string }[];
  ranked: DigestItem[];
  unrankable: DigestItem[];
}

const DIGEST = digestJson as unknown as Record<string, DigestEntry>;
const SID = "srch_AAAAAAAAAAAAAAAAAAAA" as SearchId;
const COMPUTED_AT = "2026-06-01T12:00:00.000Z" as IsoTimestamp; // synthesized: digest has no computedAt

const ok = <T,>(body: T): ApiOutcome<T> => ({ kind: "ok", status: 200, body, etag: null, retryAfterMs: null });
const q = (c: HTMLElement, s: string) => c.querySelector(s);
const qa = (c: HTMLElement, s: string) => [...c.querySelectorAll(s)] as HTMLElement[];

function toItem(it: DigestItem, position: number): MetricItemResult {
  // Synthesized identity: the digest carries fdcId only. productId/product are not rendered as numbers.
  const productId = `fdc_${it.fdcId}` as ProductId;
  return {
    productId,
    product: {
      productId, marketplace: "US", asin: null, identityConfidence: "low", title: it.title, brand: null,
      imageUrl: null, productUrl: null, page: null, position, // position: synthesized digest order
    },
    status: it.status as MetricItemResult["status"],
    rank: it.rank,
    value: it.value,
    unit: it.unit,
    verification: it.verification as MetricItemResult["verification"],
    operands: it.operands.map((o): MetricOperandView => ({
      role: o.role as MetricOperandView["role"],
      key: o.key,
      amount: o.amount,
      unit: o.unit,
      basis: o.basis,
      verification: o.verification as MetricOperandView["verification"],
      source: o.source as MetricOperandView["source"],
    })),
    reasons: it.reasons.map((r) => ({ code: r.code as MetricReasonCode, message: r.message })),
  };
}

function toResponse(entry: DigestEntry): MetricRankingResponse {
  return {
    searchId: SID,
    computedAt: COMPUTED_AT,
    metric: { ...entry.metric, direction: entry.metric.direction as MetricDirection },
    counts: entry.counts,
    ranked: entry.ranked.map((it, i) => toItem(it, i + 1)),
    unrankable: entry.unrankable.map((it, i) => toItem(it, i + 1)),
    notices: entry.notices.map((n) => ({ code: n.code as MetricNoticeCode, message: n.message })),
  };
}

const parseKey = (key: string): { numerator: string; denominator: string; direction: MetricDirection } => {
  const [pair, direction] = key.split("|") as [string, MetricDirection];
  const params = new URLSearchParams(pair);
  return { numerator: params.get("numerator") ?? "", denominator: params.get("denominator") ?? "", direction };
};
const dirWord = (d: MetricDirection): string => (d === "higher_is_better" ? "higher is best" : "lower is best");
const presetLabel = (key: string): string => `${DIGEST[key]!.metric.label} (${dirWord(parseKey(key).direction)})`;

const REGISTRY: MetricRegistryResponse = {
  nutrients: [
    { key: "magnesium", label: "Magnesium", unit: "mg" },
    { key: "sodium", label: "Sodium", unit: "mg" },
    { key: "potassium", label: "Potassium", unit: "mg" },
    { key: "energy", label: "Energy", unit: "kcal" },
    { key: "protein", label: "Protein", unit: "g" },
    { key: "fiber", label: "Fiber", unit: "g" },
  ],
  operands: [],
  presets: Object.keys(DIGEST).map((key) => ({ id: key, label: presetLabel(key), ...parseKey(key) })),
  currencies: ["USD" as CurrencyCode],
};

let cleanups: Array<() => void> = [];
afterEach(() => { cleanups.forEach((f) => f()); cleanups = []; });

const flush = async () => { await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

/** Mounts the real MetricPanel, selects a digest ratio via its quick-pick preset, and waits for the ranking. */
async function openRanking(key: string): Promise<HTMLElement> {
  const ranking = vi.fn(async (_id: string, query: MetricRankingQuery) => {
    const k = `numerator=${query.numerator}&denominator=${query.denominator}|${query.direction ?? "higher_is_better"}`;
    return ok(toResponse(DIGEST[k]!));
  });
  const client = fakeClient({
    getMetricRegistry: vi.fn(async () => ok(REGISTRY)),
    getMetricRanking: ranking,
  });
  const c = document.createElement("div");
  document.body.appendChild(c);
  await act(async () => { render(<MetricPanel client={client} searchId={SID} />, c); });
  await flush();
  cleanups.push(() => { render(null, c); c.remove(); });
  const label = presetLabel(key);
  const b = qa(c, ".metric-presets button").find((x) => x.textContent === label) as HTMLButtonElement | undefined;
  expect(b, `preset ${label}`).toBeDefined();
  await act(async () => { b!.click(); });
  await flush();
  expect(ranking).toHaveBeenCalledTimes(1);
  return c;
}

const rankedIds = (c: HTMLElement) => qa(c, ".metric-row-ranked").map((r) => r.getAttribute("data-product-id"));
const unrankableRows = (c: HTMLElement) => qa(c, ".metric-row-unrankable");
const titles = (c: HTMLElement, sel: string) => qa(c, `${sel} .metric-title`).map((t) => t.textContent);

describe("M18 digest rendered through MetricPanel (all 12 ratios)", () => {
  it.each(Object.keys(DIGEST))("%s: ranked rows keep snapshot order; unrankable rows show reasons and no number", async (key) => {
    const entry = DIGEST[key]!;
    const c = await openRanking(key);
    expect(q(c, "#metric-result-heading")?.textContent).toBe(entry.metric.label);

    // 1. Ranked items render in snapshot order.
    expect(rankedIds(c)).toEqual(entry.ranked.map((it) => `fdc_${it.fdcId}`));
    expect(titles(c, ".metric-row-ranked")).toEqual(entry.ranked.map((it) => it.title));
    expect(qa(c, ".metric-row-ranked .metric-value").map((v) => v.querySelector(".rank")?.textContent))
      .toEqual(entry.ranked.map((it) => `Rank ${it.rank}`));

    // 2. Every unrankable item: no numeric value, and every reason rendered as panel copy for its code.
    const rows = unrankableRows(c);
    expect(rows.length).toBe(entry.unrankable.length);
    rows.forEach((row, i) => {
      const it = entry.unrankable[i]!;
      expect(titles(row, "")[0]).toBe(it.title);
      expect(row.querySelector(".metric-value")?.textContent).toBe("Not rankable");
      expect(row.querySelector("strong")).toBeNull();
      const reasons = qa(row, ".metric-reasons li").map((li) => li.textContent);
      expect(reasons).toEqual(it.reasons.map((r) => metricReasonText(r.code)));
      expect(qa(row, ".metric-operands").map((o) => o.textContent).join(" ")).not.toMatch(/\d/);
      // Item-level verification is never claimed for an unrankable item.
      expect(/\bVerified\b/.test(row.textContent ?? "")).toBe(false);
    });

    // Notices: the panel renders its own copy keyed by code.
    expect(qa(c, ".metric-notices li").map((li) => li.textContent))
      .toEqual(entry.notices.map((n) => metricNoticeText(n.code, n.message)));
  });
});

describe("M18 specific assertions", () => {
  it("magnesium per sodium (higher): ranked values, operand amounts, bases and reasons", async () => {
    const c = await openRanking("numerator=magnesium&denominator=sodium|higher_is_better");
    const rows = qa(c, ".metric-row-ranked");
    expect(rows.map((r) => r.querySelector(".metric-value")?.textContent)).toEqual([
      "Rank 1: 3.333 mg per mg",
      "Rank 2: 1.667 mg per mg",
    ]);
    const basil = rows[0]!;
    // Operand label is the registry label plus unit, as rendered by OperandDetail.
    expect(basil.textContent).toContain("Magnesium (mg): 10 mg");
    expect(basil.textContent).toContain("Sodium (mg): 3 mg");
    expect(basil.textContent).toContain("per 100 ml");
    expect(basil.textContent).toContain("Weakest operand: verified");
    expect(basil.textContent).toContain("Numerator verified");
    expect(c.textContent).not.toContain("per 100 g");

    const bigNa = unrankableRows(c).find((r) => r.textContent?.includes("Synthetic bigNa 1882058"))!;
    expect(qa(bigNa, ".metric-reasons li").map((li) => li.textContent)).toEqual([
      metricReasonText("missing_numerator"),
      metricReasonText("missing_denominator"),
    ]);
    expect(metricReasonText("missing_numerator")).toBe(
      "The top figure of this ratio is not available for this product.",
    );
  });

  it("energy per protein (lower): ranked order follows snapshot and shows per 100 g basis", async () => {
    const c = await openRanking("numerator=energy&denominator=protein|lower_is_better");
    expect(qa(c, ".metric-row-ranked .metric-value").map((v) => v.textContent)).toEqual([
      "Rank 1: 15 kcal per g",
      "Rank 2: 18 kcal per g",
    ]);
    expect(titles(c, ".metric-row-ranked")).toEqual(["Synthetic bigNa 1882058", "Synthetic seeds 2608445"]);
    expect(qa(c, ".metric-row-ranked").every((r) => r.textContent?.includes("per 100 g"))).toBe(true);
    expect(c.textContent).not.toContain("per 100 ml");
    expect(c.textContent).toContain("Lower is better. Unit: kcal per g.");
    const iu = unrankableRows(c).find((r) => r.textContent?.includes("Synthetic iu 2507022"))!;
    expect(qa(iu, ".metric-reasons li").map((li) => li.textContent)).toEqual([metricReasonText("incompatible_basis")]);
  });

  it("potassium per calorie (higher): three ranked rows with formatted values and mixed bases", async () => {
    const c = await openRanking("numerator=potassium&denominator=energy|higher_is_better");
    expect(qa(c, ".metric-row-ranked .metric-value").map((v) => v.textContent)).toEqual([
      "Rank 1: 3 mg per kcal",
      "Rank 2: 2.5 mg per kcal",
      "Rank 3: 2.071 mg per kcal",
    ]);
    expect(titles(c, ".metric-row-ranked")).toEqual([
      "Synthetic basil 2393360", "Synthetic mood 2665105", "Synthetic seeds 2608445",
    ]);
    const seeds = qa(c, ".metric-row-ranked")[2]!;
    expect(seeds.textContent).toContain("per 100 g");
    expect(qa(c, ".metric-row-ranked")[0]!.textContent).toContain("per 100 ml");
    expect(c.textContent).toContain("Higher is better. Unit: mg per kcal.");
  });

  it("magnesium per dollar: no ranked rows, no number, no Verified label, price notice shown", async () => {
    for (const key of ["numerator=magnesium&denominator=price|higher_is_better", "numerator=magnesium&denominator=price|lower_is_better"]) {
      const c = await openRanking(key);
      expect(q(c, ".metric-row-ranked")).toBeNull();
      expect(q(c, "ol[aria-label='Ranked products']")).toBeNull();
      expect(q(c, ".metric-value strong")).toBeNull();
      expect(c.querySelectorAll(".metric-value").length).toBe(7);
      qa(c, ".metric-value").forEach((v) => expect(v.textContent).toBe("Not rankable"));
      expect(q(c, ".metric-status")?.textContent).toBe("No products could be ranked for this ratio.");
      expect(c.textContent).toContain("Unit: mg per USD.");
      expect(qa(c, ".metric-notices li").map((li) => li.textContent)).toEqual([
        metricNoticeText("no_priced_products", ""),
        metricNoticeText("partial_nutrition", ""),
      ]);
      expect(q(c, ".metric-results")?.textContent ?? "").not.toMatch(/verified/i);
      expect(q(c, ".metric-results")?.textContent ?? "").not.toMatch(/\bVerified\b/);
      expect(qa(c, ".metric-row-unrankable .metric-reasons li").some((li) => li.textContent === metricReasonText("price_unavailable"))).toBe(true);
    }
  });
});
