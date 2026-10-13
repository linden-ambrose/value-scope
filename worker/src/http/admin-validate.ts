// Strict admin request bodies (provider-budget.md section 17; data-contracts.md section 14). Pure and synchronous: no clock,
// no I/O, never echoes input (details carry field names and fixed problem codes only). Every body is a plain JSON object;
// unknown keys are rejected; numbers are safe integers within fixed bounds; free text is length-checked (<= 200, no control
// characters) and then reduced to the ledger reason charset.
import { validateCreateSearchRequest, type CreateSearchValue, type ValidationDetailItem } from "../api/validate";
import { ID_PATTERNS } from "../internal/validate-queue";

/** Upper bound for any unit count an admin may enter (far above any free allowance; rejects typos like 1e12). */
export const MAX_ADMIN_UNITS = 1_000_000;
export const MAX_REASON_INPUT = 200;
/** The ledger's audit-text charset (db/ledger.ts REASON_RE, <= 100); input is reduced to it, never rejected for it. */
const LEDGER_TEXT_MAX = 100;
const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
/** Operation id of a seed/reconcile (provider-budget.md section 7.4: idempotent per operation). */
const OP_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export type Valid<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly details: ValidationDetailItem[] };

const has = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const bad = <T>(field: string, problem: string): Valid<T> => ({ ok: false, details: [{ field, problem }] });

function record(v: unknown): Record<string, unknown> | null {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return null;
  const p: unknown = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null ? (v as Record<string, unknown>) : null;
}

function shape(v: unknown, allowed: readonly string[]): Record<string, unknown> | ValidationDetailItem {
  const o = record(v);
  if (o === null) return { field: "body", problem: "not_an_object" };
  if (Object.keys(o).some((k) => !allowed.includes(k))) return { field: "body", problem: "unknown_key" };
  return o;
}
const isDetail = (x: unknown): x is ValidationDetailItem => typeof x === "object" && x !== null && "problem" in x && "field" in x && !("length" in x);

function units(o: Record<string, unknown>, k: string): number | ValidationDetailItem {
  const v = o[k];
  if (!has(o, k)) return { field: k, problem: "missing" };
  if (typeof v !== "number" || !Number.isSafeInteger(v)) return { field: k, problem: "not_an_integer" };
  if (v < 0) return { field: k, problem: "too_small" };
  if (v > MAX_ADMIN_UNITS) return { field: k, problem: "too_large" };
  return v;
}

function opId(o: Record<string, unknown>): string | ValidationDetailItem {
  const v = o["opId"];
  if (typeof v !== "string") return { field: "opId", problem: has(o, "opId") ? "not_a_string" : "missing" };
  return OP_ID_RE.test(v) ? v : { field: "opId", problem: "malformed" };
}

function periodKey(o: Record<string, unknown>): string | ValidationDetailItem {
  const v = o["periodKey"];
  if (typeof v !== "string") return { field: "periodKey", problem: has(o, "periodKey") ? "not_a_string" : "missing" };
  return PERIOD_RE.test(v) ? v : { field: "periodKey", problem: "malformed" };
}

/** Length/charset check of free text, then reduction to the ledger charset ([A-Za-z0-9_.:-], <= 100). */
export function auditText(v: unknown, field: string, required: boolean): string | null | ValidationDetailItem {
  if (v === undefined) return required ? { field, problem: "missing" } : null;
  if (typeof v !== "string") return { field, problem: "not_a_string" };
  if (v.length === 0) return { field, problem: "empty" };
  if (v.length > MAX_REASON_INPUT) return { field, problem: "too_long" };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(v)) return { field, problem: "control_character" };
  // Non-empty input always yields >= 1 character here (every character maps to itself or '_'), so no placeholder value
  // is ever substituted; an unusable value is a validation detail, never a literal reason string.
  const t = v.replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, LEDGER_TEXT_MAX);
  return t.length === 0 ? { field, problem: "empty" } : t;
}

/** Body of the action routes (cancel, late-ingest): absent, or exactly `{}`. */
export function validateEmptyBody(v: unknown): Valid<null> {
  const o = shape(v, []);
  return isDetail(o) ? { ok: false, details: [o] } : { ok: true, value: null };
}

