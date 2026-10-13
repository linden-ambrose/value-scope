// Admin bearer authentication (architecture.md section 11 "Admin" row; data-contracts.md section 14 "Admin auth").
// Mapping taken from the docs (exact):
//   ADMIN_TOKEN unset/empty           => 404 not_found for EVERY /api/admin/* request (no D1, no digest, no counter)
//   lockout (>= 5 failures this hour) => 429 rate_limited (checked BEFORE the token is compared, so a locked-out client
//                                        cannot learn whether a guess was right), Retry-After = seconds to the hour end
//   missing header / not "Bearer <token68>" / header longer than MAX_AUTH_HEADER => 401 unauthorized (counted)
//   well-formed bearer token that does not match  => 403 forbidden (counted)
//   i.e. the first 5 failures of an hour are answered 401/403; every later request of that client in the hour is 429
//   (a concurrent failure that loses the counter race is also 429).
// Comparison: SHA-256 of BOTH sides, then a full 32-byte XOR fold (no early return on length or content).
// Failure counter: rate_limit_counters key `admin_fail:<bucket>:<yyyymmddhh UTC>`, bucket = client-key.ts clientBucket:
// HMAC-SHA256(IP_HASH_SALT, client identity) (IPv4 or IPv6 /64); salt missing => unsalted SHA-256 bucket `u<hex>` + alert
// `ip_hash_salt_missing` (so one client can never lock every operator out); no client address at all => `unknown`.
// Concurrency bound (documented, no extra mechanism): the 5/hour limit bounds SEQUENTIAL attempts. Parallel requests may
// each pass the peek and be compared before their failure increments land, so a burst of N parallel guesses can evaluate
// up to N tokens; the counter still records them and locks the client afterwards (SHA-256 compare of a high-entropy token).
// The token and the Authorization header are never logged, stored, echoed or alerted.
import type { EpochMs } from "@valuescope/contracts";
import { incrementRateCounter } from "../db/search";
import type { HttpAppDeps } from "./app-deps";
import { clientBucket } from "./client-key";

/** architecture.md section 11: "answered 429 after 5 per hour". */
export const ADMIN_FAIL_LIMIT = 5;
const HOUR_MS = 3_600_000;
/** An Authorization header longer than this is malformed (401) and never hashed. */
export const MAX_AUTH_HEADER = 1024;
const BEARER_RE = /^Bearer ([A-Za-z0-9\-._~+/]+=*)$/i;

/**
 * Peek of the failure counter. NEEDS (data-developer): a `readRateCounter(db, key)` in db/search.ts; until then this one
 * bounded PK read lives here (read only; the increment goes through incrementRateCounter).
 */
export const ADMIN_FAIL_PEEK_SQL = "SELECT count FROM rate_limit_counters WHERE counter_key = ?1";

export type AdminAuth =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: "not_found" | "unauthorized" | "forbidden" }
  | { readonly ok: false; readonly code: "rate_limited"; readonly retryAfterSeconds: number; readonly untilMs: number };

const enc = new TextEncoder();

async function sha256(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}

/** Constant-time equality of two strings via their SHA-256 digests (both sides always hashed; no early return). */
export async function digestEquals(provided: string, secret: string): Promise<boolean> {
  const [a, b] = await Promise.all([sha256(provided), sha256(secret)]);
  let diff = a.length ^ b.length;
  for (let i = 0; i < 32; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

function hourKey(nowMs: number): string {
  const d = new Date(nowMs);
  const p2 = (n: number): string => String(n).padStart(2, "0");
  return `${String(d.getUTCFullYear()).padStart(4, "0")}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}${p2(d.getUTCHours())}`;
}

/** The lockout bucket: the same client bucket as the public limit (client-key.ts clientBucket), keyed per UTC hour. */
export async function adminFailKey(request: Request, salt: string | null, nowMs: number): Promise<{ key: string; saltMissing: boolean }> {
  const b = await clientBucket(request, salt);
  return { key: `admin_fail:${b.bucket}:${hourKey(nowMs)}`, saltMissing: b.saltMissing };
}

/** One alert per request on the path that hashed an address without IP_HASH_SALT (code only, never a value). */
export function alertSaltMissing(deps: Pick<HttpAppDeps, "alerts">, path: "admin" | "post_searches"): void {
  try {
    deps.alerts.alert({ code: "ip_hash_salt_missing", fields: { path } });
  } catch {
    /* an alert never breaks a response */
  }
}

/** Parses `Authorization: Bearer <token68>`; null when missing or malformed. */
export function parseBearer(header: string | null): string | null {
  if (header === null || header.length === 0 || header.length > MAX_AUTH_HEADER) return null;
  const m = BEARER_RE.exec(header);
  return m === null ? null : (m[1] as string);
}

export async function authenticateAdmin(request: Request, deps: Pick<HttpAppDeps, "adminToken" | "ipHashSalt" | "db" | "alerts">, now: EpochMs): Promise<AdminAuth> {
  const secret = deps.adminToken;
  if (secret === null || secret.length === 0) return { ok: false, code: "not_found" };
  const nowMs = now as number;
  const untilMs = (Math.floor(nowMs / HOUR_MS) + 1) * HOUR_MS;
  const locked = (): AdminAuth => ({ ok: false, code: "rate_limited", retryAfterSeconds: Math.max(1, Math.ceil((untilMs - nowMs) / 1000)), untilMs });
  const { key, saltMissing } = await adminFailKey(request, deps.ipHashSalt, nowMs);
  if (saltMissing) alertSaltMissing(deps, "admin");

  const row = await deps.db.prepare(ADMIN_FAIL_PEEK_SQL).bind(key).first<{ count: unknown }>();
  const seen = typeof row?.count === "number" && Number.isFinite(row.count) ? row.count : 0;
  if (seen >= ADMIN_FAIL_LIMIT) return locked();

  const token = parseBearer(request.headers.get("Authorization"));
  const ok = token !== null && (await digestEquals(token, secret));
  if (ok) return { ok: true };
  const r = await incrementRateCounter(deps.db, { counterKey: key, increment: 1, windowEnd: untilMs as EpochMs, limit: ADMIN_FAIL_LIMIT });
  if (!r.allowed) return locked();
  return { ok: false, code: token === null ? "unauthorized" : "forbidden" };
}
