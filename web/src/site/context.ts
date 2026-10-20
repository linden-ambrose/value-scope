import { createContext } from "preact";
import { useContext } from "preact/hooks";
import type { MetricRegistryResponse } from "@valuescope/contracts";
import type { ApiClient, ApiOutcome } from "../types";
import type { SearchController, SearchState } from "../state/search-machine";
import type { CompareAction, CompareState } from "../compare/store";
import type { KeyValueStore } from "./storage";

export type RegistryState =
  | { readonly phase: "loading" }
  | { readonly phase: "unavailable"; readonly message: string }
  | { readonly phase: "ready"; readonly registry: MetricRegistryResponse };

export interface Site {
  readonly client: ApiClient;
  readonly preview: boolean;
  readonly now: () => number;
  readonly controller: SearchController;
  readonly search: SearchState;
  /** The query most recently handed to the controller from the URL (prevents restarting the same search). */
  readonly startedQuery: { current: string | null };
  readonly registry: RegistryState;
  readonly retryRegistry: () => void;
  readonly compare: CompareState;
  readonly dispatchCompare: (a: CompareAction) => void;
  readonly lastSearchHref: string;
  readonly storage: KeyValueStore | null | undefined;
}

export const SiteContext = createContext<Site | null>(null);
export function useSite(): Site {
  const s = useContext(SiteContext);
  if (s === null) throw new Error("SiteContext missing");
  return s;
}

export function failureText(o: ApiOutcome<unknown>): string {
  if (o.kind === "api_error") return o.error.message;
  if (o.kind === "network_error") {
    if (o.reason === "offline") return "You appear to be offline, or ValueScope could not be reached.";
    if (o.reason === "timeout") return "The request took too long.";
    if (o.reason === "bad_response") return "ValueScope sent a response that could not be understood.";
    return "The request was cancelled.";
  }
  return "The request could not be completed.";
}
