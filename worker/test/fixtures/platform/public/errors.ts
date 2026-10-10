// One fixture per ApiErrorCode, built with the production builder (so tsc and the tests check the real output).
import type { ApiError, ApiErrorCode } from "@valuescope/contracts";
import { API_ERROR_TABLE, buildApiError } from "../../../../src/api/errors";
import { REQUEST_ID } from "./common";
import { capacityNotice } from "./search";

const NOW = Date.parse("2026-10-10T08:00:00.000Z");
const r = (code: ApiErrorCode, extra = {}) => buildApiError(code, { requestId: REQUEST_ID, ...extra });

export const errorFixtures: Record<ApiErrorCode, { status: number; headers: Record<string, string>; body: ApiError }> = {
  invalid_request: r("invalid_request", { details: [{ field: "pages", problem: "too_large" }] }),
  invalid_query: r("invalid_query", { details: [{ field: "query", problem: "too_short" }] }),
  unsupported_marketplace: r("unsupported_marketplace", { details: [{ field: "marketplace", problem: "unsupported" }] }),
  not_found: r("not_found"),
  method_not_allowed: r("method_not_allowed", { allow: ["POST"] }),
  payload_too_large: r("payload_too_large"),
  rate_limited: r("rate_limited", { retryAfterSeconds: 30, nowMs: NOW }),
  search_capacity_reached: r("search_capacity_reached", { capacity: capacityNotice, nowMs: NOW }),
  unauthorized: r("unauthorized"),
  forbidden: r("forbidden"),
  service_unavailable: r("service_unavailable", { nowMs: NOW }),
  internal_error: r("internal_error"),
};
export const errorCodesInTable = Object.keys(API_ERROR_TABLE);
