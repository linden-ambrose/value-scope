// Test helper: makes any un-stubbed global network call fail the test. Not part of src.
import { afterEach, beforeEach } from "vitest";

export function installNetworkGuard(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  let saved: unknown;
  beforeEach(() => {
    saved = g["fetch"];
    g["fetch"] = () => { throw new Error("UNSTUBBED_NETWORK_CALL"); };
  });
  afterEach(() => { g["fetch"] = saved; });
}
