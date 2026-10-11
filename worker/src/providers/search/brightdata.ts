// Bright Data (Amazon keyword scraper) SearchProvider adapter (M4 P2). TEMPORARY provider (5,000 free delivered records/month,
// eligibility unverified: gate G-LIVE-SCRAPE). The adapter reaches the network ONLY through an injected HttpClient; the factory
// has no default transport and refuses a bare `fetch`. The credential comes from an injected opaque getter (no env reads).
// The SCRAPING gate and the ledger reservation are the stage orchestrator's job, not the adapter's.
//
// Run ref encoding: `<snapshot_id>~p<pagesRequested>`. FetchPartRequest carries no pagesRequested, and page attribution needs
// it (single_page_request and the page-range check), so the adapter round-trips it inside its own opaque provider ref.
import type { EpochMs, Marketplace } from "@valuescope/contracts";
import { MAX_PAGES_REQUESTED } from "../../domain/pagination";
import { reservationUnits, DEFAULT_BUDGET_CONFIG } from "../../domain/budget";
import { sha256Hex } from "../../domain/sha256";
import { MARKETPLACE_HOSTS } from "../../domain/url";
import type { FetchStatus, ProviderErrorKind } from "../../internal/enums";
import type { AmazonProductRecord } from "../../internal/records";
import type {
  FetchPartRequest, FetchPartResult, PollResult, ProviderCapabilities, ProviderError, ProviderResult, ProviderRunRef,
  ProviderSignal, SearchProvider, SearchRunRequest, StartResult,
} from "../../internal/providers";
import type { HttpClient, HttpResponse, ProviderLogger } from "../http-types";
import { normalizeRecord } from "./normalize";

export const BRIGHTDATA_API_BASE = "https://api.brightdata.com/datasets/v3";
export const BRIGHTDATA_AMAZON_KEYWORD_DATASET = "gd_lwdb4vjm1ehb499uxs"; // public dataset id (prototype default), not a secret
export const BRIGHTDATA_FREE_ALLOWANCE = 5000;

const DAY_MS = 24 * 60 * 60 * 1000;
const SNAPSHOT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const REF_RE = /^([A-Za-z0-9_-]{1,64})~p([1-5])$/;

export interface BrightDataOptions {
  /** REQUIRED. The only network path. A global `fetch` function is rejected at construction. */
  readonly http: HttpClient;
  /** REQUIRED. Opaque credential getter; its value is only ever placed in the Authorization header. */
  readonly getCredential: () => string | null | Promise<string | null>;
  readonly logger?: ProviderLogger;
  readonly now?: () => number;
  readonly datasetId?: string;
  readonly apiBase?: string;
  readonly allowance?: number;
  readonly recordsPerPageEstimate?: number;
  readonly maxEntries?: number; // snapshot array cap (payload_too_large above it)
  readonly maxSnapshotBytes?: number;
  readonly triggerTimeoutMs?: number;
  readonly pollTimeoutMs?: number;
  readonly downloadTimeoutMs?: number;
  readonly snapshotCacheTtlMs?: number; // default 60 s (injected clock)
  readonly snapshotCacheMaxBytes?: number; // default 8 MiB; larger bodies are not cached
  readonly embeddedNutritionTtlMs?: number;
}

const fail = <T>(kind: ProviderErrorKind, code: string, httpStatus: number | null = null, retryAfterMs: number | null = null): ProviderResult<T> => ({
  ok: false, error: { kind, code, retryAfterMs, httpStatus },
});

