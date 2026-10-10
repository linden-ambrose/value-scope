import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  candidateScore, classifyConfidence, detectSizeAmbiguity, comparePackSizeCues, detectPackConflict, evaluateFuzzyCandidate, extractPackSizeCues,
  normalizeText, ratio, rankFuzzyCandidates, searchText, similarity,
} from "../../../src/domain/matching";
import type { BrandRelation, ConfidenceTier } from "../../../src/domain/matching";

interface Golden {
  readonly ratioPairs: ReadonlyArray<{ category: string; a: string; b: string; ratio: number }>;
  readonly proto: ReadonlyArray<{
    title: string | null; brand: string | null; candTitle: string | null; candBrand: string | null;
    normTitle: string; normBrand: string; titleSim: number; score: number; searchText: string;
  }>;
}
const golden = JSON.parse(readFileSync("test/fixtures/nutrition/matching-difflib-golden.json", "utf8")) as Golden;

describe("difflib ratio port vs Python goldens", () => {
  it("fixture is large and covers autojunk, empty, unicode", () => {
    expect(golden.ratioPairs.length).toBeGreaterThanOrEqual(200);
    expect(golden.ratioPairs.filter((p) => Array.from(p.b).length >= 200).length).toBeGreaterThanOrEqual(50);
    expect(golden.ratioPairs.some((p) => p.a === "" && p.b === "")).toBe(true);
    expect(golden.ratioPairs.some((p) => /[^\u0000-ÿ]/.test(p.a))).toBe(true);
  });
  it("every pair equals Python within 1e-12", () => {
    for (const p of golden.ratioPairs) {
      expect(Math.abs(ratio(p.a, p.b) - p.ratio), `${p.category}: ${JSON.stringify(p.a).slice(0, 60)}`).toBeLessThan(1e-12);
    }
  });
  it("known small values", () => {
    expect(ratio("", "")).toBe(1);
    expect(ratio("abcd", "bcde")).toBe(0.75);
    expect(ratio("abc", "")).toBe(0);
  });
});

describe("prototype scoring vs Python goldens", () => {
  it("normalizeText, similarity, candidateScore, searchText", () => {
    expect(golden.proto.length).toBeGreaterThanOrEqual(100);
    for (const g of golden.proto) {
      expect(normalizeText(g.title)).toBe(g.normTitle);
      expect(normalizeText(g.brand)).toBe(g.normBrand);
      expect(Math.abs(similarity(g.title, g.candTitle) - g.titleSim)).toBeLessThan(1e-12);
      expect(Math.abs(candidateScore(g.title, g.brand, g.candTitle, g.candBrand) - g.score)).toBeLessThan(1e-12);
      expect(searchText(g.title, g.brand)).toBe(g.searchText);
    }
  });
  it("doc example: title 100 brand 60 -> 92.8", () => {
    expect(0.82 * 100 + 0.18 * 60).toBeCloseTo(92.8, 10);
  });
  it("stop words drop size words (prototype behaviour)", () => {
    expect(similarity("Whey 2 lb", "Whey 5 lb")).toBeLessThan(100); // digits remain
    expect(normalizeText("Whey & Oats 2 lb New Pack")).toBe("whey and oats 2");
  });
});

describe("pack/size cues", () => {
  it("extracts packs, counts and net quantities", () => {
    const c = extractPackSizeCues("Quest Bar 12 Count (Pack of 2) 2.12 oz 1,000 g");
    expect(c.packCounts).toEqual([2]);
    expect(c.pieceCounts).toEqual([12]);
    expect(c.massG.length).toBe(2);
    const m = extractPackSizeCues("Water 6 x 12 fl oz");
    expect(m.packCounts).toEqual([6]);
    expect(m.volumeMl[0]).toBeCloseTo(12 * 29.5735295625, 6);
    expect(m.volumeMl[1]).toBeCloseTo(72 * 29.5735295625, 6);
  });
  it("whey 2 lb vs 5 lb conflicts, 32 oz vs 2 lb does not", () => {
    expect(detectPackConflict("Whey 2 lb", "Whey 5 lb")).toEqual({ conflict: true, reasons: ["net_mass_differs"] });
    expect(detectPackConflict("Whey 2 lb", "Whey 32 oz").conflict).toBe(false);
    expect(detectPackConflict("Bar 12 pack", "Bar 6-pack").reasons).toEqual(["pack_count_differs"]);
    expect(detectPackConflict("Bar", "Bar 6-pack").conflict).toBe(false);
    expect(detectPackConflict(null, null).conflict).toBe(false);
    expect(comparePackSizeCues(extractPackSizeCues("1 gal"), extractPackSizeCues("500 ml")).reasons).toEqual(["net_volume_differs"]);
  });
});

