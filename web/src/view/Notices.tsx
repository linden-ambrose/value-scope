import type { RankedSearchResult, SearchNotice } from "@valuescope/contracts";
import type { SearchState } from "../state/search-machine";
import { capacityReasonText, freshnessLabel } from "../lib";

const NOTICE_TITLE: Record<SearchNotice["code"], string> = {
  results_refreshing: "Refreshing",
  pages_incomplete: "Incomplete pages",
  pages_unattributed: "Pages not attributed",
  nutrition_deadline_passed: "Nutrition lookup timed out",
};
const NOTICE_DEFAULT: Record<SearchNotice["code"], string> = {
  results_refreshing: "These results are being refreshed and may change.",
  pages_incomplete: "Not every requested result page was retrieved, so this list is incomplete.",
  pages_unattributed: "Some products could not be attributed to a result page.",
  nutrition_deadline_passed: "Some nutrition lookups did not finish in time, so those products may be missing nutrition data.",
};

const has = (o: object, k: unknown): k is string => typeof k === "string" && Object.prototype.hasOwnProperty.call(o, k);
const UNKNOWN_TITLE = "Notice";
const UNKNOWN_TEXT = "Additional information is available for this search.";

export function Notices({ state, nowMs }: { state: SearchState; nowMs: number }) {
  const search = state.search;
  if (search === null) return null;
  const results: RankedSearchResult | null = state.results;
  const lines: { key: string; icon: string; title: string; text: string }[] = [];

  search.notices.forEach((n, i) => {
    const code: unknown = (n as { code?: unknown } | null)?.code;
    const raw: unknown = (n as { message?: unknown } | null)?.message;
    const msg = typeof raw === "string" ? raw : "";
    if (has(NOTICE_TITLE, code)) {
      const k = code as SearchNotice["code"];
      lines.push({ key: `n-${i}-${k}`, icon: "ℹ", title: NOTICE_TITLE[k], text: msg.trim() !== "" ? msg : NOTICE_DEFAULT[k] });
    } else {
      lines.push({ key: `n-${i}-unknown`, icon: "ℹ", title: UNKNOWN_TITLE, text: msg.trim() !== "" ? msg : UNKNOWN_TEXT });
    }
  });
  if (search.pageCoverage === "partial") {
    lines.push({ key: "cov", icon: "⚠", title: "Partial results", text: "Only some of the requested result pages were retrieved. Products on the missing pages are not listed." });
  } else if (search.pageCoverage === "unattributed") {
    lines.push({ key: "cov", icon: "⚠", title: "Page coverage unknown", text: "We cannot tell which result page each product came from, so page coverage is unknown." });
  }
  if (results !== null && results.servedFrom === "previous_search") {
    lines.push({ key: "prev", icon: "⚠", title: "Earlier list", text: "This list comes from an earlier search for the same query, not from this request." });
  }
  if (results !== null && results.staleReason !== null) {
    lines.push({ key: "stale", icon: "⚠", title: "Why this list was not refreshed", text: capacityReasonText(results.staleReason) });
  }

  const fresh = search.freshness ?? results?.freshness ?? null;
  const freshText = fresh === null ? null : freshnessLabel(fresh, nowMs);
  if (lines.length === 0 && freshText === null) return null;
  const old = fresh !== null && fresh.state !== "fresh";

  return (
    <section class="notices" aria-label="Search notices">
      {freshText !== null ? (
        <p class={`freshness freshness-${fresh?.state}`}>
          <span aria-hidden="true">{old ? "⚠ " : "✓ "}</span>
          <strong>Data age:</strong> {freshText}
        </p>
      ) : null}
      {lines.length > 0 ? (
        <ul>
          {lines.map((l) => (
            <li key={l.key} class="notice">
              <span aria-hidden="true">{l.icon} </span>
              <strong>{l.title}:</strong> {l.text}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
