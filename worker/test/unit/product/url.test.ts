import { describe, expect, it } from "vitest";
import { canonicalizeProductUrl, isTrackingParam } from "../../../src/domain/url";
import { sha256Hex } from "../../../src/domain/sha256";
import { buildIdentity } from "../../../src/domain/identity";

const asin = (u: string) => {
  const c = canonicalizeProductUrl(u);
  return c.kind === "asin" ? c.asin : c.kind;
};

describe("canonicalizeProductUrl: data-contracts.md section 3 vector table (12/12)", () => {
  it("1 /dp/ with ref suffix and tracking query", () =>
    expect(asin("https://www.amazon.com/dp/B0ABC12345/ref=sr_1_5?crid=X&sprefix=y&qid=1")).toBe("B0ABC12345"));
  it("2 Title-slug/dp/ lowercase asin", () => expect(asin("https://www.amazon.com/Some-Title/dp/b0abc12345?th=1&psc=1")).toBe("B0ABC12345"));
  it("3 /gp/product/", () => expect(asin("https://www.amazon.com/gp/product/B0ABC12345?tag=aff-20")).toBe("B0ABC12345"));
  it("4 sspa click with encoded ASIN path", () =>
    expect(asin("https://www.amazon.com/sspa/click?ie=UTF8&spc=abc&url=%2FSome-Title%2Fdp%2FB0ABC12345%2Fref%3Dsspa_dk_detail_0%3Fpsc%3D1")).toBe("B0ABC12345"));
  it("5 sspa click to /stores/page -> none, never url:", () =>
    expect(canonicalizeProductUrl("https://www.amazon.com/sspa/click?ie=UTF8&spc=abc&url=%2Fstores%2Fpage%2F123")).toEqual({ kind: "none" }));
  it("6 search page", () => expect(canonicalizeProductUrl("https://www.amazon.com/s?k=protein+bars&page=2")).toEqual({ kind: "none" }));
  it("7 root", () => expect(canonicalizeProductUrl("https://www.amazon.com/")).toEqual({ kind: "none" }));
  it("8 Brand-Store page with lp_asin is not an ASIN identity", () =>
    expect(canonicalizeProductUrl("https://www.amazon.com/Brand-Store/page/ABC?lp_asin=B0ZZZ&ref_=x")).toEqual({ kind: "none" }));
  it("9 non-ASIN product page -> url identity, hash input as documented", () => {
    const c = canonicalizeProductUrl("https://WWW.Amazon.com/Acme-Whey-Protein/pd/12345?variant=vanilla&ref_=x");
    expect(c).toEqual({ kind: "url", url: "https://www.amazon.com/Acme-Whey-Protein/pd/12345?variant=vanilla" });
    expect(sha256Hex("https://www.amazon.com/Acme-Whey-Protein/pd/12345?variant=vanilla")).toBe("f841bd473690a7ea385a99c20cf4be81eb45c8d8634f7042a97a7f78192f6005");
    const id = buildIdentity({ marketplace: "US", url: "https://www.amazon.com/Acme-Whey-Protein/pd/12345?variant=vanilla&ref_=x", searchId: "s", ordinal: 0 }).identity;
    expect(id.productId).toBe("url:US:f841bd473690a7ea385a99c20cf4be81eb45c8d8634f7042a97a7f78192f6005");
    expect(id.confidence).toBe("medium");
  });
  it("10 different kept param -> different url key", () => {
    const a = canonicalizeProductUrl("https://www.amazon.com/Acme-Whey-Protein/pd/12345?variant=vanilla&ref_=x");
    const b = canonicalizeProductUrl("https://www.amazon.com/Acme-Whey-Protein/pd/12345?variant=chocolate&ref_=x");
    expect(a).not.toEqual(b);
    expect(b.kind).toBe("url");
  });
  it("11 non-allow-listed host", () => expect(canonicalizeProductUrl("http://evil.example/dp/B0ABC12345")).toEqual({ kind: "none" }));
  it("12 relative /dp/ resolved against marketplace", () => expect(asin("/dp/B0ABC12345")).toBe("B0ABC12345"));
});