describe("confidence tiers are total", () => {
  const scores = [Number.NaN, -5, 0, 50, 71.999999, 72, 72.0000000001, 79.999, 80, 85, 89.999, 90, 92.8, 99.5, 100, 150, Infinity, -Infinity];
  for (let s = 0; s <= 100; s += 0.5) scores.push(s);
  const brands: BrandRelation[] = [{ kind: "missing" }, { kind: "both", similarity: 0 }, { kind: "both", similarity: 84.999 }, { kind: "both", similarity: 85 }, { kind: "both", similarity: 100 }];
  const TIERS: ConfidenceTier[] = ["verified", "high", "medium", "low", "none"];

  it("fuzzy grid maps every input to exactly one tier following the documented rules", () => {
    let n = 0;
    for (const score of scores) for (const brand of brands) for (const packConflict of [false, true]) {
      const d = classifyConfidence({ method: "fuzzy_title_brand", score, brand, packConflict });
      n++;
      expect(TIERS.filter((t) => t === d.confidence)).toHaveLength(1);
      expect(d.confidence).not.toBe("verified");
      let expected: ConfidenceTier;
      if (!(score >= 72)) expected = "none";
      else if (score < 80) expected = "low";
      else if (score >= 90 && brand.kind === "both" && brand.similarity >= 85 && !packConflict) expected = "high";
      else expected = "medium";
      if (!(Math.abs(score - 72) < 1e-6 || Math.abs(score - 80) < 1e-6 || Math.abs(score - 90) < 1e-6)) expect(d.confidence).toBe(expected);
      if (packConflict) expect(["medium", "low", "none"]).toContain(d.confidence);
    }
    expect(n).toBeGreaterThan(1000);
  });
  it("boundaries are exact at 72, 80, 90", () => {
    const f = (score: number, packConflict = false) => classifyConfidence({ method: "fuzzy_title_brand", score, brand: { kind: "both", similarity: 100 }, packConflict });
    expect(f(71.9).confidence).toBe("none");
    expect(f(72).confidence).toBe("low");
    expect(f(79.99).confidence).toBe("low");
    expect(f(80).confidence).toBe("medium");
    expect(f(89.99).confidence).toBe("medium");
    expect(f(90).confidence).toBe("high");
    expect(f(90, true)).toEqual({ confidence: "medium", cappedByPackConflict: true });
    expect(f(0.82 * 100 + 0.18 * 60).confidence).toBe("high"); // brand relation here is 100, so only score matters
    expect(classifyConfidence({ method: "fuzzy_title_brand", score: 0.82 * 100 + 0.18 * 60, brand: { kind: "both", similarity: 60 }, packConflict: false }).confidence).toBe("medium");
  });
  it("non-fuzzy methods", () => {
    const g = (b: boolean) => classifyConfidence({ method: "barcode_exact", gtinEqual: b }).confidence;
    expect(g(true)).toBe("verified");
    expect(g(false)).toBe("none");
    for (const basisIdentified of [true, false]) for (const listsVariations of [true, false]) {
      const c = classifyConfidence({ method: "listing_embedded", basisIdentified, listsVariations }).confidence;
      expect(c).not.toBe("verified");
      expect(c).toBe(basisIdentified && !listsVariations ? "high" : "medium");
    }
    for (const ec of [Number.NaN, 0, 0.69, 0.7, 0.89, 0.9, 1]) for (const basisStated of [true, false]) for (const sameListingImage of [true, false]) for (const minFieldConfidence of [Number.NaN, 0.79, 0.8, 1]) {
      const c = classifyConfidence({ method: "label_extraction", extractionConfidence: ec, basisStated, sameListingImage, minFieldConfidence }).confidence;
      const high = ec >= 0.9 && basisStated && sameListingImage && minFieldConfidence >= 0.8;
      expect(c).toBe(high ? "high" : ec >= 0.7 ? "medium" : "low");
    }
  });
});

