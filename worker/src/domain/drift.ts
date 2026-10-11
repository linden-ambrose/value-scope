// Delivery classification and the drift trip rule for the auto-trip (provider-budget.md sections 5.4 row 16, 7 item 3, 10;
// data-contracts.md section 7 rules R1-R8). Pure, total, never throws.
//
// Class encoding: the class is persisted at reconcile time in budget_ledger.reason ONLY as the token `dc:<class>`
// (encodeDeliveryClass). The column is shared with hold/release/trip reasons, so every other writer neutralises a leading
// 'dc:' (db/ledger sanitizeReason) and decodeDeliveryClass recognises nothing but an exact `dc:<DeliveryClass>`; NULL or
// any other value is unclassified. Only classifyDelivery's proof can produce 'legit_empty'.
//
// Drift rule (user-authorised, M3 closeout; replaces the mean-based rule (b)). E = current-period reconciled reservation
// entries, newest first (updated_at desc, entry_id desc):
// (1) empty_streak: the 5 newest entries are ALL legit_empty (any other entry in the newest 5 breaks it; recomputed on
//     every evaluation, no stored counter).
// (2) drift_ratio: among the 5 newest EVALUABLE entries (legit empties skipped, neither counted nor healthy), >= 4 are
//     anomalous. Anomalous = |consumed - estimated| / estimated x 100 > driftTripPct, or class ambiguous_empty /
//     incomplete / provider_failure / unclassified, or corrupt numbers (unknown and corrupt are ALWAYS anomalous).
//     Fewer than 5 evaluable entries => window 'insufficient_samples', no drift_ratio trip (a streak can still trip).
// A legit_empty-classed row with contradictory or corrupt numbers (consumed != 0, estimate not a positive integer, bad
// updated_at) is not treated as legit_empty: it is evaluable and anomalous.
//
// THIS MODULE NEVER RELAXES the ceiling, class limits, boundary guard, shadows or the other auto-trip rules; it never
// un-trips. U23 (are empty deliveries charged?) is UNVERIFIED and stays a live-use gate.
//
// Period boundary: the caller passes only rows of the CURRENT period; entries of a closed period are never samples.

import type { PageEvidenceKind, PageState } from "@valuescope/contracts";
import { DEFAULT_BUDGET_CONFIG, DRIFT_SAMPLE_COUNT, type BudgetPolicyConfig } from "./budget";
import { MAX_PAGES_REQUESTED } from "./pagination";

/** Structural subset of db/core ReconciledSample (kept local so the domain layer does not import the db layer). */
export interface ReconciledSample {
  readonly entryId: string;
  readonly unitsEstimated: number;
  readonly unitsConsumed: number;
  readonly reason: string | null;
  readonly updatedAt: unknown;
}

export const DELIVERY_CLASSES = ["delivered", "legit_empty", "ambiguous_empty", "incomplete", "provider_failure"] as const;
export type DeliveryClass = (typeof DELIVERY_CLASSES)[number];

/** Facts persisted by the system (fetch_snapshots + page_fetch_state) at finalize time. Unknown fields are `null`/invalid. */
export interface DeliveryEvidence {
  readonly snapshotStatus: string | null; // SnapshotStatus
  readonly providerReportedReady: boolean;
  readonly deliveredUnits: number | null;
  readonly estimatedUnits: number | null;
  readonly pagesRequested: number | null;
  readonly evidenceKind: PageEvidenceKind | null;
  readonly unattributedCount: number | null;
  readonly recordCount: number | null;
  readonly partsTotal: number | null;
  readonly partsDone: number | null;
  readonly recordsIngested: number | null;
  readonly payloadInvalid: boolean;
  readonly nonObjectEntries: number | null;
  readonly page1State: PageState | null;
  readonly provenEmptyPages: readonly number[] | null;
}

const isNonNegInt = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const isPosInt = (n: unknown): n is number => isNonNegInt(n) && n > 0;

