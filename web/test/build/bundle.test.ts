// @vitest-environment node
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PREVIEW_ROBOTS_TXT, robotsTxt, sitemapXml } from "../../src/site/public-routes";

const webRoot = join(import.meta.dirname, "../..");
let out = "";
let outPreview = "";
let outOrigin = "";
const env = (globalThis as unknown as { process: { env: Record<string, string | undefined> } }).process.env;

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
  // The ONE origin setting, overridden for a third public build.
  outOrigin = mkdtempSync(join(tmpdir(), "vs-web-origin-"));
  env["VITE_SITE_ORIGIN"] = "https://staging.example.org";
  try {
    await build({ root: webRoot, logLevel: "silent", configFile: join(webRoot, "vite.config.ts"), build: { outDir: outOrigin, emptyOutDir: true } });
  } finally {
    delete env["VITE_SITE_ORIGIN"];
  }
}, 180_000);
afterAll(() => {
  if (out) rmSync(out, { recursive: true, force: true });
  if (outPreview) rmSync(outPreview, { recursive: true, force: true });
  if (outOrigin) rmSync(outOrigin, { recursive: true, force: true });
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
  it("ships _headers with the security and cache lines, no HSTS; the preview build does not ship it", () => {
    const h = readFileSync(join(out, "_headers"), "utf8");
    for (const l of [
      "/*", "X-Content-Type-Options: nosniff", "Referrer-Policy: no-referrer", "X-Frame-Options: DENY",
      "Content-Security-Policy: frame-ancestors 'none'",
      "Permissions-Policy: camera=(), microphone=(), geolocation=(), interest-cohort=()",
      "/assets/*", "Cache-Control: public, max-age=31536000, immutable",
    ]) expect(h.split("\n").map((x) => x.trim())).toContain(l);
    expect(h).not.toMatch(/^\s*Strict-Transport-Security:/im);
    expect(walk(outPreview).some((f) => f.endsWith("_headers"))).toBe(false);
    expect(walk(outPreview).some((f) => f.endsWith("sitemap.xml"))).toBe(false);
  });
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
    let phrase = 0;
    for (const [f, s] of textsOf(out)) {
      // Currency amounts ("$12.99", "$30", "USD 5"); a bare "$1" is a regex back-reference in Preact, not a price.
      expect(s, f).not.toMatch(/\$\s?\d+\.\d{2}\b|\$\s?\d{2,}\b|\bUSD\s?\d|\d+\.\d{2}\s?(?:USD|dollars)/);
      expect(s, f).not.toMatch(/associates program|product advertising api|paapi|creators api/i);
      phrase += [...s.matchAll(/as an amazon associate/gi)].length;
      // M34: the required Amazon phrase exists ONLY as the inactive future template on the affiliate page.
      if (/as an amazon associate/i.test(s)) {
        expect(s).toContain("As an Amazon Associate I earn from qualifying purchases.");
        expect(s).toContain("Not active: to be used only after approval");
        expect(s).toContain("ValueScope does not currently participate in any affiliate programme.");
      }
    }
    expect(phrase).toBe(1);
  });
  it("ships robots.txt and sitemap.xml generated from the default origin, the favicon, no static canonical and no PNG", () => {
    expect(readFileSync(join(out, "robots.txt"), "utf8")).toBe(robotsTxt("https://valuescope.shop"));
    expect(readFileSync(join(out, "sitemap.xml"), "utf8")).toBe(sitemapXml("https://valuescope.shop"));
    expect(readFileSync(join(out, "favicon.svg"), "utf8")).toContain("#1D9E75");
    const html = readFileSync(join(out, "index.html"), "utf8");
    // The canonical is set per route at runtime; a static one would point every deep link at the home page.
    expect(html).not.toContain("canonical");
    expect(html).not.toMatch(/noindex/);
    expect(walk(out).filter((f) => f.endsWith(".png"))).toEqual([]);
  });
  it("VITE_SITE_ORIGIN changes canonical/og origin, robots and sitemap together", () => {
    expect(readFileSync(join(outOrigin, "robots.txt"), "utf8")).toBe(robotsTxt("https://staging.example.org"));
    expect(readFileSync(join(outOrigin, "sitemap.xml"), "utf8")).toBe(sitemapXml("https://staging.example.org"));
    const js = textsOf(outOrigin).filter(([f]) => f.endsWith(".js")).map(([, s]) => s).join("\n");
    expect(js).toContain("https://staging.example.org");
    // The default origin remains only as the normaliser's fallback constant.
    expect(textsOf(out).filter(([f]) => f.endsWith(".js")).map(([, s]) => s).join("\n")).toContain("https://valuescope.shop");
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
    expect(PREVIEW_ROBOTS_TXT).toBe("User-agent: *\nDisallow: /\n");
    expect(walk(outPreview).some((f) => f.endsWith("sitemap.xml"))).toBe(false);
    const js = textsOf(outPreview).filter(([f]) => f.endsWith(".js")).map(([, s]) => s).join("\n");
    expect(js).toContain("Synthetic preview data");
    expect(js).toContain("Preview locked");
    expect(js).toContain("Synthetic sample");
  });
});