describe("evaluateFuzzyCandidate / rankFuzzyCandidates", () => {
  it("same name, different size is capped at medium and recorded", () => {
    const e = evaluateFuzzyCandidate({ title: "Optimum Nutrition Gold Standard Whey 5 lb", brand: "Optimum Nutrition" }, { title: "Optimum Nutrition Gold Standard Whey 2 lb", brand: "Optimum Nutrition" });
    expect(e.score).toBeGreaterThanOrEqual(90);
    expect(e.packConflict).toBe(true);
    expect(e.cappedByPackConflict).toBe(true);
    expect(e.confidence).toBe("medium");
  });
  it("identical title and brand is high; missing brand is medium", () => {
    const t = "Optimum Nutrition Gold Standard Whey Chocolate";
    expect(evaluateFuzzyCandidate({ title: t, brand: "Optimum Nutrition" }, { title: t, brand: "Optimum Nutrition" }).confidence).toBe("high");
    expect(evaluateFuzzyCandidate({ title: t, brand: "Optimum Nutrition" }, { title: t, brand: null }).confidence).toBe("medium");
  });
  it("ranking: best first, stable ties, drops < 72", () => {
    const l = { title: "Quest Protein Bar Cookie Dough", brand: "Quest" };
    const r = rankFuzzyCandidates(l, [
      { title: "Totally unrelated thing", brand: "Zed" },
      { title: "Quest Protein Bar Cookie Dough", brand: "Quest" },
      { title: "Quest Protein Bar Cookie Dough", brand: "Quest" },
      { title: "Quest Protein Bar Cookie Dough Chip", brand: "Quest" },
    ]);
    expect(r.map((x) => x.index)).toEqual([1, 2, 3]);
  });
});

describe("pack/size cues: hyphens, plurals, garbage", () => {
  it("hyphenated sizes", () => {
    expect(detectPackConflict("Whey 2-lb", "Whey 5-lb").reasons).toEqual(["net_mass_differs"]);
    expect(detectPackConflict("Whey 2-lb", "Whey 907 g").conflict).toBe(false);
    expect(detectPackConflict("Whey 5-Pound", "Whey 2-Pound").reasons).toEqual(["net_mass_differs"]);
    expect(detectPackConflict("Whey 2 - lb", "Whey 2 lb").conflict).toBe(false);
  });
  it("ranges and hyphenated counts yield no wrong quantity", () => {
    expect(extractPackSizeCues("Whey 5-10 lb").massG).toEqual([]);
    expect(extractPackSizeCues("Whey 5 to 10 lb").massG).toEqual([]);
    const c = extractPackSizeCues("Bar 3-pack 1-count");
    expect(c.massG).toEqual([]);
    expect(c.packCounts).toEqual([3]);
    expect(c.pieceCounts).toEqual([1]);
  });
  it("plurals", () => {
    expect(detectPackConflict("Bar 12 packs", "Bar 24 packs").reasons).toEqual(["pack_count_differs"]);
    expect(detectPackConflict("Bar 12 counts", "Bar 24 counts").reasons).toEqual(["piece_count_differs"]);
    expect(detectPackConflict("Bar 12 packs", "Bar 12 pack").conflict).toBe(false);
    expect(detectPackConflict("Bar 12 pks", "Bar 12 cts").conflict).toBe(false);
  });
  it("never throws on garbage", () => {
    const inputs = ["", " ", "1" + " ".repeat(200000), "-".repeat(50000), "1 -".repeat(20000), "٣٤ ๑๒ lb", "１２ pack", "x".repeat(100000), "9".repeat(5000) + " g", "\ud800 \udc00 1 lb"];
    for (const s of inputs) {
      expect(() => extractPackSizeCues(s)).not.toThrow();
      expect(() => detectPackConflict(s, s)).not.toThrow();
    }
    expect(extractPackSizeCues("٣٤ lb").massG).toEqual([]);
  });
});

