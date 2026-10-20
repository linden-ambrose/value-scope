// Structural guards for the composition root: the only Date.now / console / transport construction sites, and production
// entrypoints never inject a live transport.
import { describe, expect, it } from "vitest";

declare global {
  interface ImportMeta {
    glob(pattern: string | string[], opts: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
  }
}

const all = import.meta.glob("../../../src/**/*.ts", { query: "?raw", import: "default", eager: true });
const strip = (src: string): string => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
const rel = (f: string): string => f.replace(/^.*\/src\//, "src/");
const files = Object.entries(all).map(([f, s]) => [rel(f), strip(s)] as const);
const outsideProviders = files.filter(([f]) => !f.startsWith("src/providers/"));
const src = (name: string): string => files.find(([f]) => f === name)?.[1] ?? "";

describe("app source scan", () => {
  it("scans the tree", () => {
    expect(files.length).toBeGreaterThan(20);
    expect(files.some(([f]) => f === "src/app/compose.ts")).toBe(true);
  });

  it("createHttpClient: only providers/net-guard.ts constructs it", () => {
    const users = files.filter(([f, s]) => /\bcreateHttpClient\b/.test(s) && f !== "src/providers/http.ts").map(([f]) => f);
    expect(users).toEqual(["src/providers/net-guard.ts"]);
  });

  it("selectHttpClient: only app/compose.ts (outside providers/) selects a transport", () => {
    expect(outsideProviders.filter(([, s]) => /\bselectHttpClient\s*\(/.test(s)).map(([f]) => f)).toEqual(["src/app/compose.ts"]);
  });

  it("no global fetch call, no process.env, no provider .start( outside the sanctioned files", () => {
    for (const [f, s] of outsideProviders) {
      expect(/\b(globalThis|self)\s*\.\s*fetch\b|(?<![.\w])(?<!async\s+)fetch\s*\(/.test(s), f).toBe(false);
      expect(/process\s*\.\s*env/.test(s), f).toBe(false);
      if (f !== "src/stages/gate.ts") expect(/\.\s*start\s*\(/.test(s), f).toBe(false);
    }
  });

  it("Date.now and console. only in app/compose.ts (providers keep injectable defaults, overridden by compose)", () => {
    expect(outsideProviders.filter(([, s]) => /\bDate\s*\.\s*now\b/.test(s)).map(([f]) => f)).toEqual(["src/app/compose.ts"]);
    expect(files.filter(([, s]) => /\bconsole\s*\./.test(s)).map(([f]) => f)).toEqual(["src/app/compose.ts"]);
  });

  it("LIVE_TRANSPORT_WIRED is the literal false and compose passes no live fetch", () => {
    const c = src("src/app/compose.ts");
    expect(c).toMatch(/export const LIVE_TRANSPORT_WIRED = false as const;/);
    expect(c).toMatch(/const liveFetch: FetchLike \| undefined = undefined;/);
    expect((c.match(/selectHttpClient\s*\(/g) ?? []).length).toBe(1);
    // compose never names the runtime fetch
    expect(/\bfetch\s*\(|globalThis\s*\.\s*fetch/.test(c)).toBe(false);
  });

  it("production entrypoints call buildAppDeps(env) with no injected second argument", () => {
    for (const name of ["src/index.ts", "src/app/queue.ts", "src/app/scheduled.ts", "src/app/dlq.ts"]) {
      const s = src(name);
      const calls = s.match(/buildAppDeps\s*\([^)]*\)/g) ?? [];
      for (const call of calls) expect(call, name).toBe("buildAppDeps(env)");
    }
    expect((src("src/app/queue.ts").match(/buildAppDeps\(env\)/g) ?? []).length).toBe(1);
    expect((src("src/app/scheduled.ts").match(/buildAppDeps\(env\)/g) ?? []).length).toBe(1);
    const index = src("src/index.ts");
    // M35: guarded by the website-first early return; otherwise delegates straight to the unchanged shells.
    expect(index).toMatch(/if \(isWebsiteFirst\(env\)\) return;\s*return handleQueueBatch\(batch, env, ctx\);/);
    expect(index).toMatch(/if \(isWebsiteFirst\(env\)\) return;\s*return handleScheduled\(controller, env, ctx\);/);
    expect(/liveTransportEnabled/.test(index + src("src/app/queue.ts") + src("src/app/scheduled.ts") + src("src/app/dlq.ts"))).toBe(false);
  });

  it("no unfenced failJob(..., null) in the app shell", () => {
    for (const name of ["src/app/dlq.ts", "src/app/queue.ts", "src/app/scheduled.ts", "src/app/compose.ts"]) {
      expect(/failJob\([^;]*,\s*null\s*\)/.test(src(name)), name).toBe(false);
    }
  });
});
