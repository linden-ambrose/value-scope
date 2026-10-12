// Admin late-ingest recovery (queue-lifecycle 13, provider-budget section 10/11). LIBRARY function only: M6 wires the
// bearer-authenticated endpoint. It NEVER triggers; it polls at most ONCE (only a still-`triggered` snapshot, D2) and otherwise only
// downloads the persisted provider_ref of a
// TERMINAL job's snapshot (stages/gate.fetchPartForRecovery over a run-store RecoveryBinding) to COUNT what the provider
// delivered, then reconciles the held ledger entry once (L4 from `uncertain_held`, or from `reserved` with a terminal job).
// ACCOUNTING ONLY (M3 B-1): the search is already failed, so listing rows (products, search_products, pages, snapshot
// counters/status) are NOT rewritten; downloaded records are discarded after counting rawCount.
// Preconditions, all checked before any provider request (and before any write except the attempt counter):
//   live gate OPEN (validated ProviderConfig + exact "true" + live transport) -> binding: job terminal, snapshot owned by
//   the job, stored ref, provider reported ready, provider_expires_at set and now < provider_expires_at -> ledger entry of
//   the snapshot is `uncertain_held` (or `reserved`; the job is terminal) -> not already reconciled (=> no-op) -> attempt
//   counter `late_ingest:<snapshotId>` (H1, at most LATE_INGEST_MAX_ATTEMPTS runs per snapshot; bounds repeated downloads).
// F1: although late ingest is ACCOUNTING ONLY (it writes no listing rows and only reconciles the held entry), its download is
// provider traffic, so it requires the WHOLE effective switch open (gate.evaluateEffectiveSwitch: live gate + runtime flag
// scraping_enabled + external_trip off + the entry's period not tripped); any component closed/unreadable => refused,
// zero requests, no ledger change.
// Idempotent: L4 is state-guarded (`reserved|uncertain_held` only), so a second run finds the entry reconciled and returns
// `noop` with zero provider requests; a concurrent run that loses the L4 race also reports `noop`.
// Statements: binding 1 + reservation 1 + switch <= 3 + counter 1 + reconcile 3 + autoTrip <= 4 = <= 13, plus 1 runtime-flag
// re-check per provider request after the first of the delivery (<= 24 parts => <= 37; limit 45, asserted).
import type { EpochMs } from "@valuescope/contracts";
import type { SearchConsumerDeps } from "../app/types";
import { autoTrip, reconcile } from "../db/ledger";
import { incrementRateCounter } from "../db/search";
import { ID_PATTERNS } from "../internal/validate-queue";
import { evaluateEffectiveSwitch, evaluateLiveGate, fetchPartForRecovery, pollForRecovery, runtimeFlagsOpen, type LiveGateClosedReason, type SwitchClosedReason } from "../stages/gate";
import { createD1RunStore, readRecoveryBinding, type RecoveryRefusal } from "../stages/run-store";
import { MAX_PARTS_HARD_CAP } from "../stages/ingest";
import { countingDb } from "../stages/statements";

export const LATE_INGEST_MAX_ATTEMPTS = 3;
/** Records per accounting download part when deps.partSize is absent (no D1 writes per part, so larger than the ingest part). */
export const LATE_INGEST_PART_SIZE = 100;

export interface LateIngestRequest {
  readonly jobId: string;
  readonly snapshotId: string;
  /** Admin identity for the audit log (short token, no secrets). */
  readonly actor: string;
}

export type LateIngestRefusal =
  | "gate_closed" | "switch_closed" | "invalid_input" | RecoveryRefusal | "provider_mismatch" | "no_reservation" | "ledger_not_held" | "attempts_exhausted" | "d1_error";

