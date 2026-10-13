import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { RecentQuery } from "@valuescope/contracts";
import type { ApiClient } from "./types";
import { createSearchController, type SearchController, type SearchState } from "./state/search-machine";
import { CapacityPanel } from "./view/CapacityPanel";
import { ErrorPanel } from "./view/ErrorPanel";
import { FailedPanel } from "./view/FailedPanel";
import { MetricPanel } from "./view/MetricPanel";
import { Notices } from "./view/Notices";
import { RecentQueries } from "./view/RecentQueries";
import { ResultSections } from "./view/ResultSections";
import { SearchForm } from "./view/SearchForm";
import { StatusRegion } from "./view/StatusRegion";

/** Sample data is enabled ONLY by an explicit `?demo=1`. */
export function isDemoMode(search: string): boolean {
  return new URLSearchParams(search).get("demo") === "1";
}

export interface AppProps {
  readonly client: ApiClient;
  readonly controller?: SearchController;
  readonly demo?: boolean;
  readonly now?: () => number;
}

const RESULT_PHASES = new Set<SearchState["phase"]>(["polling", "complete", "partial"]);

export function App(props: AppProps) {
  const now = props.now ?? (() => Date.now());
  const owned = props.controller === undefined;
  const controller = useMemo(
    () => props.controller ?? createSearchController({ client: props.client, now }),
    [props.controller, props.client],
  );
  const [state, setState] = useState<SearchState>(controller.getState());
  const [value, setValue] = useState("");
  const [recent, setRecent] = useState<readonly RecentQuery[]>([]);

  useEffect(() => {
    setState(controller.getState());
    const off = controller.subscribe(setState);
    return () => {
      off();
      if (owned) controller.cancel();
    };
  }, [controller]);

  useEffect(() => {
    const ctl = new AbortController();
    void props.client.recentQueries(ctl.signal).then((o) => {
      if ((o.kind === "ok" || o.kind === "not_modified") && !ctl.signal.aborted) setRecent(o.body.queries);
    });
    return () => ctl.abort();
  }, [props.client]);

  const nowMs = now();
  const phase = state.phase;
  const finished = phase === "complete" || phase === "partial";
  const resultsRef = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => {
    if (finished) resultsRef.current?.focus();
  }, [finished, state.search?.searchId]);

  const showResults = state.results !== null && RESULT_PHASES.has(phase);
  const retry = () => controller.start(state.query ?? value);
  const pick = (q: string) => setValue(q);

  return (
    <>
      <header class={props.demo === true ? "site-header site-header-demo" : "site-header"}>
        {props.demo === true ? (
          <p class="demo-banner">
            <strong>Sample data, not live listings.</strong>
          </p>
        ) : null}
        <h1>ValueScope</h1>
        <p class="tagline">Find the most protein for your money.</p>
        <p class="source-note">Prices and nutrition come from the sources shown on each item.</p>
      </header>
      <main id="main">
        <SearchForm
          value={value}
          onInput={setValue}
          onSubmit={(v) => controller.start(v)}
          submitting={phase === "submitting"}
          validation={state.validation}
        />
        <StatusRegion state={state} />
        {phase === "idle" ? <RecentQueries queries={recent} onPick={pick} /> : null}
        {phase === "failed" ? <FailedPanel state={state} nowMs={nowMs} /> : null}
        {phase === "error" || phase === "rate_limited" ? (
          <ErrorPanel state={state} now={now} onRetry={retry} />
        ) : null}
        {phase === "capacity_limited" ? (
          <CapacityPanel capacity={state.capacity} message={state.error?.message} nowMs={nowMs} onPick={pick} focus />
        ) : null}
        {showResults && state.search?.capacity ? (
          <CapacityPanel capacity={state.search.capacity} nowMs={nowMs} onPick={pick} />
        ) : null}
        {showResults ? <Notices state={state} nowMs={nowMs} /> : null}
        {showResults && state.results !== null ? (
          <ResultSections
            results={state.results}
            client={props.client}
            nowMs={nowMs}
            headingRef={resultsRef}
          />
        ) : null}
        {showResults && state.search !== null && props.client.getMetricRegistry !== undefined ? (
          <MetricPanel key={state.search.searchId} client={props.client} searchId={state.search.searchId} sample={props.demo === true} />
        ) : null}
      </main>
      <footer class="site-footer">
        <p>Estimates are labelled. Check the price on the listing before you buy.</p>
      </footer>
    </>
  );
}

