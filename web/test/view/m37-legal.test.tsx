// M37: launch-date mechanism, legal wording, marker counts, identity guards and article corrections.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { act } from "preact/test-utils";
import { ARTICLES } from "../../src/learn/index";
import { PUBLICATION_DATE, effectiveText } from "../../src/site/publication";
import { longDate } from "../../src/site/editorial";
import { rememberNutrients, type KeyValueStore } from "../../src/site/storage";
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
  it("states the state-independent contact handling in the present tense", async () => {
    const { text } = await page("/privacy");
    for (const s of [
      "The form says on the Contact page whether it is available. While it is unavailable, nothing can be sent.",
      "Cloudflare's email service delivers it to the operator's designated Gmail mailbox.",
      "cleaned up automatically once a month",
      "at least three calendar months have passed since its latest message",
      "any reply, from you or from ValueScope, restarts that period",
      "moved to the mailbox's Trash",
      "up to about four months",
      "about another 30 days",
      "Copies in Google's own backup systems are governed by Google's policies, and ValueScope does not control them.",
      "legal hold",
      "excluded from the ordinary clean-up",
      "A reply that Gmail does not group into its conversation is handled by hand",
    ]) expect(text, s).toContain(s);
    expect(text).not.toMatch(/currently switched off|not running yet|will be delivered|will store no message bodies|clean-up will move|When the contact form is (?:switched on|active)/i);
  });
  it("shows no draft banner and no 'Last updated' on the privacy page", async () => {
    const { text } = await page("/privacy");
    expect(text).not.toMatch(/Draft last revised|editorial draft/i);
    expect(text).not.toContain("Last updated");
  });
  it("has no owner or legal review markers on any trust page", async () => {
    for (const p of PATHS) {
      const r = await page(p);
      expect([r.owner, r.legal], p).toEqual([0, 0]);
      expect(r.text, p).not.toMatch(/\[(OWNER|LEGAL) REVIEW\]/);
    }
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
    expect((await page("/terms")).text).toContain("run by an individual under the ValueScope name.");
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
  it("terms carry C4-C7 wording, the L1 clause and no governing law", async () => {
    const { text } = await page("/terms");
    for (const s of [
      "is not a substitute for advice from a doctor, registered dietitian or other qualified health professional",
      "are not independently verified. A missing value is not a zero.",
      "is not an endorsement of it",
      "Please do not misuse the site",
      "To the fullest extent permitted by law, the operator is not liable",
    ]) expect(text).toContain(s);
    expect(text).not.toMatch(/as is|as available|governed by the laws|governing law|arbitrat|venue|exclusive jurisdiction|\$\s?\d|US\$/i);
  });
  it("affiliate page has the C8 sentences and no Amazon Associate template", async () => {
    const { text, main } = await page("/affiliate-disclosure");
    expect(text).toContain("ValueScope does not take part in any affiliate program and earns nothing from links on this site.");
    expect(text).toContain("Affiliate links and commissions are not active.");
    expect(text).toContain("Before any affiliate link appears, this page will be updated and a clear disclosure will appear next to the links themselves.");
    expect(main.querySelector(".inactive-template")).toBeNull();
    expect(text).not.toMatch(/amazon associate/i);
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
  it("no OWNER / LEGAL markers remain on any trust page", async () => {
    for (const p of PATHS) { const r = await page(p); expect([r.owner, r.legal], p).toEqual([0, 0]); }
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
  it("no article renders a draft banner; each shows its Last revised date", async () => {
    for (const a of ARTICLES) {
      const { main, text } = await page(`/learn/${a.slug}`);
      expect(main.querySelector(".draft-badge"), a.slug).toBeNull();
      expect(main.querySelector(".draft-status"), a.slug).toBeNull();
      expect(text, a.slug).not.toContain("Editorial draft, pending owner review");
      expect(text, a.slug).toContain(`Last revised ${longDate(a.updated)}`);
    }
  });
  it("the Learn index and trust pages show no draft banner", async () => {
    for (const p of ["/learn", ...PATHS]) {
      const { main, text } = await page(p);
      expect(main.querySelector(".draft-status"), p).toBeNull();
      expect(text, p).not.toMatch(/Editorial draft|pending owner review|Draft last revised/i);
    }
  });
});

const ECFR_PREFIX = "https://www.ecfr.gov/current/title-21/";
const ECFR_URL = {
  cfr1017: "https://www.ecfr.gov/current/title-21/chapter-I/subchapter-B/part-101/subpart-A/section-101.7",
  cfr1019: "https://www.ecfr.gov/current/title-21/chapter-I/subchapter-B/part-101/subpart-A/section-101.9",
  cfr10136: "https://www.ecfr.gov/current/title-21/chapter-I/subchapter-B/part-101/subpart-C/section-101.36",
} as const;
const ECFR_EXPECTED: Record<string, string[]> = {
  "how-to-read-a-nutrition-facts-label": [ECFR_URL.cfr1019],
  "how-valuescope-reads-labels": [ECFR_URL.cfr1019],
  "nutrients-per-calorie": [ECFR_URL.cfr1019],
  "missing-data-is-not-zero": [ECFR_URL.cfr1019, ECFR_URL.cfr10136],
  "how-to-read-a-supplement-facts-label": [ECFR_URL.cfr10136],
  "powders-capsules-tablets-and-softgels": [ECFR_URL.cfr10136],
  "package-quantity-and-price-comparison": [ECFR_URL.cfr1017],
  "serving-sizes-and-servings-per-container": [ECFR_URL.cfr1017],
  "vitamin-and-mineral-units": [ECFR_URL.cfr1019, ECFR_URL.cfr10136],
  "nutrient-to-nutrient-ratios": [],
};

describe("eCFR sources (M40)", () => {
  it("every eCFR URL is under the title-21 current path", () => {
    for (const u of Object.values(ECFR_URL)) expect(u.startsWith(ECFR_PREFIX)).toBe(true);
  });
  it("covers exactly the ten articles", () => {
    expect(Object.keys(ECFR_EXPECTED).sort()).toEqual(ARTICLES.map((a) => a.slug).sort());
  });
  it.each(Object.entries(ECFR_EXPECTED))("%s cites its eCFR URLs last, in order, and nothing else from eCFR", (slug, urls) => {
    const a = ARTICLES.find((x) => x.slug === slug);
    expect(a, slug).toBeDefined();
    const ecfr = a!.sources.map((s) => s.url).filter((u) => u.startsWith("https://www.ecfr.gov/"));
    expect(ecfr, slug).toEqual(urls);
    if (urls.length > 0) expect(a!.sources.slice(-urls.length).map((s) => s.url), slug).toEqual(urls);
    for (const s of a!.sources.filter((x) => x.url.startsWith("https://www.ecfr.gov/"))) {
      expect(s.publisher, slug).toBe("U.S. Government Publishing Office / Office of the Federal Register (eCFR)");
    }
  });
  it("renders the eCFR links on the article page", async () => {
    for (const [slug, urls] of Object.entries(ECFR_EXPECTED)) {
      const { main } = await page(`/learn/${slug}`);
      const hrefs = Array.from(main.querySelectorAll('section[aria-labelledby="sources"] a')).map((x) => x.getAttribute("href"));
      for (const u of urls) expect(hrefs, slug).toContain(u);
    }
  });
});

/** SHA-256 of each article file with its `  sources: [...]` line removed. Locks the article prose and examples (M40). */
const ARTICLE_BODY_HASHES: Record<string, string> = {
  "how-valuescope-reads-labels.ts": "8e6abf8c7119603f216dedf896c3b519eb7421b01068ec82f039a7400423a585",
  "missing-data.ts": "6dab227e3c136114a7711cfa6bd0e9a2254890faa0ed545735d8b0fb6ca05b25",
  "nutrient-ratios.ts": "9045efba6436038d5ec6a6e19cf278c9d37be66ce73586589556bafb3150fb80",
  "nutrients-per-calorie.ts": "369d2745aeef87a2bf7f9ba375cd44e7fbcdb50127eede82e94f1d6bd20bf0f2",
  "nutrition-facts-label.ts": "e8afe6a534e2cd9870541c72bfaf4458f35c3523e94280f9eb317c886b107d26",
  "package-quantity.ts": "e5b6d0696a29dc350416292df6c30d4ab27d79ee66c0ab72de7ebbd87bf44697",
  "serving-sizes.ts": "b6b310d0ab2fd2d09d712385c40cd57ec2b4a7b955c6d7c46280657443d90f30",
  "supplement-facts-label.ts": "fefa65a25f780f963b42da14c9803f0b2bcbc94629172d545d3d8c53ba214e10",
  "supplement-forms.ts": "060f9efa52dcc965bfc366891353970b89a829c6f520a3f6e03a3a4a71be5e5b",
  "vitamin-mineral-units.ts": "a53a63ebcb78d2f7195c4f9b685098e904e3f835e74574f6e4f973a14bd18900",
};
describe("article prose is unchanged apart from the sources line (M40)", () => {
  const dir = join(import.meta.dirname, "../../src/learn/articles");
  it.each(Object.entries(ARTICLE_BODY_HASHES))("%s", (file, hash) => {
    const body = readFileSync(join(dir, file), "utf8").split("\n").filter((l) => !l.startsWith("  sources: [")).join("\n");
    expect(createHash("sha256").update(body).digest("hex")).toBe(hash);
  });
  it("covers every article file", () => {
    expect(readdirSync(dir).filter((f) => f.endsWith(".ts")).sort()).toEqual(Object.keys(ARTICLE_BODY_HASHES).sort());
  });
});

describe("M41 trust wording", () => {
  it("no trust page renders a [F] or [J] placeholder", async () => {
    for (const p of PATHS) {
      const { text } = await page(p);
      expect(text, p).not.toMatch(/\[(F|J)\]/);
    }
  });
  it("privacy describes browser storage as in use, not absent", async () => {
    const { text } = await page("/privacy");
    expect(text).not.toMatch(/no (browser )?storage|does not use (local|browser) storage/i);
    expect(text).toContain("Its only use of browser storage");
  });
  it("privacy has no pre-launch contact-form wording", async () => {
    const { text } = await page("/privacy");
    expect(text).not.toContain("When the form is available");
    expect(text).not.toMatch(/message is delivered|provides hosting and email delivery/);
  });
  it("the recent-nutrients store writes only its own key, capped at eight entries", () => {
    const mem = new Map<string, string>();
    const writes: string[] = [];
    const store: KeyValueStore = {
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => { writes.push(k); mem.set(k, v); },
    };
    rememberNutrients(Array.from({ length: 10 }, (_, i) => `nut_${"abcdefghij"[i]}`), store);
    expect(writes.length).toBeGreaterThan(0);
    expect([...new Set(writes)]).toEqual(["valuescope.recentNutrients.v1"]);
    const saved: unknown = JSON.parse(mem.get("valuescope.recentNutrients.v1") ?? "null");
    expect(Array.isArray(saved) && saved.length).toBe(8);
  });
});

describe("M42 privacy accuracy", () => {
  it("states when the nutrient list changes and that only the ranked pair is sent", async () => {
    const { text } = await page("/privacy");
    for (const s of [
      "The list is updated when a ranking starts, including one opened from a shared link, even if that ranking then fails.",
      "The list itself is never sent to ValueScope's server; only the two nutrients of a ranking you request are sent, as part of that request.",
      "It has no automatic expiry",
    ]) expect(text, s).toContain(s);
    expect(text).not.toMatch(/updated only when|kept only in this browser|stays empty/i);
  });
  it("describes contact delivery and the clean-up in the present tense, and promises no response deadline", async () => {
    const { text } = await page("/privacy");
    expect(text).toContain("Contact messages in that mailbox are cleaned up automatically once a month.");
    expect(text).not.toContain("not running yet");
    expect(text).toContain("You can ask to access, correct or delete information we hold about you");
    expect(text).toContain("We will handle such requests as required by applicable law.");
    expect(text).not.toMatch(/within (a )?(reasonable time|\d+ (days|weeks))|respond within/i);
  });
  it("says new searches are switched off and search text is not stored", async () => {
    const { text } = await page("/privacy");
    expect(text).toContain("In the current release new searches are switched off.");
    expect(text).toContain("it is not stored, because this release has no database");
  });
});
