import { useEffect, useState } from "preact/hooks";
import type { SearchState } from "../state/search-machine";
import { useFocusOnMount } from "./focus";

export function ErrorPanel(props: { state: SearchState; now: () => number; onRetry: () => void }) {
  const { state } = props;
  const ref = useFocusOnMount<HTMLElement>(true);
  const [nowMs, setNowMs] = useState(props.now());
  const waiting = state.retryAt !== null && state.retryAt > nowMs;
  useEffect(() => { setNowMs(props.now()); }, [state.retryAt]);
  // The interval only exists while a wait is pending and is cleared as soon as the wait is over.
  useEffect(() => {
    if (!waiting) return;
    const t = setInterval(() => setNowMs(props.now()), 1000);
    return () => clearInterval(t);
  }, [waiting]);

  const rate = state.phase === "rate_limited";
  const left = state.retryAt === null ? 0 : Math.max(0, Math.ceil((state.retryAt - nowMs) / 1000));
  const canRetry = (rate || state.error?.retryable === true) && !waiting;
  const title = rate ? "Too many requests" : "The search could not be completed";
  return (
    <section class="panel panel-error" tabIndex={-1} ref={ref} aria-labelledby="error-title">
      <div role="alert">
        <h2 id="error-title">
          <span aria-hidden="true">{"\u2717 "}</span>{title}
        </h2>
        <p>{state.error?.message ?? "Something went wrong."}</p>
      </div>
      {waiting ? (
        <p class="countdown" aria-live="off">
          You can try again in {left} second{left === 1 ? "" : "s"}
          {state.retryAt !== null ? ` (at ${new Date(state.retryAt).toISOString().slice(11, 19)} UTC)` : ""}.
        </p>
      ) : null}
      {canRetry ? (
        <button type="button" class="btn btn-primary" onClick={props.onRetry}>Try again</button>
      ) : null}
      {!canRetry && !waiting && !rate && state.error?.retryable !== true ? <p>Trying again will not help right now.</p> : null}
    </section>
  );
}