export function classifyDelivery(evidence: DeliveryEvidence): DeliveryClass {
  try {
    const e = evidence as Partial<DeliveryEvidence> | null;
    if (e === null || typeof e !== "object") return "ambiguous_empty";
    if (e.payloadInvalid === true || e.snapshotStatus === "failed" || e.snapshotStatus === "canceled") return "provider_failure";
    const deliveredValid = isNonNegInt(e.deliveredUnits);
    const fallback: DeliveryClass = deliveredValid && (e.deliveredUnits as number) > 0 ? "incomplete" : "ambiguous_empty";
    if (e.payloadInvalid !== false) return fallback; // missing flag: unknown
    if (e.snapshotStatus !== "ingested") return "incomplete";
    if (
      !deliveredValid || !isNonNegInt(e.recordCount) || !isNonNegInt(e.partsTotal) || !isNonNegInt(e.partsDone) ||
      !isNonNegInt(e.recordsIngested) || !isNonNegInt(e.unattributedCount) || !isNonNegInt(e.nonObjectEntries)
    ) {
      return fallback;
    }
    if (e.partsTotal < 1 || e.partsDone !== e.partsTotal) return "incomplete"; // partial ingest
    if (e.providerReportedReady !== true) return "incomplete";
    const delivered = e.deliveredUnits as number;
    if (e.recordCount !== delivered) return "incomplete"; // count contradiction
    if (delivered > 0) {
      if (e.page1State === "fetched_empty") return "incomplete"; // delivered > 0 with an empty page 1 contradicts
      return "delivered";
    }
    // delivered 0 and record_count 0 from here: legit only with positive proof.
    if (e.recordsIngested !== 0 || e.unattributedCount !== 0 || e.nonObjectEntries !== 0) return "ambiguous_empty";
    if (!isPosInt(e.estimatedUnits) || !isPosInt(e.pagesRequested) || e.pagesRequested > MAX_PAGES_REQUESTED) return "ambiguous_empty";
    if (e.pagesRequested === 1 && e.evidenceKind === "single_page_request" && e.page1State === "fetched_empty") return "legit_empty"; // R2
    if (e.evidenceKind === "provider_page_field" && Array.isArray(e.provenEmptyPages)) { // R6 for every page
      const proven = new Set<unknown>(e.provenEmptyPages);
      for (let p = 1; p <= e.pagesRequested; p++) if (!proven.has(p)) return "ambiguous_empty";
      return "legit_empty";
    }
    return "ambiguous_empty"; // R3: absence proves nothing
  } catch {
    return "ambiguous_empty";
  }
}

/** Prefix of a persisted delivery class in budget_ledger.reason. Every other reason writer must neutralise it. */
export const DELIVERY_CLASS_PREFIX = "dc:";

/** The only persisted form of a delivery class. Throws on a value outside DELIVERY_CLASSES (programming error). */
export function encodeDeliveryClass(cls: DeliveryClass): string {
  if (!(DELIVERY_CLASSES as readonly string[]).includes(cls)) throw new Error("unknown delivery class");
  return `${DELIVERY_CLASS_PREFIX}${cls}`;
}

/** Exact `dc:<DeliveryClass>` only; NULL, a bare class name or anything else is unclassified (null). */
export function decodeDeliveryClass(reason: unknown): DeliveryClass | null {
  if (typeof reason !== "string" || !reason.startsWith(DELIVERY_CLASS_PREFIX)) return null;
  const c = reason.slice(DELIVERY_CLASS_PREFIX.length);
  return (DELIVERY_CLASSES as readonly string[]).includes(c) ? (c as DeliveryClass) : null;
}

export type DriftTripReason = "empty_streak" | "drift_ratio";

/** Anomalous evaluable samples (of DRIFT_SAMPLE_COUNT) at/above which drift_ratio trips. */
export const DRIFT_ANOMALY_TRIP_COUNT = 4;