export type LateIngestResult =
  | {
      readonly kind: "refused"; readonly reason: LateIngestRefusal; readonly gate?: LiveGateClosedReason; readonly switch?: SwitchClosedReason;
      readonly providerCalls: number; readonly statements: number;
    }
  /** Already reconciled (replay or a concurrent winner): nothing changed. */
  | { readonly kind: "noop"; readonly reason: "already_reconciled"; readonly providerCalls: number; readonly statements: number }
  /** D2: the one recovery poll of a `triggered` snapshot did not report ready (running/pending/unknown/error): still held. */
  | { readonly kind: "not_ready_yet"; readonly providerCalls: number; readonly statements: number }
  /** D2: the provider reports the snapshot failed/canceled: still held (no release: delivery charging is UNVERIFIED, U23). */
  | { readonly kind: "provider_terminal"; readonly status: "failed" | "canceled"; readonly providerCalls: number; readonly statements: number }
  /** The count could not be completed (download error, invalid part, too many parts): NO ledger change. */
  | { readonly kind: "incomplete"; readonly reason: string; readonly providerCalls: number; readonly statements: number }
  | {
      readonly kind: "reconciled";
      readonly countedUnits: number;
      readonly estimated: number;
      readonly consumed: number;
      readonly tripped: boolean;
      readonly providerCalls: number;
      readonly statements: number;
    };

const ACTOR_RE = /^[A-Za-z0-9_.:@-]{1,64}$/;

function token(v: unknown): string {
  return typeof v === "string" && /^[a-z0-9_]{1,40}$/.test(v) ? v : "unknown";
}

function validCount(v: unknown, fallback: number): number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 1 ? v : fallback;
}