describe("canonicalizeProductUrl rules", () => {
  it("asin result gives canonical https product url, asin source is the URL", () =>
    expect(canonicalizeProductUrl("http://www.amazon.com/dp/b0abc12345/")).toEqual({ kind: "asin", asin: "B0ABC12345", url: "https://www.amazon.com/dp/B0ABC12345" }));
  it("path case preserved, fragment and trailing slash dropped, params sorted, other params kept", () =>
    expect(canonicalizeProductUrl("https://www.amazon.com/Acme/Pd/ABC/?z=1&a=2&UTM_source=x&pf_rd_p=q#frag")).toEqual({ kind: "url", url: "https://www.amazon.com/Acme/Pd/ABC?a=2&z=1" }));
  it("/ref= suffix removed on non-asin path", () =>
    expect(canonicalizeProductUrl("https://www.amazon.com/Acme/pd/1/ref=sr_1_5")).toEqual({ kind: "url", url: "https://www.amazon.com/Acme/pd/1" }));
  it("ref=sr_N_M is not interpreted as a page number (no page inference)", () => {
    expect(canonicalizeProductUrl("https://www.amazon.com/Acme/pd/1/ref=sr_1_5")).toEqual(canonicalizeProductUrl("https://www.amazon.com/Acme/pd/1/ref=sr_3_9"));
  });
  it("shared shapes get no identity", () => {
    for (const p of ["/s?k=x", "/b?node=1", "/b/ref=x?node=1", "/gp/browse.html?node=1", "/gp/bestsellers/grocery", "/stores/Acme/page/1", "/stores", "/brand/acme", "/shop/acme", "/X/page/2", "/gp/slredirect", "/S?k=1"])
      expect(canonicalizeProductUrl(`https://www.amazon.com${p}`), p).toEqual({ kind: "none" });
  });
  it("ASIN extraction wins before shared-shape exclusions", () => {
    expect(asin("https://www.amazon.com/stores/Acme/page/1/dp/B0ABC12345")).toBe("B0ABC12345");
  });
  it("slredirect sub-path (prefix match, wider than doc) with double-encoded url param", () =>
    expect(asin("https://www.amazon.com/gp/slredirect/picassoRedirect.html?url=%252Fdp%252FB0ABC12345")).toBe("B0ABC12345"));
  it("gp/slredirect exact with double-encoded url", () =>
    expect(asin("https://www.amazon.com/gp/slredirect?url=%252Fdp%252FB0ABC12345%253Fpsc%253D1")).toBe("B0ABC12345"));
  it("click target on another host is ignored", () =>
    expect(canonicalizeProductUrl("https://www.amazon.com/sspa/click?url=https%3A%2F%2Fevil.example%2Fdp%2FB0ABC12345")).toEqual({ kind: "none" }));
  it("malformed ASIN length, userinfo, port, scheme-less, protocol-relative", () => {
    expect(canonicalizeProductUrl("https://www.amazon.com/dp/B0ABC123")).toEqual({ kind: "url", url: "https://www.amazon.com/dp/B0ABC123" });
    for (const u of ["https://u@www.amazon.com/dp/B0ABC12345", "https://www.amazon.com:8080/dp/B0ABC12345", "www.amazon.com/dp/B0ABC12345", "//www.amazon.com/dp/B0ABC12345", "ftp://www.amazon.com/dp/B0ABC12345", ""])
      expect(canonicalizeProductUrl(u), u).toEqual({ kind: "none" });
  });
  it("tracking allow-list", () => {
    for (const k of ["ref", "REF_", "pf_rd_x", "utm_medium", "content-id", "linkCode", "smid", "ie", "dib_tag"]) expect(isTrackingParam(k), k).toBe(true);
    for (const k of ["variant", "node", "k", "lp_asin", "url"]) expect(isTrackingParam(k), k).toBe(false);
  });
});

