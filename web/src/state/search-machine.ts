// Search lifecycle state machine (M7). `reduce` is pure; the controller owns timers, abort and run ids.
import type {
  ApiClient, ApiOutcome, CreateSearchResponse, GetSearchResponse,
} from "../types";

type SearchBody = CreateSearchResponse | GetSearchResponse;
type SearchSummary = SearchBody["search"];
type Results = SearchBody["results"];
type PollHint = SearchBody["poll"];
type Failure = SearchSummary["failure"];
type CapacityNotice = SearchSummary["capacity"];

export const QUERY_MIN = 2;
export const QUERY_MAX = 100;
export const POLL_MIN_MS = 1_000;
export const POLL_MAX_MS = 60_000;
export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_MAX_MS = 30_000;
export const MAX_CONSECUTIVE_FAILURES = 5;
const MAX_FLOOR_MS = 3_600_000;

export type SearchPhase =
  | "idle" | "submitting" | "polling" | "complete" | "partial" | "failed"
  | "capacity_limited" | "rate_limited" | "error";

export interface SearchErrorInfo {
  /** ApiErrorCode, or a client-side code: network_error | bad_response | poll_timeout | no_poll_hint. */
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
}

export interface SearchState {
  readonly phase: SearchPhase;
  /** Normalised query of the current run; null when idle. */
  readonly query: string | null;
  /** Client-side validation problem (phase stays idle, nothing was requested). */
  readonly validation: "too_short" | "too_long" | null;
  readonly search: SearchSummary | null;
  /** Only ever the results carried by the latest response of the CURRENT run. */
  readonly results: Results;
  readonly poll: PollHint;
  readonly failure: Failure;
  readonly capacity: CapacityNotice;
  readonly error: SearchErrorInfo | null;
  /** Epoch ms: when the next poll is due (polling) or when a new request may succeed (capacity/rate/error), else null. */
  readonly retryAt: number | null;
  readonly nextPollAt: number | null;
  /** Consecutive network failures. */
  readonly attempts: number;
  readonly pollCount: number;
  /** True when the latest poll was a 304 answered from the in-memory cache. */
  readonly lastEtagUsed: boolean;
}

export const initialState: SearchState = Object.freeze({
  phase: "idle", query: null, validation: null, search: null, results: null, poll: null, failure: null,
  capacity: null, error: null, retryAt: null, nextPollAt: null, attempts: 0, pollCount: 0, lastEtagUsed: false,
});

export type SearchEvent =
  | { readonly type: "start"; readonly query: string }
  | { readonly type: "invalid"; readonly reason: "too_short" | "too_long" }
  | { readonly type: "cancel" }
  | { readonly type: "created"; readonly outcome: ApiOutcome<CreateSearchResponse>; readonly at: number }
  | { readonly type: "polled"; readonly outcome: ApiOutcome<GetSearchResponse>; readonly at: number };

export function normalizeQuery(raw: string): { ok: true; query: string } | { ok: false; reason: "too_short" | "too_long" } {
  const query = raw.replace(/\s+/g, " ").trim();
  const n = [...query].length;
  if (n < QUERY_MIN) return { ok: false, reason: "too_short" };
  if (n > QUERY_MAX) return { ok: false, reason: "too_long" };
  return { ok: true, query };
}

const clamp = (n: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, n));
const parseTime = (s: string | null | undefined): number | null => {
  if (s === null || s === undefined) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
};

export function backoffMs(consecutiveFailures: number): number {
  return Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.max(0, consecutiveFailures - 1));
}

function errorState(s: SearchState, e: SearchErrorInfo, retryAt: number | null): SearchState {
  // Results are shown only for a live or finished search (polling/complete/partial), never alongside an error.
  return { ...s, phase: "error", results: null, error: e, retryAt, nextPollAt: null };
}

function applyBody(s: SearchState, body: SearchBody, at: number, retryAfterMs: number | null, etagUsed: boolean): SearchState {
  const search = body.search;
  const base: SearchState = {
    ...s, search, results: body.results, poll: body.poll, failure: search.failure, capacity: search.capacity,
    error: null, attempts: 0, lastEtagUsed: etagUsed, retryAt: null, nextPollAt: null, validation: null,
  };
  switch (search.status) {
    case "complete": return { ...base, phase: "complete", poll: null };
    case "partial": return { ...base, phase: "partial", poll: null };
    case "failed": return { ...base, phase: "failed", results: null, poll: null, retryAt: parseTime(search.failure?.retryAfter) };
    default: break;
  }
  if (body.poll === null) {
    return errorState(base, {
      code: "no_poll_hint", retryable: true,
      message: "The search is still in progress but we could not tell when to check again. Please start the search again.",
    }, null);
  }
  const giveUpAt = parseTime(body.poll.giveUpAfter);
  if (giveUpAt !== null && at > giveUpAt) {
    return errorState({ ...base, poll: null }, {
      code: "poll_timeout", retryable: true,
      message: "This search is taking longer than expected and we stopped waiting. Please try again.",
    }, null);
  }
  let delay = clamp(body.poll.intervalMs, POLL_MIN_MS, POLL_MAX_MS);
  if (retryAfterMs !== null) delay = Math.max(delay, clamp(retryAfterMs, 0, MAX_FLOOR_MS));
  const nextRetry = parseTime(search.retry?.nextRetryAt);
  if (nextRetry !== null) delay = Math.max(delay, clamp(nextRetry - at, 0, MAX_FLOOR_MS));
  const nextPollAt = at + delay;
  return { ...base, phase: "polling", nextPollAt, retryAt: nextPollAt };
}

