import { describe, expect, it } from "vitest";
import { ConfigError, Secret, assertNoDemoKey, liveCallsAllowed, parseScrapingEnabled, readProviderConfig } from "../../../src/providers/config";

describe("parseScrapingEnabled", () => {
  it("true only for the exact string", () => {
    expect(parseScrapingEnabled("true")).toBe(true);
    for (const v of ["TRUE", "True", " true", "true ", "true\n", "1", true, "yes", "on", undefined, null, 1, {}, "", ["true"], { toString: () => "true" }, { valueOf: () => "true" }, new String("true")]) expect(parseScrapingEnabled(v)).toBe(false);
  });
});

describe("demo key", () => {
  it("is refused with a fixed code", () => {
    for (const v of ["DEMO_KEY", "demo_key", " DEMO_KEY "]) {
      expect(() => assertNoDemoKey(v)).toThrow(ConfigError);
      expect(() => readProviderConfig({ FDC_API_KEY: v })).toThrow("demo_key_forbidden");
    }
    expect(() => assertNoDemoKey("real")).not.toThrow();
    expect(() => assertNoDemoKey(undefined)).not.toThrow();
  });
});

describe("readProviderConfig / liveCallsAllowed", () => {
  it("keys alone never allow live calls", () => {
    const env = { SCRAPING_ENABLED: "true", BRIGHT_DATA_API_KEY: "k1", FDC_API_KEY: "k2" };
    expect(liveCallsAllowed(readProviderConfig(env))).toBe(false);
    expect(liveCallsAllowed(readProviderConfig(env, { liveTransportEnabled: false }))).toBe(false);
    expect(liveCallsAllowed(readProviderConfig(env, { liveTransportEnabled: true }))).toBe(true);
    expect(liveCallsAllowed(readProviderConfig({ ...env, SCRAPING_ENABLED: "TRUE" }, { liveTransportEnabled: true }))).toBe(false);
    expect(liveCallsAllowed(readProviderConfig({}, { liveTransportEnabled: true }))).toBe(false);
  });
  it("secrets are optional opaque wrappers", () => {
    const cfg = readProviderConfig({ FDC_API_KEY: "abc", BRIGHT_DATA_API_KEY: "" });
    expect(cfg.brightDataApiKey).toBeNull();
    expect(cfg.fdcApiKey).toBeInstanceOf(Secret);
    expect(cfg.fdcApiKey?.reveal()).toBe("abc");
    expect(String(cfg.fdcApiKey)).toBe("[REDACTED]");
    expect(JSON.stringify(cfg)).not.toContain("abc");
  });
});

describe("config hardening", () => {
  const env = { SCRAPING_ENABLED: "true", FDC_API_KEY: "k" };
  it("liveTransportEnabled must be the boolean true", () => {
    for (const v of ["true", 1, {}, "yes"]) {
      expect(liveCallsAllowed(readProviderConfig(env, { liveTransportEnabled: v as never }))).toBe(false);
    }
  });
  it("secrets with surrounding whitespace are a ConfigError; empty means absent", () => {
    for (const v of [" k", "k ", "k\n", "  "]) expect(() => readProviderConfig({ FDC_API_KEY: v })).toThrow("secret_has_whitespace");
    expect(readProviderConfig({ FDC_API_KEY: "" }).fdcApiKey).toBeNull();
  });
  it("Secret redacts on toString, toJSON, template, inspect hook and has no enumerable value", () => {
    const s = new Secret("sentinel-value");
    expect(typeof s.toJSON).toBe("function");
    expect(s.toJSON()).toBe("[REDACTED]");
    expect(`${s}`).toBe("[REDACTED]");
    const insp = (s as unknown as Record<symbol, () => string>)[Symbol.for("nodejs.util.inspect.custom")];
    expect(insp?.call(s)).toBe("[REDACTED]");
    expect(Object.keys(s)).toEqual([]);
    expect(JSON.stringify({ a: s })).toBe('{"a":"[REDACTED]"}');
  });
});
