// Public ApiError builders (data-contracts.md section 14, ApiErrorCode table). Pure: no clock, no randomness, no I/O.
// Messages are fixed, human, and contain no provider names, secrets, stack traces or echoed input.
import type { ApiError, ApiErrorCode, CapacityNotice, RetryMetadata } from "@valuescope/contracts";

export interface ApiErrorSpec {
  readonly status: number;
  readonly retryable: boolean;
  readonly message: string;
}

/** The single source of truth for status, retryable and default message. Drift-tested against data-contracts.md. */
export const API_ERROR_TABLE: Readonly<Record<ApiErrorCode, ApiErrorSpec>> = {
  invalid_request: { status: 400, retryable: false, message: "The request is not valid." },
  invalid_query: { status: 400, retryable: false, message: "The search query is not valid." },
  unsupported_marketplace: { status: 400, retryable: false, message: "That marketplace is not supported." },
  not_found: { status: 404, retryable: false, message: "The requested resource was not found." },
  method_not_allowed: { status: 405, retryable: false, message: "That method is not allowed for this resource." },
  payload_too_large: { status: 413, retryable: false, message: "The request body is too large." },
  rate_limited: { status: 429, retryable: true, message: "Too many requests. Please try again shortly." },
  search_capacity_reached: {
    status: 429,
    retryable: true,
    message: "New searches are temporarily unavailable. Saved results can still be viewed.",
  },
  unauthorized: { status: 401, retryable: false, message: "Authentication is required." },
  forbidden: { status: 403, retryable: false, message: "You do not have access to this resource." },
  service_unavailable: { status: 503, retryable: true, message: "The service is temporarily unavailable. Please try again." },
  internal_error: { status: 500, retryable: true, message: "Something went wrong. Please try again later." },
};

export interface ValidationDetail {
  readonly field: string;
  readonly problem: string;
}

export interface BuildApiErrorOptions {
  /** Injected by the caller (never generated here). Also emitted as the X-Request-Id header. */
  readonly requestId: string;
  /** Validation errors only (invalid_request, invalid_query, unsupported_marketplace); ignored for every other code. */
  readonly details?: readonly ValidationDetail[];
  /** Allowed methods for method_not_allowed (default ["GET"] is NOT assumed: omitted means an empty Allow header). */
  readonly allow?: readonly string[];
  /** rate_limited / search_capacity_reached / service_unavailable: seconds for Retry-After (service_unavailable is always 5). */
  readonly retryAfterSeconds?: number;
  /** Current time in epoch ms, injected; with retryAfterSeconds it derives retry.nextRetryAt. */
  readonly nowMs?: number;
  /** Explicit retry metadata (overrides the derived one). */
  readonly retry?: RetryMetadata | null;
  /** search_capacity_reached only. CapacityNotice.reason excludes low_demand by type. */
  readonly capacity?: CapacityNotice;
}

export interface BuiltApiError {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly body: ApiError;
}

const DEFAULT_RATE_LIMIT_RETRY_SECONDS = 60;
/** search_capacity_reached: default when no usable reset time exists, floor 1 s, ceiling 35 days (one budget period). */
const DEFAULT_CAPACITY_RETRY_SECONDS = 60;
const MAX_RETRY_AFTER_SECONDS = 35 * 24 * 3600;
const SAFE_REQUEST_ID_RE = /^[\x21-\x7e]{1,128}$/;
const FALLBACK_REQUEST_ID = "invalid-request-id";
const SERVICE_UNAVAILABLE_RETRY_SECONDS = 5;
const VALIDATION_CODES: ReadonlySet<ApiErrorCode> = new Set<ApiErrorCode>([
  "invalid_request",
  "invalid_query",
  "unsupported_marketplace",
]);

function positiveInt(n: number | undefined): number | null {
  return n !== undefined && Number.isSafeInteger(n) && n >= 1 ? n : null;
}

function isoFromMs(ms: number): string | null {
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/** Builds the status, headers and ApiError body for one error code. Never throws. */
export function buildApiError(code: ApiErrorCode, opts: BuildApiErrorOptions): BuiltApiError {
  const spec = API_ERROR_TABLE[code];
  const requestId = typeof opts.requestId === "string" && SAFE_REQUEST_ID_RE.test(opts.requestId) ? opts.requestId : FALLBACK_REQUEST_ID;
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Request-Id": requestId,
  };

  if (code === "method_not_allowed") headers["Allow"] = (opts.allow ?? []).join(", ");

  // Retry-After seconds, where applicable.
  let retryAfter: number | null = null;
  if (code === "service_unavailable") retryAfter = SERVICE_UNAVAILABLE_RETRY_SECONDS;
  else if (code === "rate_limited") retryAfter = positiveInt(opts.retryAfterSeconds) ?? DEFAULT_RATE_LIMIT_RETRY_SECONDS;
  else if (code === "search_capacity_reached") {
    retryAfter = positiveInt(opts.retryAfterSeconds);
    if (retryAfter === null && opts.nowMs !== undefined && opts.capacity?.resetsAt) {
      const resetMs = Date.parse(opts.capacity.resetsAt);
      if (Number.isFinite(resetMs) && Number.isFinite(opts.nowMs) && resetMs > opts.nowMs) {
        retryAfter = Math.ceil((resetMs - opts.nowMs) / 1000);
      }
    }
    retryAfter = Math.min(Math.max(retryAfter ?? DEFAULT_CAPACITY_RETRY_SECONDS, 1), MAX_RETRY_AFTER_SECONDS);
  }
  if (retryAfter !== null) headers["Retry-After"] = String(retryAfter);

  // retry metadata for the three codes that carry it.
  let retry: RetryMetadata | null = null;
  if (code === "rate_limited" || code === "search_capacity_reached" || code === "service_unavailable") {
    if (opts.retry !== undefined) retry = opts.retry;
    else {
      let nextRetryAt: string | null = null;
      const resetMs = opts.capacity?.resetsAt ? Date.parse(opts.capacity.resetsAt) : NaN;
      const resetUsable =
        Number.isFinite(resetMs) && opts.nowMs !== undefined && Number.isFinite(opts.nowMs) && resetMs > opts.nowMs && resetMs - opts.nowMs <= MAX_RETRY_AFTER_SECONDS * 1000;
      if (code === "search_capacity_reached" && opts.capacity?.resetsAt && resetUsable && opts.retryAfterSeconds === undefined) {
        nextRetryAt = opts.capacity.resetsAt;
      } else if (retryAfter !== null && opts.nowMs !== undefined && Number.isFinite(opts.nowMs)) {
        nextRetryAt = isoFromMs(opts.nowMs + retryAfter * 1000);
      }
      if (nextRetryAt !== null) {
        retry = { attempt: 1, maxAttempts: 1, nextRetryAt: nextRetryAt as RetryMetadata["nextRetryAt"], lastError: null };
      }
    }
  }

  const error: ApiError["error"] = {
    code,
    message: spec.message,
    retryable: spec.retryable,
    requestId,
    retry,
  };
  if (code === "search_capacity_reached" && opts.capacity) error.capacity = opts.capacity;
  if (VALIDATION_CODES.has(code) && opts.details && opts.details.length > 0) {
    error.details = opts.details.map((d) => ({ field: d.field, problem: d.problem }));
  }

  return { status: spec.status, headers, body: { error } };
}
