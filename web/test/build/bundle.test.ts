// @vitest-environment node
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const webRoot = join(import.meta.dirname, "../..");
let out = "";

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((n: string) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

beforeAll(async () => {
  out = mkdtempSync(join(tmpdir(), "vs-web-build-"));
  // The REAL vite.config.ts; only the output directory is redirected.
  await build({ root: webRoot, logLevel: "silent", configFile: join(webRoot, "vite.config.ts"), build: { outDir: out, emptyOutDir: true } });
}, 120_000);
afterAll(() => { if (out) rmSync(out, { recursive: true, force: true }); });

const texts = (): Array<[string, string]> =>
  walk(out).filter((f) => /\.(js|css|html)$/.test(f)).map((f) => [f, readFileSync(f, "utf8")]);

// Case-insensitive: secrets / provider names must never ship in the bundle.
const FORBIDDEN_CI = [
  "ADMIN_TOKEN", "IP_HASH_SALT", "FASTINO", "BRIGHT_DATA", "BRIGHTDATA", "BRIGHT-DATA", "FOODDATA", "FDC_API",
  "Authorization", "Bearer", "eval(", "process.env", "import.meta.env", "import.meta.hot", "sourceMappingURL",
];
/** Number of `innerHTML` strings in Preact 10.29.8's own diff code (pinned version). An app-level use raises it. */
const PREACT_INNERHTML_BASELINE = 3;
const PREACT_WINDOW = 600;

describe("production bundle (real vite.config.ts)", () => {
  it("emits html, js and css and no source maps", () => {
    const files = walk(out);
    expect(files.some((f) => f.endsWith(".html"))).toBe(true);
    expect(files.some((f) => f.endsWith(".js"))).toBe(true);
    expect(files.some((f) => f.endsWith(".css"))).toBe(true);
    expect(files.filter((f) => f.endsWith(".map"))).toEqual([]);
  });
  it("contains no forbidden tokens (case-insensitive)", () => {
    for (const [f, s] of texts()) {
      const low = s.toLowerCase();
      for (const tok of FORBIDDEN_CI) expect(low.includes(tok.toLowerCase()), `${tok} found in ${f}`).toBe(false);
    }
  });
  it("provider source labels appear only as public API enum values", () => {
    for (const [f, s] of texts()) {
      for (const m of s.matchAll(/usda[a-z0-9_]*/gi)) expect(m[0], `in ${f}`).toBe("usda_fdc");
      for (const m of s.matchAll(/open[_ ]?food[a-z0-9_]*/gi)) expect(m[0], `in ${f}`).toBe("open_food_facts");
    }
  });
  it("innerHTML count equals the Preact baseline and each sits next to Preact's __html branch", () => {
    let count = 0;
    for (const [, s] of texts().filter(([f]) => f.endsWith(".js"))) {
      for (const tok of ["innerHTML"]) {
        let i = s.indexOf(tok);
        while (i !== -1) {
          count += 1;
          const win = s.slice(Math.max(0, i - PREACT_WINDOW), i + PREACT_WINDOW);
          expect(win.includes("__html")).toBe(true);
          i = s.indexOf(tok, i + 1);
        }
      }
    }
    expect(count).toBe(PREACT_INNERHTML_BASELINE);
    for (const f of walk(join(webRoot, "src")).filter((x) => /\.(ts|tsx)$/.test(x))) {
      const s = readFileSync(f, "utf8");
      expect(/innerHTML|dangerouslySetInnerHTML|outerHTML|insertAdjacentHTML|document\.write|__html/.test(s), `HTML sink in ${f}`).toBe(false);
    }
  });
  it("index.html has no inline script body, inline handlers or inline style", () => {
    const html = readFileSync(join(out, "index.html"), "utf8");
    const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const s of scripts) expect(s[1]!.trim()).toBe("");
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/<style\b/i);
  });
});