/** Pass-through of a transport error code only when it is a short safe token. */
function safeCode(code: string, fallback: string): string {
  return /^[a-z0-9_]{1,40}$/.test(code) ? code : fallback;
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/** Status table (data-contracts.md section 7). Unknown strings are 'running' (the orchestrator bounds how often). */
/**
 * Transport error codes that prove the request was refused BEFORE it was sent (provider-budget.md section 5.4 rows 3/4:
 * only a proven non-acceptance may be released; anything else is held as uncertain). `credential_*` is produced by this
 * adapter before any request. Everything not listed here (redirect_refused, invalid_response, runtime_unsupported, status 0,
 * unknown codes, 408, 5xx, timeouts) is outcome_unknown at `start`.
 */
export const PRE_SEND_REJECTION_CODES: readonly string[] = [
  "invalid_url", "host_not_allowed", "port_not_allowed", "invalid_method", "invalid_request", "live_calls_disabled",
];

/** Proven-rejected at start: a known pre-send code, a credential_* code, or an HTTP 4xx other than 408/429. */
function isProvenStartRejection(e: ProviderError): boolean {
  if (PRE_SEND_REJECTION_CODES.includes(e.code) || e.code.startsWith("credential_")) return true;
  const s = e.httpStatus;
  return s !== null && s >= 400 && s < 500 && s !== 408 && s !== 429;
}

export function mapProviderStatus(raw: string): { status: FetchStatus; known: boolean } {
  switch (raw.trim().toLowerCase()) {
    case "starting": return { status: "pending", known: true };
    case "running": return { status: "running", known: true };
    case "ready": return { status: "ready", known: true };
    case "failed": case "error": return { status: "failed", known: true };
    case "canceled": case "cancelled": return { status: "canceled", known: true };
    default: return { status: "running", known: false };
  }
}

export function encodeRunRef(snapshotId: string, pagesRequested: number): string {
  return `${snapshotId}~p${pagesRequested}`;
}
export function decodeRunRef(ref: string): { snapshotId: string; pagesRequested: number } | null {
  const m = REF_RE.exec(ref);
  return m === null ? null : { snapshotId: m[1] as string, pagesRequested: Number(m[2]) };
}

/**
 * Whether the adapter may derive an R6 empty-page proof from a provider response. FALSE: the `empty_pages` wrapper key
 * was an invented placeholder (U20 unverified). Enable (and implement parsing) only after a recorded real sample in M9;
 * see docs/provider-budget.md 12.1 row 12. Wrapper keys are ignored; fetchPart always returns `emptyPages: []`.
 */
export const EMPTY_PAGES_SIGNAL_SUPPORTED = false;

function extractEntries(body: unknown): { entries: unknown[] } | null {
  if (Array.isArray(body)) return { entries: body };
  if (typeof body === "object" && body !== null) {
    const o = body as Record<string, unknown>;
    for (const k of ["data", "results", "records"]) {
      const v = o[k];
      if (Array.isArray(v)) return { entries: v };
    }
  }
  return null;
}

export function createBrightDataProvider(opts: BrightDataOptions): SearchProvider {
  // Never constructible with a bare global transport function: an HttpClient object with a `request` method is required.
  const http: unknown = opts?.http;
  if (typeof http !== "object" || http === null || typeof (http as { request?: unknown }).request !== "function") {
    throw new TypeError("BrightData adapter requires an injected HttpClient");
  }
  if (typeof opts.getCredential !== "function") throw new TypeError("BrightData adapter requires a credential getter");

  const client: HttpClient = opts.http;
  const base = opts.apiBase ?? BRIGHTDATA_API_BASE;
  const datasetId = opts.datasetId ?? BRIGHTDATA_AMAZON_KEYWORD_DATASET;
  const allowance = opts.allowance ?? BRIGHTDATA_FREE_ALLOWANCE;
  const perPage = opts.recordsPerPageEstimate ?? DEFAULT_BUDGET_CONFIG.recordsPerPageEstimate;
  const maxEntries = opts.maxEntries ?? 2000;
  const maxSnapshotBytes = opts.maxSnapshotBytes ?? 8 * 1024 * 1024;
  const now = opts.now ?? ((): number => Date.now());
  const ttl = opts.embeddedNutritionTtlMs ?? 90 * DAY_MS;
  const log = (event: string, fields: Record<string, string | number | boolean | null>): void => {
    try { opts.logger?.log(event, fields); } catch { /* logging must never break a run */ }
  };

  const capabilities: ProviderCapabilities = {
    providerId: "brightdata",
    mode: "async_snapshot",
    pagination: "page_count_prefix", // pages_to_search only
    pageEvidence: ["provider_page_field", "single_page_request"],
    supplies: { price: "yes", availability: "unknown", images: "yes", gtin: "unknown", nutritionLabels: "unknown" },
    budget: {
      unit: "delivered_record",
      periodKind: "month",
      allowance,
      enforcement: "ledger_hard_stop",
      estimate: (req: SearchRunRequest): number => reservationUnits(req.pagesRequested, perPage),
      maxRequestsPerSecond: null,
    },
  };

  async function credentialHeaders(): Promise<{ ok: true; headers: Record<string, string> } | { ok: false; error: ProviderError }> {
    let token: string | null;
    try {
      token = await opts.getCredential();
    } catch {
      return { ok: false, error: { kind: "permanent", code: "credential_unavailable", retryAfterMs: null, httpStatus: null } };
    }
    if (typeof token !== "string" || token.trim() === "") {
      return { ok: false, error: { kind: "permanent", code: "credential_missing", retryAfterMs: null, httpStatus: null } };
    }
    return { ok: true, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } };
  }

  /** One guarded transport call: a throwing client becomes a classified failure, never a rejected promise. */
  async function send(
    method: "GET" | "POST", url: string, headers: Record<string, string>, body: string | undefined,
    timeoutMs: number, maxResponseBytes: number, signal: ProviderSignal,
  ): Promise<ProviderResult<HttpResponse>> {
    try {
      return await client.request(
        { method, url, headers, ...(body === undefined ? {} : { body }), timeoutMs, maxResponseBytes },
        signal,
      );
    } catch {
      return fail("transient", "http_threw");
    }
  }

  const start = async (req: SearchRunRequest, signal: ProviderSignal): Promise<ProviderResult<StartResult>> => {
    if (!Object.prototype.hasOwnProperty.call(MARKETPLACE_HOSTS, req.marketplace)) return fail("permanent", "unsupported_marketplace");
    if (!Number.isInteger(req.pagesRequested) || req.pagesRequested < 1 || req.pagesRequested > MAX_PAGES_REQUESTED) return fail("permanent", "invalid_pages");
    if (typeof req.query !== "string" || req.query.trim() === "") return fail("permanent", "invalid_query");
    if (signal.aborted) return fail("transient", "aborted_before_send"); // nothing was sent
    const cred = await credentialHeaders();
    if (!cred.ok) return { ok: false, error: cred.error };

    const marketplace: Marketplace = req.marketplace;
    const url =
      `${base}/trigger?dataset_id=${encodeURIComponent(datasetId)}&format=json&uncompressed_webhook=true`;
    const payload = JSON.stringify([
      { keyword: req.query, url: `https://${MARKETPLACE_HOSTS[marketplace]}`, pages_to_search: req.pagesRequested },
    ]);
    const res = await send("POST", url, cred.headers, payload, opts.triggerTimeoutMs ?? 30_000, 64 * 1024, signal);

    if (!res.ok) {
      // The request may have reached the provider: acceptance is unknown (queue-lifecycle T6e). Only a 429 (rate_limited) or
      // a PROVEN pre-send / pre-acceptance refusal is reported as such; every other transport error, including `permanent`
      // kinds emitted for post-send conditions (redirect_refused, invalid_response, ...), is outcome_unknown.
      const e = res.error;
      const code = safeCode(e.code, "http_error");
      if (e.kind === "rate_limited" || e.httpStatus === 429) return fail("rate_limited", code, 429, e.retryAfterMs);
      if (isProvenStartRejection(e)) return fail("permanent", code, e.httpStatus);
      log("brightdata.start.unknown", { code: safeCode(e.code, "http_error") });
      return fail("outcome_unknown", safeCode(e.code, "trigger_transport_error"), e.httpStatus);
    }
    const r = res.value;
    if (r.status === 429) return fail("rate_limited", "rate_limited", 429, r.retryAfterMs);
    if (r.status === 401 || r.status === 403) return fail("permanent", "credential_rejected", r.status);
    if (r.status !== 408 && r.status >= 400 && r.status < 500) return fail("permanent", "trigger_rejected", r.status);
    if (r.status < 200 || r.status >= 300) return fail("outcome_unknown", r.status >= 500 ? "trigger_5xx" : "trigger_unexpected_status", r.status);

    const parsed = parseJson(r.body);
    const id = parsed.ok && typeof parsed.value === "object" && parsed.value !== null ? (parsed.value as Record<string, unknown>)["snapshot_id"] : null;
    if (typeof id !== "string" || !SNAPSHOT_ID_RE.test(id)) return fail("outcome_unknown", "trigger_response_invalid", r.status);
    const run: ProviderRunRef = { provider: "brightdata", ref: encodeRunRef(id, req.pagesRequested) };
    return { ok: true, value: { kind: "async", run } };
  };

  // NOTE (poll/fetchPart): the run already exists. A `permanent` here is a failure of a KNOWN run (the stage holds/fails it,
  // it is never a proven rejection to release); no code path below may be read as "the provider did not accept the run".
  const poll = async (run: ProviderRunRef, signal: ProviderSignal): Promise<ProviderResult<PollResult>> => {
    const ref = run.provider === "brightdata" ? decodeRunRef(run.ref) : null;
    if (ref === null) return fail("permanent", "bad_run_ref");
    if (signal.aborted) return fail("transient", "aborted");
    const cred = await credentialHeaders();
    if (!cred.ok) return { ok: false, error: cred.error };
    const res = await send("GET", `${base}/progress/${ref.snapshotId}`, cred.headers, undefined, opts.pollTimeoutMs ?? 30_000, 64 * 1024, signal);
    if (!res.ok) {
      const e = res.error;
      const kind: ProviderErrorKind = e.kind === "outcome_unknown" ? "transient" : e.kind;
      return { ok: false, error: { ...e, kind, code: safeCode(e.code, "http_error") } };
    }
    const r = res.value;
    if (r.status === 429) return fail("rate_limited", "rate_limited", 429, r.retryAfterMs);
    if (r.status === 401 || r.status === 403) return fail("permanent", "credential_rejected", r.status);
    if (r.status === 404) return fail("permanent", "snapshot_not_found", 404);
    if (r.status >= 500) return fail("transient", "progress_5xx", r.status);
    if (r.status < 200 || r.status >= 300) return fail("permanent", "progress_rejected", r.status);
    const parsed = parseJson(r.body);
    const st = parsed.ok && typeof parsed.value === "object" && parsed.value !== null ? (parsed.value as Record<string, unknown>)["status"] : null;
    if (typeof st !== "string") return fail("invalid_payload", "progress_invalid", r.status);
    const m = mapProviderStatus(st.slice(0, 40));
    // The raw provider string is never echoed: only a fixed vocabulary reaches logs.
    return {
      ok: true,
      value: m.known
        ? { status: m.status, providerMessage: m.status }
        : { status: m.status, providerMessage: "unknown_status", statusRecognised: false },
    };
  };

  // Single-slot snapshot buffer. Holds only parsed provider entries (never headers, credentials or error bodies); a fresh
  // process/instance simply re-downloads. Whether a snapshot DOWNLOAD is itself billed is UNVERIFIED (U5/U23): M5/ops must
  // verify before any live run; without this buffer a 20-record part size costs ceil(N/20) full downloads per snapshot.
  let cache: { ref: string; at: number; shape: { entries: unknown[] }; bytes: number } | null = null;
  const cacheTtlMs = opts.snapshotCacheTtlMs ?? 60_000;
  const cacheMaxBytes = opts.snapshotCacheMaxBytes ?? 8 * 1024 * 1024;
  const evict = (ref: string): void => { if (cache !== null && cache.ref === ref) cache = null; };

  async function download(
    refStr: string, snapshotId: string, signal: ProviderSignal,
  ): Promise<ProviderResult<{ entries: unknown[]; bytes: number }>> {
    const cred = await credentialHeaders();
    if (!cred.ok) return { ok: false, error: cred.error };
    const res = await send("GET", `${base}/snapshot/${snapshotId}?format=json`, cred.headers, undefined, opts.downloadTimeoutMs ?? 60_000, maxSnapshotBytes, signal);
    evict(refStr); // any failure below leaves nothing cached
    if (!res.ok) {
      const e = res.error;
      const kind: ProviderErrorKind = e.kind === "outcome_unknown" ? "transient" : e.kind;
      return { ok: false, error: { ...e, kind, code: safeCode(e.code, "http_error") } };
    }
    const r = res.value;
    if (r.status === 429) return fail("rate_limited", "rate_limited", 429, r.retryAfterMs);
    if (r.status === 401 || r.status === 403) return fail("permanent", "credential_rejected", r.status);
    if (r.status === 404) return fail("permanent", "snapshot_not_found", 404);
    if (r.status === 202) return fail("transient", "snapshot_not_ready", 202);
    if (r.status >= 500) return fail("transient", "download_5xx", r.status);
    if (r.status < 200 || r.status >= 300) return fail("permanent", "download_rejected", r.status);
    const parsed = parseJson(r.body);
    if (!parsed.ok) return fail("invalid_payload", "snapshot_not_json", r.status);
    const shape = extractEntries(parsed.value);
    if (shape === null) return fail("invalid_payload", "snapshot_shape_unknown", r.status);
    if (shape.entries.length > maxEntries) return fail("invalid_payload", "payload_too_large", r.status);
    return { ok: true, value: { ...shape, bytes: r.body.length } };
  }

  const fetchPart = async (req: FetchPartRequest, signal: ProviderSignal): Promise<ProviderResult<FetchPartResult>> => {
    const ref = req.run.provider === "brightdata" ? decodeRunRef(req.run.ref) : null;
    if (ref === null) return fail("permanent", "bad_run_ref");
    if (!Number.isSafeInteger(req.offset) || req.offset < 0) return fail("permanent", "invalid_offset");
    if (req.limit !== null && (!Number.isSafeInteger(req.limit) || req.limit < 1)) return fail("permanent", "invalid_limit");
    if (signal.aborted) return fail("transient", "aborted");
    // Per-instance snapshot buffer (snapshotCacheTtlMs): later parts of the same run slice the parsed array with no request.
    const t0 = now();
    if (cache !== null && (cache.ref !== req.run.ref || t0 - cache.at > cacheTtlMs)) cache = null;
    let shape: { entries: unknown[] };
    if (cache !== null) {
      shape = cache.shape;
    } else {
      const dl = await download(req.run.ref, ref.snapshotId, signal);
      if (!dl.ok) return dl;
      shape = dl.value;
      const bytes = dl.value.bytes;
      if (bytes <= cacheMaxBytes) cache = { ref: req.run.ref, at: t0, shape, bytes };
    }
    const all = shape.entries;
    if (req.offset > all.length) { evict(req.run.ref); return fail("invalid_payload", "offset_beyond_snapshot"); }

    const end = req.limit === null ? all.length : Math.min(all.length, req.offset + req.limit);
    const slice = all.slice(req.offset, end);
    const observedAt = now() as EpochMs;
    const identitySalt = sha256Hex(req.run.ref).slice(0, 20);
    const records: AmazonProductRecord[] = [];
    let dropped = 0;
    slice.forEach((entry, i) => {
      const out = normalizeRecord(entry, {
        marketplace: "US", ordinal: req.offset + i, pagesRequested: ref.pagesRequested, observedAt,
        identitySalt, embeddedNutritionTtlMs: ttl,
      });
      if (out.kind === "record") records.push(out.record);
      else dropped++;
    });

    // hasMore: a positive signal only (the array is longer than what was returned).
    const hasMore = end < all.length;
    // R6 empty-page proof is UNSUPPORTED for this adapter: the wrapper key `empty_pages` was an invented placeholder (U20
    // unverified), so no response field is ever turned into a proof. Always [] (also on the final part / empty snapshots).
    return { ok: true, value: { records, rawCount: slice.length, dropped, hasMore, emptyPages: [] } };
  };

  return { id: "brightdata", capabilities, start, poll, fetchPart };
}
