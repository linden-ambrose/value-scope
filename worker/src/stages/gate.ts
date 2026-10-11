// Live-call admission gate and the ONLY code path that may call `SearchProvider.start` (M4 P4, hard gates 1 and 2).
// Order, strictly: (1) live gate open -> (2) jobs.prepareTrigger ok (a ReservedTrigger) -> (3) isReservedTrigger AND
// consumeReservedTrigger succeeds -> (4) provider.start. Poll and fetchPart are only reachable through the guarded wrappers
// below, which require a persisted, provider-accepted snapshot of the job the caller still owns (provider-budget.md
// section 10: in-flight runs continue polling/ingesting while the NEW-trigger switch is off or the period is tripped).
// No provider is constructed here and no global fetch is referenced.
import type { IdempotencyKey, Marketplace } from "@valuescope/contracts";
import {
  consumeReservedTrigger,
  isReservedTrigger,
  prepareTrigger,
  type PrepareTriggerRequest,
  type PrepareTriggerResult,
  type ReservedTrigger,
} from "../db/jobs";
import type { LedgerCtx } from "../db/ledger";
import type {
  FetchPartRequest, FetchPartResult, PollResult, ProviderResult, ProviderRunRef, ProviderSignal, SearchProvider, StartResult,
} from "../internal/providers";
import { isValidatedProviderConfig, liveCallsAllowed, readProviderConfig } from "../providers/config";
import { isRunBinding, type RunBinding } from "./run-store";

// ---------------------------------------------------------------- (A) live gate

export type LiveGateClosedReason = "config_unreadable" | "scraping_disabled" | "live_transport_disabled";
export type LiveGate = { readonly open: true } | { readonly open: false; readonly reason: LiveGateClosedReason };

const closed = (reason: LiveGateClosedReason): LiveGate => Object.freeze({ open: false, reason });

/**
 * Default OFF. Open only when the config object says scrapingEnabled === true (boolean, produced by parseScrapingEnabled
 * from the exact string "true") AND liveCallsAllowed(cfg) (the composition root injected liveTransportEnabled). Anything
 * unreadable, missing or throwing => closed.
 */
export function evaluateLiveGate(cfg: unknown): LiveGate {
  try {
    // Only the frozen object returned by readProviderConfig counts: forged/cloned/spread objects are unreadable => closed.
    if (!isValidatedProviderConfig(cfg)) return closed("config_unreadable");
    if (cfg.scrapingEnabled !== true) return closed("scraping_disabled");
    if (cfg.liveTransportEnabled !== true) return closed("live_transport_disabled");
    return liveCallsAllowed(cfg) ? { open: true } : closed("scraping_disabled");
  } catch {
    return closed("config_unreadable");
  }
}

/** Gate from a raw env object, ONLY through readProviderConfig; a config error closes the gate. */
export function evaluateLiveGateFromEnv(env: unknown, injected?: { readonly liveTransportEnabled?: boolean }): LiveGate {
  try {
    if (typeof env !== "object" || env === null) return closed("config_unreadable");
    return evaluateLiveGate(readProviderConfig(env as Readonly<Record<string, unknown>>, injected));
  } catch {
    return closed("config_unreadable");
  }
}

// ---------------------------------------------------------------- (A) guarded start

export interface GuardedStartDeps {
  readonly ledgerCtx: LedgerCtx;
  readonly provider: SearchProvider;
  readonly config: unknown;
  readonly signal: ProviderSignal;
}

export type PrepareFn = (ctx: LedgerCtx, req: PrepareTriggerRequest) => Promise<PrepareTriggerResult>;

export interface GuardedStartInput {
  /** `configEnabled` is ignored: the gate result is passed instead. */
  readonly prepare: Omit<PrepareTriggerRequest, "configEnabled">;
  readonly marketplace: Marketplace;
  readonly query: string;
  readonly idempotencyKey: IdempotencyKey;
}

export type StartCallOutcome =
  | { readonly kind: "result"; readonly result: ProviderResult<StartResult> }
  /** start threw or returned something that is not a ProviderResult: acceptance unknown. */
  | { readonly kind: "thrown" };

export type GuardedStart =
  | { readonly kind: "gate_closed"; readonly reason: LiveGateClosedReason }
  | { readonly kind: "prepare_failed" }
  | { readonly kind: "not_prepared"; readonly prep: Extract<PrepareTriggerResult, { ok: false }> }
  | { readonly kind: "not_reserved"; readonly reason: "forged_trigger" | "consume_refused" | "request_mismatch" }
  | { readonly kind: "called"; readonly trigger: ReservedTrigger; readonly outcome: StartCallOutcome };

function isProviderResult(v: unknown): v is ProviderResult<StartResult> {
  if (typeof v !== "object" || v === null) return false;
  const o = v as { ok?: unknown; value?: unknown; error?: unknown };
  return o.ok === true ? typeof o.value === "object" && o.value !== null : o.ok === false && typeof o.error === "object" && o.error !== null;
}

/** Triggers whose single use was consumed by THIS module right before the call (asserted by the trigger stage). */
const consumedByGuard = new WeakSet<object>();
export function isConsumedByGuard(t: unknown): boolean {
  return typeof t === "object" && t !== null && consumedByGuard.has(t);
}

/** Production entry point: the prepare step is always jobs.prepareTrigger. */
export function startGuarded(deps: GuardedStartDeps, input: GuardedStartInput): Promise<GuardedStart> {
  return guardedStart(prepareTrigger, deps, input);
}

