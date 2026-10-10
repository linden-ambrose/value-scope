import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const ROOTS = ["../packages/contracts/src/public", "../packages/contracts/src/shared"];

/** Documented neutral attribution identifiers that legitimately contain a banned substring (data-contracts.md section 1 rule 3, section 14). */
const ALLOWED = ["usda_fdc", "usdaCallsThisHour", "usdaHourlyBudget"];
const TOKENS = [
  "brightdata", "bright_data", "snapshot_id", "gd_", "provider_ref", "usda", "fdc",
  "dataset", "foodnutrients", "nutriments", "gtinupc", "x-marketplace", "creators", "page_number", "rank_on_page", "bought_past_month",
];

/** Returns violations found in one source text (empty when clean). */
function scan(text: string): string[] {
  let t = text;
  for (const a of ALLOWED) t = t.split(a).join("");
  const lower = t.toLowerCase();
  const found = TOKENS.filter((tok) => lower.includes(tok)).map((tok) => `token:${tok}`);
  if (/from\s+["'][^"']*internal[^"']*["']/.test(t) || /import\(\s*["'][^"']*internal/.test(t)) found.push("import:internal");
  return found;
}

function listTs(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = `${dir}/${name}`;
    if (name.endsWith(".ts")) out.push(p);
    else if (!name.includes(".")) out.push(...listTs(p));
  }
  return out;
}

describe("no provider leakage / no internal imports in shared and public", () => {
  const files = ROOTS.flatMap(listTs);

  it("finds the contract sources", () => {
    expect(files.length).toBeGreaterThan(10);
    expect(files.some((f) => f.endsWith("public/api.ts"))).toBe(true);
    expect(files.some((f) => f.endsWith("shared/field.ts"))).toBe(true);
  });

  it("contracts index re-exports only shared and public", () => {
    const idx = readFileSync("../packages/contracts/src/index.ts", "utf8");
    expect(idx).toContain('"./shared/index"');
    expect(idx).toContain('"./public/index"');
    expect(/export[^;]*from\s+["'][^"']*internal/.test(idx)).toBe(false);
  });

  it.each(files)("%s is clean", (f) => {
    expect({ f, violations: scan(readFileSync(f, "utf8")) }).toEqual({ f, violations: [] });
  });

  it("the check can fail (injected strings)", () => {
    expect(scan('export const x = "snapshot_id";')).toContain("token:snapshot_id");
    expect(scan('const p = "BrightData";')).toContain("token:brightdata");
    expect(scan('import { Q } from "../../../worker/src/internal/queue";')).toContain("import:internal");
    expect(scan("const fdcId = 1;")).toContain("token:fdc");
    expect(scan('export type S = "usda_fdc";')).toEqual([]);
  });
});
