// M34: Learn articles, trust pages and per-route head tags (title, description, canonical, robots, Open Graph, Twitter, JSON-LD).
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiClient } from "../../src/api/client";
import { act } from "preact/test-utils";
import { ARTICLES, TOPICS } from "../../src/learn/index";
import { ALLOWED_SOURCE_URLS } from "../../src/learn/sources";
import type { Article, Block, Inline } from "../../src/learn/types";
import { matchRoute } from "../../src/site/router";
import { ARTICLE_AUTHOR, CANONICAL_ORIGIN, ROUTE_META, articleTitle } from "../../src/site/seo";
import { DEFAULT_SITE_ORIGIN } from "../../src/site/origin";
import { REASON_EXPLAINED } from "../../src/pages/ContentPages";
import { fakeController, mount } from "./helpers";

let unmounters: Array<() => Promise<void>> = [];
afterEach(async () => { for (const u of unmounters) await u(); unmounters = []; });
async function at(path: string, preview = false) {
  const r = await mount({ path, controller: fakeController(), preview });
  unmounters.push(r.unmount);
  return r;
}
const head = (sel: string, attr = "content") => document.head.querySelector(sel)?.getAttribute(attr) ?? null;
const jsonLd = () => [...document.head.querySelectorAll('script[type="application/ld+json"]')].map((s) => JSON.parse(s.textContent ?? "{}"));

const CONTENT: [string, string][] = [
  ["/", "home"], ["/learn", "learn"], ["/about", "about"], ["/methodology", "methodology"], ["/privacy", "privacy"],
  ["/terms", "terms"], ["/contact", "contact"], ["/affiliate-disclosure", "affiliate"],
];
const ARTICLE_PATHS = ARTICLES.map((a) => `/learn/${a.slug}`);

function inlineText(t: Inline): string {
  return typeof t === "string" ? t : t.map((s) => (typeof s === "string" ? s : "href" in s ? s.text : s.strong)).join("");
}
function blockText(b: Block): string {
  switch (b.kind) {
    case "p": case "note": return inlineText(b.text);
    case "h3": case "review": return b.text;
    case "ul": case "ol": return b.items.map(inlineText).join(" ");
    case "example": return [b.title, ...b.steps.map(inlineText), b.result !== undefined ? inlineText(b.result) : ""].join(" ");
    case "table": return [b.caption, ...b.head, ...b.rows.flat()].join(" ");
  }
}
const words = (a: Article): number =>
  [a.title, a.lead, ...a.sections.flatMap((s) => [s.title, ...s.blocks.filter((b) => b.kind !== "review").map(blockText)])].join(" ").split(/\s+/).filter(Boolean).length;
function links(a: Article): string[] {
  const out = a.related.map((r) => r.href);
  for (const s of a.sections) for (const b of s.blocks) {
    const ins: Inline[] = b.kind === "p" || b.kind === "note" ? [b.text] : b.kind === "ul" || b.kind === "ol" ? [...b.items] : b.kind === "example" ? [...b.steps, ...(b.result ? [b.result] : [])] : [];
    for (const i of ins) if (typeof i !== "string") for (const sp of i) if (typeof sp !== "string" && "href" in sp) out.push(sp.href);
  }
  return out;
}

