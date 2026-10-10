// Field state and provenance (data-contracts.md section 4). SHARED.
import type { EpochMs, IsoTimestamp, SnapshotId } from "./primitives";
import type { AmbiguityReason, DataSource, ExtractionMethod, FieldState, MissingReason, UnverifiedWhy } from "./enums/field";
import { FIELD_STATES } from "./enums/field";

export interface Provenance<TS extends EpochMs | IsoTimestamp = EpochMs> {
  readonly source: DataSource;
  readonly method: ExtractionMethod;
  readonly observedAt: TS;
  /** Neutral reference, e.g. a source-prefixed id. Null for amazon_listing. */
  readonly ref: string | null;
}
export type InternalProvenance = Provenance<EpochMs> & { readonly snapshotId: SnapshotId | null };

export interface Candidate<T, TS extends EpochMs | IsoTimestamp = EpochMs> {
  readonly value: T;
  readonly provenance: Provenance<TS>;
}

export type Field<T, TS extends EpochMs | IsoTimestamp = EpochMs> =
  | { readonly state: "missing"; readonly reason: MissingReason | null }
  | { readonly state: "ambiguous"; readonly candidates: readonly Candidate<T, TS>[]; readonly reason: AmbiguityReason }
  | { readonly state: "unverified"; readonly value: T; readonly provenance: Provenance<TS>; readonly why: UnverifiedWhy }
  | { readonly state: "verified"; readonly value: T; readonly provenance: Provenance<TS> };

/** Public variant: timestamps as ISO strings. INTERNAL code uses Field<T> (EpochMs). */
export type PublicField<T> = Field<T, IsoTimestamp>;

/**
 * Weakest state of the given fields, order missing < ambiguous < unverified < verified.
 * ASSUMPTION (doc silent): an empty input yields 'missing' (nothing is verified).
 */
export function weakest(fields: readonly { readonly state: FieldState }[]): FieldState {
  let rank = FIELD_STATES.length - 1;
  if (fields.length === 0) return "missing";
  for (const f of fields) {
    const r = FIELD_STATES.indexOf(f.state);
    if (r < rank) rank = r;
  }
  return FIELD_STATES[rank] ?? "missing";
}
