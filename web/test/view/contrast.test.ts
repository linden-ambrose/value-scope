import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "../../src/styles.css"), "utf8");

function tokens(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/--([a-z-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)) out[m[1]!] = m[2]!;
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

const PAIRS: Array<[string, string]> = [
  ["text", "bg"], ["text", "surface"], ["muted", "bg"], ["muted", "surface"], ["accent", "bg"], ["accent", "surface"],
  ["on-accent", "accent"], ["ok", "surface"], ["warn", "surface"], ["danger", "surface"],
];

describe("colour tokens meet WCAG AA text contrast (4.5:1)", () => {
  it("ratio helper sanity", () => {
    expect(ratio("#000000", "#ffffff")).toBeCloseTo(21, 0);
  });
  for (const [name, t] of [["light", tokens(lightBlock)], ["dark", tokens(darkBlock)]] as const) {
    for (const [fg, bg] of PAIRS) {
      it(`${name}: ${fg} on ${bg}`, () => {
        expect(t[fg], `missing token ${fg}`).toBeDefined();
        expect(t[bg], `missing token ${bg}`).toBeDefined();
        expect(ratio(t[fg]!, t[bg]!)).toBeGreaterThanOrEqual(4.5);
      });
    }
    it(`${name}: border on surface >= 3:1 (UI components)`, () => {
      expect(ratio(t["border"]!, t["surface"]!)).toBeGreaterThanOrEqual(3);
    });
  }
});
