// Website-first mode (M35, docs/m35-deployment-plan.md): the production Worker has no D1, no queues and no providers.
// This handler NEVER calls buildHttpDeps/buildAppDeps, never reads env.DB or the queues, never constructs a provider and
// never calls fetch. It reuses the public response/header/error/validation builders so status codes, bodies and headers
// match the full-mode contracts. Mode is decided by isWebsiteFirst (fail closed when the DB binding is absent).
import { readJsonBody } from "../api/body";
import { pagesAllowedForPublic, validateCreateSearchRequest } from "../api/validate";
import { DEFAULT_BUDGET_CONFIG } from "../domain/budget";
import { SYSTEM_CLOCK } from "../app/compose";
import { WORKER_VERSION } from "./app-deps";
import type { HandlerResult } from "./contracts";
import { handleMetricRegistry } from "./handlers-metrics";
import { errorResult, jsonResult, safeRequestId, toResponse } from "./headers";
import { contactTransportFrom, handleContact, type ContactSender } from "./contact";
import { withAdminHeaders } from "./index";

/** True when VALUESCOPE_MODE is "website_first" or the DB binding is absent (fail closed). */
export function isWebsiteFirst(env: { readonly VALUESCOPE_MODE?: string; readonly DB?: unknown }): boolean {
  let db: unknown;
  try {
    db = env.DB;
  } catch {
    db = undefined;
  }
  return env.VALUESCOPE_MODE === "website_first" || db === undefined || db === null;
}

export const WEBSITE_FIRST_CAPACITY_MESSAGE = "New searches are switched off in this release; there are no saved results to show.";

function methodNotAllowed(requestId: string, allow: readonly string[]): HandlerResult {
  return errorResult("method_not_allowed", { requestId, allow });
}

async function createSearch(request: Request, requestId: string, now: number): Promise<HandlerResult> {
  const body = await readJsonBody(request);
  if (!body.ok) {
    return body.code === "payload_too_large"
      ? errorResult("payload_too_large", { requestId })
      : errorResult("invalid_request", { requestId, details: [{ field: "body", problem: body.problem }] });
  }
  const val = validateCreateSearchRequest(body.value, { maxPages: DEFAULT_BUDGET_CONFIG.maxPages });
  if (!val.ok) return errorResult(val.code, { requestId, details: val.details });
  if (!pagesAllowedForPublic(false, false, val.value.pages)) {
    return errorResult("invalid_request", { requestId, details: [{ field: "pages", problem: "first_query_single_page" }] });
  }
  const r = errorResult("search_capacity_reached", {
    requestId, nowMs: now, capacity: { reason: "scraping_disabled", resetsAt: null, suggestions: [] },
  });
  // Website-first only: there is no saved data, so the full-mode "saved results can still be viewed" wording would be false.
  const b = r.body as { error: { message: string } };
  return { ...r, body: { ...b, error: { ...b.error, message: WEBSITE_FIRST_CAPACITY_MESSAGE } } };
}

async function route(request: Request, requestId: string, now: number, contact: ContactSender | undefined): Promise<HandlerResult> {
  const path = new URL(request.url).pathname;
  const m = request.method;
  const notFound = (): HandlerResult => errorResult("not_found", { requestId });

  if (path === "/api/health") {
    return m === "GET" ? jsonResult(200, { ok: true, time: new Date(now).toISOString(), version: WORKER_VERSION }) : methodNotAllowed(requestId, ["GET"]);
  }
  if (path === "/api/contact") return handleContact(request, requestId, contact);
  if (path === "/api/searches") return m === "POST" ? createSearch(request, requestId, now) : methodNotAllowed(requestId, ["POST"]);
  if (path === "/api/metrics/registry") {
    return m === "GET" ? handleMetricRegistry({ requestId, now: now as never }, request) : methodNotAllowed(requestId, ["GET"]);
  }
  // No stored data exists in this mode: every id is unknown. Wrong methods on known shapes stay 405.
  if (/^\/api\/searches\/[^/]+(\/metrics|\/nutrients)?$/.test(path) || /^\/api\/products\/[^/]+$/.test(path)) {
    return m === "GET" ? notFound() : methodNotAllowed(requestId, ["GET"]);
  }
  // /api/admin/*, /api/recent-queries and everything else under /api.
  return notFound();
}

/** `contact`/`recipient` are ONLY env.CONTACT_EMAIL and env.CONTACT_TO_ADDRESS: env itself never reaches this handler. */
export async function handleWebsiteFirst(request: Request, contact?: unknown, recipient?: unknown): Promise<Response> {
  const requestId = safeRequestId(crypto.randomUUID());
  const r = await route(request, requestId, SYSTEM_CLOCK.now() as number, contactTransportFrom(contact, recipient));
  return withAdminHeaders(request, toResponse(r, requestId));
}
