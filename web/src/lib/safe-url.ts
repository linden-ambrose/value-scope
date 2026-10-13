// R4: derive safe link / image targets. Pure; never returns raw input.
const ASIN_RE = /^[A-Z0-9]{10}$/;
const MAX_URL_LENGTH = 2048;
const PRODUCT_HOSTS: readonly string[] = ["amazon.com", "www.amazon.com"];
const IMAGE_HOSTS: readonly string[] = ["m.media-amazon.com", "images-na.ssl-images-amazon.com"];

/** Strict https parse: no whitespace/control chars, no userinfo, no port, host exactly in allowlist. */
function parseStrict(raw: unknown, hosts: readonly string[]): URL | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_URL_LENGTH) return null;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c <= 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) return null;
  }
  if (!/^https:\/\//i.test(raw)) return null;
  const authority = raw.slice(8).split(/[/\\?#]/, 1)[0] ?? "";
  if (authority.includes("@") || authority.includes(":")) return null; // userinfo or explicit port
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") return null;
  if (!hosts.includes(url.hostname)) return null;
  return url;
}

export function safeProductHref(p: { asin: string | null; productUrl: string | null }): string | null {
  if (p === null || typeof p !== "object") return null;
  const asin: unknown = p.asin;
  if (typeof asin === "string" && ASIN_RE.test(asin)) return `https://www.amazon.com/dp/${asin}`;
  const url = parseStrict(p.productUrl, PRODUCT_HOSTS);
  return url === null ? null : url.origin + url.pathname;
}

export function safeImageSrc(url: string | null | undefined): string | null {
  const u = parseStrict(url, IMAGE_HOSTS);
  return u === null ? null : u.origin + u.pathname;
}
