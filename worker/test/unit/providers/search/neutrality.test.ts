// Provider neutrality (M4 acceptance): nothing outside providers/ branches on a provider id string, and the search adapters
// have no path to a global network primitive.
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";

function walk(dir: string, out: string[] = []): string[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return out; }
  for (const n of names) {
    const p = `${dir}/${n}`;
    if (n.endsWith(".ts")) out.push(p);
    else if (!n.includes(".")) walk(p, out);
  }
  return out;
}

const BRANCH = /(?:===?|!==?)\s*["'`](?:brightdata|creators_api)["'`]|["'`](?:brightdata|creators_api)["'`]\s*(?:===?|!==?)|case\s+["'`](?:brightdata|creators_api)["'`]|\[\s*["'`](?:brightdata|creators_api)["'`]\s*\]\s*\.includes|\.(?:startsWith|includes)\(\s*["'`]bright/i;

describe("provider neutrality", () => {
  const all = walk("src");
  it("scans a non-trivial set of source files", () => {
    expect(all.length).toBeGreaterThan(30);
  });
  it("no file outside src/providers branches on a concrete provider id", () => {
    const offenders = all.filter((f) => !f.startsWith("src/providers/") && BRANCH.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });
  it("the branch pattern does flag a branch (self-check)", () => {
    expect(BRANCH.test('if (p.id === "brightdata") {}')).toBe(true);
    expect(BRANCH.test("case 'brightdata':")).toBe(true);
    expect(BRANCH.test('const IDS = ["brightdata", "fake"]')).toBe(false);
  });
  it("search adapters never reference a global fetch, process env or live URLs outside the adapter constant", () => {
    const files = all.filter((f) => f.startsWith("src/providers/search/"));
    expect(files.length).toBeGreaterThanOrEqual(4);
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      expect(src, f).not.toMatch(/\bfetch\s*\(/);
      expect(src, f).not.toMatch(/globalThis|process\.env|\benv\[|XMLHttpRequest|WebSocket/);
    }
  });
  it("only brightdata.ts names the vendor host", () => {
    for (const f of all.filter((x) => x.startsWith("src/providers/search/") && !x.endsWith("brightdata.ts"))) {
      expect(readFileSync(f, "utf8"), f).not.toMatch(/api\.brightdata\.com/);
    }
  });
});
