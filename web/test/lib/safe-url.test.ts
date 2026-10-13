import { describe, expect, it } from "vitest";
import { safeImageSrc, safeProductHref } from "../../src/lib/safe-url";

const href = (productUrl: unknown, asin: unknown = null) =>
  safeProductHref({ asin: asin as string | null, productUrl: productUrl as string | null });

describe("safeProductHref", () => {
  it("prefers a valid ASIN", () => {
    expect(href("https://evil.io/x", "B012345678")).toBe("https://www.amazon.com/dp/B012345678");
  });
  it("ignores invalid ASIN and falls back to url", () => {
    expect(href("https://www.amazon.com/dp/B012345678?tag=x#y", "b012345678")).toBe("https://www.amazon.com/dp/B012345678");
    expect(href(null, "short")).toBeNull();
    expect(href(null, 12345 as unknown)).toBeNull();
  });
  it("normalises, dropping query/hash, and accepts uppercase host", () => {
    expect(href("https://amazon.com/s/x?tracking=1#f")).toBe("https://amazon.com/s/x");
    expect(href("https://WWW.AMAZON.COM/dp/B012345678")).toBe("https://www.amazon.com/dp/B012345678");
  });
  it.each([
    "javascript:alert(1)", "data:text/html,<b>", "vbscript:x", "//evil.io/x", "http://www.amazon.com/dp/B012345678",
    "https://user:pw@www.amazon.com/", "https://user@www.amazon.com/", "https://www.amazon.com@evil.io/",
    "https://amazon.com.evil.io/", "https://evilamazon.com/", "https://www.amazon.com.evil.io/",
    "https://xn--amazn-sqa.com/", "https://amazon.co.uk/", "https://smile.amazon.com/",
    "https://www.amazon.com:8443/", "https://www.amazon.com:443/",
    " https://www.amazon.com/", "https://www.amazon.com/a b", "https://www.amazon.com/\nx", "https://www.amazon.com/\tx",
    "/dp/B012345678", "dp/B012345678", "", "https://www.amazon.com/" + "a".repeat(2100),
  ])("rejects %j", (u) => {
    expect(href(u)).toBeNull();
  });
  it("rejects non-strings and nulls", () => {
    expect(href(42)).toBeNull();
    expect(href({})).toBeNull();
    expect(href(undefined)).toBeNull();
    expect(href(null)).toBeNull();
    expect(safeProductHref(null as never)).toBeNull();
  });
});

describe("safeImageSrc", () => {
  it("accepts amazon image CDNs over https only", () => {
    expect(safeImageSrc("https://m.media-amazon.com/images/I/x.jpg?v=1")).toBe("https://m.media-amazon.com/images/I/x.jpg");
    expect(safeImageSrc("https://images-na.ssl-images-amazon.com/images/I/y.png")).toBe("https://images-na.ssl-images-amazon.com/images/I/y.png");
  });
  it.each([
    "http://m.media-amazon.com/x.jpg", "https://www.amazon.com/x.jpg", "https://m.media-amazon.com.evil.io/x.jpg",
    "https://evil.io/m.media-amazon.com/x.jpg", "data:image/png;base64,AAAA", "javascript:x", "//m.media-amazon.com/x.jpg",
    "https://m.media-amazon.com:444/x.jpg", "https://u@m.media-amazon.com/x.jpg", "https://m.media-amazon.com/x .jpg",
    "", "images/x.jpg",
  ])("rejects %j", (u) => {
    expect(safeImageSrc(u)).toBeNull();
  });
  it("rejects null/non-string", () => {
    expect(safeImageSrc(null)).toBeNull();
    expect(safeImageSrc(undefined)).toBeNull();
    expect(safeImageSrc(5 as never)).toBeNull();
  });
});
