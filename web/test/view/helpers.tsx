import { render } from "preact";
import { useEffect, useState } from "preact/hooks";
import { act } from "preact/test-utils";
import { vi } from "vitest";
import type { MetricRegistryResponse } from "@valuescope/contracts";
import { App, type AppProps } from "../../src/App";
import { initialState, type SearchController, type SearchState } from "../../src/state/search-machine";
import type { ApiClient, ApiOutcome } from "../../src/types";
import { sampleResults, sampleSummary } from "../../src/fixtures/sample";
import { ResultSections } from "../../src/view/ResultSections";

export const NOW = Date.parse("2026-06-01T12:00:00Z");
export const SID = "srch_AAAAAAAAAAAAAAAAAAAA";

export const ok = <T,>(body: T): ApiOutcome<T> => ({ kind: "ok", status: 200, body, etag: null, retryAfterMs: null });

export function fakeClient(over: Partial<ApiClient> = {}): ApiClient {
  const net: ApiOutcome<never> = { kind: "network_error", reason: "offline" };
  return {
    createSearch: vi.fn(async () => net),
    getSearch: vi.fn(async () => net),
    getProduct: vi.fn(async () => net),
    recentQueries: vi.fn(async () => ({ kind: "ok", status: 200, body: { queries: [] }, etag: null, retryAfterMs: null }) as ApiOutcome<any>),
    ...over,
  } as ApiClient;
}

export interface FakeController extends SearchController {
  start: ReturnType<typeof vi.fn> & SearchController["start"];
  set(s: SearchState): Promise<void>;
}
export function fakeController(initial: SearchState = initialState): FakeController {
  let state = initial;
  const ls = new Set<(s: SearchState) => void>();
  return {
    start: vi.fn() as any,
    cancel: vi.fn(),
    subscribe(fn) { ls.add(fn); return () => { ls.delete(fn); }; },
    getState: () => state,
    async set(s) { state = s; await act(async () => { for (const l of [...ls]) l(s); }); },
  };
}

export function st(over: Partial<SearchState> = {}): SearchState {
  return { ...initialState, ...over };
}
export function doneState(over: Partial<SearchState> = {}): SearchState {
  return st({
    phase: "complete", query: "whey", search: sampleSummary("s1", "whey"), results: sampleResults("s1"), ...over,
  });
}

/** Settles pending promise chains without timers (safe under vi.useFakeTimers). */
export const flush = async () => { await act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); }); };

/** Mounts the whole site at `path` (default: a /search deep link for "whey"). */
export async function mount(props: Partial<AppProps> & { controller?: SearchController; path?: string } = {}) {
  window.history.replaceState(null, "", props.path ?? "/search?q=whey");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const client = props.client ?? fakeClient();
  const { path: _p, ...rest } = props;
  void _p;
  const full = { client, now: () => NOW, storage: null, ...rest } as AppProps;
  await act(async () => { render(<App {...full} />, container); });
  await flush();
  return {
    container, client,
    async unmount() { await act(async () => { render(null, container); }); container.remove(); },
  };
}

/** Test harness for the retained E2 result components (ResultSections/ItemCard), driven by a controller's results. */
function E2Harness(props: { controller: SearchController; client: ApiClient }) {
  const [s, setS] = useState(props.controller.getState());
  useEffect(() => props.controller.subscribe(setS), [props.controller]);
  const live = s.phase === "polling" || s.phase === "complete" || s.phase === "partial";
  return live && s.results !== null ? <ResultSections results={s.results} client={props.client} nowMs={NOW} headingRef={{ current: null }} /> : null;
}
export async function mountSections(props: { controller: SearchController; client?: ApiClient }) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const client = props.client ?? fakeClient();
  await act(async () => { render(<E2Harness controller={props.controller} client={client} />, container); });
  return {
    container, client,
    async unmount() { await act(async () => { render(null, container); }); container.remove(); },
  };
}

export const REGISTRY: MetricRegistryResponse = {
  nutrients: [
    { key: "magnesium", label: "Magnesium", unit: "mg" },
    { key: "sodium", label: "Sodium", unit: "mg" },
    { key: "potassium", label: "Potassium", unit: "mg" },
    { key: "energy", label: "Calories", unit: "kcal" },
    { key: "protein", label: "Protein", unit: "g" },
    { key: "fiber", label: "Dietary fiber", unit: "g" },
    { key: "epa", label: "EPA", unit: "mg" },
    { key: "dha", label: "DHA", unit: "mg" },
    { key: "vitamin_d", label: "Vitamin D", unit: "ug" },
    { key: "calcium", label: "Calcium", unit: "mg" },
  ],
  operands: [{ key: "price", label: "Price" }, { key: "net_mass_g", label: "Net weight" }],
  presets: [
    { id: "protein_per_dollar", label: "Protein per dollar", numerator: "protein", denominator: "price", direction: "higher_is_better" },
    { id: "magnesium_per_sodium", label: "Magnesium per sodium", numerator: "magnesium", denominator: "sodium", direction: "higher_is_better" },
    { id: "calories_per_protein", label: "Calories per gram of protein", numerator: "energy", denominator: "protein", direction: "lower_is_better" },
  ],
  currencies: ["USD" as any],
};
