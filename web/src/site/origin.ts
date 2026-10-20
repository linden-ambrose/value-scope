// ONE site-origin setting (M34): VITE_SITE_ORIGIN at build time, default https://valuescope.shop. Used for canonical URLs,
// og:url and JSON-LD at runtime; vite.config.ts uses the same value (via origin-core) for robots.txt and sitemap.xml.
import { normaliseOrigin } from "./origin-core";

export { DEFAULT_SITE_ORIGIN, normaliseOrigin } from "./origin-core";
export const SITE_ORIGIN: string = normaliseOrigin(import.meta.env.VITE_SITE_ORIGIN);
