import { describe, expect, it } from "vitest";

describe("node project smoke", () => {
  it("runs in plain Node", () => {
    expect(1 + 1).toBe(2);
  });
});
