import { searchStatusText } from "../lib";
import type { SearchState } from "../state/search-machine";

export function statusMessage(s: SearchState): string {
  switch (s.phase) {
    case "idle": return "";
    case "submitting": return "Starting your search...";
    case "polling": {
      const base = s.search !== null ? `${searchStatusText(s.search.status)}...` : "Searching...";
      const p = s.search?.progress;
      if (p !== undefined && p.productsTotal > 0) {
        return `${base} Found ${p.productsTotal} products; nutrition looked up for ${p.nutritionResolved} of ${p.productsTotal}.`;
      }
      return base;
    }
    case "complete": {
      const n = s.results?.counts.total;
      return n === undefined ? "Search complete." : `Search complete: ${n} products.`;
    }
    case "partial": {
      const n = s.results?.counts.total;
      return `Partial results${n === undefined ? "" : `: ${n} products`}. Some data is missing, see the notices below.`;
    }
    case "failed": return "Search failed.";
    case "capacity_limited": return "New searches cannot fetch fresh data right now.";
    case "rate_limited": return "Too many requests. Please wait before searching again.";
    case "error": return "Something went wrong with the search.";
  }
}

/** Always rendered so assistive tech registers the live region before text changes. */
export function StatusRegion({ state }: { state: SearchState }) {
  return (
    <div class="status" role="status" aria-live="polite" aria-atomic="true">
      {statusMessage(state)}
    </div>
  );
}
