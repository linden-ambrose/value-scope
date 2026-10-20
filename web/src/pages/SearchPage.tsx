// /search: explicit query submit (no autocomplete), the E2 search lifecycle (status, failures, capacity, notices, data age),
// then two nutrient selectors. Rankings come ONLY from E1 (GET /api/searches/{id}/metrics) once both are chosen.
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { MetricItemResult, MetricRankingResponse, SearchNutrientsResponse } from "@valuescope/contracts";
import { normalizeQuery } from "../state/search-machine";
import { SearchForm } from "../view/SearchForm";
import { StatusRegion } from "../view/StatusRegion";
import { FailedPanel } from "../view/FailedPanel";
import { ErrorPanel } from "../view/ErrorPanel";
import { CapacityPanel } from "../view/CapacityPanel";
import { Notices } from "../view/Notices";
import { useRouter, Link } from "../site/router";
import { failureText, useSite } from "../site/context";
import { readRecentNutrients, rememberNutrients } from "../site/storage";
import { compareHref, COMPARE_MAX } from "../compare/store";
import { buildOptionGroups, nutrientIndex, optionText } from "../search/options";
import { MetricSelect } from "../search/MetricSelect";
import { Results, truncatedText } from "../search/Results";
import { appliedFilterCount, FiltersPanel } from "../search/Filters";
import {
  FETCH_LIMIT, NO_FILTERS, fromApiDirection, hasFilters, parseSearchUrl, serializeSearchUrl, toApiDirection, type SearchUrlState,
} from "../search/url-state";

type Ranking =
  | { readonly phase: "idle" }
  | { readonly phase: "loading" }
  | { readonly phase: "error"; readonly message: string }
  | { readonly phase: "ok"; readonly body: MetricRankingResponse };

const LIVE_PHASES = new Set(["polling", "complete", "partial"]);

