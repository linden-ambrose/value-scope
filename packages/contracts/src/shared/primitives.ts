// Primitives (data-contracts.md section 2). SHARED.
declare const __brand: unique symbol;
export type Brand<T, B extends string> = T & { readonly [__brand]: B };

/** Integer milliseconds since Unix epoch, UTC. Used in D1 and internal types. */
export type EpochMs = Brand<number, "EpochMs">;
/** RFC 3339 UTC string with trailing 'Z', e.g. "2026-10-09T12:00:00.000Z". Used only in PUBLIC types. */
export type IsoTimestamp = Brand<string, "IsoTimestamp">;
export type DurationMs = Brand<number, "DurationMs">;

export type Asin = Brand<string, "Asin">; // ^[A-Z0-9]{10}$ after trim+uppercase
export type Gtin14 = Brand<string, "Gtin14">; // 14 digits, left-padded, GS1 check digit valid
export type CurrencyCode = Brand<string, "CurrencyCode">; // ISO 4217 upper-case, e.g. 'USD'

export type ProductId = Brand<string, "ProductId">; // == product_key
export type SearchId = Brand<string, "SearchId">; // 'srch_' + 20 chars (time-sortable random)
export type JobId = Brand<string, "JobId">; // 'job_' + 20 chars
export type SnapshotId = Brand<string, "SnapshotId">; // INTERNAL id 'snap_' + 20 chars; NOT the provider's id
export type NutritionId = Brand<string, "NutritionId">; // '<source>:<sourceRef>'
export type IdempotencyKey = Brand<string, "IdempotencyKey">;

export interface Money {
  /** Integer minor units (cents). Never a float. Number.isSafeInteger must hold. */
  readonly amountMinor: number;
  readonly currency: CurrencyCode;
}

/** ISO 4217 minor-unit exponent table; v1 only needs USD (2). Unknown currency => unsupported. */
export const MINOR_EXPONENT: Readonly<Record<string, number>> = { USD: 2, EUR: 2, GBP: 2, JPY: 0 };
