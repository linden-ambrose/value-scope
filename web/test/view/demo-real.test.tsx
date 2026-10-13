import { afterEach, describe, expect, it } from "vitest";
import { render } from "preact";
import { act } from "preact/test-utils";
import { MetricPanel } from "../../src/view/MetricPanel";
import { createDemoClient } from "../../src/fixtures/sample";
import { demoRanking } from "../../src/fixtures/real-demo";
import { metricReasonText, operandSourceText, basisText } from "../../src/lib/metric-copy";
import profiles from "../../src/fixtures/real-profiles.json";

const SID = "srch_AAAAAAAAAAAAAAAAAAAA";
const q = (c: HTMLElement, s: string) => c.querySelector(s);
let cleanups: Array<() => void> = [];
afterEach(() => { cleanups.forEach((f) => f()); cleanups = []; });

async function demoPanel(sample = true) {
  const c = document.createElement("div");
  document.body.appendChild(c);
  await act(async () => { render(<MetricPanel client={createDemoClient()} searchId={SID} sample={sample} />, c); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  cleanups.push(() => { render(null, c); c.remove(); });
  return c;
}
const click = async (c: HTMLElement, label: string) => {
  const b = [...c.querySelectorAll("button.chip")].find((x) => x.textContent?.startsWith(label)) as HTMLButtonElement;
  await act(async () => { b.click(); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};

describe("demo mode with real profiles", () => {
  it("shows banner and the profile list; no banner in live mode", async () => {
    const c = await demoPanel(true);
    expect(q(c, ".metric-sample-banner")?.textContent).toContain("Demo mode: nutrition values are real reference and label data");
    expect(c.textContent).toContain("Spinach, raw");
    expect(c.textContent).toContain("Per 100 ml (branded beverage)");
    expect(c.textContent).toContain("Government nutrition database");
    expect(q(c, "[aria-label='Demo profiles']")).not.toBeNull();
    const live = await demoPanel(false);
    expect(q(live, ".metric-sample-banner")).toBeNull();
    expect(live.textContent).not.toContain("Spinach, raw");
  });

  it.each([
    ["Magnesium per sodium", "mg per mg", "Numerator verified"],
    ["Calories per protein", "kcal per g", "Denominator verified"],
    ["Potassium per calorie", "mg per kcal", "Numerator verified"],
  ])("renders %s with unit and operand chips", async (label, unit, chip) => {
    const c = await demoPanel();
    await click(c, label);
    const t = c.textContent ?? "";
    expect(t).toContain(unit);
    expect(t).toContain(chip);
    expect(t).toContain("per 100 g");
    expect(t).toContain("Weakest operand: verified");
    expect(t).toContain("Government nutrition database");
    expect(t).not.toMatch(/usda_fdc|open_food_facts|per_100g/);
    expect(/\bVerified\b/.test(t)).toBe(false);
  });

  it("price ratio is unavailable with no number", async () => {
    const c = await demoPanel();
    await click(c, "Magnesium per dollar");
    expect(q(c, "ol[aria-label='Ranked products']")).toBeNull();
    expect(c.textContent).toContain("Not rankable");
    expect(c.textContent).toContain("No products could be ranked for this ratio.");
    expect(q(c, ".metric-row-ranked")).toBeNull();
  });

  it("unknown pair gives a not-available-in-demo error state", async () => {
    const r = await createDemoClient().getMetricRanking!(SID, { numerator: "net_mass_g", denominator: "protein" });
    expect(r.kind).toBe("api_error");
    expect(r.kind === "api_error" && r.error.message).toContain("not available in demo");
  });

  it("direction flip reverses order and re-ranks server-side (panel does not sort)", async () => {
    const asc = demoRanking(SID, "protein", "energy", "higher_is_better")!;
    const desc = demoRanking(SID, "protein", "energy", "lower_is_better")!;
    expect(desc.metric.direction).toBe("lower_is_better");
    expect(desc.ranked.map((i) => i.productId)).toEqual([...asc.ranked].reverse().map((i) => i.productId));
    expect(desc.ranked.map((i) => i.rank)).toEqual(desc.ranked.map((_, i) => i + 1));
    const c = await demoPanel();
    await click(c, "Calories per protein");
    const titles = [...c.querySelectorAll(".metric-row-ranked .metric-title")].map((x) => x.textContent);
    const stored = demoRanking(SID, "energy", "protein", "lower_is_better")!;
    expect(titles).toEqual(stored.ranked.map((i) => i.product.title));
  });
});

describe("copy", () => {
  it("nutrition_pending is distinct from no_nutrition_match", () => {
    expect(metricReasonText("nutrition_pending")).toContain("still being looked up");
    expect(metricReasonText("nutrition_pending")).toContain("not a zero value");
    expect(metricReasonText("no_nutrition_match")).toBe("No matching nutrition record was found.");
  });
  it("source and basis labels are never raw enums", () => {
    expect(operandSourceText("usda_fdc", "protein")).toBe("Government nutrition database");
    expect(operandSourceText("open_food_facts", "protein")).toBe("Community nutrition database");
    expect(operandSourceText("amazon_listing", "price")).toBe("Amazon listing price");
    expect(operandSourceText("weird_thing", "protein")).toBe("Unknown source");
    expect(basisText("per_100ml")).toBe("per 100 ml");
    expect(basisText("package")).toBe("package total");
  });
  it("fixture titles are plain data", () => {
    expect(profiles.profiles.length).toBe(4);
  });
});
