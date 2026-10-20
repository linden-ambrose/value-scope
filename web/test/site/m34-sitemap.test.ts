// M34 SEO boundaries: sitemap (public content routes + articles only), robots rules and the one origin setting.
import { describe, expect, it } from "vitest";
import { CONTENT_ROUTES, PREVIEW_ROBOTS_TXT, ROBOTS_DISALLOW, robotsTxt, sitemapEntries, sitemapXml } from "../../src/site/public-routes";
import { ARTICLES } from "../../src/learn/index";
import { DEFAULT_SITE_ORIGIN, SITE_ORIGIN, normaliseOrigin } from "../../src/site/origin";
import { matchRoute } from "../../src/site/router";

const locs = (xml: string): string[] => [...xml.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1]!);

describe("origin setting", () => {
  it("defaults to https://valuescope.shop and normalises or rejects other values", () => {
    expect(DEFAULT_SITE_ORIGIN).toBe("https://valuescope.shop");
    expect(SITE_ORIGIN).toBe("https://valuescope.shop"); // no VITE_SITE_ORIGIN in the test env
    expect(normaliseOrigin(undefined)).toBe(DEFAULT_SITE_ORIGIN);
    expect(normaliseOrigin("https://Example.org/")).toBe("https://example.org");
    expect(normaliseOrigin("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    for (const bad of ["", "example.org", "https://example.org/path", "javascript:alert(1)", "https://u:p@example.org", "ftp://x.org"]) {
      expect(normaliseOrigin(bad)).toBe(DEFAULT_SITE_ORIGIN);
    }
  });
});

describe("sitemap.xml", () => {
  const xml = sitemapXml("https://example.org");
  it("lists exactly the public content routes and every article, under the given origin", () => {
    const expected = [
      "/", "/learn", "/about", "/methodology", "/privacy", "/terms", "/contact", "/affiliate-disclosure",
      ...ARTICLES.map((a) => `/learn/${a.slug}`),
    ].map((p) => `https://example.org${p}`);
    expect(locs(xml)).toEqual(expected);
    expect(new Set(locs(xml)).size).toBe(expected.length);
    expect(ARTICLES.length).toBe(10);
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">')).toBe(true);
    expect([...xml.matchAll(/<lastmod>(\d{4}-\d{2}-\d{2})<\/lastmod>/g)].length).toBe(expected.length);
  });
  it("excludes search, compare, product pages, the 404 and the preview", () => {
    for (const l of locs(xml)) {
      const path = new URL(l).pathname;
      expect(path).not.toMatch(/^\/(search|compare|product)(\/|$)|preview|api/);
      expect(matchRoute(path).name).not.toBe("not_found");
      expect(["search", "compare", "product"]).not.toContain(matchRoute(path).name);
    }
  });
  it("every sitemap entry is a known route", () => {
    for (const e of sitemapEntries()) expect(matchRoute(e.path).name, e.path).not.toBe("not_found");
    expect(CONTENT_ROUTES.map((r) => matchRoute(r.path).name)).toEqual(["home", "learn", "about", "methodology", "privacy", "terms", "contact", "affiliate"]);
  });
});

describe("robots.txt", () => {
  it("allows the site, disallows /api/, /search, /compare and /product/, and names the sitemap", () => {
    const r = robotsTxt("https://example.org");
    expect(r).toBe("User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /search\nDisallow: /compare\nDisallow: /product/\n\nSitemap: https://example.org/sitemap.xml\n");
    expect(ROBOTS_DISALLOW).toEqual(["/api/", "/search", "/compare", "/product/"]);
    expect(r).not.toMatch(/Disallow: \/learn|Disallow: \/\n/);
  });
  it("the preview robots disallows everything and has no sitemap line", () => {
    expect(PREVIEW_ROBOTS_TXT).toBe("User-agent: *\nDisallow: /\n");
    expect(PREVIEW_ROBOTS_TXT).not.toContain("Sitemap");
  });
});
