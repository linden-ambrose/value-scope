// HTTP entry: handleRequest is the whole public router over injected deps; handleHttp builds production deps from env.
// Any thrown error becomes a sanitised envelope (no stack, no message): DbError `unavailable` => 503 service_unavailable
// (Retry-After 5), anything else => 500 internal_error. X-Request-Id is on every response.
import type { EpochMs } from "@valuescope/contracts";
import { DbError } from "../db/core";
import type { Env } from "../index";
import { buildHttpDeps, type HttpAppDeps } from "./app-deps";
import { errorResult, safeRequestId, toResponse } from "./headers";
import { route } from "./router";

export { buildHttpDeps } from "./app-deps";
export type { HttpAppDeps } from "./app-deps";

function failure(e: unknown, requestId: string, nowMs: number | undefined): Response {
  const code = e instanceof DbError && e.code === "unavailable" ? "service_unavailable" : "internal_error";
  return toResponse(errorResult(code, nowMs === undefined ? { requestId } : { requestId, nowMs }), requestId);
}

export async function handleRequest(request: Request, deps: HttpAppDeps): Promise<Response> {
  let requestId = "invalid-request-id";
  let now: EpochMs | undefined;
  try {
    requestId = safeRequestId(deps.ids.requestId());
    now = deps.clock.now();
    const r = await route(request, { deps, requestId, now });
    return r.kind === "response" ? r.response : toResponse(r.result, requestId);
  } catch (e) {
    try {
      deps.logger.log("http_unhandled", { kind: e instanceof DbError ? `db_${e.code}` : "exception" });
    } catch {
      /* logging never breaks a response */
    }
    return withAdminHeaders(request, failure(e, requestId, now as number | undefined));
  }
}

/** Admin responses are never cacheable, whatever failed (handlers-admin sets the same headers on its own paths). */
export function withAdminHeaders(request: Request, res: Response): Response {
  if (isAdminPath(request)) {
    res.headers.set("Cache-Control", "no-store");
    res.headers.set("Vary", "Authorization");
  }
  return res;
}

function isAdminPath(request: Request): boolean {
  try {
    const p = new URL(request.url).pathname;
    return p === "/api/admin" || p.startsWith("/api/admin/");
  } catch {
    return false;
  }
}

/** Worker fetch: production deps (no injected seams), then the router; a deps failure is a 500 envelope. */
export async function handleHttp(request: Request, env: Env): Promise<Response> {
  let deps: HttpAppDeps;
  try {
    deps = buildHttpDeps(env);
  } catch {
    return withAdminHeaders(request, failure(new Error("deps"), safeRequestId(crypto.randomUUID()), undefined));
  }
  return handleRequest(request, deps);
}

/** The Worker fetch's last-resort 500 (used by src/index.ts when even handleHttp throws); admin paths get no-store + Vary. */
export function lastResortResponse(request: Request): Response {
  const res = new Response(
    JSON.stringify({ error: { code: "internal_error", message: "Something went wrong. Please try again later.", retryable: true, requestId: "unavailable", retry: null } }),
    { status: 500, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Request-Id": "unavailable" } },
  );
  try {
    return withAdminHeaders(request, res);
  } catch {
    return res;
  }
}