describe("size ranges and unit-less multipack cues (M2 closeout)", () => {
  const T = "Optimum Nutrition Gold Standard Whey";
  const ev = (l: string, c: string) => evaluateFuzzyCandidate({ title: `${T} ${l}`, brand: "Optimum Nutrition" }, { title: `${T} ${c}`, brand: "Optimum Nutrition" });
  it("range cues are recorded, never turned into sizes", () => {
    expect(extractPackSizeCues("Whey 3-5 lb").ranges).toEqual(["3-5 lb"]);
    expect(extractPackSizeCues("Whey 5 to 10 lb").ranges).toEqual(["5-10 lb"]);
    expect(extractPackSizeCues("Whey 5–10 oz").ranges).toEqual(["5-10 oz"]);
    expect(extractPackSizeCues("Whey 3-5 lb").massG).toEqual([]);
    expect(extractPackSizeCues("Bar 3-5 pack").ranges).toEqual([]);
  });
  it("range vs single size is capped at medium (not a pack conflict)", () => {
    const e = ev("3-5 lb", "2 lb");
    expect(e.score).toBeGreaterThanOrEqual(90);
    expect(e.packConflict).toBe(false);
    expect(e.sizeAmbiguity).toBe(true);
    expect(e.cappedBySizeAmbiguity).toBe(true);
    expect(e.confidence).toBe("medium");
    expect(ev("2 lb", "3-5 lb").confidence).toBe("medium");
    expect(ev("3-5 lb", "5-10 lb").confidence).toBe("medium");
  });
  it("identical ranges, or a range with nothing to compare, are not ambiguous", () => {
    const e = ev("3-5 lb", "3 to 5 lb");
    expect(e.sizeAmbiguity).toBe(false);
    expect(e.confidence).toBe("high");
    expect(ev("3-5 lb", "").sizeAmbiguity).toBe(false);
  });
  it("classifyConfidence: ambiguity never touches barcode_exact, low or none", () => {
    expect(classifyConfidence({ method: "barcode_exact", gtinEqual: true })).toEqual({ confidence: "verified", cappedByPackConflict: false });
    const f = (score: number, sizeAmbiguity: boolean) => classifyConfidence({ method: "fuzzy_title_brand", score, brand: { kind: "both", similarity: 100 }, packConflict: false, sizeAmbiguity });
    expect(f(95, true)).toEqual({ confidence: "medium", cappedByPackConflict: false, cappedBySizeAmbiguity: true });
    expect(f(95, false).confidence).toBe("high");
    expect(f(85, true).confidence).toBe("medium");
    expect(f(75, true)).toEqual({ confidence: "low", cappedByPackConflict: false });
    expect(f(60, true).confidence).toBe("none");
  });
  it("unit-less multipack counts and dozens", () => {
    expect(extractPackSizeCues("Whey x12").pieceCounts).toEqual([12]);
    expect(extractPackSizeCues("Whey 12x").pieceCounts).toEqual([12]);
    expect(extractPackSizeCues("Water 6 x 12 oz").pieceCounts).toEqual([]);
    expect(extractPackSizeCues("Water 6x12 oz").pieceCounts).toEqual([]);
    expect(extractPackSizeCues("mix 12 max12").pieceCounts).toEqual([]);
    expect(extractPackSizeCues("Eggs dozen").pieceCounts).toEqual([12]);
    expect(extractPackSizeCues("Eggs 2 dozen").pieceCounts).toEqual([24]);
    expect(extractPackSizeCues("Eggs 1 doz").pieceCounts).toEqual([12]);
    expect(detectPackConflict("Whey x12", "Whey 24 ct").reasons).toEqual(["piece_count_differs"]);
    expect(detectPackConflict("Eggs dozen", "Eggs 12 ct").conflict).toBe(false);
  });
  it("garbage never throws", () => {
    for (const s of ["", "x", "x".repeat(50000), "1 x ".repeat(20000), "1-".repeat(30000), "1 to ".repeat(20000), " ".repeat(100000) + "dozen", "٣x٤ dozen", "9".repeat(3000) + " dozen"]) {
      expect(() => extractPackSizeCues(s)).not.toThrow();
      expect(() => detectSizeAmbiguity(s, "2 lb")).not.toThrow();
    }
  });
});