export function SearchPage() {
  const site = useSite();
  const { loc, navigate } = useRouter();
  const url = useMemo(() => parseSearchUrl(loc.search), [loc.search]);
  const [input, setInput] = useState(url.q);
  const [filtersOpen, setFiltersOpen] = useState(false); // collapsed by default
  const filtersBtn = useRef<HTMLButtonElement | null>(null);
  const mobile = typeof window.matchMedia === "function" && window.matchMedia("(max-width: 52rem)").matches;
  const [ranking, setRanking] = useState<Ranking>({ phase: "idle" });
  const [availability, setAvailability] = useState<SearchNutrientsResponse | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const [, rerender] = useState(0);
  const nowMs = site.now();

  useEffect(() => { setInput(url.q); }, [url.q]);
  useEffect(() => {
    if (url.q === "" || site.startedQuery.current === url.q) return;
    site.startedQuery.current = url.q;
    site.controller.start(url.q);
    rerender((n) => n + 1); // the started query lives in a ref; re-render so this page treats the search as its own
  }, [url.q]);

  const go = (patch: Partial<SearchUrlState>, replace = false): void =>
    navigate(serializeSearchUrl({ ...url, ...patch }), { replace, keepScroll: true });

  const active = url.q !== "" && site.startedQuery.current === url.q;
  const state = site.search;
  const phase = active ? state.phase : "idle";
  const finished = phase === "complete" || phase === "partial";
  const searchId = active && state.search !== null ? state.search.searchId : null;

  const registry = site.registry.phase === "ready" ? site.registry.registry : null;
  const idx = useMemo(() => nutrientIndex(registry), [registry]);
  const known = (k: string | null): boolean => k !== null && (registry === null || idx.has(k));
  const num = known(url.num) ? url.num : null;
  const den = known(url.den) ? url.den : null;
  const preset = registry?.presets.find((p) => p.numerator === num && p.denominator === den);
  const dir = url.dir ?? (preset !== undefined ? fromApiDirection(preset.direction) : "higher");
  const recents = useMemo(() => readRecentNutrients(site.storage), [num, den, site.storage]);
  const groups = useMemo(() => buildOptionGroups(registry, availability, recents), [registry, availability, recents]);

  // Availability (selector hint only) for the current search.
  useEffect(() => {
    setAvailability(null);
    if (searchId === null || !finished || site.client.getSearchNutrients === undefined) return;
    const ctl = new AbortController();
    void site.client.getSearchNutrients(searchId, ctl.signal).then((o) => {
      if (!ctl.signal.aborted && (o.kind === "ok" || o.kind === "not_modified")) setAvailability(o.body);
    });
    return () => ctl.abort();
  }, [searchId, finished]);

  // E1 ranking: only with both selectors set and a finished search.
  const reqDir = toApiDirection(dir);
  useEffect(() => {
    // Wait for the registry so unknown keys from a link are never requested.
    if (searchId === null || !finished || registry === null || num === null || den === null || site.client.getMetricRanking === undefined) {
      setRanking({ phase: "idle" });
      return;
    }
    const ctl = new AbortController();
    setRanking({ phase: "loading" });
    rememberNutrients([num, den], site.storage);
    void site.client.getMetricRanking(searchId, { numerator: num, denominator: den, direction: reqDir, limit: FETCH_LIMIT }, ctl.signal).then((o) => {
      if (ctl.signal.aborted) return;
      if (o.kind === "ok" || o.kind === "not_modified") setRanking({ phase: "ok", body: o.body });
      else setRanking({ phase: "error", message: failureText(o) });
    });
    return () => ctl.abort();
  }, [searchId, finished, registry, num, den, reqDir, retryTick, state.search?.version]);

  const resultsFocus = useRef<HTMLDivElement | null>(null);
  const controlsHeading = useRef<HTMLHeadingElement | null>(null);
  useEffect(() => { if (finished && searchId !== null) controlsHeading.current?.focus(); }, [finished, searchId]);
  const submit = (raw: string): void => {
    const n = normalizeQuery(raw);
    if (!n.ok) { site.startedQuery.current = null; site.controller.start(raw); return; }
    if (n.query !== url.q) site.dispatchCompare({ type: "clear" });
    if (n.query === url.q) { site.startedQuery.current = n.query; site.controller.start(n.query); return; }
    go({ q: n.query, page: 1, filters: NO_FILTERS });
  };
  const toggleCompare = (it: MetricItemResult): void => {
    if (searchId !== null) site.dispatchCompare({ type: "toggle", searchId, item: { productId: it.productId, title: it.product.title ?? "Untitled product" } });
  };

  const numLabel = num !== null && idx.has(num) ? optionText(idx.get(num) as { label: string; unit: string }) : null;
  const denLabel = den !== null && idx.has(den) ? optionText(idx.get(den) as { label: string; unit: string }) : null;
  const compareSel = site.compare.searchId === searchId && searchId !== null ? site.compare.items : [];
  const cmpHref = compareHref(site.compare, { num, den, dir: url.dir });
  const showLive = active && LIVE_PHASES.has(state.phase);

  return (
    <div class="search-page">
      <div class="search-top">
        <h1 class="page-title" tabIndex={-1}>Rank products by a nutrient ratio</h1>
        <SearchForm
          value={input}
          onInput={setInput}
          onSubmit={submit}
          submitting={phase === "submitting"}
          validation={state.validation}
        />
        <StatusRegion state={active ? state : { ...state, phase: "idle" }} />
      </div>

      {url.q === "" && (num !== null || den !== null) ? (
        <p class="callout">
          {`Ratio selected: ${numLabel ?? "a nutrient"} per ${denLabel ?? "a nutrient"}. Search for a product type above to rank its products.`}
        </p>
      ) : null}
      {url.q === "" ? (
        <p class="muted">Search for a product type, such as "magnesium supplement" or "protein powder". Then choose the two nutrients to divide. The public catalog may be empty until authorised product data exists.</p>
      ) : null}

      {active && phase === "failed" ? <FailedPanel state={state} nowMs={nowMs} /> : null}
      {active && (phase === "error" || phase === "rate_limited") ? (
        <ErrorPanel state={state} now={site.now} onRetry={() => site.controller.start(state.query ?? url.q)} />
      ) : null}
      {active && phase === "capacity_limited" ? (
        <CapacityPanel capacity={state.capacity} message={state.capacity?.reason === "scraping_disabled" ? null : state.error?.message} nowMs={nowMs} focus
          nutrients={state.capacity?.reason === "scraping_disabled" && registry !== null ? [...idx.values()].map((n) => n.label) : undefined} />
      ) : null}
      {showLive && state.search?.capacity ? (
        <CapacityPanel capacity={state.search.capacity} nowMs={nowMs} />
      ) : null}
      {showLive ? <Notices state={state} nowMs={nowMs} /> : null}
      {active && phase === "polling" ? (
        <p class="callout callout-quiet" aria-busy="true">Rankings appear when the search has finished. Nothing is ranked yet.</p>
      ) : null}

      {searchId !== null && finished ? (
        <section class="metric-controls" aria-labelledby="metric-controls-title">
          <h2 id="metric-controls-title" tabIndex={-1} ref={controlsHeading}>Choose a ratio</h2>
          {site.registry.phase === "loading" ? <p role="status">Loading the nutrient list...</p> : null}
          {site.registry.phase === "unavailable" ? (
            <div role="alert">
              <p>{`The nutrient list could not be loaded. ${site.registry.message}`}</p>
              <button type="button" class="btn" onClick={site.retryRegistry}>Try again</button>
            </div>
          ) : null}
          {registry !== null ? (
            <>
              {(url.num !== null && num === null) || (url.den !== null && den === null) ? (
                <p class="callout" role="status">A nutrient in this link is not recognised, so it was not used. Please choose again.</p>
              ) : null}
              {availability?.truncated === true ? (
                <p class="callout callout-warn" role="note" data-truncated="selectors">{truncatedText(availability)}</p>
              ) : null}
              <div class="selector-row">
                <MetricSelect id="num" label="Top of the ratio (numerator)" value={num} groups={groups} disabledKey={den}
                  onChange={(k) => go({ num: k, dir: null, page: 1 })} />
                <div class="per" aria-hidden="true">per</div>
                <MetricSelect id="den" label="Bottom of the ratio (denominator)" value={den} groups={groups} disabledKey={num}
                  onChange={(k) => go({ den: k, dir: null, page: 1 })} />
              </div>
              {num !== null && den !== null ? (
                <button type="button" class="btn btn-quiet" onClick={() => go({ num: den, den: num, dir: null, page: 1 })}>Swap top and bottom</button>
              ) : (
                <p class="hint">Pick both nutrients to see a ranking. Price and package-size ratios are not available.</p>
              )}
            </>
          ) : null}
        </section>
      ) : null}

      {searchId !== null && finished && num !== null && den !== null ? (
        <div class="results-area" ref={resultsFocus}>
          <div class="toolbar">
            <div class="seg" role="group" aria-label="Result layout">
              <button type="button" class="seg-btn" aria-pressed={url.view === "cards" ? "true" : "false"} onClick={() => go({ view: "cards" })}>Cards</button>
              <button type="button" class="seg-btn" aria-pressed={url.view === "table" ? "true" : "false"} onClick={() => go({ view: "table" })}>Table</button>
            </div>
            <button type="button" ref={filtersBtn} class="btn filters-toggle" aria-expanded={filtersOpen ? "true" : "false"} aria-controls="filters-panel"
              onClick={() => setFiltersOpen((v) => !v)}>
              Filters
              {hasFilters(url.filters) ? <span class="count-badge">{`${appliedFilterCount(url.filters)}`}<span class="sr-only"> applied</span></span> : null}
            </button>
          </div>
          <div class="results-layout">
            <FiltersPanel applied={url.filters} numLabel={numLabel} denLabel={denLabel} open={filtersOpen} mobile={mobile}
              onClose={() => { setFiltersOpen(false); filtersBtn.current?.focus(); }} onApply={(f) => go({ filters: f, page: 1 })} />
            <div class="results-main" aria-busy={ranking.phase === "loading" ? "true" : "false"}>
              {ranking.phase === "loading" ? <p role="status" class="callout callout-quiet">Calculating the ranking...</p> : null}
              {ranking.phase === "error" ? (
                <div class="callout callout-error" role="alert">
                  <p>{`The ranking could not be loaded. ${ranking.message}`}</p>
                  <button type="button" class="btn" onClick={() => setRetryTick((n) => n + 1)}>Try again</button>
                </div>
              ) : null}
              {ranking.phase === "ok" ? (
                <Results
                  body={ranking.body} labels={idx} view={url.view} page={url.page} filters={url.filters} dir={dir}
                  availability={availability} compare={site.compare} searchId={searchId}
                  onToggleCompare={toggleCompare}
                  onLoadMore={() => go({ page: url.page + 1 }, true)}
                  onDir={(d) => go({ dir: d, page: 1 })}
                  onClearFilters={() => go({ filters: NO_FILTERS, page: 1 })}
                />
              ) : null}
            </div>
          </div>
        </div>
      ) : null}

      {compareSel.length > 0 && cmpHref !== null ? (
        <div class="compare-bar" role="region" aria-label="Compare selection">
          <p>
            <strong>{`${compareSel.length} of ${COMPARE_MAX} selected`}</strong>
            <span class="muted compare-names">{`: ${compareSel.map((i) => i.title).join(", ")}`}</span>
          </p>
          <div class="compare-actions">
            <Link href={cmpHref} class="btn btn-primary">Compare</Link>
            <button type="button" class="btn btn-quiet" onClick={() => site.dispatchCompare({ type: "clear" })}>Clear</button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
