// Engine checks over the maintained real-evidence helper (test/unit/helpers/real-profiles.ts). The generated demo file
// web/src/fixtures/real-profiles.json was deleted in M33 (ungated reference-food demo), so its drift guard is retired;
// the determinism, price_unavailable and shape assertions below still guard engine behaviour.
import { describe, expect, it } from "vitest";
import type { MetricRankingResponse } from "@valuescope/contracts";
import { METRIC_PRESETS } from "../../../src/domain/metric-ranking";
import { rankDemo, REAL_FOODS, realItems } from "../helpers/real-profiles";

const OPERANDS = ["protein", "energy", "fat", "carbohydrate", "fiber", "sodium", "potassium", "magnesium"] as const;
const ALL = [...OPERANDS, "price"] as const;
const SOURCE_LABEL = "Government nutrition database";

function direction(n: string, d: string): "higher_is_better" | "lower_is_better" {
  return METRIC_PRESETS.find((p) => p.numerator === n && p.denominator === d)?.direction ?? "higher_is_better";
}

function generate(): string {
  const items = realItems();
  const rankings: Record<string, MetricRankingResponse> = {};
  for (const n of ALL) {
    for (const d of ALL) {
      if (n === d) continue;
      rankings[`${n}|${d}`] = rankDemo(n, d, direction(n, d), items);
    }
  }
  const profiles = REAL_FOODS.map((f) => ({ id: f.demoId, title: f.title, basisNote: f.basisNote, sourceLabel: SOURCE_LABEL }));
  // Compact (size budget) but one ranking per line so a diff stays readable; key order is the fixed ALL x ALL loop order.
  const lines = Object.keys(rankings).map((k) => `${JSON.stringify(k)}:${JSON.stringify(rankings[k])}`);
  return `{"profiles":${JSON.stringify(profiles)},\n"rankings":{\n${lines.join(",\n")}\n}}\n`;
}

describe("real-profiles.json", () => {
  const out = generate();

  it("is deterministic and within the size budget", () => {
    expect(generate()).toBe(out);
    expect(out.length).toBeLessThan(250 * 1000);
  });

  it("price pairs: every item unrankable with price_unavailable and no numeric value", () => {
    const parsed = JSON.parse(out) as { rankings: Record<string, MetricRankingResponse> };
    const keys = Object.keys(parsed.rankings).filter((k) => k.includes("price"));
    expect(keys).toHaveLength(16);
    for (const k of keys) {
      const r = parsed.rankings[k] as MetricRankingResponse;
      expect(r.ranked).toHaveLength(0);
      expect(r.unrankable).toHaveLength(4);
      for (const u of r.unrankable) {
        expect(u.value).toBeNull();
        expect(u.reasons.map((x) => x.code)).toContain("price_unavailable");
      }
    }
  });

  it("no provider names in the file, 72 ordered pairs, 4 profiles", () => {
    const parsed = JSON.parse(out) as { profiles: Array<{ title: string; basisNote: string; sourceLabel: string }>; rankings: Record<string, unknown> };
    for (const p of parsed.profiles) expect(/usda|fooddata/i.test(`${p.title} ${p.basisNote} ${p.sourceLabel}`)).toBe(false);
    expect(parsed.profiles).toHaveLength(4);
    expect(Object.keys(parsed.rankings)).toHaveLength(72);
  });
});