export interface SeedBody { readonly opId: string; readonly periodKey: string; readonly consumedExternally: number; readonly note: string }
export function validateSeedBody(v: unknown): Valid<SeedBody> {
  const o = shape(v, ["opId", "periodKey", "consumedExternally", "note"]);
  if (isDetail(o)) return { ok: false, details: [o] };
  const op = opId(o);
  if (isDetail(op)) return { ok: false, details: [op] };
  const pk = periodKey(o);
  if (isDetail(pk)) return { ok: false, details: [pk] };
  const n = units(o, "consumedExternally");
  if (isDetail(n)) return { ok: false, details: [n] };
  const note = auditText(o["note"], "note", true);
  if (isDetail(note) || note === null) return { ok: false, details: [isDetail(note) ? note : { field: "note", problem: "missing" }] };
  return { ok: true, value: { opId: op, periodKey: pk, consumedExternally: n, note } };
}

export interface ReconcileBody { readonly opId: string; readonly periodKey: string; readonly remainingCredits: number }
export function validateReconcileBody(v: unknown): Valid<ReconcileBody> {
  const o = shape(v, ["opId", "periodKey", "remainingCredits"]);
  if (isDetail(o)) return { ok: false, details: [o] };
  const op = opId(o);
  if (isDetail(op)) return { ok: false, details: [op] };
  const pk = periodKey(o);
  if (isDetail(pk)) return { ok: false, details: [pk] };
  const r = units(o, "remainingCredits");
  if (isDetail(r)) return { ok: false, details: [r] };
  return { ok: true, value: { opId: op, periodKey: pk, remainingCredits: r } };
}

export interface ResolveBody { readonly entryId: string; readonly outcome: { readonly consumed: number } | "released" }
/**
 * `{ entryId, consumed: <integer> | "released" }` (provider-budget.md section 17, L7). Only snapshot reservation entries
 * (`snap_` ids, kind 'reservation') are addressable: shadow, seed and adjustment entries are not resolvable via the API
 * (matches L7, which resolves `uncertain_held` reservations only).
 */
export function validateResolveBody(v: unknown): Valid<ResolveBody> {
  const o = shape(v, ["entryId", "consumed"]);
  if (isDetail(o)) return { ok: false, details: [o] };
  const id = o["entryId"];
  if (typeof id !== "string" || !ID_PATTERNS.snapshotId.test(id)) return bad("entryId", has(o, "entryId") ? "malformed" : "missing");
  if (o["consumed"] === "released") return { ok: true, value: { entryId: id, outcome: "released" } };
  const c = units(o, "consumed");
  if (isDetail(c)) return { ok: false, details: [c] };
  return { ok: true, value: { entryId: id, outcome: { consumed: c } } };
}

export interface TripBody { readonly scope: "period" | "external"; readonly reason: string | null }
/** trip: `{ scope, reason }` (reason required); untrip: `{ scope, reason? }` (reason optional, audit log only). */
export function validateTripBody(v: unknown, reasonRequired: boolean): Valid<TripBody> {
  const o = shape(v, ["scope", "reason"]);
  if (isDetail(o)) return { ok: false, details: [o] };
  const scope = o["scope"];
  if (scope !== "period" && scope !== "external") return bad("scope", has(o, "scope") ? "unsupported" : "missing");
  const reason = auditText(o["reason"], "reason", reasonRequired);
  if (isDetail(reason)) return { ok: false, details: [reason] };
  return { ok: true, value: { scope, reason } };
}

export interface QuerySeedBody { readonly search: CreateSearchValue; readonly run: boolean }
/** `{ query, marketplace?, pages?, run? }`: query/marketplace/pages through the public validator (same normalisation). */
export function validateQuerySeedBody(v: unknown, maxPages: number): Valid<QuerySeedBody> | { readonly ok: false; readonly code: "invalid_query" | "unsupported_marketplace"; readonly details: ValidationDetailItem[] } {
  const o = shape(v, ["query", "marketplace", "pages", "run"]);
  if (isDetail(o)) return { ok: false, details: [o] };
  const run = has(o, "run") ? o["run"] : false;
  if (typeof run !== "boolean") return bad("run", "not_a_boolean");
  const rest: Record<string, unknown> = {};
  for (const k of ["query", "marketplace", "pages"]) if (has(o, k)) rest[k] = o[k];
  const val = validateCreateSearchRequest(rest, { maxPages });
  if (!val.ok) return val.code === "invalid_request" ? { ok: false, details: val.details } : { ok: false, code: val.code, details: val.details };
  return { ok: true, value: { search: val.value, run } };
}
