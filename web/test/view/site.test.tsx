// M33 site shell: 11 routes + 404, History-API navigation, deep links, back/forward, SEO per route, brand.
import { afterEach, describe, expect, it } from "vitest";
import { act } from "preact/test-utils";
import { ARTICLES } from "../../src/learn/index";
import { matchRoute } from "../../src/site/router";
import { CANONICAL_ORIGIN, ROUTE_META } from "../../src/site/seo";
import { MARK_PATHS, MARK_VIEWBOX } from "../../src/brand/Logo";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fakeController, flush, mount } from "./helpers";

let unmounters: Array<() => Promise<void>> = [];
afterEach(async () => { for (const u of unmounters) await u(); unmounters = []; });
async function at(path: string) {
  const r = await mount({ path, controller: fakeController() });
  unmounters.push(r.unmount);
  return r;
}
const h1 = (c: HTMLElement) => c.querySelector("main h1")?.textContent;
const popTo = async () => { await new Promise((r) => setTimeout(r, 20)); await flush(); };

const ROUTES: [string, string, string][] = [
  ["/", "home", "Understand nutrition labels and nutrient ratios"],
  ["/search", "search", "Rank products by a nutrient ratio"],
  ["/product/asin%3AUS%3AB000000001", "product", "Product details"],
  ["/compare", "compare", "Compare products"],
  ["/learn", "learn", "Learn about nutrient ratios"],
  ["/about", "about", "About ValueScope"],
  ["/methodology", "methodology", "Methodology"],
  ["/privacy", "privacy", "Privacy"],
  ["/terms", "terms", "Terms of use"],
  ["/contact", "contact", "Contact"],
  ["/affiliate-disclosure", "affiliate", "Affiliate disclosure"],
  ["/nope/nothing", "not_found", "Page not found"],
];

