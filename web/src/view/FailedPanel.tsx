import type { SearchState } from "../state/search-machine";
import { failureText } from "../lib";
import { useFocusOnMount } from "./focus";

/** Failure block ONLY. Never renders results (R5). */
export function FailedPanel({ state, nowMs }: { state: SearchState; nowMs: number }) {
  const ref = useFocusOnMount<HTMLElement>(true);
  const f = state.failure;
  return (
    <section class="panel panel-error" role="alert" tabIndex={-1} ref={ref} aria-labelledby="failed-title">
      <h2 id="failed-title">
        <span aria-hidden="true">{"✗ "}</span>The search failed
      </h2>
      <p>{f !== null ? failureText(f, nowMs) : "The search failed and no results are available."}</p>
      <p>No results are shown for this search.</p>
    </section>
  );
}
