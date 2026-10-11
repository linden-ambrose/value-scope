// Scriptable fake SearchProvider (M4 P2): deterministic, offline, used by the pipeline/stage tests and the provider contract
// suite. Delivers RAW provider-shaped bodies through the same normaliser as the real adapter, so tests exercise one record
// path. Nothing here touches the network or a clock (observedAt is injected).
import type { EpochMs } from "@valuescope/contracts";
import { reservationUnits, DEFAULT_BUDGET_CONFIG } from "../../domain/budget";
import { sha256Hex } from "../../domain/sha256";
import type { FetchStatus, SearchProviderId } from "../../internal/enums";
import type { AmazonProductRecord } from "../../internal/records";
import type {
  FetchPartRequest, FetchPartResult, PollResult, ProviderBudgetPolicy, ProviderCapabilities, ProviderError, ProviderResult,
  ProviderRunRef, ProviderSignal, SearchProvider, SearchRunRequest, StartResult,
} from "../../internal/providers";
import { normalizeRecord } from "./normalize";

export interface FakeSearchScript {
  readonly providerId?: SearchProviderId; // default "fake"
  readonly budget?: Partial<Omit<ProviderBudgetPolicy, "estimate">> & { readonly estimate?: (req: SearchRunRequest) => number };
  /** Raw provider-shaped entries (any JSON, including non-objects). Delivered through the shared normaliser. */
  readonly bodies?: readonly unknown[];
  readonly pollsUntilReady?: number; // 'running' polls before the terminal status (default 0: first poll is terminal)
  readonly terminal?: "ready" | "failed" | "canceled"; // default ready
  readonly startFailure?: ProviderError; // returned as-is; no run is created
  readonly unknownOutcome?: { readonly created: boolean }; // start fails outcome_unknown; the run exists iff `created`
  readonly crashAfterStart?: boolean; // run is created, then start THROWS (worker crash after the provider accepted)
  readonly unrecognisedStatus?: boolean; // poll reports 'running' with statusRecognised false (provider status not in the table)
  readonly pollFailure?: ProviderError;
  readonly fetchFailure?: ProviderError;
  readonly crashOnFetch?: boolean; // fetchPart THROWS
  readonly emptyPages?: readonly number[]; // models a FUTURE verified R6 signal (real adapter: unsupported, U20); reported on the final part only
  readonly deliveredOverride?: number; // rawCount reported by fetchPart (delivered-count drift scripting)
  readonly observedAt?: number;
}

export interface FakeCallLog {
  startCalls: number;
  pollCalls: number;
  fetchCalls: number;
  createdRuns: number;
  deliveredRecords: number; // sum of rawCount returned by fetchPart
  readonly startRequests: SearchRunRequest[];
}
export interface FakeSearchProvider extends SearchProvider {
  readonly calls: FakeCallLog;
}

/** A hand-authored provider-shaped body with a valid 10-char ASIN; page is the provider page field when given. */
export function fakeBody(i: number, over: Readonly<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    asin: `B0FAKE${String(i).padStart(4, "0")}`,
    name: `Fake Protein Bar ${i} 12 Pack`,
    brand: "FakeBrand",
    final_price: 19.99 + i,
    currency: "USD",
    ...over,
  };
}

export const FAKE_REQUEST_DAY_BUDGET: Omit<ProviderBudgetPolicy, "estimate"> & { readonly estimate: (req: SearchRunRequest) => number } = {
  unit: "request",
  periodKind: "day",
  allowance: 1000,
  enforcement: "ledger_hard_stop",
  estimate: () => 1,
  maxRequestsPerSecond: 5,
};

