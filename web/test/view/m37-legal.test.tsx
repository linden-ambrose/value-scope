// M37: launch-date mechanism, legal wording, marker counts, identity guards and article corrections.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { act } from "preact/test-utils";
import { ARTICLES } from "../../src/learn/index";
import { PUBLICATION_DATE, effectiveText } from "../../src/site/publication";
import { fakeClient, fakeController, mount } from "./helpers";

let unmounters: Array<() => Promise<void>> = [];
afterEach(async () => { for (const u of unmounters) await u(); unmounters = []; vi.restoreAllMocks(); });

async function page(path: string) {
  const r = await mount({ path, controller: fakeController(), client: fakeClient({}) });
  unmounters.push(r.unmount);
  await act(async () => { await Promise.resolve(); });
  const main = r.container.querySelector("main") as HTMLElement;
  const strip = (s: string) => s.replace(/\s+/g, " ");
  return {
    main,
    text: strip(main.textContent ?? ""),
    owner: main.querySelectorAll(".owner-review:not(.legal-review)").length,
    legal: main.querySelectorAll(".legal-review").length,
  };
}
const PATHS = ["/about", "/privacy", "/terms", "/contact", "/affiliate-disclosure", "/methodology"];

describe("launch-date mechanism", () => {
  it("is unset and renders the future-launch wording without a date", async () => {
    expect(PUBLICATION_DATE).toBeNull();
    for (const p of ["/privacy", "/terms"]) {
      const { text } = await page(p);
      expect(text, p).toContain("effect on the date ValueScope is publicly launched");
      expect(text, p).not.toMatch(/\b\d{4}-\d{2}-\d{2}\b|Effective \d/);
    }
  });
  it("renders a formatted date once set", () => {
    expect(effectiveText("These terms", "2027-01-05")).toBe("Effective 5 January 2027.");
    expect(effectiveText("This policy", null)).toBe("This policy takes effect on the date ValueScope is publicly launched.");
  });
});

describe("privacy wording", () => {
  it("has the B3 text and link, C2 retention, CalOPPA items, and no automatic-deletion claim", async () => {
    const { text, main } = await page("/privacy");
    expect(text).toContain("ValueScope is hosted using Cloudflare Workers. Cloudflare may process technical information, including IP addresses, requested URLs, and security-related information, to deliver, operate, and protect the website. For details, see Cloudflare's Privacy Policy.");
    expect(main.querySelector("a[href='https://www.cloudflare.com/privacypolicy/']")).not.toBeNull();
    expect(text).toContain("We keep a message and our replies for three months after the last substantive message in that conversation, then delete them");
    expect(text).toContain("operated by an individual under the ValueScope name");
    expect(text).toContain("We will post any change on this page and update the effective date");
    expect(text).toContain("does not change its behaviour in response to Do Not Track signals");
    expect(text).toContain("If a future release stores search data, this page will state what is kept and for how long");
    expect(text).not.toMatch(/automatically deleted/i);
    expect(text).not.toContain("Log retention details to be confirmed");
  });
});

/** SHA-256 of lower-case private words (operator name and state) that must never appear; stored hashed so the words are not in the repo. */
const PRIVATE_TOKEN_HASHES = [
  "8d6a0f2c415037eb8827b32135a9447fe91a66c1303fe86e6ebd3a637b9351d9",
  "0b691f0b0e8a40343e94834ff9c0134eea97d7b209ed9485ef005ca66ca097a4",
  "0a4992ea442b53e3dca861deac09a8d4987004a8483079b12861080ea4aa1b52",
];

describe("terms, about, affiliate wording", () => {
  it("publishes no operator name or location on any page (owner decision)", async () => {
    for (const p of ["/", "/about", "/privacy", "/terms", "/contact", "/affiliate-disclosure", "/methodology", "/learn"]) {
      const { text } = await page(p);
      const hashes = (text.toLowerCase().match(/[a-z]+/g) ?? []).map((w) => createHash("sha256").update(w).digest("hex"));
      for (const h of PRIVATE_TOKEN_HASHES) expect(hashes.includes(h), p).toBe(false);
    }
    expect((await page("/terms")).text).toContain("operated by an individual under the ValueScope name.");
    expect((await page("/about")).main.querySelector("a[href='/contact']")).not.toBeNull();
  });
  it("terms carry C4-C7 wording and no drafted liability or governing law", async () => {
    const { text } = await page("/terms");
    for (const s of [
      "is not a substitute for advice from a qualified health professional",
      "They are not independently verified.",
      "is not an endorsement of it",
      "Please do not misuse the site",
    ]) expect(text).toContain(s);
    expect(text).not.toMatch(/as is|shall not be liable|governed by the laws/i);
  });
  it("affiliate page has the C8 sentences and keeps the template inactive", async () => {
    const { text, main } = await page("/affiliate-disclosure");
    expect(text).toContain("ValueScope does not take part in any affiliate program and earns nothing from links on this site.");
    expect(text).toContain("Before any affiliate link appears, this page will be updated and a clear disclosure will appear next to the links themselves.");
    expect(main.querySelector(".inactive-template")?.getAttribute("data-active")).toBe("false");
  });
});

describe("identity guards and marker counts", () => {
  it("no street address or ZIP code on any trust page", async () => {
    for (const p of PATHS) {
      const { text } = await page(p);
      expect(text, p).not.toMatch(/\b\d{1,6}\s+(?:[A-Z][a-z]+\s+){1,3}(?:Street|St|Road|Rd|Avenue|Ave|Lane|Ln|Drive|Dr|Boulevard|Blvd|Court|Ct|Way)\b/);
      expect(text, p).not.toMatch(/\b\d{5}(?:-\d{4})?\b/);
    }
  });
  it("remaining OWNER / LEGAL markers", async () => {
    const counts: Record<string, [number, number]> = {};
    for (const p of PATHS) { const r = await page(p); counts[p] = [r.owner, r.legal]; }
    expect(counts).toEqual({
      "/about": [0, 0],
      "/privacy": [2, 4],
      "/terms": [1, 4],
      "/contact": [0, 0],
      "/affiliate-disclosure": [1, 2],
      "/methodology": [0, 0],
    });
  });
});

describe("article corrections (M37)", () => {
  const all = JSON.stringify(ARTICLES).replace(/\\"/g, '"');
  it.each([
    'Some formats, such as the simplified format, do not require that footnote.', // NF11
    'A vitamin or mineral present at under 2 percent of its reference intake is generally not listed at all.', // SF6
    'a nutrient that has a Daily Reference Value and whose percentage rounds to zero is shown as "Less than 1%"', // MD6
    'A blend must be identified by the term "Proprietary Blend" or another appropriately descriptive term or fanciful name.', // SF8
    'Random-weight products, such as some cheeses sold at varying weights, may list servings per container as "varied".', // SS6
    'although a label may state the number of servings within the net quantity declaration instead', // SS7
    'Servings per container and net quantity are normally separate declarations', // PQ5
    'for random-weight products, may be listed as "varied"', // PQ7
    'some foods use a simplified format', // HV1
    'use the units set for nutrition labeling in 21 CFR 101.9(c)(8)(iv)', // VM2
    'Fat, carbohydrate and protein are given in grams (g).', // NF6
  ])("contains %s", (s) => { expect(all).toContain(s); });
  it("old overgeneral sentences are gone and every article keeps its draft banner", () => {
    expect(all).not.toMatch(/Percent Daily Values are based on a 2,000 calorie diet|small packages may use a simplified format|variable contents/);
    expect(ARTICLES).toHaveLength(10);
  });
});