function applyOutcome(s: SearchState, outcome: ApiOutcome<SearchBody>, at: number, isCreate: boolean): SearchState {
  switch (outcome.kind) {
    case "ok":
      return applyBody(s, outcome.body, at, outcome.retryAfterMs, false);
    case "not_modified":
      return applyBody(s, outcome.body, at, outcome.retryAfterMs, true);
    case "network_error": {
      const attempts = s.attempts + 1;
      const message = outcome.reason === "bad_response"
        ? "We received a response we could not understand."
        : "We could not reach ValueScope.";
      const info: SearchErrorInfo = { code: outcome.reason === "bad_response" ? "bad_response" : "network_error", message, retryable: true };
      // A POST is never auto-retried; a poll is retried with exponential backoff until the failure budget is spent.
      if (isCreate || attempts >= MAX_CONSECUTIVE_FAILURES) return { ...errorState(s, info, null), attempts };
      const giveUpAt = parseTime(s.poll?.giveUpAfter);
      if (giveUpAt !== null && at > giveUpAt) {
        return {
          ...errorState({ ...s, poll: null }, {
            code: "poll_timeout", retryable: true,
            message: "This search is taking longer than expected and we stopped waiting. Please try again.",
          }, null),
          attempts,
        };
      }
      const nextPollAt = at + backoffMs(attempts);
      return { ...s, phase: "polling", attempts, nextPollAt, retryAt: nextPollAt, lastEtagUsed: false };
    }
    case "api_error": {
      const e = outcome.error;
      const retryFromBody = parseTime(e.retry?.nextRetryAt ?? null);
      const retryAt = outcome.retryAfterMs !== null ? at + outcome.retryAfterMs : retryFromBody;
      if (e.code === "search_capacity_reached") {
        const capacity = e.capacity ?? null;
        return {
          ...s, phase: "capacity_limited", results: null, capacity, poll: null, nextPollAt: null, attempts: 0, lastEtagUsed: false,
          error: { code: e.code, message: e.message, retryable: e.retryable },
          retryAt: parseTime(capacity?.resetsAt ?? null) ?? retryAt,
        };
      }
      if (e.code === "rate_limited") {
        return {
          ...s, phase: "rate_limited", results: null, poll: null, nextPollAt: null, attempts: 0, lastEtagUsed: false,
          error: { code: e.code, message: e.message, retryable: true }, retryAt,
        };
      }
      const retryable = e.code === "service_unavailable" ? true : e.retryable;
      return { ...s, phase: "error", results: null, poll: null, nextPollAt: null, lastEtagUsed: false,
        error: { code: e.code, message: e.message, retryable }, retryAt };
    }
  }
}

export function reduce(state: SearchState, event: SearchEvent): SearchState {
  switch (event.type) {
    case "start":
      return { ...initialState, phase: "submitting", query: event.query };
    case "invalid":
      return { ...initialState, validation: event.reason };
    case "cancel":
      return initialState;
    case "created":
      return state.phase === "submitting" ? applyOutcome(state, event.outcome, event.at, true) : state;
    case "polled":
      return state.phase === "polling"
        ? { ...applyOutcome(state, event.outcome, event.at, false), pollCount: state.pollCount + 1 }
        : state;
  }
}

// ---- controller ----

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface SearchController {
  start(query: string): void;
  cancel(): void;
  subscribe(fn: (state: SearchState) => void): () => void;
  getState(): SearchState;
}

export function createSearchController(opts: {
  readonly client: ApiClient;
  readonly timers?: Timers;
  readonly now?: () => number;
}): SearchController {
  const { client } = opts;
  const timers: Timers = opts.timers ?? {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
  };
  const now = opts.now ?? ((): number => Date.now());
  let state: SearchState = initialState;
  let runId = 0;
  let abort: AbortController | null = null;
  let timer: unknown = null;
  const listeners = new Set<(s: SearchState) => void>();

  const emit = (): void => { for (const l of [...listeners]) l(state); };
  const stopRun = (): void => {
    runId += 1;
    abort?.abort();
    abort = null;
    if (timer !== null) { timers.clearTimeout(timer); timer = null; }
  };

  function schedule(id: number): void {
    if (state.phase !== "polling" || state.nextPollAt === null || state.search === null) return;
    const searchId = state.search.searchId;
    const delay = Math.max(0, state.nextPollAt - now());
    timer = timers.setTimeout(() => {
      timer = null;
      if (id !== runId) return;
      void poll(id, searchId);
    }, delay);
  }

  async function poll(id: number, searchId: string): Promise<void> {
    const ctl = new AbortController();
    abort = ctl;
    const outcome = await client.getSearch(searchId, {}, ctl.signal);
    if (id !== runId) return;
    abort = null;
    state = reduce(state, { type: "polled", outcome, at: now() });
    emit();
    schedule(id);
  }

  async function create(id: number, query: string): Promise<void> {
    const ctl = new AbortController();
    abort = ctl;
    const outcome = await client.createSearch({ query }, ctl.signal);
    if (id !== runId) return;
    abort = null;
    state = reduce(state, { type: "created", outcome, at: now() });
    emit();
    schedule(id);
  }

  return {
    start(raw) {
      stopRun();
      const n = normalizeQuery(raw);
      if (!n.ok) {
        state = reduce(state, { type: "invalid", reason: n.reason });
        emit();
        return;
      }
      state = reduce(state, { type: "start", query: n.query });
      emit();
      void create(runId, n.query);
    },
    cancel() {
      stopRun();
      state = reduce(state, { type: "cancel" });
      emit();
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
    getState: () => state,
  };
}
