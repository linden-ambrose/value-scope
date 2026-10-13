// Display formatting. Rounding happens ONLY here. Missing => NOT_AVAILABLE, never a default number.
import type { FreshnessInfo, NutrientBasisKind } from "@valuescope/contracts";

export const NOT_AVAILABLE = "not available";
const LOCALE = "en-US";

function isNum(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n);
}

/** Integer minor units + ISO currency => "$12.99"; null on missing/invalid input. */
export function formatMoney(amountMinor: number | null | undefined, currency: string | null | undefined): string | null {
  if (typeof amountMinor !== "number" || !Number.isSafeInteger(amountMinor)) return null;
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) return null;
  try {
    const nf = new Intl.NumberFormat(LOCALE, { style: "currency", currency });
    const digits = nf.resolvedOptions().maximumFractionDigits ?? 2;
    return nf.format(amountMinor / 10 ** digits);
  } catch {
    return null;
  }
}

export function formatProteinPerDollar(n: number | null | undefined): string {
  if (!isNum(n)) return NOT_AVAILABLE;
  return `${n.toLocaleString(LOCALE, { minimumFractionDigits: 2, maximumFractionDigits: 2 })} g/$`;
}

export function formatGrams(n: number | null | undefined): string {
  if (!isNum(n)) return NOT_AVAILABLE;
  return `${n.toLocaleString(LOCALE, { maximumFractionDigits: 1 })} g`;
}

/** Cost per gram of protein; input is a RATE in minor units (may be fractional), not Money. */
export function formatCostPerGramMinor(minorPerGram: number | null | undefined, currency: string | null | undefined): string {
  if (!isNum(minorPerGram) || minorPerGram < 0) return NOT_AVAILABLE;
  if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) return NOT_AVAILABLE;
  try {
    const nf = new Intl.NumberFormat(LOCALE, { style: "currency", currency });
    const digits = nf.resolvedOptions().maximumFractionDigits ?? 2;
    const major = minorPerGram / 10 ** digits;
    const out = new Intl.NumberFormat(LOCALE, { style: "currency", currency, minimumFractionDigits: 3, maximumFractionDigits: 4 }).format(major);
    return `${out} per g protein`;
  } catch {
    return NOT_AVAILABLE;
  }
}

export function basisLabel(kind: NutrientBasisKind | null | undefined): string {
  switch (kind) {
    case "per_serving": return "per serving";
    case "per_100g": return "per 100 g";
    case "per_100ml": return "per 100 mL";
    case "per_package": return "per package";
    case null:
    case undefined: return NOT_AVAILABLE;
    default: {
      const _never: never = kind;
      void _never;
      return NOT_AVAILABLE;
    }
  }
}

export function formatQuantity(netQuantityG: number | null | undefined, netQuantityMl: number | null | undefined): string {
  if (isNum(netQuantityG) && netQuantityG > 0) return `${netQuantityG.toLocaleString(LOCALE, { maximumFractionDigits: 1 })} g`;
  if (isNum(netQuantityMl) && netQuantityMl > 0) return `${netQuantityMl.toLocaleString(LOCALE, { maximumFractionDigits: 1 })} mL`;
  return NOT_AVAILABLE;
}

export function formatServings(n: number | null | undefined): string {
  if (!isNum(n) || n <= 0) return NOT_AVAILABLE;
  const v = n.toLocaleString(LOCALE, { maximumFractionDigits: 1 });
  return n === 1 ? `${v} serving` : `${v} servings`;
}

/** Relative age from an ISO timestamp; `nowMs` is injected. */
export function formatAge(asOfIso: string | null | undefined, nowMs: number): string {
  if (typeof asOfIso !== "string" || !isNum(nowMs)) return NOT_AVAILABLE;
  const t = Date.parse(asOfIso);
  if (!Number.isFinite(t)) return NOT_AVAILABLE;
  const diff = nowMs - t;
  if (diff < 60_000) return "just now";
  const plural = (n: number, u: string) => `${n} ${u}${n === 1 ? "" : "s"} ago`;
  const mins = Math.floor(diff / 60_000);
  if (mins < 60) return plural(mins, "minute");
  const hours = Math.floor(mins / 60);
  if (hours < 24) return plural(hours, "hour");
  return plural(Math.floor(hours / 24), "day");
}

export function freshnessLabel(info: Pick<FreshnessInfo, "state" | "asOf"> | null | undefined, nowMs?: number): string {
  if (info === null || info === undefined) return NOT_AVAILABLE;
  let base: string;
  switch (info.state) {
    case "fresh": base = "Fresh"; break;
    case "stale": base = "Stale (price may have changed)"; break;
    case "expired": base = "Expired (do not rely on this price)"; break;
    default: {
      const _never: never = info.state;
      void _never;
      return NOT_AVAILABLE;
    }
  }
  if (nowMs === undefined) return base;
  const age = formatAge(info.asOf, nowMs);
  return age === NOT_AVAILABLE ? base : `${base}, updated ${age}`;
}
