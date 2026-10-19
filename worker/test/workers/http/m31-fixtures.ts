// M31 shared fixtures: the SYNTHETIC count-serving label bundle (test/fixtures/m31-count-bundle.json, hand-built per the
// frozen valuescope.label_ingest.v1 contract; capsule / tablet / softgel / gummy servings, no private data) and its v2 form.
import bundleJson from "../../fixtures/m31-count-bundle.json";

export const C = (n: number): string => `asin:US:B0M31C00${String(n).padStart(2, "0")}`;
export const COUNT_IDS = [1, 2, 3, 4, 5, 6, 7].map(C);
/** Deterministic synthetic source key per product (64 lowercase hex). */
export const KEY = (n: number): string => n.toString(16).padStart(2, "0").repeat(32);

type Bundle = Record<string, unknown> & { products: Record<string, unknown>[] };
/** A fresh deep copy of the v1 fixture bundle. */
export const countBundle = (): Bundle => JSON.parse(JSON.stringify(bundleJson)) as Bundle;
/** The same bundle as v2: schema v2 + source_key per product. */
export const v2 = (): Bundle => {
  const b = countBundle();
  b["schema"] = "valuescope.label_ingest.v2";
  b.products.forEach((p, i) => { p["source_key"] = KEY(i + 1); });
  return b;
};
