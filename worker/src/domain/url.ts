// Amazon URL canonicalisation (data-contracts.md section 3, rules 1-6). Pure; hand-parsed so it does not
// depend on a platform URL global. Never infers search page numbers (ref=sr_N_M is not a page).
import type { Asin, CanonicalUrl, Marketplace } from "@valuescope/contracts";

/** Result of canonicalisation. The brand `CanonicalUrl` (contracts) types the `url` string; this union is the result shape. */
export type CanonicalizedUrl =
  | { readonly kind: "asin"; readonly asin: Asin; readonly url: CanonicalUrl } // url = https://<host>/dp/<ASIN>
  | { readonly kind: "url"; readonly url: CanonicalUrl } // stable product-like page; url is the hash input
  | { readonly kind: "none" }; // no URL identity

const NONE: CanonicalizedUrl = { kind: "none" };

export const MARKETPLACE_HOSTS: Readonly<Record<Marketplace, string>> = { US: "www.amazon.com" };

const TRACKING_EXACT: ReadonlySet<string> = new Set([
  "ref", "ref_", "pd_rd_r", "pd_rd_w", "pd_rd_wg", "pd_rd_i", "qid", "sr", "sprefix", "crid", "tag", "th", "psc",
  "keywords", "dib", "dib_tag", "content-id", "linkcode", "linkid", "camp", "creative", "ascsubtag", "smid", "ie",
]);
export const TRACKING_PARAM_PREFIXES: readonly string[] = ["pf_rd_", "utm_"];

export function isTrackingParam(key: string): boolean {
  const k = key.toLowerCase();
  return TRACKING_EXACT.has(k) || TRACKING_PARAM_PREFIXES.some((p) => k.startsWith(p));
}

const ASIN_IN_PATH = /(?:^|\/)(?:dp|gp\/product)\/([A-Za-z0-9]{10})(?:\/|$)/i;

function safeDecode(s: string): string | null {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return null;
  }
}

interface Parts { readonly path: string; readonly query: string }

/** Splits an absolute (allow-listed host) or "/"-relative URL into path and raw query; null if rejected (rule 1). */
function parse(raw: string, marketplace: Marketplace): Parts | null {
  const s = raw.trim();
  let rest: string;
  if (s.startsWith("/") && !s.startsWith("//")) rest = s;
  else {
    const m = /^(https?):\/\/([^/?#]*)(.*)$/i.exec(s);
    if (!m) return null;
    if ((m[2] ?? "").toLowerCase() !== MARKETPLACE_HOSTS[marketplace]) return null; // also rejects userinfo and ports
    rest = m[3] ?? "";
  }
  const hash = rest.indexOf("#");
  if (hash >= 0) rest = rest.slice(0, hash);
  const q = rest.indexOf("?");
  const path = q >= 0 ? rest.slice(0, q) : rest;
  const query = q >= 0 ? rest.slice(q + 1) : "";
  return { path: cleanPath(path), query };
}

function cleanPath(path: string): string {
  // Idempotent and order-independent: alternate trailing-slash and /ref= removal until stable.
  let p = path;
  for (;;) {
    const next = p.replace(/\/+$/, "").replace(/\/ref=[^/]*$/i, "");
    if (next === p) break;
    p = next;
  }
  return p === "" ? "/" : p;
}

function asinFromPath(path: string): Asin | null {
  const m = ASIN_IN_PATH.exec(path);
  return m && m[1] ? (m[1].toUpperCase() as Asin) : null;
}

function queryPairs(query: string): { key: string; raw: string }[] {
  return query
    .split("&")
    .filter((p) => p !== "")
    .map((raw) => {
      const eq = raw.indexOf("=");
      const k = eq >= 0 ? raw.slice(0, eq) : raw;
      return { key: safeDecode(k) ?? k, raw };
    });
}

// Click/redirect shapes (prefix match is deliberately a little wider than the documented exact paths).
function isClickPath(p: string): boolean {
  return p === "/sspa/click" || p.startsWith("/sspa/click/") || p === "/gp/slredirect" || p.startsWith("/gp/slredirect/");
}

function isSharedShape(path: string): boolean {
  const p = path.toLowerCase();
  return (
    p === "/" ||
    p === "/s" || p.startsWith("/s/") ||
    p === "/b" || p.startsWith("/b/") ||
    p.startsWith("/gp/browse") ||
    p.startsWith("/gp/bestsellers") ||
    isClickPath(p) ||
    p === "/stores" || p.startsWith("/stores/") ||
    p === "/brand" || p.startsWith("/brand/") ||
    p === "/shop" || p.startsWith("/shop/") ||
    p.includes("/page/")
  );
}

function clickTarget(query: string, marketplace: Marketplace): Parts | null {
  const pair = queryPairs(query).find((p) => p.key.toLowerCase() === "url");
  if (!pair) return null;
  const eq = pair.raw.indexOf("=");
  let v = eq >= 0 ? safeDecode(pair.raw.slice(eq + 1)) : null;
  if (v === null) return null;
  // Up to two decodes in total: the parameter decode above, plus one more if it is still encoded.
  if (!/^(\/|https?:)/i.test(v) && v.includes("%")) v = safeDecode(v);
  return v === null ? null : parse(v, marketplace);
}

export function canonicalizeProductUrl(input: string, marketplace: Marketplace = "US"): CanonicalizedUrl {
  const parts = parse(input, marketplace);
  if (!parts) return NONE;
  const host = MARKETPLACE_HOSTS[marketplace];
  const asinResult = (a: Asin): CanonicalizedUrl => ({ kind: "asin", asin: a, url: `https://${host}/dp/${a}` as CanonicalUrl });

  const direct = asinFromPath(parts.path); // rule 3, before shared-shape exclusions
  if (direct) return asinResult(direct);

  const lower = parts.path.toLowerCase();
  if (isClickPath(lower)) { // rule 4
    const target = clickTarget(parts.query, marketplace);
    const a = target ? asinFromPath(target.path) : null;
    return a ? asinResult(a) : NONE;
  }

  if (isSharedShape(parts.path)) return NONE; // rule 6

  const kept = queryPairs(parts.query).filter((p) => !isTrackingParam(p.key)); // rule 5
  kept.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.raw < b.raw ? -1 : a.raw > b.raw ? 1 : 0));
  const qs = kept.length > 0 ? `?${kept.map((p) => p.raw).join("&")}` : "";
  return { kind: "url", url: `https://${host}${parts.path}${qs}` as CanonicalUrl };
}
