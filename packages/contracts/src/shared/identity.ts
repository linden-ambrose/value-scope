// Product identity (data-contracts.md section 3). SHARED.
import type { Asin, Brand, Gtin14, ProductId } from "./primitives";
import type { AsinSource, IdentityConfidence, IdentityKind, Marketplace } from "./enums/identity";

/** Canonical Amazon product URL (data-contracts.md section 3, URL canonicalisation). Only the canonicaliser in worker/src/domain/url.ts may produce one. */
export type CanonicalUrl = Brand<string, "CanonicalUrl">;

export interface ProductIdentity {
  readonly productId: ProductId; // the dedupe key (product_key), globally unique
  readonly marketplace: Marketplace;
  readonly kind: IdentityKind;
  readonly confidence: IdentityConfidence;
  readonly asin: Asin | null; // non-null iff kind === 'asin'
  readonly asinSource: AsinSource | null; // non-null iff kind === 'asin'
  readonly gtins: readonly Gtin14[]; // zero or more barcodes found on the record
}
