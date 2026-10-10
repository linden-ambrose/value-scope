// Product identity (data-contracts.md section 3). SHARED.
import type { Asin, Gtin14, ProductId } from "./primitives";
import type { AsinSource, IdentityConfidence, IdentityKind, Marketplace } from "./enums/identity";

export interface ProductIdentity {
  readonly productId: ProductId; // the dedupe key (product_key), globally unique
  readonly marketplace: Marketplace;
  readonly kind: IdentityKind;
  readonly confidence: IdentityConfidence;
  readonly asin: Asin | null; // non-null iff kind === 'asin'
  readonly asinSource: AsinSource | null; // non-null iff kind === 'asin'
  readonly gtins: readonly Gtin14[]; // zero or more barcodes found on the record
}
