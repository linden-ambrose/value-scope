// Deny transport: the default for every adapter in M4 and for tests. Never reaches the network; records only host + method
// (no path, query, headers or body) so tests can prove what an adapter attempted.
import type { FetchLike, HttpClient, HttpRequest, HttpResponse } from "./http-types";
import type { ProviderResult, ProviderSignal } from "../internal/providers";
import { createHttpClient, isValidAllowedPorts, parseHttpsUrl } from "./http";
import { isValidatedProviderConfig, liveCallsAllowed } from "./config";
import type { ProviderLogger } from "./http-types";

export interface DenyAttempt { readonly host: string; readonly method: string }
export interface DenyRecorder { readonly attempts: DenyAttempt[] }

export function createDenyRecorder(): DenyRecorder {
  return { attempts: [] };
}

function hostOf(url: string): string {
  return parseHttpsUrl(url)?.host ?? "invalid";
}

export function createDenyHttpClient(recorder: DenyRecorder): HttpClient {
  return {
    async request(req: HttpRequest, _signal: ProviderSignal): Promise<ProviderResult<HttpResponse>> {
      recorder.attempts.push({ host: hostOf(req.url), method: String(req.method) });
      return { ok: false, error: { kind: "permanent", code: "live_calls_disabled", retryAfterMs: null, httpStatus: null } };
    },
  };
}

/** A FetchLike that always rejects (and records), for tests that must fail when a stub is forgotten. */
export function createDenyFetch(recorder: DenyRecorder): FetchLike {
  return async (url, init) => {
    recorder.attempts.push({ host: hostOf(url), method: String(init.method) });
    throw new Error("network_access_denied");
  };
}

export interface SelectHttpClientOptions {
  readonly config: unknown;
  readonly fetch?: FetchLike;
  readonly allowedHosts: readonly string[];
  readonly allowedPorts?: readonly number[];
  readonly logger?: ProviderLogger;
  readonly clock?: { now(): number };
  readonly recorder?: DenyRecorder;
}

/**
 * The ONLY place in worker/src that constructs a real HTTP client. Deny (recording) client unless the config is a validated
 * ProviderConfig, live calls are allowed, a fetch was injected and the host allowlist is non-empty. Never throws.
 */
export function selectHttpClient(opts: SelectHttpClientOptions): HttpClient {
  const recorder = opts?.recorder ?? createDenyRecorder();
  try {
    const hosts = opts.allowedHosts;
    if (
      isValidatedProviderConfig(opts.config) && liveCallsAllowed(opts.config) && typeof opts.fetch === "function" &&
      Array.isArray(hosts) && hosts.length > 0 && isValidAllowedPorts(opts.allowedPorts)
    ) {
      return createHttpClient({
        fetch: opts.fetch, allowedHosts: hosts,
        ...(opts.allowedPorts !== undefined ? { allowedPorts: opts.allowedPorts } : {}),
        ...(opts.logger !== undefined ? { logger: opts.logger } : {}),
        ...(opts.clock !== undefined ? { clock: opts.clock } : {}),
      });
    }
  } catch { /* unknown/throwing config or invalid allowlist => deny */ }
  return createDenyHttpClient(recorder);
}
