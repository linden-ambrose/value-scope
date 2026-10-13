import { describe, expect, it } from "vitest";
import type { AnyRankedItem, ItemVerification, RankWarning, UnrankableReason, UnverifiedReason } from "@valuescope/contracts";
import {
  packCountNote, rankStatusPresentation, unrankableReasonText, unverifiedReasonText, verificationView, warningText,
} from "../../src/lib/verification";

// Literal copies of contract enum lists (import type only from contracts).
const UNVERIFIED: UnverifiedReason[] = ["match_confidence_medium", "quantity_inferred", "quantity_approximate", "pack_count_inferred", "servings_inferred", "currency_assumed", "price_unverified", "identity_not_asin", "unit_scope_unconfirmed", "label_extracted"];
const UNRANKABLE: UnrankableReason[] = ["price_missing", "price_invalid", "price_expired", "currency_mismatch", "unavailable", "identity_unreliable", "nutrition_pending", "nutrition_not_found", "nutrition_lookup_failed", "low_confidence_match", "protein_missing", "protein_zero", "basis_unknown", "basis_mixed", "serving_size_missing", "servings_per_package_missing", "servings_count_conflict", "net_quantity_missing", "net_quantity_ambiguous", "unit_unsupported", "volume_density_required", "multipack_ambiguous", "implausible_value"];
const WARNINGS: RankWarning[] = ["price_stale", "nutrition_stale", "page_attribution_unknown"];

const ver = (o: Partial<ItemVerification>): ItemVerification => ({ nutrition: true, quantities: true, price: true, ranking: true, allVerified: true, ...o });
function item(kind: AnyRankedItem["rankStatus"], v: ItemVerification, rank = 1): AnyRankedItem {
  const base = {
    productId: "p" as never,
    product: { productId: "p", marketplace: "US", asin: null, identityConfidence: "asin", title: "T", brand: null, imageUrl: null, productUrl: null, page: 1, position: 1 },
    price: { amountMinor: null, currency: null, listPriceMinor: null, availability: "unknown", state: "missing", observedAt: null, freshness: null },
    nutrition: null, warnings: [], verification: v,
  } as unknown as Omit<AnyRankedItem, "rankStatus">;
  const metrics = { totalProteinG: 1, proteinPerDollar: 1, costPerGramProteinMinor: 1, productGramsPerDollar: null };
  if (kind === "ranked") return { ...base, rankStatus: kind, rank, metrics, computation: {} } as unknown as AnyRankedItem;
  if (kind === "ranked_unverified") return { ...base, rankStatus: kind, rank, metrics, computation: {}, unverifiedReasons: ["quantity_inferred"] } as unknown as AnyRankedItem;
  return { ...base, rankStatus: kind, reasons: [] } as unknown as AnyRankedItem;
}

describe("verificationView", () => {
  it("generic Verified only when allVerified", () => {
    const v = verificationView(item("ranked", ver({})));
    expect(v.generic).toBe(true);
    expect(v.statusLabel).toBe("Nutrition, quantity and price inputs verified");
    expect(v.aspects.map((a) => a.key)).toEqual(["nutrition", "quantities", "price", "ranking"]);
    expect(v.aspects.every((a) => a.verified)).toBe(true);
  });
  it("allVerified false with three aspects true is not generic and names the gap", () => {
    for (const k of ["nutrition", "quantities", "price", "ranking"] as const) {
      const v = verificationView(item("ranked", ver({ [k]: false, allVerified: false })));
      expect(v.generic).toBe(false);
      expect(v.statusLabel).not.toBe("Nutrition, quantity and price inputs verified");
      expect(v.aspects.filter((a) => !a.verified).map((a) => a.key)).toEqual([k]);
      expect(v.note).toContain("Not verified");
    }
  });
  it("all four aspects true but allVerified false (non-ASIN identity) is not Verified", () => {
    const v = verificationView(item("ranked", ver({ allVerified: false })));
    expect(v.generic).toBe(false);
    expect(v.statusLabel).toBe("Estimate");
    expect(v.note).toContain("ASIN");
  });
  it("does not derive generic from rankStatus", () => {
    expect(verificationView(item("ranked", ver({ allVerified: false, price: false }))).generic).toBe(false);
  });
  it("ranked_unverified is Estimate, unrankable is Not rankable", () => {
    const u = verificationView(item("ranked_unverified", ver({ allVerified: false, ranking: false, price: false })));
    expect(u.statusLabel).toBe("Estimate");
    expect(u.note).toContain("not comparable");
    const n = verificationView(item("unrankable", ver({ allVerified: false, ranking: false })));
    expect(n.statusLabel).toBe("Not rankable");
  });
});

describe("rankStatusPresentation", () => {
  it("separates ranked vs estimated wording", () => {
    const r = rankStatusPresentation(item("ranked", ver({}), 2));
    const e = rankStatusPresentation(item("ranked_unverified", ver({ allVerified: false, ranking: false }), 2));
    expect(r).toEqual({ section: "ranked", rankText: "Rank 2" });
    expect(e).toEqual({ section: "rankedUnverified", rankText: "Estimated #2" });
    expect(e.rankText).not.toBe(r.rankText);
    expect(e.rankText).not.toMatch(/^Rank /);
    expect(rankStatusPresentation(item("unrankable", ver({ allVerified: false, ranking: false })))).toEqual({ section: "unrankable", rankText: null });
  });
});

describe("packCountNote", () => {
  it.each([["verified", null], ["unverified", "pack count assumed"], ["missing", "pack count assumed"], ["ambiguous", "pack count assumed"]] as const)(
    "%s", (state, out) => {
      expect(packCountNote({ packCountState: state })).toBe(out);
    });
  it("null computation", () => expect(packCountNote(null)).toBeNull());
});

describe("verificationView strictness (F6)", () => {
  it("truthy non-booleans never verify", () => {
    for (const bad of ["true", 1, {}, []]) {
      const v = verificationView(item("ranked", ver({ allVerified: bad as never })));
      expect(v.generic).toBe(false);
      expect(v.statusLabel).toBe("Estimate");
    }
  });
  it("ranked_unverified or unrankable with allVerified=true is never Verified", () => {
    const u = verificationView(item("ranked_unverified", ver({ allVerified: true })));
    expect(u.generic).toBe(false);
    expect(u.statusLabel).toBe("Estimate");
    const n = verificationView(item("unrankable", ver({ allVerified: true })));
    expect(n.statusLabel).toBe("Not rankable");
  });
});

describe("reason texts", () => {
  it("covers every unverified reason distinctly", () => {
    const texts = UNVERIFIED.map(unverifiedReasonText);
    expect(texts.every((t) => t.length > 0)).toBe(true);
    expect(new Set(texts).size).toBe(UNVERIFIED.length);
  });
  it("covers every warning", () => {
    expect(new Set(WARNINGS.map(warningText)).size).toBe(WARNINGS.length);
  });
  it("uses API message verbatim, falls back by code for every unrankable reason", () => {
    expect(unrankableReasonText({ code: "price_missing", message: "<b>No price</b>" })).toBe("<b>No price</b>");
    const fb = UNRANKABLE.map((code) => unrankableReasonText({ code, message: "  " }));
    expect(fb.every((t) => t.length > 0)).toBe(true);
    expect(new Set(fb).size).toBe(UNRANKABLE.length);
  });
});
