// Private preview: synthetic products ranked by the REAL worker engine; fails closed off loopback; banner + noindex.
import { afterEach, describe, expect, it } from "vitest";
import { render } from "preact";
import { act } from "preact/test-utils";
import { boot, isLoopbackHost } from "../../src/preview/boot";
import { createPreviewClient, previewNutrients } from "../../src/preview/client";
import { PREVIEW_PRODUCTS, PREVIEW_SEARCH_ID, previewProductId } from "../../src/preview/data";
import { buildLabelGatedMetricRanking } from "../../../worker/src/domain/metric-ranking";
import { flush } from "../view/helpers";

let roots: HTMLElement[] = [];
afterEach(async () => {
  for (const r of roots) { await act(async () => { render(null, r); }); r.remove(); }
  roots = [];
  document.head.querySelector('meta[name="robots"]')?.remove();
});
const root = () => { const r = document.createElement("div"); document.body.appendChild(r); roots.push(r); return r; };
const idOf = (code: string) => `asin:US:${code}`;

describe("preview client uses the worker engine (A8, A9)", () => {
  it("imports the real pure engine (no local ratio maths)", () => {
    expect(typeof buildLabelGatedMetricRanking).toBe("function");
  });

  it("ranks label-eligible synthetic products; label-unusable and database-only products never rank", async () => {
    const c = createPreviewClient(() => Date.parse("2026-06-01T12:00:00Z"));
    const r = await c.getMetricRanking!(PREVIEW_SEARCH_ID, { numerator: "magnesium", denominator: "sodium", direction: "higher_is_better", limit: 100 });
    if (r.kind !== "ok") throw new Error("expected ok");
    const ranked = r.body.ranked.map((i) => i.productId);
    expect(ranked).toEqual([idOf("SYNTH00001"), idOf("SYNTH00009"), idOf("SYNTH00004"), idOf("SYNTH00002")]);
    expect(r.body.ranked.map((i) => i.value)).toEqual([40, 550 / 18, 5, 0.12]);
    for (const code of ["SYNTH00010", "SYNTH00011"]) {
      expect(ranked).not.toContain(idOf(code));
      expect(r.body.unrankable.find((i) => i.productId === idOf(code))?.reasons.map((x) => x.code)).toEqual(["no_nutrition_match"]);
    }
    // An invalid label value is missing, not zero: pea protein's unreadable magnesium makes it unrankable.
    expect(r.body.unrankable.find((i) => i.productId === idOf("SYNTH00008"))?.reasons.map((x) => x.code)).toContain("missing_numerator");
    for (const it of r.body.ranked) for (const op of it.operands) {
      expect(op.source).toBe("label_extraction");
      expect(op.verification).toBe("unverified");
    }
  });

  it("price and net-mass operands are blocked by the engine's label gate", async () => {
    const c = createPreviewClient();
    const r = await c.getMetricRanking!(PREVIEW_SEARCH_ID, { numerator: "protein", denominator: "price", limit: 100 });
    if (r.kind !== "ok") throw new Error("expected ok");
    expect(r.body.ranked).toEqual([]);
    expect(r.body.unrankable.every((i) => i.reasons.some((x) => x.code === "unverifiable" || x.code === "no_nutrition_match"))).toBe(true);
  });

  it("availability counts only label-eligible products (database-only never counts)", () => {
    const a = previewNutrients();
    expect(a.totalProducts).toBe(PREVIEW_PRODUCTS.length);
    expect(a.eligibleProducts).toBe(PREVIEW_PRODUCTS.filter((p) => p.label.kind === "usable").length);
    const protein = a.nutrients.find((n) => n.key === "protein")!;
    expect(protein.products).toBe(3); // whey, pea, pumpkin seeds; not the database-only oat bar
    expect(a.nutrients.find((n) => n.key === "magnesium")!.products).toBe(4); // pea's invalid magnesium does not count
    expect(PREVIEW_PRODUCTS.every((p) => p.title.startsWith("Synthetic sample"))).toBe(true);
  });

  it("product views are label-only, unverified and never linked to an offer, price or image", async () => {
    const c = createPreviewClient();
    for (const p of PREVIEW_PRODUCTS) {
      const r = await c.getProduct(previewProductId(p));
      if (r.kind !== "ok") throw new Error("expected ok");
      expect(r.body.product.asin).toBeNull();
      expect(r.body.product.productUrl).toBeNull();
      expect(r.body.product.imageUrl).toBeNull();
      expect(r.body.price.amountMinor).toBeNull();
      if (r.body.label !== undefined) {
        expect(r.body.label.verified).toBe(false);
        expect(r.body.label.offerLink).toBe("not_linked");
      }
    }
  });
});

describe("preview boot (A8)", () => {
  it("fails closed off loopback: locked notice, no app, noindex", async () => {
    for (const host of ["valuescope.shop", "preview.valuescope.shop", "192.168.1.5", "localhost.evil.com", "127.0.0.1.nip.io", ""]) {
      expect(isLoopbackHost(host)).toBe(false);
      const r = root();
      await act(async () => { boot(r, host); });
      expect(r.querySelector("h1")?.textContent).toBe("Preview locked");
      expect(r.querySelector(".site-header, .preview-banner, .result-card")).toBeNull();
      expect(document.head.querySelector('meta[name="robots"]')?.getAttribute("content")).toBe("noindex, nofollow");
      await act(async () => { render(null, r); });
    }
  });

  it("renders the site with a synthetic-data banner and noindex on loopback, with no outbound links or images", async () => {
    for (const h of ["localhost", "127.0.0.1", "[::1]"]) expect(isLoopbackHost(h)).toBe(true);
    window.history.replaceState(null, "", "/search?q=supplements&num=magnesium&den=sodium");
    const r = root();
    await act(async () => { boot(r, "localhost"); });
    for (let i = 0; i < 5; i++) await flush();
    expect(r.querySelector(".preview-banner")?.textContent).toContain("Synthetic preview data");
    expect(document.head.querySelector('meta[name="robots"]')?.getAttribute("content")).toContain("noindex");
    const cards = [...r.querySelectorAll(".result-card")];
    expect(cards.length).toBe(4);
    expect(r.querySelectorAll("img").length).toBe(0);
    expect(r.querySelectorAll("a[href^='http']").length).toBe(0);
    expect(r.textContent).toContain("Synthetic sample: magnesium glycinate capsules");
  });
});
