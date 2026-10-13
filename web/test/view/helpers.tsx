import { render } from "preact";
import { act } from "preact/test-utils";
import { vi } from "vitest";
import { App, type AppProps } from "../../src/App";
import { initialState, type SearchController, type SearchState } from "../../src/state/search-machine";
import type { ApiClient, ApiOutcome } from "../../src/types";
import { sampleResults, sampleSummary } from "../../src/fixtures/sample";

export const NOW = Date.parse("2026-06-01T12:00:00Z");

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

export async function mount(props: Partial<AppProps> & { controller?: SearchController } = {}) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const client = props.client ?? fakeClient();
  const full = { client, now: () => NOW, ...props } as AppProps;
  await act(async () => { render(<App {...full} />, container); });
  return {
    container, client,
    async unmount() { await act(async () => { render(null, container); }); container.remove(); },
  };
}