describe("python _record_url parity (value-level only)", () => {
  it("TS behaviour differs: junk strings give no URL identity", () => {
    expect(canonicalizeProductUrl("u1")).toEqual({ kind: "none" });
  });
});

describe("canonicalization idempotence and order independence", () => {
  const base = "https://www.amazon.com/Acme/pd/1";
  it("trailing slash around /ref= suffix yields one key, with and without query", () => {
    const variants = ["/ref=sr_1_5", "/ref=sr_1_5/", "/ref=sr_1_5//", "//ref=sr_1_5/", "/"];
    const want = canonicalizeProductUrl(base);
    for (const v of variants) {
      expect(canonicalizeProductUrl(base + v), v).toEqual(want);
      expect(canonicalizeProductUrl(`${base}${v}?variant=a&qid=1`), v).toEqual(canonicalizeProductUrl(`${base}?variant=a`));
    }
  });
  it("canonicalize(canonicalize(x)) === canonicalize(x) for the documented vectors and variants", () => {
    const urls = [
      "https://www.amazon.com/dp/B0ABC12345/ref=sr_1_5?crid=X&sprefix=y&qid=1",
      "https://www.amazon.com/Some-Title/dp/b0abc12345?th=1&psc=1",
      "https://www.amazon.com/gp/product/B0ABC12345?tag=aff-20",
      "https://www.amazon.com/sspa/click?ie=UTF8&spc=abc&url=%2FSome-Title%2Fdp%2FB0ABC12345%2Fref%3Dsspa_dk_detail_0%3Fpsc%3D1",
      "https://www.amazon.com/sspa/click?ie=UTF8&spc=abc&url=%2Fstores%2Fpage%2F123",
      "https://www.amazon.com/s?k=protein+bars&page=2",
      "https://www.amazon.com/",
      "https://www.amazon.com/Brand-Store/page/ABC?lp_asin=B0ZZZ&ref_=x",
      "https://www.amazon.com/Acme-Whey-Protein/pd/12345?variant=vanilla&ref_=x",
      "https://www.amazon.com/Acme-Whey-Protein/pd/12345?variant=chocolate&ref_=x",
      "http://evil.example/dp/B0ABC12345",
      "/dp/B0ABC12345",
      "https://www.amazon.com/Acme/pd/1/ref=sr_1_5/?z=1&a=2",
    ];
    for (const u of urls) {
      const c = canonicalizeProductUrl(u);
      if (c.kind === "none") continue;
      expect(canonicalizeProductUrl(c.url), u).toEqual(c);
    }
  });
});

describe("tracking allow-list, each name individually (data-contracts.md section 3 rule 5)", () => {
  const names = ["ref", "ref_", "pd_rd_r", "pd_rd_w", "pd_rd_wg", "pd_rd_i", "qid", "sr", "sprefix", "crid", "tag", "th", "psc", "keywords", "dib", "dib_tag", "content-id", "linkcode", "linkid", "camp", "creative", "ascsubtag", "smid", "ie", "pf_rd_p", "pf_rd_anything", "utm_source", "utm_x"];
  const page = "https://www.amazon.com/Acme/pd/1";
  it.each(names)("%s is stripped (case-insensitive) and variant kept", (n) => {
    const want = { kind: "url", url: `${page}?variant=a` };
    expect(canonicalizeProductUrl(`${page}?${n}=zzz&variant=a`)).toEqual(want);
    expect(canonicalizeProductUrl(`${page}?variant=a&${n.toUpperCase()}=zzz`)).toEqual(want);
    expect(isTrackingParam(n)).toBe(true);
  });
  it.each(["variant", "node", "lp_asin", "url", "pf_x", "utmsource", "refx", "tags"])("%s is kept", (n) => {
    expect(canonicalizeProductUrl(`${page}?${n}=zzz`)).toEqual({ kind: "url", url: `${page}?${n}=zzz` });
  });
});
