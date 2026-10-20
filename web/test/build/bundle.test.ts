// @vitest-environment node
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const webRoot = join(import.meta.dirname, "../..");
let out = "";
let outPreview = "";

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
  outPreview = mkdtempSync(join(tmpdir(), "vs-web-preview-"));
  await build({ root: webRoot, logLevel: "silent", mode: "preview", configFile: join(webRoot, "vite.config.ts"), build: { outDir: outPreview, emptyOutDir: true } });
}, 120_000);
afterAll(() => {
  if (out) rmSync(out, { recursive: true, force: true });
  if (outPreview) rmSync(outPreview, { recursive: true, force: true });
});

const textsOf = (dir: string): Array<[string, string]> =>
  walk(dir).filter((f) => /\.(js|css|html|txt|svg)$/.test(f)).map((f) => [f, readFileSync(f, "utf8")]);
const texts = (): Array<[string, string]> => textsOf(out).filter(([f]) => /\.(js|css|html)$/.test(f));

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

// M33: the public bundle carries no fixture or preview data, no invented prices and no affiliate claims.
const FIXTURE_STRINGS = [
  "Synthetic sample", "Synthetic Preview Co", "Synthetic preview data", "SYNTH000", "srch_PREVIEW", "Preview locked",
  "Sample whey protein", "Sample magnesium blend", "Sample Brand", "Spinach", "real-profiles", "demo=1", "Demo mode",
  "label_extraction:SYNTH", "buildLabelGatedMetricRanking",
];
describe("public bundle has no fixtures, prices or affiliate claims (A8)", () => {
  it("contains no fixture or preview strings", () => {
    for (const [f, s] of textsOf(out)) for (const tok of FIXTURE_STRINGS) expect(s.includes(tok), `${tok} in ${f}`).toBe(false);
  });
  it("contains no price amounts and no Amazon Associates / API claims", () => {
    for (const [f, s] of textsOf(out)) {
      // Currency amounts ("$12.99", "$30", "USD 5"); a bare "$1" is a regex back-reference in Preact, not a price.
      expect(s, f).not.toMatch(/\$\s?\d+\.\d{2}\b|\$\s?\d{2,}\b|\bUSD\s?\d|\d+\.\d{2}\s?(?:USD|dollars)/);
      expect(s, f).not.toMatch(/as an amazon associate|associates program|product advertising api|paapi/i);
    }
  });
  it("ships robots.txt (disallow /api/), the favicon and a canonical link; no PNG", () => {
    expect(readFileSync(join(out, "robots.txt"), "utf8")).toMatch(/Disallow: \/api\//);
    expect(readFileSync(join(out, "favicon.svg"), "utf8")).toContain("#1D9E75");
    const html = readFileSync(join(out, "index.html"), "utf8");
    expect(html).toContain('<link rel="canonical" href="https://valuescope.shop/"');
    expect(html).not.toMatch(/noindex/);
    expect(walk(out).filter((f) => f.endsWith(".png"))).toEqual([]);
  });
  it("keeps the CSP unchanged (images: Amazon hosts only, connect: self)", () => {
    const html = readFileSync(join(out, "index.html"), "utf8");
    expect(html).toContain("img-src 'self' https://m.media-amazon.com https://images-na.ssl-images-amazon.com; connect-src 'self'");
  });
});

describe("preview build (vite build --mode preview)", () => {
  it("is noindex everywhere, has no canonical and bundles the synthetic data and fail-closed gate", () => {
    const html = readFileSync(join(outPreview, "index.html"), "utf8");
    expect(html).toContain('<meta name="robots" content="noindex, nofollow" />');
    expect(html).not.toContain("canonical");
    expect(readFileSync(join(outPreview, "robots.txt"), "utf8")).toBe("User-agent: *\nDisallow: /\n");
    const js = textsOf(outPreview).filter(([f]) => f.endsWith(".js")).map(([, s]) => s).join("\n");
    expect(js).toContain("Synthetic preview data");
    expect(js).toContain("Preview locked");
    expect(js).toContain("Synthetic sample");
  });
});
