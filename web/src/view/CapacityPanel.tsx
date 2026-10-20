// Capacity notice. Shows why new searches cannot fetch fresh data, when capacity resets (if known) and what the visitor can
// still do. It NEVER renders other searches: the public recent-search suggestions feature was removed (M34 user decision), so
// CapacityNotice.suggestions is ignored even if a response wrongly contains entries.
import type { CapacityNotice } from "@valuescope/contracts";
import { capacityReasonText, capacityResetText } from "../lib";
import { Link } from "../site/router";
import { useFocusOnMount } from "./focus";

export function CapacityPanel(props: {
  readonly capacity: CapacityNotice | null;
  readonly message?: string | null | undefined;
  readonly nowMs: number;
  /** Blocking panel (no new search possible) takes focus; the inline notice does not. */
  readonly focus?: boolean;
  /** Nutrient names from the registry, shown (information only) when new searches are switched off. */
  readonly nutrients?: readonly string[] | undefined;
}) {
  const ref = useFocusOnMount<HTMLElement>(props.focus === true);
  const c = props.capacity;
  const reset = c === null ? null : capacityResetText(c.resetsAt, props.nowMs);
  return (
    <section class="panel panel-capacity" tabIndex={-1} ref={ref} aria-labelledby="capacity-title">
      <h2 id="capacity-title">
        <span aria-hidden="true">{"⚠ "}</span>Search capacity reached
      </h2>
      {c !== null ? <p>{capacityReasonText(c.reason)}</p> : <p>New searches cannot fetch fresh data right now.</p>}
      {props.message ? <p>{props.message}</p> : null}
      {reset !== null ? <p><strong>{reset}</strong></p> : <p>No reset date is available yet.</p>}
      {props.nutrients !== undefined && props.nutrients.length > 0 ? (
        <>
          <h3 id="capacity-nutrients">Nutrients ValueScope can compare</h3>
          <ul class="chips" aria-labelledby="capacity-nutrients">
            {props.nutrients.map((n) => <li key={n}>{n}</li>)}
          </ul>
        </>
      ) : null}
      <p>
        {"Meanwhile you can still read the "}<Link href="/learn">Learn guides</Link>{" on labels and ratios, or the "}
        <Link href="/methodology">methodology</Link>{" that explains how rankings work."}
      </p>
    </section>
  );
}
