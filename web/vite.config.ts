import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "vitest/config";

const here = (p: string): string => fileURLToPath(new URL(p, import.meta.url));

/** Preview-only: noindex in the HTML and a robots.txt that disallows everything (public/ is not copied). */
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
      this.emitFile({ type: "asset", fileName: "robots.txt", source: "User-agent: *\nDisallow: /\n" });
      this.emitFile({ type: "asset", fileName: "favicon.svg", source: readFileSync(here("./public/favicon.svg"), "utf8") });
    },
  };
}

export default defineConfig(({ mode }) => {
  const preview = mode === "preview";
  return {
    resolve: { alias: { "@boot": here(preview ? "./src/preview/boot.tsx" : "./src/boot-public.tsx") } },
    publicDir: preview ? false : "public",
    plugins: preview ? [previewAssets()] : [],
    build: { outDir: preview ? "dist-preview" : "dist", emptyOutDir: true, sourcemap: false },
    test: { environment: "jsdom", include: ["test/**/*.test.ts", "test/**/*.test.tsx"] },
  };
});
