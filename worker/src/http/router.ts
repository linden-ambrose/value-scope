// Route table (data-contracts.md section 14). Exact paths; method mismatch => 405 + Allow; unknown path or malformed id
// => 404 not_found. /api/admin/* is delegated whole to handlers-admin (bearer auth, admin routes, no-store + Vary on
// every admin status).
import { parseProductId, parseSearchId } from "../api/validate";
import type { HandlerResult } from "./contracts";
import { handleAdmin } from "./handlers-admin";
import { handleMetricRegistry, handleSearchMetrics, handleSearchNutrients } from "./handlers-metrics";
import { handleCreateSearch, handleGetProduct, handleGetSearch, handleHealth, handleRecentQueries, type Ctx } from "./handlers-public";
import { errorResult } from "./headers";

export type Routed = { readonly kind: "result"; readonly result: HandlerResult } | { readonly kind: "response"; readonly response: Response };

const result = (r: HandlerResult): Routed => ({ kind: "result", result: r });

function methodNotAllowed(ctx: Ctx, allow: readonly string[]): Routed {
  return result(errorResult("method_not_allowed", { requestId: ctx.requestId, allow }));
}

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

export async function route(request: Request, ctx: Ctx): Promise<Routed> {
  const url = new URL(request.url);
  const path = url.pathname;
  const m = request.method;
  const notFound = (): Routed => result(errorResult("not_found", { requestId: ctx.requestId }));

  if (path === "/api/admin" || path.startsWith("/api/admin/")) {
    return { kind: "response", response: await handleAdmin(request, { deps: ctx.deps, requestId: ctx.requestId, now: ctx.now }) };
  }
  if (path === "/api/health") return m === "GET" ? result(handleHealth(ctx)) : methodNotAllowed(ctx, ["GET"]);
  if (path === "/api/recent-queries") return m === "GET" ? result(await handleRecentQueries(ctx)) : methodNotAllowed(ctx, ["GET"]);
  if (path === "/api/searches") return m === "POST" ? result(await handleCreateSearch(ctx, request)) : methodNotAllowed(ctx, ["POST"]);

  if (path === "/api/metrics/registry") return m === "GET" ? result(handleMetricRegistry(ctx, request)) : methodNotAllowed(ctx, ["GET"]);
  const metrics = /^\/api\/searches\/([^/]+)\/metrics$/.exec(path);
  if (metrics !== null) {
    if (m !== "GET") return methodNotAllowed(ctx, ["GET"]);
    const raw = decodeSegment(metrics[1] as string);
    const id = raw === null ? null : parseSearchId(raw);
    return id === null ? notFound() : result(await handleSearchMetrics(ctx, request, id, url));
  }

  const nutrients = /^\/api\/searches\/([^/]+)\/nutrients$/.exec(path);
  if (nutrients !== null) {
    if (m !== "GET") return methodNotAllowed(ctx, ["GET"]);
    const raw = decodeSegment(nutrients[1] as string);
    const id = raw === null ? null : parseSearchId(raw);
    return id === null ? notFound() : result(await handleSearchNutrients(ctx, request, id));
  }

  const search = /^\/api\/searches\/([^/]+)$/.exec(path);
  if (search !== null) {
    if (m !== "GET") return methodNotAllowed(ctx, ["GET"]);
    const raw = decodeSegment(search[1] as string);
    const id = raw === null ? null : parseSearchId(raw);
    return id === null ? notFound() : result(await handleGetSearch(ctx, request, id, url));
  }
  const product = /^\/api\/products\/([^/]+)$/.exec(path);
  if (product !== null) {
    if (m !== "GET") return methodNotAllowed(ctx, ["GET"]);
    const raw = decodeSegment(product[1] as string);
    const id = raw === null ? null : parseProductId(raw);
    return id === null ? notFound() : result(await handleGetProduct(ctx, id));
  }
  return notFound();
}
