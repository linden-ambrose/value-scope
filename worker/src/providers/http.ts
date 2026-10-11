// Shared HTTP helper for provider adapters (M4 P1). Injected fetch only; https-only; timeouts via AbortSignal; bounded body;
// every failure is a classified ProviderError whose `code` carries no URL, header or body text.
// Error kind mapping (PROVIDER_ERROR_KINDS has no auth/timeout/network members; nothing is added to the enum):
//   429 -> rate_limited/http_429 (+retryAfterMs); 401/403 -> permanent/auth_rejected; 408 and 5xx -> transient/http_<status>;
//   other 4xx and 3xx -> permanent/http_<status>; timeout -> transient/timeout; caller abort -> transient/aborted;
//   network failure -> transient/network_error; oversized body -> invalid_payload/response_too_large.
// Whether a transient 'timeout' on a start call means outcome_unknown is the adapter's decision, not the helper's.
import type { FetchLike, HttpClient, HttpRequest, HttpResponse, ProviderLogger } from "./http-types";
import type { ProviderError, ProviderResult, ProviderSignal } from "../internal/providers";

export const MAX_RETRY_AFTER_MS = 3_600_000;

type LogFields = Readonly<Record<string, string | number | boolean | null>>;

/** Defensive scrub of secret-looking substrings. Applied to every logged string field. */
export function redactSecrets(text: string): string {
  return text
    .replace(/\bBearer\s+[^\s"',;]+/gi, "Bearer [REDACTED]")
    .replace(/\bBasic\s+[A-Za-z0-9+/=_-]{8,}/g, "Basic [REDACTED]")
    .replace(/((?:api[-_ ]?key|apikey|x-api-key|token|access[-_ ]?token|secret|password|authorization)["']?\s*[:=]\s*)["']?[^\s"',;&]+/gi, "$1[REDACTED]")
    .replace(/([?&](?:api[-_]?key|key|token|access_token)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, "[REDACTED]");
}

export interface ParsedHttpsUrl { readonly host: string; readonly port: number | null }

/** https-only absolute URL check without the URL global (not present in the node unit tsconfig). Null when rejected. */
export function parseHttpsUrl(url: string): ParsedHttpsUrl | null {
  if (typeof url !== "string" || url.length > 4096) return null;
  // eslint-disable-next-line no-control-regex
  if (/[\s\u0000-\u001f\u007f\\]/.test(url)) return null;
  const m = /^https:\/\/([A-Za-z0-9.-]+)(?::(\d{1,5}))?(?:[/?#]|$)/.exec(url);
  if (!m || m[1] === undefined) return null;
  const host = m[1].toLowerCase();
  if (host.startsWith(".") || host.endsWith(".") || host.includes("..")) return null;
  if (host.startsWith("-") || host.includes(".-") || host.includes("-.")) return null;
  // Fail-closed by design: a legitimate label starting with `0x` (e.g. 0xfoo.com) is also rejected by the hex-literal check.
  // IP literals (decimal dotted, single integer, hex/octal forms) are never provider hosts.
  if (/^[0-9.]+$/.test(host) || host.split(".").some((l) => /^0x/i.test(l))) return null;
  const port = m[2] === undefined ? null : Number(m[2]);
  return { host, port };
}

export function parseRetryAfterMs(raw: string | null, nowMs: number): number | null {
  if (raw === null) return null;
  const v = raw.trim();
  if (v === "") return null;
  let ms: number;
  if (/^\d+$/.test(v)) {
    ms = Number(v) * 1000;
  } else {
    const t = Date.parse(v);
    if (!Number.isFinite(t)) return null;
    ms = t - nowMs;
  }
  if (!Number.isFinite(ms)) return null;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(ms)));
}

// Counts UTF-8 bytes manually (no TextEncoder in the node unit tsconfig); lone surrogates count as 3 bytes.
function utf8Length(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; } else n += 3;
  }
  return n;
}

function fail(kind: ProviderError["kind"], code: string, httpStatus: number | null = null, retryAfterMs: number | null = null): ProviderResult<never> {
  return { ok: false, error: { kind, code, retryAfterMs, httpStatus } };
}

// Retry-After is surfaced for 429/408/5xx only; every other status carries retryAfterMs null.
export function classifyStatus(status: number, retryAfterMs: number | null): ProviderError {
  if (status === 429) return { kind: "rate_limited", code: "http_429", retryAfterMs, httpStatus: status };
  if (status === 401 || status === 403) return { kind: "permanent", code: "auth_rejected", retryAfterMs: null, httpStatus: status };
  if (status === 408 || (status >= 500 && status <= 599)) return { kind: "transient", code: `http_${status}`, retryAfterMs, httpStatus: status };
  return { kind: "permanent", code: `http_${status}`, retryAfterMs: null, httpStatus: status };
}

export interface HttpClientOptions {
  readonly fetch: FetchLike;
  readonly logger?: ProviderLogger;
  readonly clock?: { now(): number };
  readonly allowedHosts: readonly string[]; // REQUIRED, non-empty; exact case-insensitive match
  readonly allowedPorts?: readonly number[]; // non-default ports must be listed explicitly (443 is always allowed)
}

interface TimerGlobals {
  AbortController?: new () => { signal: ProviderSignal; abort(): void };
  setTimeout?: (fn: () => void, ms: number) => unknown;
  clearTimeout?: (h: unknown) => void;
}
interface Listenable { aborted?: boolean; addEventListener?: (t: string, fn: () => void, o?: { once: boolean }) => void; removeEventListener?: (t: string, fn: () => void) => void }

/** undefined, or an array of integers in 1..65535. Anything else (string, scalar, ['8443'], 0, 1.5) is invalid. */
export function isValidAllowedPorts(v: unknown): boolean {
  if (v === undefined) return true;
  return Array.isArray(v) && v.every((p) => typeof p === "number" && Number.isSafeInteger(p) && p >= 1 && p <= 65535);
}

export function createHttpClient(opts: HttpClientOptions): HttpClient {
  const clock = opts.clock ?? { now: () => Date.now() };
  if (!Array.isArray(opts.allowedHosts) || opts.allowedHosts.length === 0 || opts.allowedHosts.some((h) => typeof h !== "string" || h === "")) {
    throw new Error("allowed_hosts_required");
  }
  const allow = opts.allowedHosts.map((h) => h.toLowerCase());
  if (!isValidAllowedPorts(opts.allowedPorts)) throw new Error("allowed_ports_invalid");
  const ports: readonly number[] = opts.allowedPorts ?? [];
  const g = globalThis as unknown as TimerGlobals;

  const emit = (event: string, fields: LogFields): void => {
    if (!opts.logger) return;
    const safe: Record<string, string | number | boolean | null> = {};
    for (const [k, v] of Object.entries(fields)) safe[k] = typeof v === "string" ? redactSecrets(v) : v;
    try { opts.logger.log(event, safe); } catch { /* logging never affects the call */ }
  };

  return {
    async request(req: HttpRequest, signal: ProviderSignal): Promise<ProviderResult<HttpResponse>> {
      const parsed = parseHttpsUrl(req.url);
      if (!parsed) return fail("permanent", "invalid_url");
      if (!allow.includes(parsed.host)) return fail("permanent", "host_not_allowed");
      if (parsed.port !== null && parsed.port !== 443 && !ports.includes(parsed.port)) return fail("permanent", "port_not_allowed");
      if (req.method !== "GET" && req.method !== "POST") return fail("permanent", "invalid_method");
      if (!(req.timeoutMs > 0) || !(req.maxResponseBytes > 0)) return fail("permanent", "invalid_request");
      const callerSignal = signal as unknown as Listenable;
      const isAborted = (): boolean => callerSignal.aborted === true;
      if (isAborted()) return fail("transient", "aborted");
      if (!g.AbortController || !g.setTimeout || !g.clearTimeout) return fail("permanent", "runtime_unsupported");

      const controller = new g.AbortController();
      let timedOut = false;
      let rejectAbort: (e: unknown) => void = () => undefined;
      // Rejects on timeout/abort so a fetch that ignores the signal still ends (Promise.race below).
      const abortWatch = new Promise<never>((_res, rej) => { rejectAbort = rej; });
      abortWatch.catch(() => undefined);
      const onCallerAbort = (): void => { controller.abort(); rejectAbort(new Error("aborted")); };
      callerSignal.addEventListener?.("abort", onCallerAbort, { once: true });
      const timer = g.setTimeout(() => { timedOut = true; controller.abort(); rejectAbort(new Error("timeout")); }, req.timeoutMs);
      const started = clock.now();
      const cleanup = (): void => {
        g.clearTimeout?.(timer);
        callerSignal.removeEventListener?.("abort", onCallerAbort);
      };
      let settled = false; // set once the caller has its result: a late completion must not log or keep reading
      const done = (outcome: string, status: number | null): void => {
        if (settled) return;
        emit("provider_http", { method: req.method, host: parsed.host, outcome, status, durationMs: clock.now() - started });
      };

      const run = async (): Promise<ProviderResult<HttpResponse>> => {
        // redirect "manual": a redirect is never followed, so credentials in headers cannot be forwarded cross-host.
        const init: { method: string; headers?: Record<string, string>; body?: string; signal?: ProviderSignal; redirect: "manual" } =
          { method: req.method, signal: controller.signal, redirect: "manual" };
        if (req.headers) init.headers = { ...req.headers };
        if (req.body !== undefined) init.body = req.body;
        const res = await opts.fetch(req.url, init);
        const status = res.status;
        const drop = (): void => { try { void res.body?.getReader().cancel().catch(() => undefined); } catch { /* best effort */ } };
        if (status === 0 || (Number.isInteger(status) && status >= 300 && status <= 399)) {
          drop();
          done("redirect_refused", status);
          return fail("permanent", "redirect_refused", status === 0 ? null : status);
        }
        if (!Number.isInteger(status) || status < 100 || status > 599) {
          drop();
          done("invalid_response", null);
          return fail("permanent", "invalid_response");
        }
        const retryAfterMs = parseRetryAfterMs(res.headers.get("retry-after"), clock.now());
        if (status < 200 || status > 299) {
          const err = classifyStatus(status, retryAfterMs);
          drop();
          done(err.code, status);
          return { ok: false, error: err };
        }
        const tooLarge = (): ProviderResult<never> => {
          drop();
          done("response_too_large", status);
          return fail("invalid_payload", "response_too_large", status);
        };
        const declared = res.headers.get("content-length");
        if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared) > req.maxResponseBytes) return tooLarge();
        let text: string;
        if (res.body) {
          const reader = res.body.getReader();
          const Dec = (globalThis as unknown as { TextDecoder?: new () => { decode(b?: Uint8Array, o?: { stream: boolean }): string } }).TextDecoder;
          if (!Dec) return fail("permanent", "runtime_unsupported");
          const dec = new Dec();
          let total = 0;
          text = "";
          for (;;) {
            if (settled) { try { await reader.cancel(); } catch { /* ignore */ } return fail("transient", "timeout"); }
            const chunk = await reader.read();
            if (chunk.done) break;
            if (chunk.value) {
              total += chunk.value.length;
              if (total > req.maxResponseBytes) {
                try { await reader.cancel(); } catch { /* ignore */ }
                return tooLarge();
              }
              text += dec.decode(chunk.value, { stream: true });
            }
          }
          text += dec.decode();
        } else {
          text = await res.text();
          if (utf8Length(text) > req.maxResponseBytes) return tooLarge();
        }
        done("ok", status);
        return { ok: true, value: { status, body: text, retryAfterMs } };
      };

      try {
        return await Promise.race([run(), abortWatch]);
      } catch {
        // The thrown value is never inspected or echoed: it may embed the URL or headers.
        const code = timedOut ? "timeout" : isAborted() ? "aborted" : "network_error";
        done(code, null);
        settled = true;
        return fail("transient", code);
      } finally {
        settled = true;
        cleanup();
      }
    },
  };
}
