// Shared helpers for the M6 admin HTTP tests (not a test file). Fakes only; the token is a canary that must never appear in
// any response, log or alert.
import { expect } from "vitest";
import type { Alert } from "../../../src/app/types";
import type { HttpAppDeps } from "../../../src/http/app-deps";
import { harness, type Harness } from "./http-fixtures";

export const TOKEN = "adm-CANARY-tok3n-9f8e7d6c5b4a3210";
export const AUTH = { Authorization: `Bearer ${TOKEN}` } as const;

export interface AdminHarness extends Harness {
  records: string[];
  alertsSeen: Alert[];
  admin(path: string, opts?: { method?: string; body?: unknown; headers?: Record<string, string>; ip?: string; raw?: string }): Promise<Response>;
}

export function adminHarness(over: Partial<HttpAppDeps> = {}): AdminHarness {
  const records: string[] = [];
  const alertsSeen: Alert[] = [];
  const h = harness({
    adminToken: TOKEN,
    logger: { log: (e, f) => void records.push(JSON.stringify({ e, f })) },
    alerts: { alert: (a) => void alertsSeen.push(a) },
    ...over,
  }) as AdminHarness;
  h.records = records;
  h.alertsSeen = alertsSeen;
  h.admin = (path, opts = {}) => {
    const method = opts.method ?? (opts.body === undefined && opts.raw === undefined ? "GET" : "POST");
    const headers: Record<string, string> = { ...AUTH, ...(opts.body !== undefined || opts.raw !== undefined ? { "Content-Type": "application/json" } : {}), ...opts.headers };
    const body = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
    return h.call(path, { method, headers, ip: opts.ip ?? "198.51.100.9", ...(body === undefined ? {} : { body }) });
  };
  return h;
}

/** Every admin response: never cacheable, varies on Authorization, carries the request id. */
export function expectAdminHeaders(res: Response): void {
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  expect(res.headers.get("Vary")).toBe("Authorization");
  expect(res.headers.get("X-Request-Id")).toMatch(/^req-\d+$/);
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
}

export async function json<T = Record<string, unknown>>(res: Response): Promise<T> {
  return (await res.clone().json()) as T;
}

/** The token (or any part of it) never leaves: not in the body, headers, logs or alerts. */
export async function expectNoToken(res: Response, h?: AdminHarness): Promise<void> {
  let all = await res.clone().text();
  res.headers.forEach((v, k) => (all += `\n${k}:${v}`));
  if (h !== undefined) all += JSON.stringify([h.records, h.alertsSeen]);
  expect(all).not.toContain("CANARY");
  expect(all).not.toContain("tok3n");
  expect(all).not.toMatch(/Bearer/i);
}