export async function adminLateIngest(deps: SearchConsumerDeps, req: LateIngestRequest): Promise<LateIngestResult> {
  const counter = countingDb(deps.db);
  const db = counter.db;
  let calls = 0;
  const refused = (reason: LateIngestRefusal, gate?: LiveGateClosedReason): LateIngestResult =>
    gate === undefined ? { kind: "refused", reason, providerCalls: calls, statements: counter.count() } : { kind: "refused", reason, gate, providerCalls: calls, statements: counter.count() };

  // (1) live gate first: closed => zero D1 statements, zero provider requests
  const gate = evaluateLiveGate(deps.config);
  if (!gate.open) return refused("gate_closed", gate.reason);
  if (
    typeof req !== "object" || req === null || typeof req.jobId !== "string" || !ID_PATTERNS.jobId.test(req.jobId) ||
    typeof req.snapshotId !== "string" || !ID_PATTERNS.snapshotId.test(req.snapshotId) || typeof req.actor !== "string" || !ACTOR_RE.test(req.actor)
  ) {
    return refused("invalid_input");
  }
  const log = (event: string, fields: Readonly<Record<string, string | number | boolean | null>>): void => {
    try {
      deps.logger.log(event, { snapshotId: req.snapshotId, actor: req.actor, ...fields });
    } catch {
      /* best effort */
    }
  };

  try {
    // (2) binding: terminal job, owned snapshot, stored ref, ready, not expired (one read)
    const bound = await readRecoveryBinding(db, deps.clock, req.jobId, req.snapshotId);
    if (!bound.ok) return refused(bound.reason);
    const b = bound.binding;
    if (b.provider !== deps.provider.id) return refused("provider_mismatch");

    // (3) ledger entry state (one read)
    const e = await createD1RunStore(db, deps.clock).readReservation(b.provider, b.snapshotId);
    if (e === null) return refused("no_reservation");
    if (e.state === "reconciled") return { kind: "noop", reason: "already_reconciled", providerCalls: 0, statements: counter.count() };
    if (e.state !== "uncertain_held" && e.state !== "reserved") return refused("ledger_not_held");

    // (3b) F1: the whole effective switch (flags + the entry's period), before the attempt counter and any request
    const sw = await evaluateEffectiveSwitch(db, deps.clock, deps.config, b.provider, e.periodKey);
    if (!sw.open) return { kind: "refused", reason: "switch_closed", switch: sw.reason, providerCalls: 0, statements: counter.count() };

    // (4) bounded attempts per snapshot (idempotency key late_ingest:<snapshotId>; standalone H1, rule B1)
    const attempt = await incrementRateCounter(db, { counterKey: `late_ingest:${b.snapshotId}`, increment: 1, windowEnd: b.providerExpiresAt as EpochMs, limit: LATE_INGEST_MAX_ATTEMPTS });
    if (!attempt.allowed) return refused("attempts_exhausted");

    // (4b) D2: a snapshot that never reported ready (still `triggered`, e.g. an F1 hold during polling) gets exactly ONE
    // gated poll (the attempt above counts it toward the cap). `ready` => the accounting download below; anything else =>
    // the entry stays held, no state is changed (the snapshot row is not moved to ready: accounting only).
    if (b.snapshotStatus === "triggered") {
      const poll = await pollForRecovery(deps.provider, deps.config, b, deps.signal);
      if (poll.kind === "gate_closed" || poll.kind === "refused") return { kind: "incomplete", reason: `poll_${poll.kind}`, providerCalls: calls, statements: counter.count() };
      calls++;
      const st: unknown = poll.kind === "result" && poll.result.ok ? poll.result.value?.status : null;
      const recognised = poll.kind === "result" && poll.result.ok && poll.result.value?.statusRecognised !== false;
      if (recognised && (st === "failed" || st === "canceled")) {
        return { kind: "provider_terminal", status: st, providerCalls: calls, statements: counter.count() };
      }
      if (!recognised || st !== "ready") return { kind: "not_ready_yet", providerCalls: calls, statements: counter.count() };
    }

    // (5) count: download ONLY the stored ref from the persisted checkpoint; persisted delivered_units cover earlier parts
    const partSize = validCount(deps.partSize, LATE_INGEST_PART_SIZE);
    const maxParts = Math.min(MAX_PARTS_HARD_CAP, validCount(deps.maxPartsPerInvocation, MAX_PARTS_HARD_CAP));
    let offset = b.recordsIngested;
    let counted = b.deliveredUnits;
    let complete = false;
    for (let i = 0; i < maxParts && !complete; i++) {
      // D8/QA minor 2: every provider request after the first one of this delivery (a later part, or part 0 right after the
      // D2 poll) re-checks the runtime flags (1 statement; worst case 13 + 1 per extra part, 24 parts => <= 37 of 45). A
      // closed or unreadable flag stops the recovery; the entry stays held (nothing written).
      if (calls > 0 && (await runtimeFlagsOpen(db)) !== null) {
        return { kind: "incomplete", reason: "switch_closed", providerCalls: calls, statements: counter.count() };
      }
      const call = await fetchPartForRecovery(deps.provider, deps.config, b, offset, partSize, deps.signal);
      if (call.kind === "gate_closed" || call.kind === "refused") return { kind: "incomplete", reason: call.kind, providerCalls: calls, statements: counter.count() };
      calls++;
      if (call.kind === "thrown") return { kind: "incomplete", reason: "download_thrown", providerCalls: calls, statements: counter.count() };
      if (!call.result.ok) return { kind: "incomplete", reason: `download_${token(call.result.error.kind)}`, providerCalls: calls, statements: counter.count() };
      const part = call.result.value;
      const raw = part?.rawCount;
      if (typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 0 || typeof part.hasMore !== "boolean" || (part.hasMore && raw === 0)) {
        return { kind: "incomplete", reason: "payload_invalid", providerCalls: calls, statements: counter.count() };
      }
      counted += raw;
      offset += raw;
      complete = !part.hasMore;
    }
    if (!complete) return { kind: "incomplete", reason: "too_many_parts", providerCalls: calls, statements: counter.count() };

    // (6) L4 once (state-guarded), then the auto-trip rules
    const key = { provider: b.provider, periodKey: e.periodKey, entryId: b.snapshotId };
    const rec = await reconcile({ ...deps.ledgerCtx, db }, key, counted);
    if (!rec.changed) return { kind: "noop", reason: "already_reconciled", providerCalls: calls, statements: counter.count() };
    if (rec.consumed > rec.estimated) {
      try {
        deps.alerts.alert({ code: "delivered_exceeds_estimate", fields: { entryId: b.snapshotId, estimated: rec.estimated, delivered: rec.consumed, overBy: rec.consumed - rec.estimated } });
      } catch {
        /* swallowed */
      }
    }
    let tripped = false;
    try {
      const decision = await autoTrip({ ...deps.ledgerCtx, db }, b.provider, e.periodKey);
      tripped = decision.trip;
      if (tripped) {
        try {
          deps.alerts.alert({ code: "ledger_tripped", fields: { reasons: decision.reasons.join(",").slice(0, 200) } });
        } catch {
          /* swallowed */
        }
      }
    } catch {
      /* the reconcile stands; the hourly sweeper re-evaluates the trip rules */
    }
    log("late_ingest_reconciled", { counted, estimated: rec.estimated, consumed: rec.consumed, providerCalls: calls });
    return { kind: "reconciled", countedUnits: counted, estimated: rec.estimated, consumed: rec.consumed, tripped, providerCalls: calls, statements: counter.count() };
  } catch {
    return refused("d1_error");
  }
}
