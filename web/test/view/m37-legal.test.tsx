// M37: launch-date mechanism, legal wording, marker counts, identity guards and article corrections.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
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

describe("privacy contact retention (M38)", () => {
  it("states the activated-state handling conditionally and keeps the inactive sentence", async () => {
    const { text } = await page("/privacy");
    expect(text).toContain("Until then, the form is switched off and nothing is sent.");
    for (const s of [
      "When the contact form is switched on, your message will be delivered by Cloudflare's email service to the operator's Gmail mailbox.",
      "The ValueScope website will store no message bodies.",
      "A monthly clean-up will move conversations whose latest message is at least three calendar months old to the mailbox's Trash, so a conversation can stay in the active mailbox for up to about four months.",
      "Gmail permanently deletes Trash after up to 30 days.",
      "Copies in Google's own backup systems are governed by Google's policies, and ValueScope does not control them.",
      "Messages under a legal hold will be kept as long as legally necessary.",
    ]) expect(text).toContain(s);
    expect(text).not.toMatch(/clean-up (?:moves|runs|is running|is active)|(?:is|are) now delivered|then delete them/i);
    expect(text).not.toContain("When the contact form is active");
  });
  it("shows 'Draft last revised' and not 'Last updated'", async () => {
    const { text } = await page("/privacy");
    expect(text).toContain("Draft last revised");
    expect(text).not.toContain("Last updated");
  });
  it("keeps 4 owner and 10 legal markers across the trust pages", async () => {
    let o = 0, l = 0;
    for (const p of PATHS) { const r = await page(p); o += r.owner; l += r.legal; }
    expect([o, l]).toEqual([4, 10]);
  });
});

describe("privacy wording", () => {
  it("has the B3 text and link, C2 retention, CalOPPA items, and no automatic-deletion claim", async () => {
    const { text, main } = await page("/privacy");
    expect(text).toContain("ValueScope is hosted using Cloudflare Workers. Cloudflare may process technical information, including IP addresses, requested URLs, and security-related information, to deliver, operate, and protect the website. For details, see Cloudflare's Privacy Policy.");
    expect(main.querySelector("a[href='https://www.cloudflare.com/privacypolicy/']")).not.toBeNull();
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

/** Normalise (strip accents), lower-case and hash every alphabetic token. */
const normalise = (t: string): string => t.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
const tokenHashes = (t: string): Set<string> =>
  new Set((normalise(t).match(/[a-z]+/g) ?? []).map((w) => createHash("sha256").update(w).digest("hex")));
function expectNoPrivateTokens(text: string, where: string): void {
  const hashes = tokenHashes(text);
  for (const h of PRIVATE_TOKEN_HASHES) expect(hashes.has(h), where).toBe(false);
}
const headText = (): string => {
  const metas = [...document.head.querySelectorAll("meta[name='description'], meta[property^='og:'], meta[name^='twitter:']")]
    .map((m) => m.getAttribute("content") ?? "");
  return [document.title, ...metas].join(" ");
};

describe("terms, about, affiliate wording", () => {
  it("publishes no operator name or location on any page, title or meta (owner decision)", async () => {
    const paths = ["/", "/about", "/privacy", "/terms", "/contact", "/affiliate-disclosure", "/methodology", "/learn", "/no-such-page-xyz",
      ...ARTICLES.map((a) => `/learn/${a.slug}`)];
    expect(paths.length).toBe(10 + 9);
    for (const p of paths) {
      const { text } = await page(p);
      expectNoPrivateTokens(text, p);
      expectNoPrivateTokens(headText(), `${p} head`);
      expect(document.title.length, `${p} title`).toBeGreaterThan(0);
    }
    expect((await page("/terms")).text).toContain("operated by an individual under the ValueScope name.");
    expect((await page("/about")).main.querySelector("a[href='/contact']")).not.toBeNull();
  });
  const dist = join(import.meta.dirname, "../../dist");
  it.skipIf(!existsSync(join(dist, "index.html")))("built output contains no operator name or location", () => {
    const files = [join(dist, "index.html"), join(dist, "sitemap.xml"),
      ...(existsSync(join(dist, "assets")) ? readdirSync(join(dist, "assets")).map((f) => join(dist, "assets", f)) : [])]
      .filter((f) => existsSync(f));
    expect(files.length).toBeGreaterThan(2);
    for (const f of files) expectNoPrivateTokens(readFileSync(f, "utf8"), f);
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
  it("old overgeneral sentences are gone", () => {
    expect(all).not.toMatch(/Percent Daily Values are based on a 2,000 calorie diet|small packages may use a simplified format|variable contents/);
    expect(ARTICLES).toHaveLength(10);
  });
  it("every article renders its draft banner", async () => {
    for (const a of ARTICLES) {
      const { main, text } = await page(`/learn/${a.slug}`);
      expect(main.querySelector(".draft-badge"), a.slug).not.toBeNull();
      expect(text, a.slug).toContain("Editorial draft, pending owner review");
      expect(text, a.slug).toContain("Draft last revised");
    }
  });
});