/**
 * @internal TEST-ONLY factory (re-exported solely by stages/testing.ts, never by stages/index.ts): substitutes the prepare
 * step so tests can hand over forged/reused triggers. Whatever it returns is still verified by isReservedTrigger + consume.
 */
export function createStartGuardedForTests(prepare: PrepareFn): (deps: GuardedStartDeps, input: GuardedStartInput) => Promise<GuardedStart> {
  return (deps, input) => guardedStart(prepare, deps, input);
}

/** THE only call site of `provider.start` in worker/src outside providers/ (enforced by a source scan test). */
async function guardedStart(prepare: PrepareFn, deps: GuardedStartDeps, input: GuardedStartInput): Promise<GuardedStart> {
  // (1) gate
  const gate = evaluateLiveGate(deps.config);
  if (!gate.open) return { kind: "gate_closed", reason: gate.reason };
  // (2) reservation + requested snapshot row under the job lease
  let prep: PrepareTriggerResult;
  try {
    prep = await prepare(deps.ledgerCtx, { ...input.prepare, configEnabled: true });
  } catch {
    // D1 error / invalid input: never admits. A reservation that did land is an orphan (row 2): L11 releases it.
    return { kind: "prepare_failed" };
  }
  if (typeof prep !== "object" || prep === null) return { kind: "prepare_failed" };
  if (!prep.ok) return { kind: "not_prepared", prep };
  const trigger: unknown = prep.trigger;
  // (3) only a genuine, unconsumed ReservedTrigger for THIS request pays for a call
  if (!isReservedTrigger(trigger)) return { kind: "not_reserved", reason: "forged_trigger" };
  if (
    trigger.provider !== deps.provider.id || trigger.jobId !== input.prepare.claim.jobId ||
    trigger.searchId !== input.prepare.searchId || trigger.snapshotId !== input.prepare.snapshotId || trigger.pages !== input.prepare.pages
  ) {
    return { kind: "not_reserved", reason: "request_mismatch" };
  }
  try {
    consumeReservedTrigger(trigger);
    consumedByGuard.add(trigger);
  } catch {
    return { kind: "not_reserved", reason: "consume_refused" };
  }
  // (4) the provider call
  try {
    const result: unknown = await deps.provider.start(
      { marketplace: input.marketplace, query: input.query, pagesRequested: trigger.pages, idempotencyKey: input.idempotencyKey },
      deps.signal,
    );
    return isProviderResult(result) ? { kind: "called", trigger, outcome: { kind: "result", result } } : { kind: "called", trigger, outcome: { kind: "thrown" } };
  } catch {
    return { kind: "called", trigger, outcome: { kind: "thrown" } };
  }
}

// ---------------------------------------------------------------- (A) guarded poll / fetchPart

/** A binding proves: the caller holds the job lease, the job's current snapshot has a stored provider ref for this provider. */
function runOf(provider: SearchProvider, b: RunBinding): ProviderRunRef | null {
  if (!isRunBinding(b)) return null; // only a binding issued by the fenced read counts (a spread/forged object does not)
  if (b.provider !== provider.id || typeof b.providerRef !== "string" || b.providerRef.length === 0) return null;
  return { provider: b.provider, ref: b.providerRef };
}

export type GuardedCall<T> =
  | { readonly kind: "refused"; readonly reason: "run_not_bound" | "snapshot_not_pollable" | "snapshot_not_ready" }
  | { readonly kind: "result"; readonly result: ProviderResult<T> }
  | { readonly kind: "thrown" };

function isResult<T>(v: unknown): v is ProviderResult<T> {
  if (typeof v !== "object" || v === null) return false;
  const o = v as { ok?: unknown; value?: unknown; error?: unknown };
  return o.ok === true ? o.value !== undefined && o.value !== null : o.ok === false && typeof o.error === "object" && o.error !== null;
}

/** Poll is allowed only for a `triggered` snapshot with a persisted ref. Does NOT consult the new-trigger switch (section 10). */
export async function pollGuarded(provider: SearchProvider, binding: RunBinding, signal: ProviderSignal): Promise<GuardedCall<PollResult>> {
  const run = runOf(provider, binding);
  if (run === null) return { kind: "refused", reason: "run_not_bound" };
  if (binding.snapshotStatus !== "triggered") return { kind: "refused", reason: "snapshot_not_pollable" };
  try {
    const r: unknown = await provider.poll(run, signal);
    return isResult<PollResult>(r) ? { kind: "result", result: r } : { kind: "thrown" };
  } catch {
    return { kind: "thrown" };
  }
}

/**
 * Download is allowed only for a `ready` snapshot with a persisted ref. `offset` is the persisted records_ingested checkpoint
 * (the binding's value, or the value an ingestPart of this invocation reported as persisted); it can never go backwards.
 */
export async function fetchPartGuarded(
  provider: SearchProvider,
  binding: RunBinding,
  offset: number,
  limit: number | null,
  signal: ProviderSignal,
): Promise<GuardedCall<FetchPartResult>> {
  const run = runOf(provider, binding);
  if (run === null) return { kind: "refused", reason: "run_not_bound" };
  if (binding.snapshotStatus !== "ready") return { kind: "refused", reason: "snapshot_not_ready" };
  if (!Number.isSafeInteger(offset) || offset < binding.recordsIngested) return { kind: "refused", reason: "run_not_bound" };
  if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1)) return { kind: "refused", reason: "run_not_bound" };
  const req: FetchPartRequest = { run, offset, limit };
  try {
    const r: unknown = await provider.fetchPart(req, signal);
    return isResult<FetchPartResult>(r) ? { kind: "result", result: r } : { kind: "thrown" };
  } catch {
    return { kind: "thrown" };
  }
}