describe("Learn article data (B2)", () => {
  it("has 10 distinct articles with unique slugs, titles and descriptions, grouped into known topics", () => {
    expect(ARTICLES.length).toBe(10);
    for (const k of ["slug", "title", "description", "lead"] as const) expect(new Set(ARTICLES.map((a) => a[k])).size).toBe(10);
    for (const a of ARTICLES) {
      expect(a.slug).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      expect(TOPICS.map((t) => t.id)).toContain(a.topic);
      expect(a.description.length).toBeGreaterThan(50);
      expect(a.description.length).toBeLessThanOrEqual(160);
      expect(a.published).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(a.updated >= a.published).toBe(true);
    }
  });
  it.each(ARTICLES.map((a) => [a.slug, a] as const))("%s is substantive, sourced and linked", (_s, a) => {
    const n = words(a);
    expect(n, `${a.slug}: ${n} words`).toBeGreaterThanOrEqual(600);
    expect(n, `${a.slug}: ${n} words`).toBeLessThanOrEqual(1100);
    expect(a.sections.length).toBeGreaterThanOrEqual(4);
    expect(new Set(a.sections.map((s) => s.id)).size).toBe(a.sections.length);
    // Worked examples use explicit units and say they are hypothetical.
    const ex = a.sections.flatMap((s) => s.blocks).filter((b) => b.kind === "example");
    expect(ex.length).toBeGreaterThanOrEqual(1);
    for (const e of ex) expect(blockText(e)).toMatch(/\b(mg|mcg|g|kcal|capsules?|softgels?|units?)\b/);
    expect(a.sources.length).toBeGreaterThanOrEqual(1);
    for (const s of a.sources) expect(ALLOWED_SOURCE_URLS.has(s.url), s.url).toBe(true);
    expect(a.related.length).toBeGreaterThanOrEqual(2);
    expect(a.related.length).toBeLessThanOrEqual(4);
    for (const l of links(a)) {
      expect(l.startsWith("/"), l).toBe(true);
      expect(matchRoute(new URL(l, "https://x").pathname).name, l).not.toBe("not_found");
    }
    // No health/benefit claims or invented authority.
    const text = [a.lead, ...a.sections.flatMap((s) => s.blocks.map(blockText))].join(" ");
    expect(text).not.toMatch(/\b(cures?|prevents? (disease|illness)|boosts? (your|immunity|energy|metabolism)|heals?|detox\w*|studies show|research shows|doctors? recommend|clinically proven|experts? agree|good for your health|improves? (your )?health|healthier choice)\b/i);
    expect(text).not.toMatch(/\b(you should take|we recommend)\b/i);
  });
  it("article 10 describes the real pipeline", () => {
    const a = ARTICLES.find((x) => x.slug === "how-valuescope-reads-labels")!;
    const t = a.sections.flatMap((s) => s.blocks.map(blockText)).join(" ");
    for (const s of ["label-first", "Unverified (read from label image)", "never filled in as zero", "never used to rank", "flavour", "net weight", "do not stop the product from being ranked", "Price-based ratios are unavailable", "first 100 products"]) {
      expect(t.toLowerCase()).toContain(s.toLowerCase());
    }
  });
});