export function createFakeSearchProvider(script: FakeSearchScript = {}): FakeSearchProvider {
  const id: SearchProviderId = script.providerId ?? "fake";
  const calls: FakeCallLog = { startCalls: 0, pollCalls: 0, fetchCalls: 0, createdRuns: 0, deliveredRecords: 0, startRequests: [] };
  const runs = new Map<string, { pages: number; polls: number }>();
  const bodies = script.bodies ?? [];
  const observedAt = (script.observedAt ?? 1_700_000_000_000) as EpochMs;

  const budget: ProviderBudgetPolicy = {
    unit: script.budget?.unit ?? "delivered_record",
    periodKind: script.budget?.periodKind ?? "month",
    allowance: script.budget?.allowance === undefined ? 5000 : script.budget.allowance,
    enforcement: script.budget?.enforcement ?? "ledger_hard_stop",
    estimate: script.budget?.estimate ?? ((req) => reservationUnits(req.pagesRequested, DEFAULT_BUDGET_CONFIG.recordsPerPageEstimate)),
    maxRequestsPerSecond: script.budget?.maxRequestsPerSecond === undefined ? null : script.budget.maxRequestsPerSecond,
  };
  const capabilities: ProviderCapabilities = {
    providerId: id,
    mode: "async_snapshot",
    pagination: "page_count_prefix",
    pageEvidence: ["provider_page_field", "single_page_request"],
    supplies: { price: "yes", availability: "unknown", images: "yes", gtin: "unknown", nutritionLabels: "unknown" },
    budget,
  };
  const err = <T>(e: ProviderError): ProviderResult<T> => ({ ok: false, error: e });
  const bad = <T>(code: string): ProviderResult<T> => err({ kind: "permanent", code, retryAfterMs: null, httpStatus: null });

  const start = async (req: SearchRunRequest, _signal: ProviderSignal): Promise<ProviderResult<StartResult>> => {
    calls.startCalls++;
    calls.startRequests.push(req);
    if (script.startFailure !== undefined) return err(script.startFailure);
    const create = (): ProviderRunRef => {
      calls.createdRuns++;
      const ref = `fake_run_${calls.createdRuns}_${sha256Hex(req.idempotencyKey).slice(0, 8)}`;
      runs.set(ref, { pages: req.pagesRequested, polls: 0 });
      return { provider: id, ref };
    };
    if (script.unknownOutcome !== undefined) {
      if (script.unknownOutcome.created) create();
      return err({ kind: "outcome_unknown", code: "trigger_transport_error", retryAfterMs: null, httpStatus: null });
    }
    const run = create();
    if (script.crashAfterStart === true) throw new Error("fake provider crash after start");
    return { ok: true, value: { kind: "async", run } };
  };

  const poll = async (run: ProviderRunRef, _signal: ProviderSignal): Promise<ProviderResult<PollResult>> => {
    calls.pollCalls++;
    if (script.pollFailure !== undefined) return err(script.pollFailure);
    const st = runs.get(run.ref);
    if (st === undefined || run.provider !== id) return bad("bad_run_ref");
    st.polls++;
    if (script.unrecognisedStatus === true) {
      return { ok: true, value: { status: "running", providerMessage: "unknown_status", statusRecognised: false } };
    }
    const status: FetchStatus = st.polls <= (script.pollsUntilReady ?? 0) ? "running" : (script.terminal ?? "ready");
    return { ok: true, value: { status, providerMessage: status } };
  };

  const fetchPart = async (req: FetchPartRequest, _signal: ProviderSignal): Promise<ProviderResult<FetchPartResult>> => {
    calls.fetchCalls++;
    if (script.crashOnFetch === true) throw new Error("fake provider crash on fetch");
    if (script.fetchFailure !== undefined) return err(script.fetchFailure);
    const st = runs.get(req.run.ref);
    if (st === undefined || req.run.provider !== id) return bad("bad_run_ref");
    if (!Number.isSafeInteger(req.offset) || req.offset < 0 || req.offset > bodies.length) return err({ kind: "invalid_payload", code: "offset_beyond_snapshot", retryAfterMs: null, httpStatus: null });
    const end = req.limit === null ? bodies.length : Math.min(bodies.length, req.offset + req.limit);
    const records: AmazonProductRecord[] = [];
    let dropped = 0;
    bodies.slice(req.offset, end).forEach((b, i) => {
      const o = normalizeRecord(b, {
        marketplace: "US", ordinal: req.offset + i, pagesRequested: st.pages, observedAt,
        identitySalt: sha256Hex(req.run.ref).slice(0, 20), embeddedNutritionTtlMs: 90 * 86_400_000,
      });
      if (o.kind === "record") records.push(o.record);
      else dropped++;
    });
    const rawCount = script.deliveredOverride ?? end - req.offset;
    calls.deliveredRecords += rawCount;
    const hasMore = end < bodies.length;
    return { ok: true, value: { records, rawCount, dropped, hasMore, emptyPages: hasMore ? [] : [...(script.emptyPages ?? [])] } };
  };

  return { id, capabilities, start, poll, fetchPart, calls };
}
