import type { CapacityNotice } from "@valuescope/contracts";
import { capacityReasonText, capacityResetText } from "../lib";
import { useFocusOnMount } from "./focus";

export function CapacityPanel(props: {
  readonly capacity: CapacityNotice | null;
  readonly message?: string | null | undefined;
  readonly nowMs: number;
  readonly onPick: (query: string) => void;
  /** Blocking panel (no new search possible) takes focus; the inline notice does not. */
  readonly focus?: boolean;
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
      {c !== null && c.suggestions.length > 0 ? (
        <div>
          <p>Recently completed searches you can look at instead:</p>
          <ul class="chips">
            {c.suggestions.map((s) => (
              <li key={s.query}>
                <button type="button" class="chip" onClick={() => props.onPick(s.query)}>{s.query}</button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
