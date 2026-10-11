// Deliberately does NOT import global-guard.ts: proves the vitest setupFile guard is active on its own.
import { describe, expect, it } from "vitest";

describe("setupFile network guard", () => {
  it("global fetch throws unless a test stubs it", () => {
    const g = globalThis as unknown as { fetch: (u: string) => unknown };
    expect(() => g.fetch("https://example.com")).toThrow("UNSTUBBED_NETWORK_CALL");
  });
  it("a test stub works and the guard is restorable", () => {
    const g = globalThis as unknown as { fetch: unknown };
    const saved = g.fetch;
    g.fetch = () => "stubbed";
    expect((g.fetch as () => string)()).toBe("stubbed");
    g.fetch = saved;
    expect(() => (g.fetch as () => void)()).toThrow("UNSTUBBED_NETWORK_CALL");
  });
  it("node:http request/get are denied", async () => {
    const name = "node:http";
    const http = (await import(/* @vite-ignore */ name)) as { default: { request: () => void; get: () => void } };
    expect(() => http.default.request()).toThrow("UNSTUBBED_NETWORK_CALL");
    expect(() => http.default.get()).toThrow("UNSTUBBED_NETWORK_CALL");
  });
});
