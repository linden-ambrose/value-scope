import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "../../src/styles.css"), "utf8");

function tokens(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) out[m[1]!] = m[2]!;
  return out;
}
const lightBlock = /:root\s*\{([^}]*)\}/.exec(css)![1]!;
const darkBlock = /prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([^}]*)\}/.exec(css)![1]!;

function lum(hex: string): number {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
}
export function ratio(a: string, b: string): number {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

// Text pairs (>= 4.5:1). Accents are fills: their text is always --on-accent, never green-on-white text.
const PAIRS: Array<[string, string]> = [
  ["text", "bg"], ["text", "surface"], ["text", "surface-2"], ["muted", "bg"], ["muted", "surface"], ["muted", "surface-2"],
  ["on-accent", "teal"], ["on-accent", "green"], ["on-accent", "lime"], ["on-accent", "yellow"], ["on-accent", "gold"],
  ["warn", "surface"], ["danger", "surface"], ["wordmark-value", "bg"],
  // M34 editorial: truncated note (warn on page), draft badge (on-accent on gold, above), toc / review / template (text and muted on surface-2).
  ["warn", "bg"], ["warn", "surface-2"],
];
// Non-text UI (>= 3:1): input borders, focus ring, selected/badge fills against the page.
const UI_PAIRS: Array<[string, string]> = [["border", "surface"], ["border", "bg"], ["border", "surface-2"], ["focus", "bg"], ["focus", "surface"], ["teal", "bg"], ["wordmark-scope", "bg"]];

describe("colour tokens meet WCAG AA text contrast (4.5:1)", () => {
  it("ratio helper sanity", () => {
    expect(ratio("#000000", "#ffffff")).toBeCloseTo(21, 0);
  });
  // Dark mode overrides :root; tokens it does not redefine (the accents) cascade from the light block.
for (const [name, t] of [["light", tokens(lightBlock)], ["dark", { ...tokens(lightBlock), ...tokens(darkBlock) }]] as const) {
    for (const [fg, bg] of PAIRS) {
      it(`${name}: ${fg} on ${bg}`, () => {
        expect(t[fg], `missing token ${fg}`).toBeDefined();
        expect(t[bg], `missing token ${bg}`).toBeDefined();
        expect(ratio(t[fg]!, t[bg]!)).toBeGreaterThanOrEqual(4.5);
      });
    }
    for (const [fg, bg] of UI_PAIRS) {
      it(`${name}: ${fg} on ${bg} >= 3:1 (UI components)`, () => {
        expect(t[fg], `missing token ${fg}`).toBeDefined();
        expect(ratio(t[fg]!, t[bg]!)).toBeGreaterThanOrEqual(3);
      });
    }
  }
});

describe("palette (A1)", () => {
  const light = tokens(lightBlock);
  const dark = tokens(darkBlock);
  it("uses the decided accents in both themes", () => {
    for (const [k, v] of [["teal", "#1D9E75"], ["green", "#36A34A"], ["lime", "#9EC83D"], ["yellow", "#D9D83C"], ["gold", "#F1CF32"]]) {
      expect(light[k!]?.toUpperCase()).toBe(v);
      expect((dark[k!] ?? light[k!])?.toUpperCase()).toBe(v);
    }
    expect(light["wordmark-value"]?.toUpperCase()).toBe("#2C2C2A");
    expect(light["wordmark-scope"]?.toUpperCase()).toBe("#1D9E75");
  });
  it("base is white/charcoal in light and near-black/white in dark", () => {
    expect(light["bg"]).toBe("#ffffff");
    expect(ratio(light["text"]!, "#000000")).toBeLessThan(1.5);
    expect(ratio(dark["bg"]!, "#000000")).toBeLessThan(1.3);
    expect(ratio(dark["text"]!, "#ffffff")).toBeLessThan(1.2);
  });
  it("no green darker than the logo teal and no green used as text colour", () => {
    const lumOf = (h: string) => ratio(h, "#000000");
    for (const t of [light, dark]) for (const k of ["teal", "green", "lime"]) if (t[k] !== undefined) expect(lumOf(t[k]!)).toBeGreaterThanOrEqual(lumOf("#1D9E75") - 1e-9);
    // Text colour tokens are neutral (no green hue).
    for (const t of [light, dark]) for (const k of ["text", "muted"]) {
      const v = t[k]!;
      const [r, g, b] = [1, 3, 5].map((i) => parseInt(v.slice(i, i + 2), 16));
      expect(Math.max(r!, g!, b!) - Math.min(r!, g!, b!)).toBeLessThanOrEqual(12);
    }
  });
});
