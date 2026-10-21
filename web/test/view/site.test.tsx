// M33 site shell: 11 routes + 404, History-API navigation, deep links, back/forward, SEO per route, brand.
import { afterEach, describe, expect, it } from "vitest";
import { act } from "preact/test-utils";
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
  ["/", "home", "See which products give you more of the nutrients you care about"],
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
    expect(h1(container)).toBe("See which products give you more of the nutrients you care about");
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

  it("home: large search submits explicitly to /search?q=; example ratios link to num/den; how it works", async () => {
    const { container } = await at("/");
    expect(container.querySelector(".hero .logo-lg")).not.toBeNull();
    const input = container.querySelector("#home-query") as HTMLInputElement;
    expect(input.getAttribute("autocomplete")).toBe("off");
    expect(input.hasAttribute("list")).toBe(false);
    const ex = [...container.querySelectorAll(".examples a")].map((a) => a.getAttribute("href"));
    expect(ex).toEqual([
      "/search?num=magnesium&den=sodium", "/search?num=vitamin_d&den=calcium", "/search?num=epa&den=dha", "/search?num=protein&den=energy",
    ]);
    expect(container.textContent).toContain("How it works");
    input.value = "x";
    await act(async () => { input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { (container.querySelector(".hero-search") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(container.textContent).toContain("Enter at least 2 characters");
    expect(window.location.pathname).toBe("/");
    input.value = "  magnesium   glycinate ";
    await act(async () => { input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { (container.querySelector(".hero-search") as HTMLFormElement).dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    expect(window.location.pathname + window.location.search).toBe("/search?q=magnesium+glycinate");
  });

  it("content pages are honest: owner review markers, no Associates/API claims, empty-catalog note", async () => {
    for (const p of ["/privacy", "/terms"]) {
      const { container } = await at(p);
      expect(container.querySelector("main")?.textContent).not.toContain("[OWNER REVIEW]");
    }
    {
      const { container } = await at("/affiliate-disclosure");
      expect(container.querySelector("main")?.textContent).toContain("[OWNER REVIEW]");
    }
    for (const p of ["/", "/about", "/methodology", "/learn", "/affiliate-disclosure", "/privacy", "/terms", "/contact"]) {
      const { container } = await at(p);
      const t = container.textContent ?? "";
      expect(t).not.toMatch(/Associates? (program|approved)|approved by Amazon|Product Advertising API/i);
      // M34: the Amazon phrase may appear ONLY inside the inactive future template on the affiliate page.
      const outside = [...container.querySelectorAll("main")].map((m) => {
        const c = m.cloneNode(true) as HTMLElement;
        c.querySelectorAll(".inactive-template").forEach((x) => x.remove());
        return c.textContent ?? "";
      }).join(" ");
      expect(outside).not.toMatch(/as an Amazon Associate/i);
      expect(t).not.toMatch(/ValueSight/);
    }
    const m = await at("/methodology");
    const t = m.container.textContent ?? "";
    for (const s of ["Label-first eligibility", "OCR uncertainty", "Serving bases", "Missing data", "Limits", "Price metrics are unavailable", "may be empty until authorised product data exists"]) {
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
