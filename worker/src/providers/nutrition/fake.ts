// Scriptable fake NutritionProvider for tests and local runs. No network, no clock dependence. Never used in production wiring.
import type { NutritionSource } from "@valuescope/contracts";
import type { CallBudget, NutritionCandidate, NutritionProvider, NutritionQuery, ProviderError, ProviderResult, ProviderSignal } from "../../internal/providers";
import { fail, perr } from "./common";

export type FakeNutritionStep =
  | { readonly kind: "matches"; readonly candidates: readonly NutritionCandidate[] }
  | { readonly kind: "no_match" }
  | { readonly kind: "error"; readonly error: ProviderError }
  | { readonly kind: "transient" }
  | { readonly kind: "rate_limited"; readonly retryAfterMs?: number | null }
  | { readonly kind: "invalid_payload" };

export interface FakeNutritionOptions {
  readonly source?: NutritionSource;
  /** Steps are consumed one per lookup; the last step repeats. Empty script => no_match. */
  readonly script?: readonly FakeNutritionStep[];
  /** Calls reserved per lookup (default 1). 0 models a no-budget provider. */
  readonly callsPerLookup?: number;
}

export interface FakeNutritionProvider extends NutritionProvider {
  readonly calls: readonly NutritionQuery[];
}

export function createFakeNutritionProvider(o: FakeNutritionOptions = {}): FakeNutritionProvider {
  const script = o.script ?? [];
  const per = o.callsPerLookup ?? 1;
  const calls: NutritionQuery[] = [];
  let i = 0;
  return {
    source: o.source ?? "usda_fdc",
    calls,
    async lookup(query: NutritionQuery, budget: CallBudget, signal: ProviderSignal): Promise<ProviderResult<readonly NutritionCandidate[]>> {
      if (signal.aborted === true) return fail("transient", "aborted");
      if (per > 0 && !(await budget.reserve(per))) return fail("rate_limited", "call_budget_exhausted");
      calls.push(query);
      const step: FakeNutritionStep = script[Math.min(i, script.length - 1)] ?? { kind: "no_match" };
      i++;
      switch (step.kind) {
        case "matches":
          return { ok: true, value: step.candidates };
        case "no_match":
          return { ok: true, value: [] };
        case "error":
          return { ok: false, error: step.error };
        case "transient":
          return { ok: false, error: perr("transient", "fake_transient") };
        case "rate_limited":
          return { ok: false, error: perr("rate_limited", "rate_limited", step.retryAfterMs ?? null, 429) };
        case "invalid_payload":
          return fail("invalid_payload", "fake_invalid_payload");
      }
    },
  };
}
