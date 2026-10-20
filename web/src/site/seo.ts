// Per-route head tags (client-side, SPA): title, description, canonical, robots, Open Graph, Twitter summary and truthful
// JSON-LD. Every absolute URL comes from the ONE origin setting (./origin.ts). No og:image (no truthful raster brand image is
// shipped), no ratings, reviews, products, offers or SearchAction.
import type { Route, RouteName } from "./router";
import { SITE_ORIGIN } from "./origin";
import { getArticle, type Article } from "../learn/index";

export const CANONICAL_ORIGIN = SITE_ORIGIN;
export const SITE_NAME = "ValueScope";
export const ARTICLE_AUTHOR = "ValueScope editorial (draft)";

export const ROUTE_META: Readonly<Record<RouteName, { readonly title: string; readonly description: string }>> = {
  home: { title: "ValueScope: compare nutrient ratios from product labels", description: "Rank products by any nutrient ratio, such as magnesium per sodium or EPA per DHA, using values read from Nutrition Facts labels." },
  search: { title: "Search and rank by nutrient ratio | ValueScope", description: "Search products and rank them by a nutrient ratio you choose, with every value's label source and limits shown." },
  product: { title: "Product label details | ValueScope", description: "Label-derived nutrients for one product, grouped and searchable, with provenance and warnings." },
  compare: { title: "Compare products | ValueScope", description: "Compare up to four products from one search side by side, with basis differences flagged." },
  learn: { title: "Learn: reading labels and nutrient ratios | ValueScope", description: "Plain-language guides to Nutrition and Supplement Facts labels, serving sizes, units, missing data and how nutrient ratios work." },
  about: { title: "About | ValueScope", description: "What ValueScope is, what it does today and what it does not do yet." },
  methodology: { title: "Methodology | ValueScope", description: "Label-first eligibility, OCR uncertainty, serving bases, missing data, ranking reasons and the limits of ValueScope rankings." },
  privacy: { title: "Privacy | ValueScope", description: "What ValueScope stores, what stays in your browser and what is never collected." },
  terms: { title: "Terms of use | ValueScope", description: "Draft terms for using ValueScope, an informational nutrient-ratio comparison tool." },
  contact: { title: "Contact | ValueScope", description: "How to reach ValueScope about corrections or questions, and what to include when reporting a misread label." },
  affiliate: { title: "Affiliate disclosure | ValueScope", description: "ValueScope does not currently take part in any affiliate programme. How links work today and what would change first." },
  article: { title: "Learn | ValueScope", description: "A ValueScope Learn article." },
  not_found: { title: "Page not found | ValueScope", description: "This page does not exist." },
};

const CANONICAL_PATH: Readonly<Record<RouteName, string | null>> = {
  home: "/", search: "/search", product: null, compare: "/compare", learn: "/learn", about: "/about", methodology: "/methodology",
  privacy: "/privacy", terms: "/terms", contact: "/contact", affiliate: "/affiliate-disclosure", article: null, not_found: null,
};

/** Routes that must never be indexed (dynamic, user-driven or missing pages). */
export const NOINDEX_ROUTES: ReadonlySet<RouteName> = new Set<RouteName>(["search", "compare", "product", "not_found"]);

export interface HeadMeta {
  readonly title: string;
  readonly description: string;
  readonly canonical: string | null;
  readonly noindex: boolean;
  readonly ogType: "website" | "article";
  readonly jsonLd: readonly object[];
}

export const articleTitle = (a: Article): string => `${a.title} | ValueScope Learn`;

function articleLd(a: Article, url: string): object {
  return {
    "@context": "https://schema.org", "@type": "Article", headline: a.title, description: a.description,
    datePublished: a.published, dateModified: a.updated, author: { "@type": "Organization", name: ARTICLE_AUTHOR },
    mainEntityOfPage: url,
  };
}

export function headFor(route: Route, path: string, opts: { readonly noindex: boolean }): HeadMeta {
  const noindex = opts.noindex || NOINDEX_ROUTES.has(route.name);
  const article = route.name === "article" ? getArticle(route.params["slug"] ?? "") : undefined;
  if (article !== undefined) {
    const canonical = `${SITE_ORIGIN}/learn/${article.slug}`;
    return { title: articleTitle(article), description: article.description, canonical, noindex, ogType: "article", jsonLd: noindex ? [] : [articleLd(article, canonical)] };
  }
  const meta = ROUTE_META[route.name];
  const cpath = CANONICAL_PATH[route.name] ?? (route.name === "product" ? path : null);
  const canonical = cpath === null ? null : SITE_ORIGIN + cpath;
  const jsonLd = route.name === "home"
    ? [
        { "@context": "https://schema.org", "@type": "WebSite", name: SITE_NAME, url: `${SITE_ORIGIN}/` },
        { "@context": "https://schema.org", "@type": "Organization", name: SITE_NAME, url: `${SITE_ORIGIN}/` },
      ]
    : [];
  return { title: meta.title, description: meta.description, canonical, noindex, ogType: "website", jsonLd: noindex ? [] : jsonLd };
}

function upsertMeta(attr: "name" | "property", key: string, content: string | null): void {
  const sel = `meta[${attr}="${key}"]`;
  const el = document.head.querySelector(sel);
  if (content === null) { el?.remove(); return; }
  const m = el ?? document.head.appendChild(document.createElement("meta"));
  m.setAttribute(attr, key);
  m.setAttribute("content", content);
}

export function applyHead(h: HeadMeta): void {
  document.title = h.title;
  upsertMeta("name", "description", h.description);
  const link = document.head.querySelector('link[rel="canonical"]');
  if (h.canonical === null) link?.remove();
  else {
    const l = link ?? document.head.appendChild(Object.assign(document.createElement("link"), { rel: "canonical" }));
    l.setAttribute("href", h.canonical);
  }
  upsertMeta("name", "robots", h.noindex ? "noindex, nofollow" : null);
  upsertMeta("property", "og:site_name", SITE_NAME);
  upsertMeta("property", "og:type", h.ogType);
  upsertMeta("property", "og:title", h.title);
  upsertMeta("property", "og:description", h.description);
  upsertMeta("property", "og:url", h.canonical);
  upsertMeta("name", "twitter:card", "summary");
  upsertMeta("name", "twitter:title", h.title);
  upsertMeta("name", "twitter:description", h.description);
  document.head.querySelectorAll('script[type="application/ld+json"]').forEach((s) => s.remove());
  for (const data of h.jsonLd) {
    const s = document.createElement("script");
    s.type = "application/ld+json";
    s.textContent = JSON.stringify(data);
    document.head.appendChild(s);
  }
}

export function applyMeta(route: Route, path: string, opts: { readonly noindex: boolean }): void {
  applyHead(headFor(route, path, opts));
}
