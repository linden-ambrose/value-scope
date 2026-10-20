import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vitest/config";
import { normaliseOrigin } from "./src/site/origin-core.ts";
import { PREVIEW_ROBOTS_TXT, robotsTxt, sitemapXml } from "./src/site/public-routes.ts";

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

/** Public build: robots.txt (with the Sitemap line) and sitemap.xml generated from the route + article lists and the ONE origin setting. */
function publicSeoAssets(): Plugin {
  let origin = normaliseOrigin(undefined);
  return {
    name: "valuescope-public-seo",
    apply: "build",
    configResolved(config) {
      origin = normaliseOrigin(config.env["VITE_SITE_ORIGIN"]);
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "robots.txt", source: robotsTxt(origin) });
      this.emitFile({ type: "asset", fileName: "sitemap.xml", source: sitemapXml(origin) });
    },
  };
}

/** Preview-only: noindex in the HTML, a robots.txt that disallows everything and NO sitemap (public/ is not copied). */
function previewAssets(): Plugin {
  return {
    name: "valuescope-preview-assets",
    transformIndexHtml(html) {
      return html
        .replace('<meta charset="utf-8" />', '<meta charset="utf-8" />\n    <meta name="robots" content="noindex, nofollow" />')
        .replace(/<link rel="canonical"[^>]*>\s*/, "")
        .replace("<title>ValueScope", "<title>[Preview] ValueScope");
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "robots.txt", source: PREVIEW_ROBOTS_TXT });
      this.emitFile({ type: "asset", fileName: "favicon.svg", source: readFileSync(here("./public/favicon.svg"), "utf8") });
    },
  };
}

export default defineConfig(({ mode }) => {
  const preview = mode === "preview";
  return {
    resolve: { alias: { "@boot": here(preview ? "./src/preview/boot.tsx" : "./src/boot-public.tsx") } },
    publicDir: preview ? false : "public",
    plugins: preview ? [previewAssets()] : [publicSeoAssets()],
    build: { outDir: preview ? "dist-preview" : "dist", emptyOutDir: true, sourcemap: false },
    test: { environment: "jsdom", include: ["test/**/*.test.ts", "test/**/*.test.tsx"] },
  };
});
