// Public indexing boundaries (M34), pure so vite.config.ts and the tests share them. The sitemap lists ONLY the public content
// routes and the Learn articles; search, compare, product pages, the 404 and the preview are never listed and carry noindex.
import { ARTICLES, articlePath } from "../learn/index.ts";

/** Public content routes (indexable). Their last editorial update for the sitemap's <lastmod>. */
export const CONTENT_ROUTES: readonly { readonly path: string; readonly updated: string }[] = [
  { path: "/", updated: "2026-10-20" },
  { path: "/learn", updated: "2026-10-20" },
  { path: "/about", updated: "2026-10-20" },
  { path: "/methodology", updated: "2026-10-20" },
  { path: "/privacy", updated: "2026-10-20" },
  { path: "/terms", updated: "2026-10-20" },
  { path: "/contact", updated: "2026-10-20" },
  { path: "/affiliate-disclosure", updated: "2026-10-20" },
];

/** Paths robots.txt disallows (besides /api/), matching the runtime noindex routes. */
export const ROBOTS_DISALLOW: readonly string[] = ["/api/", "/search", "/compare", "/product/"];

export function sitemapEntries(): { path: string; updated: string }[] {
  return [...CONTENT_ROUTES, ...ARTICLES.map((a) => ({ path: articlePath(a.slug), updated: a.updated }))];
}

const xmlEscape = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function sitemapXml(origin: string): string {
  const urls = sitemapEntries().map((e) => `  <url>\n    <loc>${xmlEscape(origin + e.path)}</loc>\n    <lastmod>${e.updated}</lastmod>\n  </url>`);
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`;
}

export function robotsTxt(origin: string): string {
  return `User-agent: *\nAllow: /\n${ROBOTS_DISALLOW.map((p) => `Disallow: ${p}`).join("\n")}\n\nSitemap: ${origin}/sitemap.xml\n`;
}

/** The private preview build: nothing may be crawled and no sitemap is published. */
export const PREVIEW_ROBOTS_TXT = "User-agent: *\nDisallow: /\n";
