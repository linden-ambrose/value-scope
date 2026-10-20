import { afterEach, describe, expect, it, vi } from "vitest";
import { flush } from "./helpers";
import { render } from "preact";
import { act } from "preact/test-utils";
import type {
  CurrencyCode, IsoTimestamp, MetricDirection, MetricItemResult, MetricNoticeCode, MetricOperandView, MetricRankingQuery,
  MetricRankingResponse, MetricRegistryResponse, MetricReasonCode, ProductId, SearchId,
} from "@valuescope/contracts";
import { Results } from "../../src/search/Results";
import { nutrientIndex } from "../../src/search/options";
import { NO_FILTERS } from "../../src/search/url-state";
import { EMPTY_COMPARE } from "../../src/compare/store";
import { metricNoticeText, metricReasonText } from "../../src/lib/metric-copy";
import digestJson from "../../src/fixtures/m18-e2e-metrics.json";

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


/** Renders the M33 E1 results view (src/search/Results) with the digest body the route would return for this key. */
async function openRanking(key: string): Promise<HTMLElement> {
  const ranking = vi.fn((query: MetricRankingQuery) => {
    const k = `numerator=${query.numerator}&denominator=${query.denominator}|${query.direction ?? "higher_is_better"}`;
    return toResponse(DIGEST[k]!);
  });
  const { numerator, denominator, direction } = parseKey(key);
  const body = ranking({ numerator, denominator, direction });
  const c = document.createElement("div");
  document.body.appendChild(c);
  await act(async () => {
    render(
      <Results body={body} labels={nutrientIndex(REGISTRY)} view="cards" page={5} filters={NO_FILTERS}
        dir={direction === "higher_is_better" ? "higher" : "lower"} availability={null} compare={EMPTY_COMPARE} searchId={SID}
        onToggleCompare={() => undefined} onLoadMore={() => undefined} onDir={() => undefined} onClearFilters={() => undefined} />, c);
  });
  await flush();
  cleanups.push(() => { render(null, c); c.remove(); });
  expect(ranking).toHaveBeenCalledTimes(1);
  return c;
}

const rankedIds = (c: HTMLElement) => qa(c, ".result-card").map((r) => r.getAttribute("data-product-id"));
const unrankableRows = (c: HTMLElement) => qa(c, ".unrankable-list li");
const titles = (c: HTMLElement) => qa(c, ".result-card .card-title").map((t) => t.textContent);
const values = (c: HTMLElement) => qa(c, ".result-card").map((r) => `${r.querySelector(".rank-badge")?.textContent}: ${r.querySelector(".card-value")?.textContent}`);

describe("M18 digest rendered through the E1 results view (all 12 ratios)", () => {
  it.each(Object.keys(DIGEST))("%s: ranked cards keep snapshot order; unrankable rows show reasons and no number", async (key) => {
    const entry = DIGEST[key]!;
    const c = await openRanking(key);
    expect(q(c, "#results-heading")?.textContent).toBe(entry.metric.label);

    // 1. Ranked items render in snapshot (server) order with the server's ranks.
    expect(rankedIds(c)).toEqual(entry.ranked.map((it) => `fdc_${it.fdcId}`));
    expect(titles(c)).toEqual(entry.ranked.map((it) => it.title));
    expect(qa(c, ".result-card .rank-badge").map((b) => b.textContent)).toEqual(entry.ranked.map((it) => `#${it.rank}`));

    // 2. Every unrankable item: listed only in the not-ranked section, with every reason as copy for its code, no value.
    const rows = unrankableRows(c);
    expect(rows.length).toBe(entry.unrankable.length);
    rows.forEach((row, i) => {
      const it = entry.unrankable[i]!;
      expect(row.querySelector("a")?.textContent).toBe(it.title);
      expect(row.querySelector(".rank-badge, .value-number, strong")).toBeNull();
      const reasonText = row.lastElementChild?.textContent ?? "";
      expect(reasonText).toBe([...new Set(it.reasons.map((r) => r.code))].map(metricReasonText).join(" "));
      expect(row.querySelector(".operand-lines, .card-value")).toBeNull(); // no operand amounts, no value
      expect(/\bVerified\b/.test(row.textContent ?? "")).toBe(false);
      expect(rankedIds(c)).not.toContain(`fdc_${it.fdcId}`);
    });

    // Notices: rendered as UI copy keyed by code.
    expect(qa(c, ".metric-notices li").map((li) => li.textContent))
      .toEqual(entry.notices.map((n) => metricNoticeText(n.code, n.message)));
  });
});

