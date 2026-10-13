// Demo-only (`?demo=1`): serves pre-computed rankings built from real reference/label nutrition data. No prices exist here.
// Reached ONLY through a dynamic import from the demo client, so live bundles' main chunk never carries it.
import type { MetricDirection, MetricRankingResponse, MetricRegistryResponse } from "@valuescope/contracts";
import data from "./real-profiles.json";

export interface DemoProfile { readonly id: string; readonly title: string; readonly basisNote: string; readonly sourceLabel: string }

const RANKINGS = data.rankings as unknown as Record<string, MetricRankingResponse>;
export const DEMO_PROFILES: readonly DemoProfile[] = data.profiles as DemoProfile[];

export const DEMO_UNAVAILABLE_MESSAGE = "This ratio is not available in demo mode.";

export function demoRegistry(): MetricRegistryResponse {
  return {
    nutrients: [
      { key: "protein", label: "Protein", unit: "g" },
      { key: "energy", label: "Calories", unit: "kcal" },
      { key: "fat", label: "Fat", unit: "g" },
      { key: "carbohydrate", label: "Carbohydrate", unit: "g" },
      { key: "fiber", label: "Fiber", unit: "g" },
      { key: "sodium", label: "Sodium", unit: "mg" },
      { key: "potassium", label: "Potassium", unit: "mg" },
      { key: "magnesium", label: "Magnesium", unit: "mg" },
    ],
    operands: [{ key: "price", label: "Price" }, { key: "net_mass_g", label: "Net mass (g)" }],
    presets: [
      { id: "magnesium_per_sodium", label: "Magnesium per sodium", numerator: "magnesium", denominator: "sodium", direction: "higher_is_better" },
      { id: "calories_per_protein", label: "Calories per protein (lower is better)", numerator: "energy", denominator: "protein", direction: "lower_is_better" },
      { id: "potassium_per_calorie", label: "Potassium per calorie", numerator: "potassium", denominator: "energy", direction: "higher_is_better" },
      { id: "magnesium_per_price", label: "Magnesium per dollar (price unavailable)", numerator: "magnesium", denominator: "price", direction: "higher_is_better" },
    ],
    currencies: ["USD"],
  } as unknown as MetricRegistryResponse;
}

/** Acts as the fake server: returns null for unknown pairs; reverses and re-ranks when the direction differs from the stored default. */
export function demoRanking(searchId: string, numerator: string, denominator: string, direction?: MetricDirection): MetricRankingResponse | null {
  const stored = Object.prototype.hasOwnProperty.call(RANKINGS, `${numerator}|${denominator}`) ? RANKINGS[`${numerator}|${denominator}`] : undefined;
  if (stored === undefined) return null;
  const want = direction ?? stored.metric.direction;
  const base = { ...stored, searchId: searchId as MetricRankingResponse["searchId"] };
  if (want === stored.metric.direction) return base;
  const ranked = [...stored.ranked].reverse().map((it, i) => ({ ...it, rank: i + 1 }));
  return { ...base, metric: { ...stored.metric, direction: want }, ranked };
}
