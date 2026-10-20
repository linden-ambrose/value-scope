// Per-route title, description, canonical and robots. Canonical is always https://valuescope.shop + path (no query).
import type { RouteName } from "./router";

export const CANONICAL_ORIGIN = "https://valuescope.shop";

export const ROUTE_META: Readonly<Record<RouteName, { readonly title: string; readonly description: string }>> = {
  home: { title: "ValueScope: compare nutrient ratios from product labels", description: "Rank products by any nutrient ratio, such as magnesium per sodium or EPA per DHA, using values read from Nutrition Facts labels." },
  search: { title: "Search and rank by nutrient ratio | ValueScope", description: "Search products and rank them by a nutrient ratio you choose, with every value's label source and limits shown." },
  product: { title: "Product label details | ValueScope", description: "Label-derived nutrients for one product, grouped and searchable, with provenance and warnings." },
  compare: { title: "Compare products | ValueScope", description: "Compare up to four products from one search side by side, with basis differences flagged." },
  learn: { title: "Learn about nutrient ratios | ValueScope", description: "What nutrient ratios mean, how serving bases work and why label data can be uncertain." },
  about: { title: "About | ValueScope", description: "What ValueScope is, what it does today and what it does not do yet." },
  methodology: { title: "Methodology | ValueScope", description: "Label-first eligibility, OCR uncertainty, serving bases, missing data and the limits of ValueScope rankings." },
  privacy: { title: "Privacy | ValueScope", description: "What ValueScope stores, what stays in your browser and what is never collected." },
  terms: { title: "Terms of use | ValueScope", description: "Terms for using ValueScope, an informational comparison tool." },
  contact: { title: "Contact | ValueScope", description: "How to contact the ValueScope team." },
  affiliate: { title: "Affiliate disclosure | ValueScope", description: "How ValueScope handles affiliate links and what it does not claim." },
  not_found: { title: "Page not found | ValueScope", description: "This page does not exist." },
};

const CANONICAL_PATH: Readonly<Record<RouteName, string | null>> = {
  home: "/", search: "/search", product: null, compare: "/compare", learn: "/learn", about: "/about", methodology: "/methodology",
  privacy: "/privacy", terms: "/terms", contact: "/contact", affiliate: "/affiliate-disclosure", not_found: null,
};

function ensure(sel: string, make: () => HTMLElement): HTMLElement {
  return document.head.querySelector<HTMLElement>(sel) ?? document.head.appendChild(make());
}

export function applyMeta(name: RouteName, path: string, opts: { readonly noindex: boolean }): void {
  const meta = ROUTE_META[name];
  document.title = meta.title;
  const desc = ensure('meta[name="description"]', () => Object.assign(document.createElement("meta"), { name: "description" }));
  desc.setAttribute("content", meta.description);
  const canonicalPath = CANONICAL_PATH[name] ?? (name === "product" ? path : null);
  const link = document.head.querySelector('link[rel="canonical"]');
  if (canonicalPath === null) link?.remove();
  else ensure('link[rel="canonical"]', () => Object.assign(document.createElement("link"), { rel: "canonical" }))
    .setAttribute("href", CANONICAL_ORIGIN + canonicalPath);
  const noindex = opts.noindex || name === "not_found";
  const robots = document.head.querySelector('meta[name="robots"]');
  if (noindex) ensure('meta[name="robots"]', () => Object.assign(document.createElement("meta"), { name: "robots" })).setAttribute("content", "noindex, nofollow");
  else robots?.remove();
}