describe("routes (A2)", () => {
  it.each(ROUTES)("%s deep link renders %s with header, footer, one h1 and its SEO meta", async (path, name, title) => {
    const { container } = await at(path);
    expect(matchRoute(new URL(path, "https://x").pathname).name).toBe(name);
    expect(h1(container)).toBe(title);
    expect(container.querySelectorAll("h1").length).toBe(1);
    expect(container.querySelector("header nav[aria-label=Main]")).not.toBeNull();
    expect(container.querySelector("footer")).not.toBeNull();
    const meta = ROUTE_META[name as keyof typeof ROUTE_META];
    expect(document.title).toBe(meta.title);
    expect(document.head.querySelector('meta[name="description"]')?.getAttribute("content")).toBe(meta.description);
    const canonical = document.head.querySelector('link[rel="canonical"]')?.getAttribute("href") ?? null;
    if (name === "not_found") {
      expect(canonical).toBeNull();
      expect(document.head.querySelector('meta[name="robots"]')?.getAttribute("content")).toContain("noindex");
    } else {
      expect(canonical).toBe(CANONICAL_ORIGIN + new URL(path, "https://x").pathname);
      // M34: search, compare and product pages are noindex; content pages are indexable.
      const robots = document.head.querySelector('meta[name="robots"]')?.getAttribute("content") ?? null;
      if (["search", "compare", "product"].includes(name)) expect(robots).toContain("noindex");
      else expect(robots).toBeNull();
    }
  });

  it("links navigate client-side (pushState), back/forward restore pages, focus moves to the new h1", async () => {
    const { container } = await at("/");
    const len = window.history.length;
    const learn = [...container.querySelectorAll("header a")].find((a) => a.textContent === "Learn") as HTMLAnchorElement;
    await act(async () => { learn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    expect(window.location.pathname).toBe("/learn");
    expect(window.history.length).toBe(len + 1);
    expect(h1(container)).toBe("Learn about nutrient ratios");
    expect(document.activeElement).toBe(container.querySelector("main h1"));
    expect(learn.getAttribute("aria-current")).toBe("page");
    // More menu
    const more = [...container.querySelectorAll("button")].find((b) => b.textContent === "More") as HTMLButtonElement;
    await act(async () => { more.click(); });
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const about = container.querySelector("#more-menu a[href='/about']") as HTMLAnchorElement;
    await act(async () => { about.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 })); });
    expect(h1(container)).toBe("About ValueScope");
    window.history.back();
    await popTo();
    expect(window.location.pathname).toBe("/learn");
    expect(h1(container)).toBe("Learn about nutrient ratios");
    window.history.back();
    await popTo();
    expect(h1(container)).toBe("Understand nutrition labels and nutrient ratios");
    window.history.forward();
    await popTo();
    expect(h1(container)).toBe("Learn about nutrient ratios");
  });

  it("modified clicks are left to the browser", async () => {
    const { container } = await at("/");
    const learn = [...container.querySelectorAll("header a")].find((a) => a.textContent === "Learn") as HTMLAnchorElement;
    const ev = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ctrlKey: true });
    learn.addEventListener("click", (e) => e.preventDefault()); // stop jsdom from navigating
    await act(async () => { learn.dispatchEvent(ev); });
    expect(window.location.pathname).toBe("/");
  });

  it("home is educational: Learn button, chips for all 10 articles, no search form and no present-tense ranking claim", async () => {
    const { container } = await at("/");
    expect(container.querySelector(".hero .logo-lg")).not.toBeNull();
    expect(container.querySelector("#home-query, .hero-search, form")).toBeNull();
    expect(container.querySelector("main a.btn[href='/learn']")).not.toBeNull();
    const chips = [...container.querySelectorAll("main .chip-list a")].map((a) => a.getAttribute("href"));
    expect(chips.sort()).toEqual(ARTICLES.map((a) => `/learn/${a.slug}`).sort());
    expect(chips.length).toBe(10);
    const t = container.querySelector("main")?.textContent ?? "";
    expect(t).toContain("What ValueScope is building");
    expect(t).toMatch(/not available yet/);
    expect(t).not.toMatch(/ranks products by|rank products by|see which products|search for a product/i);
    expect(container.querySelector("main a[href^='/search']")).toBeNull();
  });

  it("header and footer navigation do not link to /search (the route still exists)", async () => {
    for (const p of ["/", "/learn", "/about"]) {
      const { container } = await at(p);
      expect(container.querySelector("header a[href^='/search'], footer a[href^='/search']"), p).toBeNull();
      expect(container.querySelector("footer")?.textContent, p).toContain("Product search and rankings are being developed and are not available yet.");
      expect(container.textContent, p).not.toMatch(/editorial draft|pending owner review/i);
    }
    expect(matchRoute("/search").name).toBe("search");
  });

  it("about makes no present-tense ranking claim and says what is being developed", async () => {
    const { container } = await at("/about");
    const t = container.querySelector("main")?.textContent ?? "";
    expect(t).toContain("independently operated educational website");
    expect(t).toContain("What ValueScope offers today");
    expect(t).toContain("What is being developed");
    expect(t).not.toMatch(/ranks products by|searches products and ranks/i);
    const m = await at("/methodology");
    expect(m.container.querySelector("main .notice")?.textContent).toMatch(/not available on the site yet/);
  });

  it("content pages are honest: no review markers, no Associates/API claims, rankings-not-available note", async () => {
    for (const p of ["/", "/about", "/methodology", "/learn", "/affiliate-disclosure", "/privacy", "/terms", "/contact"]) {
      const { container } = await at(p);
      const t = container.textContent ?? "";
      expect(t).not.toMatch(/Associates? (program|approved)|approved by Amazon|Product Advertising API/i);
      // M44: no Amazon Associate text anywhere, and no review markers.
      expect(t).not.toMatch(/amazon associate/i);
      expect(t).not.toMatch(/\[(OWNER|LEGAL) REVIEW\]/);
      expect(t).not.toMatch(/ValueSight/);
    }
    const m = await at("/methodology");
    const t = m.container.textContent ?? "";
    for (const s of ["Label-first eligibility", "OCR uncertainty", "Serving bases", "Missing data", "Limits", "Price metrics are unavailable", "rankings are not available yet"]) {
      expect(t).toContain(s);
    }
  });
});

describe("brand (A1)", () => {
  it("logo mark and two-tone wordmark are present in header and footer; the name is ValueScope", async () => {
    const { container } = await at("/learn");
    for (const scope of ["header", "footer"]) {
      const logo = container.querySelector(`${scope} .logo`)!;
      expect(logo.querySelector("svg.logo-mark")?.getAttribute("viewBox")).toBe(MARK_VIEWBOX);
      expect(logo.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
      expect(logo.querySelector(".wordmark-value")?.textContent).toBe("Value");
      expect(logo.querySelector(".wordmark-scope")?.textContent).toBe("Scope");
    }
    expect(container.querySelector("header a.brand-link")?.textContent).toContain("ValueScope");
    expect(container.textContent).not.toContain("ValueSight");
  });

  it("favicon is derived from the mark geometry and the PNG is not shipped", () => {
    const root = join(import.meta.dirname, "../..");
    const fav = readFileSync(join(root, "public/favicon.svg"), "utf8");
    for (const d of [MARK_PATHS.lids, MARK_PATHS.iris, MARK_PATHS.dollarS, MARK_PATHS.dollarBar]) expect(fav).toContain(`d="${d}"`);
    expect(fav).toContain("#1D9E75");
    const html = readFileSync(join(root, "index.html"), "utf8");
    expect(html).toContain('rel="icon" type="image/svg+xml" href="/favicon.svg"');
    expect(html).not.toMatch(/\.png/);
  });
});
