// Structural: the only construction site of a real HTTP client in worker/src is the selector in providers/net-guard.ts
// (providers/http.ts holds the definition).
import { describe, expect, it } from "vitest";

declare global {
  interface ImportMeta {
    glob(pattern: string | string[], opts: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
  }
}

const sources = import.meta.glob("../../../src/**/*.ts", { query: "?raw", import: "default", eager: true });

function strip(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

describe("createHttpClient construction sites", () => {
  it("only providers/net-guard.ts (selectHttpClient) calls it; providers/http.ts only defines it", () => {
    const files = Object.keys(sources);
    expect(files.length).toBeGreaterThan(20);
    const users = files.filter((f) => /\bcreateHttpClient\b/.test(strip(sources[f] ?? "")) && !f.endsWith("src/providers/http.ts"));
    expect(users.map((f) => f.replace(/^.*\/src\//, "src/"))).toEqual(["src/providers/net-guard.ts"]);
  });
});
