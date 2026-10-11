// Shared HTTP boundary types for provider adapters (M4). Overseer-owned and FROZEN: adapters code against these types and a
// fake HttpClient; the concrete helper (providers/http.ts) implements them. No adapter imports a global `fetch`.
// Rules: injected fetch only, timeouts via AbortSignal, errors classified into ProviderError (no URLs/secrets in codes or
// messages), request/response bodies never logged. A live transport is composed ONLY at the Worker composition root (M5).
import type { ProviderResult, ProviderSignal } from "../internal/providers";

export type HttpMethod = "GET" | "POST";

export interface HttpRequest {
  readonly method: HttpMethod;
  readonly url: string; // absolute https URL; validated by the helper (https only, host allowlist per adapter)
  readonly headers?: Readonly<Record<string, string>>; // may carry credentials: never logged or echoed
  readonly body?: string; // JSON text for POST
  readonly timeoutMs: number; // enforced through AbortSignal
  readonly maxResponseBytes: number; // oversized bodies are an error, not truncated silently
}

export interface HttpResponse {
  readonly status: number;
  readonly body: string; // already size-capped
  readonly retryAfterMs: number | null; // parsed from Retry-After, clamped
}

/** The ONLY way adapters reach the network. Fails closed: a transport error is a ProviderError, never a thrown secret. */
export interface HttpClient {
  request(req: HttpRequest, signal: ProviderSignal): Promise<ProviderResult<HttpResponse>>;
}

/** Structural fetch type (injected). The deny transport throws/returns a `live_calls_disabled` error and records the attempt. */
export type FetchLike = (
  url: string,
  init: {
    method: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: ProviderSignal;
    /** The helper ALWAYS sends "manual": a redirect must never be followed (credentials in headers would be forwarded cross-host). */
    redirect: "manual";
  },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  /** Optional streamed body: when present the helper reads it incrementally and aborts at maxResponseBytes (bounded memory). */
  body?: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } } | null;
}>;

/** Redacting logger: callers pass event names and non-secret fields only; the helper additionally scrubs known secret patterns. */
export interface ProviderLogger {
  log(event: string, fields: Readonly<Record<string, string | number | boolean | null>>): void;
}