describe("every public route and article renders with unique head tags and a draft status or revised date (B2, B4)", () => {
  it.each([...CONTENT, ...ARTICLE_PATHS.map((p) => [p, "article"] as [string, string])])("%s", async (path, name) => {
    const { container } = await at(path);
    expect(matchRoute(path).name).toBe(name);
    expect(container.querySelectorAll("main h1").length).toBe(1);
    if (name === "article") {
      // M40: articles no longer carry the draft banner; they show a plain "Last revised" line.
      expect(container.querySelector("main .draft-status")).toBeNull();
      expect(container.querySelector("main .article-updated")?.textContent).toMatch(/^Last revised /);
    } else {
      expect(container.querySelector("main .draft-status")?.textContent).toMatch(/editorial draft, pending owner review/i);
    }
    const canonical = head('link[rel="canonical"]', "href");
    expect(canonical).toBe(CANONICAL_ORIGIN + path);
    expect(CANONICAL_ORIGIN).toBe(DEFAULT_SITE_ORIGIN);
    expect(head('meta[name="robots"]')).toBeNull();
    expect(head('meta[property="og:url"]')).toBe(canonical);
    expect(head('meta[property="og:title"]')).toBe(document.title);
    expect(head('meta[property="og:description"]')).toBe(head('meta[name="description"]'));
    expect(head('meta[property="og:site_name"]')).toBe("ValueScope");
    expect(head('meta[name="twitter:card"]')).toBe("summary");
    expect(head('meta[name="twitter:title"]')).toBe(document.title);
    expect(head('meta[property="og:image"]')).toBeNull();
    if (name === "article") {
      const a = ARTICLES.find((x) => path.endsWith(x.slug))!;
      expect(document.title).toBe(articleTitle(a));
      expect(head('meta[name="description"]')).toBe(a.description);
      expect(head('meta[property="og:type"]')).toBe("article");
      expect(jsonLd()).toEqual([{
        "@context": "https://schema.org", "@type": "Article", headline: a.title, description: a.description, datePublished: a.published,
        dateModified: a.updated, author: { "@type": "Organization", name: ARTICLE_AUTHOR }, mainEntityOfPage: canonical,
      }]);
      expect(ARTICLE_AUTHOR).toBe("ValueScope editorial (draft)");
      // Template: breadcrumbs, contents, h2/h3, sources, related, disclaimer.
      expect([...container.querySelectorAll("nav.breadcrumbs a")].map((x) => x.getAttribute("href"))).toEqual(["/", "/learn"]);
      const toc = [...container.querySelectorAll("nav.toc a")].map((x) => x.getAttribute("href")!);
      expect(toc.length).toBe(a.sections.length + 1);
      for (const h of toc) expect(container.querySelector(h)).not.toBeNull();
      expect(container.querySelectorAll("article h2").length).toBeGreaterThanOrEqual(a.sections.length + 2);
      expect([...container.querySelectorAll(".sources a")].map((x) => x.getAttribute("href"))).toEqual(a.sources.map((s) => s.url));
      expect(container.querySelectorAll(".related-links a").length).toBe(a.related.length);
      expect(container.querySelector(".worked-example .example-kicker")?.textContent).toBe("Worked example (hypothetical numbers)");
      expect(container.querySelector(".article-disclaimer")?.textContent).toContain("not medical");
    } else {
      expect(document.title).toBe(ROUTE_META[name as keyof typeof ROUTE_META].title);
      expect(head('meta[property="og:type"]')).toBe("website");
      const ld = jsonLd();
      if (name === "home") {
        expect(ld).toEqual([
          { "@context": "https://schema.org", "@type": "WebSite", name: "ValueScope", url: `${CANONICAL_ORIGIN}/` },
          { "@context": "https://schema.org", "@type": "Organization", name: "ValueScope", url: `${CANONICAL_ORIGIN}/` },
        ]);
      } else expect(ld).toEqual([]);
    }
    expect(JSON.stringify(jsonLd())).not.toMatch(/SearchAction|aggregateRating|Review|Product|Offer|potentialAction/);
  });

  it("titles and descriptions are unique across all routes and articles", async () => {
    const seen: { title: string; desc: string }[] = [];
    for (const [p] of [...CONTENT, ...ARTICLE_PATHS.map((x) => [x])] as [string][]) {
      await at(p);
      seen.push({ title: document.title, desc: head('meta[name="description"]') ?? "" });
    }
    expect(new Set(seen.map((s) => s.title)).size).toBe(seen.length);
    expect(new Set(seen.map((s) => s.desc)).size).toBe(seen.length);
  });

  it("unknown /learn slugs are a 404", async () => {
    expect(matchRoute("/learn/not-an-article").name).toBe("not_found");
    expect(matchRoute("/learn/HOW-to-read-a-nutrition-facts-label").name).toBe("not_found");
  });
});

describe("noindex boundaries (B4)", () => {
  it.each(["/search", "/compare", "/product/asin%3AUS%3AB000000001", "/nope", "/learn/nope"])("%s is noindex with no JSON-LD", async (p) => {
    await at(p);
    expect(head('meta[name="robots"]')).toBe("noindex, nofollow");
    expect(jsonLd()).toEqual([]);
  });
  it.each(["/", "/learn", ...ARTICLE_PATHS.slice(0, 2), "/affiliate-disclosure"])("preview build marks %s noindex", async (p) => {
    await at(p, true);
    expect(head('meta[name="robots"]')).toBe("noindex, nofollow");
    expect(jsonLd()).toEqual([]);
  });
});

