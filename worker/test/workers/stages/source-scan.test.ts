// Hard gate 2 (structural): `startGuarded` in stages/gate.ts is the ONLY place in worker/src (outside providers/) that calls
// a provider's `start(`, and nothing outside providers/ references a global fetch.
import { describe, expect, it } from "vitest";

declare global {
  interface ImportMeta {
    glob(pattern: string | string[], opts: { query: "?raw"; import: "default"; eager: true }): Record<string, string>;
  }
}

const sources = import.meta.glob(["../../../src/**/*.ts", "!../../../src/providers/**"], { query: "?raw", import: "default", eager: true });

function strip(src: string): string {
  // drop comments so documentation that mentions `provider.start(` does not count
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

describe("provider call sites", () => {
  it("scans a non-trivial set of files including the stages", () => {
    const files = Object.keys(sources);
    expect(files.length).toBeGreaterThan(20);
    expect(files.some((f) => f.endsWith("src/stages/gate.ts"))).toBe(true);
    expect(files.some((f) => f.includes("/providers/"))).toBe(false);
  });

  it("only startGuarded calls `.start(` on a provider", () => {
    const hits: string[] = [];
    for (const [file, src] of Object.entries(sources)) {
      const code = strip(src);
      const re = /\.\s*start\s*\(/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(code)) !== null) hits.push(`${file}:${m.index}`);
      // also catch indirect forms: ["start"](, bracket access or destructuring of start from a provider
      expect(/\[\s*["'`]start["'`]\s*\]/.test(code), file).toBe(false);
      expect(/\{\s*[^}]*\bstart\b[^}]*\}\s*=\s*[^;]*provider/i.test(code), file).toBe(false);
    }
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatch(/src\/stages\/gate\.ts:/);
    const gate = strip(sources[Object.keys(sources).find((f) => f.endsWith("src/stages/gate.ts")) as string] as string);
    const fn = gate.slice(gate.indexOf("async function guardedStart("));
    const body = fn.slice(0, fn.indexOf("\n}\n"));
    expect(body).toContain("deps.provider.start(");
    // order inside startGuarded: gate -> prepareTrigger -> isReservedTrigger -> consumeReservedTrigger -> start
    const idx = ["evaluateLiveGate(", "await prepare(", "isReservedTrigger(", "consumeReservedTrigger(", "deps.provider.start("].map((s) => body.indexOf(s));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect([...idx].sort((a, b) => a - b)).toEqual(idx);
    // the production entry point always uses the real jobs.prepareTrigger
    expect(gate).toMatch(/export function startGuarded\([^)]*\)[^{]*\{\s*return guardedStart\(prepareTrigger, deps, input\);/);
  });

  it("the test-only factories are never re-exported or imported by production code", () => {
    for (const [file, src] of Object.entries(sources)) {
      if (file.endsWith("src/stages/testing.ts")) continue;
      const code = strip(src);
      expect(/from\s+["'][^"']*\/testing["']/.test(code), file).toBe(false);
      if (!file.endsWith("src/stages/gate.ts") && !file.endsWith("src/stages/trigger.ts")) {
        expect(/createStartGuardedForTests|createTriggerStageForTests/.test(code), file).toBe(false);
      }
    }
    const deps = sources[Object.keys(sources).find((f) => f.endsWith("src/stages/deps.ts")) as string] as string;
    expect(/\bprepare\??\s*:/.test(strip(deps))).toBe(false); // no prepare seam on StageDeps
  });

  it("poll and fetchPart are only called from the guarded wrappers", () => {
    for (const [file, src] of Object.entries(sources)) {
      const code = strip(src);
      const polls = code.match(/\.\s*poll\s*\(/g) ?? [];
      const fetches = code.match(/\.\s*fetchPart\s*\(/g) ?? [];
      if (file.endsWith("src/stages/gate.ts")) {
        expect(polls).toHaveLength(1);
        expect(fetches).toHaveLength(1);
      } else {
        expect(polls, file).toHaveLength(0);
        expect(fetches, file).toHaveLength(0);
      }
    }
  });

  it("no global fetch outside providers/", () => {
    for (const [file, src] of Object.entries(sources)) {
      const code = strip(src);
      // a call to the global fetch (the Worker's own `async fetch(request)` handler definition is not a call)
      expect(/\b(globalThis|self)\s*\.\s*fetch\b|(?<![.\w])(?<!async\s+)fetch\s*\(/.test(code), file).toBe(false);
    }
  });
});
