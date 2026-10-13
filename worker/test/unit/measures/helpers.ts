import type { EpochMs } from "@valuescope/contracts";
import { normalizeDatum, NUTRIENT_REGISTRY } from "../../../src/domain/measures-index";
import type { MeasurementBasis, NutrientDatum, NutrientId, PackagingInput, PriceDatum, Verification } from "../../../src/domain/measures-index";

export const T = 1_700_000_000_000 as EpochMs;
export const pack = (o: Partial<PackagingInput> = {}): PackagingInput => ({
  netMassG: null, netVolumeMl: null, netVerification: "verified", packCount: 1, packCountVerified: true, perPackageScope: "unknown", ...o,
});
export const dat = (nutrient: NutrientId, value: number, basis: MeasurementBasis, verification: Verification = "verified"): NutrientDatum => {
  const d = normalizeDatum({ name: nutrient, nutrient, value, unit: NUTRIENT_REGISTRY[nutrient].canonicalUnit, basis, source: "usda_fdc", observedAt: T, verification });
  if (d === null) throw new Error("datum");
  return d;
};
export const price = (o: Partial<PriceDatum> = {}): PriceDatum => ({
  amountMinor: 2400, currency: "USD", exponent: 2, basis: "per_package", packCount: null, observedAt: T, source: "listing_embedded", verification: "verified", ...o,
});
export const P100: MeasurementBasis = { kind: "per_100g" };
