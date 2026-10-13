import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// wrangler.jsonc is JSONC (comments, trailing-comma free). Strip line comments outside strings, then parse.
function parseJsonc(text: string): Record<string, unknown> {
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inStr) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else out += c;
  }
  return JSON.parse(out) as Record<string, unknown>;
}

const cfg = parseJsonc(readFileSync("wrangler.jsonc", "utf8"));

describe("wrangler.jsonc static assets (same Worker)", () => {
  it("serves ../web/dist with /api/* run Worker-first and SPA fallback", () => {
    expect(cfg.assets).toEqual({
      directory: "../web/dist",
      run_worker_first: ["/api/*"],
      not_found_handling: "single-page-application",
    });
  });

  it("stays a single Worker with local-only config: no routes, secrets or extra vars", () => {
    expect(cfg.main).toBe("src/index.ts");
    expect(cfg.name).toBe("valuescope");
    for (const k of ["routes", "route", "services", "secrets", "env", "workers_dev", "account_id"]) {
      expect(cfg).not.toHaveProperty(k);
    }
    expect(cfg.vars).toEqual({ SCRAPING_ENABLED: "false" });
  });
});