describe("internal links resolve (B2)", () => {
  it.each([...CONTENT.map(([p]) => p), ...ARTICLE_PATHS])("every internal link on %s is a known route", async (p) => {
    const { container } = await at(p);
    const hrefs = [...container.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")!);
    expect(hrefs.length).toBeGreaterThan(5);
    for (const h of hrefs) {
      if (h.startsWith("#")) { expect(container.querySelector(h), h).not.toBeNull(); continue; }
      if (/^https?:\/\//.test(h)) { expect(ALLOWED_SOURCE_URLS.has(h) || h === "https://www.cloudflare.com/privacypolicy/", h).toBe(true); continue; }
      expect(h.startsWith("/"), h).toBe(true);
      expect(matchRoute(new URL(h, "https://x").pathname).name, h).not.toBe("not_found");
    }
  });
  it("the footer links every Learn article and every trust page; the Learn index groups articles by topic", async () => {
    const { container } = await at("/learn");
    const foot = [...container.querySelectorAll("footer a")].map((a) => a.getAttribute("href"));
    for (const p of [...ARTICLE_PATHS, "/about", "/methodology", "/privacy", "/terms", "/contact", "/affiliate-disclosure"]) expect(foot).toContain(p);
    const sections = [...container.querySelectorAll("main section.topic")];
    expect(sections.map((s) => s.querySelector("h2")?.textContent)).toEqual(TOPICS.map((t) => t.title));
    const listed = sections.flatMap((s) => [...s.querySelectorAll("h3 a")].map((a) => a.getAttribute("href")));
    expect(listed.sort()).toEqual([...ARTICLE_PATHS].sort());
  });
  it("in-page anchor links from another page scroll to the target section", async () => {
    const { container } = await at("/learn/missing-data-is-not-zero");
    const a = [...container.querySelectorAll("main a")].find((x) => x.getAttribute("href") === "/methodology#missing-data") as HTMLAnchorElement;
    await act(async () => { a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    expect(window.location.pathname + window.location.hash).toBe("/methodology#missing-data");
    expect(container.querySelector("#missing-data")).not.toBeNull();
  });
});

describe("trust pages (B3)", () => {
  it("about lists what ValueScope does not do yet", async () => {
    const { container } = await at("/about");
    const items = [...container.querySelectorAll("#not-yet + ul li")].map((l) => l.textContent ?? "");
    expect(items.length).toBeGreaterThanOrEqual(6);
    expect(items.join(" ")).toMatch(/price/i);
    expect(items.join(" ")).toMatch(/medical/i);
    expect(items.join(" ")).toMatch(/affiliate/i);
  });
  it("methodology explains every existing reason code in plain words, ratios are not recommendations, not medical advice", async () => {
    const { container } = await at("/methodology");
    const codes = [...container.querySelectorAll(".reason-item")].map((d) => d.getAttribute("data-reason"));
    expect(codes.sort()).toEqual(Object.keys(REASON_EXPLAINED).sort());
    expect(codes.length).toBe(11);
    const t = container.textContent ?? "";
    expect(t).toContain("not a recommendation");
    expect(t).toContain("not medical advice");
  });
  it("affiliate page: no active participation claim; the Amazon phrase is only in the inactive, labelled template", async () => {
    const { container } = await at("/affiliate-disclosure");
    const main = container.querySelector("main")!;
    expect(main.textContent).toContain("ValueScope does not currently participate in any affiliate programme.");
    const tpl = main.querySelector(".inactive-template")!;
    expect(tpl.getAttribute("data-active")).toBe("false");
    expect(tpl.querySelector("h3")?.textContent).toBe("Not active: to be used only after approval");
    expect(tpl.textContent).toContain("As an Amazon Associate I earn from qualifying purchases.");
    const outside = main.cloneNode(true) as HTMLElement;
    outside.querySelector(".inactive-template")!.remove();
    expect(outside.textContent).not.toMatch(/as an amazon associate|we (earn|receive) (a )?commission|participates? in the amazon|amazon services llc associates/i);
    expect(outside.textContent).not.toMatch(/approved|partner(ed)? with amazon|live prices are/i);
  });
  it("owner and legal markers are present on the trust pages", async () => {
    for (const p of ["/privacy", "/terms", "/affiliate-disclosure"]) {
      const { container } = await at(p);
      expect(container.querySelector("main")?.textContent, p).toContain("[OWNER REVIEW]");
    }
    // M36: the Contact placeholder was resolved by the form; the page still carries its draft banner.
    const c = await at("/contact");
    expect(c.container.querySelector("main")?.textContent).not.toContain("[OWNER REVIEW]");
    expect(c.container.querySelector("main .draft-status")?.textContent).toMatch(/editorial draft, pending owner review/i);
    for (const p of ["/privacy", "/terms", "/affiliate-disclosure"]) {
      const { container } = await at(p);
      expect(container.querySelectorAll("main .legal-review").length, p).toBeGreaterThanOrEqual(1);
      expect(container.querySelector("main")?.textContent).toContain("[LEGAL REVIEW]");
    }
    const t = await at("/terms");
    expect(t.container.querySelectorAll("main .legal-review").length).toBeGreaterThanOrEqual(4);
  });
  it("privacy states the real behaviour and makes no display/suggestion claim; no invented contact details", async () => {
    for (const p of ["/privacy", "/contact", "/about", "/terms"]) {
      const { container } = await at(p);
      const t = container.querySelector("main")?.textContent ?? "";
      expect(t).not.toMatch(/@[a-z0-9-]+\.[a-z]{2,}|\+?\d[\d\s()-]{7,}\d|\b\d{1,5} [A-Z][a-z]+ (Street|St|Road|Rd|Avenue|Ave)\b/);
    }
    const { container } = await at("/privacy");
    const t = container.querySelector("main")?.textContent ?? "";
    // Accurate statements (verified against worker code: migrations/0001_init.sql recent_queries, client-key.ts clientBucket,
    // compose.ts PRUNE_APPLY dry-run default, site/storage.ts localStorage).
    for (const s of [
      "kept only in this browser's local storage",
      "sent to the server only to answer that request. It is not stored",
      "no rate-limit counters and no IP address hashes",
      "If search processing is enabled in a future release",
      "This page will be updated before search processing is enabled",
      "would be stored without your identity",
      "a normalised form, request counts and timestamps",
      "Stored search texts are not shown to other visitors.",
      "does not suggest or display other visitors' searches",
      "keyed with a secret salt when the operator has configured one; otherwise it is a plain, unsalted SHA-256 hash",
      "not yet applied automatically",
      "no accounts",
      "no cookies and loads no analytics",
    ]) expect(t, s).toContain(s);
    // No claim that searches are suggested or displayed to anyone, and no unconditional "salted".
    expect(t).not.toMatch(/(can|may|will) be suggested|we (suggest|show|display) (recent|other)|recent searches (are|can be) (shown|displayed|suggested)/i);
    expect(t).not.toMatch(/uses a salted hash/i);
    expect(t).not.toMatch(/(^|[^a-z])(is|are) stored without your identity/i);
    const future = t.indexOf("If search processing is enabled in a future release");
    expect(t.indexOf("salted")).toBeGreaterThan(future);
    expect(t.indexOf("normalised form")).toBeGreaterThan(future);
    expect(container.querySelectorAll("main .legal-review").length).toBeGreaterThanOrEqual(2);
  });
  it("the site never requests /api/recent-queries", async () => {
    const fetchSpy = vi.fn(async () => new Response("{}", { status: 404 }));
    const orig = globalThis.fetch;
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    try {
      for (const p of ["/", "/search", "/search?q=whey", "/learn", "/privacy"]) await at(p);
      const r = await mount({ path: "/search?q=whey", client: createApiClient({ fetch: fetchSpy as unknown as typeof fetch }), controller: fakeController() });
      unmounters.push(r.unmount);
    } finally {
      globalThis.fetch = orig;
    }
    expect(fetchSpy).toHaveBeenCalled(); // the real client did make requests (registry), none to recent-queries
    for (const c of fetchSpy.mock.calls as unknown as [unknown][]) expect(String(c[0])).not.toContain("recent-queries");
    expect(Object.keys(createApiClient())).not.toContain("recentQueries");
  });
});
