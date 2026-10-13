// Response assembly (data-contracts.md section 14): every response carries X-Request-Id, X-Content-Type-Options: nosniff and a
// Cache-Control; JSON bodies carry `application/json; charset=utf-8` (never on 204/304). CORS: production is same-origin
// (architecture.md section 11), so no CORS header is ever emitted (ALLOWED_ORIGINS is not a configured binding).
import type { ApiErrorCode } from "@valuescope/contracts";
import { buildApiError, type BuildApiErrorOptions } from "../api/errors";
import type { HandlerResult } from "./contracts";

export const JSON_CONTENT_TYPE = "application/json; charset=utf-8";
export const NO_STORE = "no-store";

const SAFE_REQUEST_ID_RE = /^[\x21-\x7e]{1,128}$/;
export function safeRequestId(id: unknown): string {
  return typeof id === "string" && SAFE_REQUEST_ID_RE.test(id) ? id : "invalid-request-id";
}

/** Canonical header names the layer owns; a handler-supplied value for one of these is replaced. */
const OWNED = new Set(["x-request-id", "x-content-type-options", "content-type"]);

export function toResponse(r: HandlerResult, requestId: string): Response {
  const h = new Headers();
  for (const [k, v] of Object.entries(r.headers)) {
    if (!OWNED.has(k.toLowerCase())) h.set(k, v);
  }
  h.set("X-Request-Id", safeRequestId(requestId));
  h.set("X-Content-Type-Options", "nosniff");
  if (!h.has("Cache-Control")) h.set("Cache-Control", NO_STORE);
  const bodyless = r.status === 204 || r.status === 304 || r.body === null;
  if (bodyless) return new Response(null, { status: r.status, headers: h });
  h.set("Content-Type", JSON_CONTENT_TYPE);
  return new Response(JSON.stringify(r.body), { status: r.status, headers: h });
}

export function jsonResult(status: number, body: unknown, headers: Record<string, string> = {}): HandlerResult {
  return { status, headers: { "Cache-Control": NO_STORE, ...headers }, body };
}

export function errorResult(code: ApiErrorCode, opts: BuildApiErrorOptions): HandlerResult {
  const e = buildApiError(code, opts);
  return { status: e.status, headers: e.headers, body: e.body };
}
