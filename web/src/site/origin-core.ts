// Origin normalisation, free of import.meta.env so vite.config.ts can use it at build time.
export const DEFAULT_SITE_ORIGIN = "https://valuescope.shop";

/** A bare http(s) origin (no path, query or credentials), lower-cased, without a trailing slash; anything else -> default. */
export function normaliseOrigin(raw: unknown): string {
  if (typeof raw !== "string") return DEFAULT_SITE_ORIGIN;
  const v = raw.trim().replace(/\/+$/, "");
  return /^https?:\/\/[a-z0-9.-]+(?::\d{1,5})?$/i.test(v) ? v.toLowerCase() : DEFAULT_SITE_ORIGIN;
}