export interface DriftTripResult {
  readonly trip: boolean;
  readonly reasons: readonly DriftTripReason[];
  /** Anomalous samples among the (up to 5) newest evaluable entries. */
  readonly anomalous: number;
  /** Evaluable samples used (0..5). */
  readonly evaluable: number;
  /** Legit empties skipped while collecting the evaluable window. */
  readonly legitEmptySkipped: number;
  readonly window: "ok" | "insufficient_samples";
}

type Kind = "legit_empty" | "anomalous" | "normal";

const validUpdatedAt = (v: unknown): v is number => isNonNegInt(v);

function kindOf(raw: unknown, pctLimit: number | null): Kind {
  const r = raw as Partial<ReconciledSample> | null;
  if (r === null || typeof r !== "object") return "anomalous";
  const cls = decodeDeliveryClass(r.reason);
  const est = r.unitsEstimated;
  const con = r.unitsConsumed;
  const numbersOk = isPosInt(est) && isNonNegInt(con) && validUpdatedAt(r.updatedAt);
  if (cls === "legit_empty") return numbersOk && con === 0 ? "legit_empty" : "anomalous";
  if (cls !== "delivered" || !numbersOk || pctLimit === null) return "anomalous";
  return 100 * Math.abs(con - est) > pctLimit * est ? "anomalous" : "normal";
}

/** Newest first: updated_at desc, entry_id desc. Unusable updated_at sorts as newest (it is anomalous anyway). */
function newestFirst(a: unknown, b: unknown): number {
  const ra = (a ?? {}) as Partial<ReconciledSample>;
  const rb = (b ?? {}) as Partial<ReconciledSample>;
  const ta = validUpdatedAt(ra.updatedAt) ? ra.updatedAt : Number.POSITIVE_INFINITY;
  const tb = validUpdatedAt(rb.updatedAt) ? rb.updatedAt : Number.POSITIVE_INFINITY;
  if (ta !== tb) return ta > tb ? -1 : 1;
  const ia = typeof ra.entryId === "string" ? ra.entryId : "";
  const ib = typeof rb.entryId === "string" ? rb.entryId : "";
  return ia === ib ? 0 : ia > ib ? -1 : 1;
}

/**
 * The drift trip rule (see the module header). `samples` = reconciled reservation rows of the CURRENT period (any order;
 * re-sorted newest first). An invalid driftTripPct or non-array input fails closed (every sample anomalous / trip).
 */
export function evaluateDriftTrip(
  samples: readonly ReconciledSample[],
  config: Pick<BudgetPolicyConfig, "driftTripPct"> = DEFAULT_BUDGET_CONFIG,
): DriftTripResult {
  if (!Array.isArray(samples)) {
    return { trip: true, reasons: ["drift_ratio"], anomalous: DRIFT_SAMPLE_COUNT, evaluable: DRIFT_SAMPLE_COUNT, legitEmptySkipped: 0, window: "ok" };
  }
  const p: unknown = (config as Partial<BudgetPolicyConfig> | null)?.driftTripPct;
  const pctLimit = typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 100 ? p : null;
  const kinds = [...samples].sort(newestFirst).map((x) => kindOf(x, pctLimit));
  const reasons: DriftTripReason[] = [];
  const head = kinds.slice(0, DRIFT_SAMPLE_COUNT);
  if (head.length === DRIFT_SAMPLE_COUNT && head.every((k) => k === "legit_empty")) reasons.push("empty_streak");
  let evaluable = 0;
  let anomalous = 0;
  let legitEmptySkipped = 0;
  for (const k of kinds) {
    if (evaluable >= DRIFT_SAMPLE_COUNT) break;
    if (k === "legit_empty") { legitEmptySkipped++; continue; }
    evaluable++;
    if (k === "anomalous") anomalous++;
  }
  const window = evaluable === DRIFT_SAMPLE_COUNT ? "ok" : "insufficient_samples";
  if (window === "ok" && anomalous >= DRIFT_ANOMALY_TRIP_COUNT) reasons.push("drift_ratio");
  return { trip: reasons.length > 0, reasons, anomalous, evaluable, legitEmptySkipped, window };
}
