// R7: capacity / failure / status copy. Never implies a search can run now unless the API says retryable.
import type { CapacityReason, SearchFailure, SearchStatus } from "@valuescope/contracts";

export function capacityReasonText(reason: CapacityReason): string {
  switch (reason) {
    case "allowance_exhausted": return "The data allowance for this period has been used up, so new searches cannot fetch fresh data.";
    case "headroom_reserved": return "Remaining capacity is reserved, so new searches cannot fetch fresh data right now.";
    case "scraping_disabled": return "Fetching new product data is switched off, so new searches cannot run yet. The product catalog is currently empty.";
    case "period_boundary": return "Capacity for the current period is spent, so new searches cannot fetch fresh data until the next period.";
    case "low_demand": return "This saved list was shown instead of refreshing it.";
    default: {
      const _never: never = reason;
      void _never;
      return "New searches cannot fetch fresh data right now.";
    }
  }
}

const DAY_MS = 86_400_000;

/** UTC date; adds HH:MM (UTC) when within 24 h of `nowMs`, so a same-day reset is not just a date. */
function dateText(ms: number, nowMs?: number): string {
  const date = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }).format(ms);
  if (nowMs !== undefined && Math.abs(ms - nowMs) <= DAY_MS) return `${date} ${new Date(ms).toISOString().slice(11, 16)} UTC`;
  return `${date} UTC`;
}

/** Past-tense, neutral: describes the state when the search ran; no claim about current state or saved results. */
function pastCapacityText(reason: CapacityReason): string {
  switch (reason) {
    case "allowance_exhausted": return "The data allowance for the period had been used up when this search ran.";
    case "headroom_reserved": return "Remaining capacity was reserved when this search ran.";
    case "scraping_disabled": return "Fetching new data was switched off when this search ran.";
    case "period_boundary": return "Capacity for the period had been spent when this search ran.";
    case "low_demand": return "This list was not refreshed when this search ran.";
    default: {
      const _never: never = reason;
      void _never;
      return "New data could not be fetched when this search ran.";
    }
  }
}

/** null/unparseable => null (no reset claimed). */
export function capacityResetText(resetsAtIso: string | null | undefined, nowMs: number): string | null {
  if (typeof resetsAtIso !== "string") return null;
  const t = Date.parse(resetsAtIso);
  if (!Number.isFinite(t)) return null;
  if (t <= nowMs) return `Capacity was due to reset on ${dateText(t, nowMs)}; check again shortly.`;
  return `Capacity resets on ${dateText(t, nowMs)}.`;
}

export function failureText(failure: SearchFailure, nowMs?: number): string {
  const base = typeof failure.message === "string" && failure.message.trim() !== "" ? failure.message.trim() : "The search failed.";
  const parts: string[] = [base];
  if (failure.code === "search_capacity_reached" && failure.capacityReason !== null) {
    parts.push(pastCapacityText(failure.capacityReason));
  }
  if (!failure.retryable) {
    parts.push("Trying again will not help right now.");
  } else if (failure.retryAfter !== null) {
    const t = Date.parse(failure.retryAfter);
    if (!Number.isFinite(t)) parts.push("You may try again later.");
    else if (nowMs !== undefined && t <= nowMs) {
      // A capacity failure never claims a search can run now: the retry date passing does not prove capacity returned.
      parts.push(failure.code === "search_capacity_reached" ? "You may try again later." : "You can try a new search now.");
    } else parts.push(`You can try a new search after ${dateText(t, nowMs)}.`);
  } else {
    parts.push("You may try again later.");
  }
  return parts.join(" ");
}

export function searchStatusText(status: SearchStatus): string {
  switch (status) {
    case "queued": return "Queued";
    case "fetching": return "Fetching listings";
    case "enriching": return "Looking up nutrition";
    case "complete": return "Complete";
    case "partial": return "Partial results";
    case "failed": return "Failed";
    default: {
      const _never: never = status;
      void _never;
      return "Unknown";
    }
  }
}