describe("M18 specific assertions", () => {
  it("magnesium per sodium (higher): ranked values, operand amounts and bases", async () => {
    const c = await openRanking("numerator=magnesium&denominator=sodium|higher_is_better");
    expect(values(c)).toEqual(["#1: 3.333 mg per mg", "#2: 1.667 mg per mg"]);
    const basil = qa(c, ".result-card")[0]!;
    expect(basil.textContent).toContain("Magnesium: 10 mg per 100 ml");
    expect(basil.textContent).toContain("Sodium: 3 mg per 100 ml");
    expect(basil.textContent).not.toMatch(/\bVerified\b/);
    expect(c.textContent).not.toContain("per 100 g");
    const bigNa = unrankableRows(c).find((r) => r.textContent?.includes("Synthetic bigNa 1882058"))!;
    expect(bigNa.lastElementChild?.textContent).toBe(`${metricReasonText("missing_numerator")} ${metricReasonText("missing_denominator")}`);
  });

  it("energy per protein (lower): ranked order follows snapshot and shows per 100 g basis", async () => {
    const c = await openRanking("numerator=energy&denominator=protein|lower_is_better");
    expect(values(c)).toEqual(["#1: 15 kcal per g", "#2: 18 kcal per g"]);
    expect(titles(c)).toEqual(["Synthetic bigNa 1882058", "Synthetic seeds 2608445"]);
    expect(qa(c, ".result-card").every((r) => r.textContent?.includes("per 100 g"))).toBe(true);
    expect(c.textContent).toContain("Unit: kcal per g.");
    const iu = unrankableRows(c).find((r) => r.textContent?.includes("Synthetic iu 2507022"))!;
    expect(iu.lastElementChild?.textContent).toBe(metricReasonText("incompatible_basis"));
  });

  it("potassium per calorie (higher): three ranked cards with formatted values and mixed bases", async () => {
    const c = await openRanking("numerator=potassium&denominator=energy|higher_is_better");
    expect(values(c)).toEqual(["#1: 3 mg per kcal", "#2: 2.5 mg per kcal", "#3: 2.071 mg per kcal"]);
    expect(titles(c)).toEqual(["Synthetic basil 2393360", "Synthetic mood 2665105", "Synthetic seeds 2608445"]);
    expect(qa(c, ".result-card")[2]!.textContent).toContain("per 100 g");
    expect(qa(c, ".result-card")[0]!.textContent).toContain("per 100 ml");
  });

  it("magnesium per dollar: no ranked card, no number, no Verified label; empty state explains the reason counts", async () => {
    for (const key of ["numerator=magnesium&denominator=price|higher_is_better", "numerator=magnesium&denominator=price|lower_is_better"]) {
      const c = await openRanking(key);
      expect(q(c, ".result-card")).toBeNull();
      expect(q(c, "ol[aria-label='Ranked products']")).toBeNull();
      expect(q(c, ".value-number")).toBeNull();
      expect(unrankableRows(c).length).toBe(7);
      expect(c.textContent).toContain("Unit: mg per USD.");
      expect(qa(c, ".metric-notices li").map((li) => li.textContent)).toEqual([
        metricNoticeText("no_priced_products", ""),
        metricNoticeText("partial_nutrition", ""),
      ]);
      expect(q(c, ".results")?.textContent ?? "").not.toMatch(/verified/i);
      const counts = qa(c, ".reason-counts li");
      expect(counts.some((li) => li.getAttribute("data-reason") === "price_unavailable")).toBe(true);
      expect(q(c, ".empty-state")?.textContent).toContain(metricReasonText("price_unavailable"));
    }
  });
});
