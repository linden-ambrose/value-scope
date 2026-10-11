// Shared helpers for the nutrition adapters (docs/nutrition-normalization.md sections 3-5). Pure; no network, no env.
import type { EpochMs, NutrientAmounts } from "@valuescope/contracts";
import type { ProviderError, ProviderResult } from "../../internal/providers";
import type { ProviderErrorKind } from "../../internal/enums";
import type { HttpResponse } from "../http-types";

export const DEFAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const REQUEST_TIMEOUT_MS = 8_000;
export const MAX_RESPONSE_BYTES = 1_000_000;
export const MAX_ITEMS_PER_RESPONSE = 50;
export const MAX_NUTRIENT_ENTRIES = 400;

export function perr(kind: ProviderErrorKind, code: string, retryAfterMs: number | null = null, httpStatus: number | null = null): ProviderError {
  return { kind, code, retryAfterMs, httpStatus };
}
export function fail<T>(kind: ProviderErrorKind, code: string, retryAfterMs: number | null = null, httpStatus: number | null = null): ProviderResult<T> {
  return { ok: false, error: perr(kind, code, retryAfterMs, httpStatus) };
}

/** Non-2xx mapping. 404 is returned as null-able by callers that treat it as "no match". Never includes body or URL. */
export function classifyStatus(res: HttpResponse): ProviderError | null {
  const s = res.status;
  if (s >= 200 && s < 300) return null;
  if (s === 429) return perr("rate_limited", "rate_limited", res.retryAfterMs, s);
  if (s === 401 || s === 403) return perr("permanent", "auth_rejected", null, s);
  if (s === 408 || (s >= 500 && s <= 599)) return perr("transient", "upstream_error", res.retryAfterMs, s);
  return perr("permanent", "http_status_unexpected", null, s);
}

export function parseJson(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function cleanText(v: unknown, max = 200): string | null {
  if (typeof v !== "string") return null;
  const t = v.replace(/\s+/g, " ").trim();
  return t === "" ? null : t.slice(0, max);
}

/** Leading-zero trimmed GTIN text for upstream lookups (USDA keeps UPC-A; OFF keeps EAN-13). */
export function trimGtin(gtin14: string, minLen: number): string {
  let g = gtin14;
  while (g.length > minLen && g.startsWith("0")) g = g.slice(1);
  return g;
}

export const NO_AMOUNTS: NutrientAmounts = { proteinG: null, caloriesKcal: null, fatG: null, carbsG: null, fiberG: null, sugarG: null, sodiumMg: null };

const FIELDS = ["proteinG", "caloriesKcal", "fatG", "carbsG", "fiberG", "sugarG", "sodiumMg"] as const;

export function hasAnyAmount(a: NutrientAmounts): boolean {
  return FIELDS.some((f) => a[f] !== null);
}

/**
 * Negative or non-finite macros become missing (never guessed); an exact 0 is kept as verified zero, distinct from missing. Returns null (candidate must be dropped) when any
 * value is absurd for its basis: > 1000 g per 100 g/ml (values between 100 and 1000 pass through so the domain reports
 * `implausible_value`), > 10000 g otherwise, kcal > 5000 per 100 / 100000 otherwise, sodium > 10 000 000 mg.
 */
export function sanitiseAmounts(a: NutrientAmounts, per100: boolean): NutrientAmounts | null {
  const out: { -readonly [K in keyof NutrientAmounts]: number | null } = { ...NO_AMOUNTS };
  for (const f of FIELDS) {
    const v = a[f];
    out[f] = typeof v === "number" && Number.isFinite(v) && v >= 0 ? (v === 0 ? 0 : v) : null; // 0 is real data (-0 => 0)
  }
  const gMax = per100 ? 1000 : 10_000;
  for (const f of ["proteinG", "fatG", "carbsG", "fiberG", "sugarG"] as const) {
    const v = out[f];
    if (v !== null && v > gMax) return null;
  }
  if (out.caloriesKcal !== null && out.caloriesKcal > (per100 ? 5_000 : 100_000)) return null;
  if (out.sodiumMg !== null && out.sodiumMg > 10_000_000) return null;
  return out;
}

export function toEpoch(ms: number): EpochMs {
  return ms as EpochMs;
}

export function aborted(signal: { readonly aborted: boolean }): boolean {
  return signal.aborted === true;
}
