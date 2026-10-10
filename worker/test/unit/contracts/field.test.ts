import { describe, expect, it } from "vitest";
import { weakest, type EpochMs, type Field, type FieldState, type Provenance } from "@valuescope/contracts";

const prov: Provenance = { source: "amazon_listing", method: "structured_field", observedAt: 0 as EpochMs, ref: null };
const missing: Field<number> = { state: "missing", reason: null };
const ambiguous: Field<number> = { state: "ambiguous", candidates: [{ value: 1, provenance: prov }], reason: "multiple_cues" };
const unverified: Field<number> = { state: "unverified", value: 1, provenance: prov, why: "text_parse" };
const verified: Field<number> = { state: "verified", value: 1, provenance: prov };

describe("weakest", () => {
  it("returns the single state for one field", () => {
    for (const f of [missing, ambiguous, unverified, verified]) expect(weakest([f])).toBe(f.state);
  });
  it("orders missing < ambiguous < unverified < verified", () => {
    expect(weakest([verified, unverified])).toBe("unverified");
    expect(weakest([verified, unverified, ambiguous])).toBe("ambiguous");
    expect(weakest([verified, ambiguous, missing, unverified])).toBe("missing");
    expect(weakest([verified, verified])).toBe("verified");
  });
  it("is order independent and accepts bare state objects", () => {
    const a: { state: FieldState }[] = [{ state: "verified" }, { state: "ambiguous" }];
    expect(weakest(a)).toBe(weakest([...a].reverse()));
  });
  it("treats an empty input as missing (assumption: doc is silent)", () => {
    expect(weakest([])).toBe("missing");
  });
});

describe("Field<T> narrowing", () => {
  it("exposes value only on unverified/verified", () => {
    const get = (f: Field<number>): number | null => (f.state === "verified" || f.state === "unverified" ? f.value : null);
    expect(get(verified)).toBe(1);
    expect(get(unverified)).toBe(1);
    expect(get(missing)).toBeNull();
    expect(get(ambiguous)).toBeNull();
  });
});
