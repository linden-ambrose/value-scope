// Reusable SearchProvider contract suite (M4 P2). Run against the Bright Data adapter (fake HttpClient transport) and the
// scriptable fake provider: both must behave identically at the SearchProvider boundary.
import { describe, expect, it } from "vitest";
import type { IdempotencyKey } from "@valuescope/contracts";
import { USAGE_UNITS, BUDGET_PERIOD_KINDS } from "@valuescope/contracts";
import { FETCH_STATUSES, PROVIDER_ERROR_KINDS } from "../../../../src/internal/enums";
import type { FetchPartResult, ProviderRunRef, SearchProvider, SearchRunRequest } from "../../../../src/internal/providers";

export interface ContractScenario {
  readonly bodies: readonly unknown[]; // raw provider-shaped entries the snapshot contains
  readonly pollsUntilReady: number;
  readonly start?: "ok" | "rate_limited" | "timeout" | "rejected" | "transport_throws";
  readonly terminal?: "ready" | "failed" | "canceled";
  readonly emptyPages?: readonly number[];
}
export interface ContractInstance {
  readonly provider: SearchProvider;
  readonly secrets: readonly string[]; // credential values that must never appear in any result
}
export type MakeProvider = (s: ContractScenario) => ContractInstance;

export const RETRY_AFTER_MS = 4000;
const live = { aborted: false };
const KEY = "idem_contract_key_000001" as IdempotencyKey;
export const req = (pages: number): SearchRunRequest => ({ marketplace: "US", query: "protein bar", pagesRequested: pages, idempotencyKey: KEY });

const ENTRIES: unknown[] = [
  { asin: "B0AAAAAAA1", name: "One", final_price: 19.99, currency: "USD", page_number: 1 },
  { asin: "B0AAAAAAA2", name: "Two", final_price: "$1,299.99", currency: "USD", page_number: 2 },
  "garbage",
  { asin: "B0AAAAAAA3", name: "Three", final_price: "0", currency: "USD" },
  { asin: "B0AAAAAAA1", name: "One again", final_price: 21.5, currency: "USD", page_number: 3 },
];

/** `emptyPagesSupported`: whether the provider can report an R6 empty-page proof (fake: models a future signal; Bright Data: no, U20). */
export function runSearchProviderContract(label: string, make: MakeProvider, emptyPagesSupported = true): void {
  const scenario = (over: Partial<ContractScenario> = {}): ContractScenario => ({ bodies: ENTRIES, pollsUntilReady: 0, ...over });
  const noSecret = (inst: ContractInstance, value: unknown): void => {
    const text = JSON.stringify(value);
    for (const s of inst.secrets) expect(text).not.toContain(s);
    expect(text).not.toContain("SECRET-LEAK-CHECK");
  };

  async function runToReady(inst: ContractInstance, pages: number, limit: number | null = null): Promise<{ run: ProviderRunRef; part: FetchPartResult }> {
    const s = await inst.provider.start(req(pages), live);
    if (!s.ok || s.value.kind !== "async") throw new Error("start failed");
    const run = s.value.run;
    for (let i = 0; i < 10; i++) {
      const p = await inst.provider.poll(run, live);
      if (!p.ok) throw new Error("poll failed");
      if (p.value.status === "ready") break;
    }
    const f = await inst.provider.fetchPart({ run, offset: 0, limit }, live);
    if (!f.ok) throw new Error("fetch failed");
    return { run, part: f.value };
  }

  describe(`SearchProvider contract: ${label}`, () => {
    it("exposes capabilities and a budget policy of the documented shape", () => {
      const { provider } = make(scenario());
      const c = provider.capabilities;
      expect(c.providerId).toBe(provider.id);
      expect(["async_snapshot", "synchronous"]).toContain(c.mode);
      expect(["page_count_prefix", "page_parameter", "cursor", "none"]).toContain(c.pagination);
      expect(c.supplies.nutritionLabels).not.toBe("yes"); // never assumed
      expect(USAGE_UNITS).toContain(c.budget.unit);
      expect(BUDGET_PERIOD_KINDS).toContain(c.budget.periodKind);
      expect(["ledger_hard_stop", "rate_limit_only"]).toContain(c.budget.enforcement);
      const e1 = c.budget.estimate(req(1));
      const e3 = c.budget.estimate(req(3));
      expect(Number.isInteger(e1) && e1 > 0).toBe(true);
      expect(e3).toBeGreaterThanOrEqual(e1);
      if (c.budget.allowance !== null) expect(c.budget.allowance).toBeGreaterThan(0);
    });

    it("start returns an async run reference owned by this provider", async () => {
      const inst = make(scenario());
      const s = await inst.provider.start(req(3), live);
      expect(s.ok).toBe(true);
      if (!s.ok || s.value.kind !== "async") return;
      expect(s.value.run.provider).toBe(inst.provider.id);
      expect(s.value.run.ref.length).toBeGreaterThan(0);
      noSecret(inst, s);
    });

    it("poll reports running until ready after N polls, only with known statuses", async () => {
      const inst = make(scenario({ pollsUntilReady: 2 }));
      const s = await inst.provider.start(req(3), live);
      if (!s.ok || s.value.kind !== "async") throw new Error("start");
      const seen: string[] = [];
      for (let i = 0; i < 3; i++) {
        const p = await inst.provider.poll(s.value.run, live);
        expect(p.ok).toBe(true);
        if (p.ok) {
          expect(FETCH_STATUSES).toContain(p.value.status);
          seen.push(p.value.status);
          noSecret(inst, p);
        }
      }
      expect(seen).toEqual(["running", "running", "ready"]);
    });

    it("maps failed and canceled terminal statuses", async () => {
      for (const terminal of ["failed", "canceled"] as const) {
        const inst = make(scenario({ terminal }));
        const s = await inst.provider.start(req(1), live);
        if (!s.ok || s.value.kind !== "async") throw new Error("start");
        const p = await inst.provider.poll(s.value.run, live);
        expect(p.ok && p.value.status).toBe(terminal);
      }
    });

    it("fetchPart counts ALL entries, drops non-objects, keeps order and duplicates", async () => {
      const inst = make(scenario());
      const { part } = await runToReady(inst, 3);
      expect(part.rawCount).toBe(5);
      expect(part.dropped).toBe(1);
      expect(part.records).toHaveLength(4);
      expect(part.records.map((r) => r.ordinal)).toEqual([0, 1, 3, 4]); // index in provider output, gaps preserved
      expect(part.records.map((r) => r.identity.asin)).toEqual(["B0AAAAAAA1", "B0AAAAAAA2", "B0AAAAAAA3", "B0AAAAAAA1"]);
      expect(part.hasMore).toBe(false);
      expect(part.emptyPages).toEqual([]); // ambiguous emptiness is never reported without a signal
      noSecret(inst, part);
    });

    it("attributes pages only from the provider page field", async () => {
      const { part } = await runToReady(make(scenario()), 3);
      expect(part.records.map((r) => [r.pageHint.page, r.pageHint.evidence])).toEqual([
        [1, "provider_page_field"], [2, "provider_page_field"], [null, "none"], [3, "provider_page_field"],
      ]);
    });

    it("single page request attributes every record to page 1 with single_page_request evidence", async () => {
      const { part } = await runToReady(make(scenario()), 1);
      expect(part.records.every((r) => r.pageHint.page === 1 && r.pageHint.evidence === "single_page_request")).toBe(true);
    });

    it("normalises price: verified, formatted, and non-positive as missing", async () => {
      const { part } = await runToReady(make(scenario()), 3);
      const [a, b, c] = part.records;
      expect(a?.offer.price).toMatchObject({ state: "verified", value: { amountMinor: 1999, currency: "USD" } });
      expect(b?.offer.price).toMatchObject({ state: "verified", value: { amountMinor: 129999 } });
      expect(c?.offer.price.state).toBe("missing");
    });

    it("pages with offset and limit; hasMore only while entries remain", async () => {
      const inst = make(scenario());
      const s = await inst.provider.start(req(3), live);
      if (!s.ok || s.value.kind !== "async") throw new Error("start");
      const run = s.value.run;
      await inst.provider.poll(run, live);
      const p1 = await inst.provider.fetchPart({ run, offset: 0, limit: 2 }, live);
      const p2 = await inst.provider.fetchPart({ run, offset: 2, limit: 2 }, live);
      const p3 = await inst.provider.fetchPart({ run, offset: 4, limit: null }, live);
      if (!p1.ok || !p2.ok || !p3.ok) throw new Error("fetch");
      expect([p1.value.rawCount, p1.value.hasMore]).toEqual([2, true]);
      expect([p2.value.rawCount, p2.value.hasMore, p2.value.dropped]).toEqual([2, true, 1]);
      expect([p3.value.rawCount, p3.value.hasMore]).toEqual([1, false]);
      expect(p2.value.records[0]?.ordinal).toBe(3);
    });

    it("start 429 is rate_limited with retryAfterMs", async () => {
      const inst = make(scenario({ start: "rate_limited" }));
      const s = await inst.provider.start(req(3), live);
      expect(s.ok).toBe(false);
      if (s.ok) return;
      expect(s.error.kind).toBe("rate_limited");
      expect(s.error.retryAfterMs).toBe(RETRY_AFTER_MS);
      expect(PROVIDER_ERROR_KINDS).toContain(s.error.kind);
    });

    it("a timeout or throwing transport on start is outcome_unknown, never a rejection", async () => {
      for (const start of ["timeout", "transport_throws"] as const) {
        const inst = make(scenario({ start }));
        const s = await inst.provider.start(req(3), live);
        expect(s.ok).toBe(false);
        if (!s.ok) {
          expect(s.error.kind).toBe("outcome_unknown");
          noSecret(inst, s);
        }
      }
    });

    it("a trigger proven refused (4xx before acceptance) is permanent", async () => {
      const s = await make(scenario({ start: "rejected" })).provider.start(req(3), live);
      expect(s.ok).toBe(false);
      if (!s.ok) expect(s.error.kind).toBe("permanent");
    });

    it("an unknown run reference is a permanent error, not a throw", async () => {
      const { provider } = make(scenario());
      const bad: ProviderRunRef = { provider: provider.id, ref: "no such run!!" };
      const p = await provider.poll(bad, live);
      const f = await provider.fetchPart({ run: bad, offset: 0, limit: null }, live);
      expect(p.ok).toBe(false);
      expect(f.ok).toBe(false);
    });

    it(emptyPagesSupported ? "an explicit empty-page signal is reported on the final part only" : "an empty-page signal in the response is never reported (unsupported)", async () => {
      const inst = make(scenario({ bodies: [{ asin: "B0AAAAAAA1", name: "One", final_price: 5, currency: "USD", page_number: 1 }], emptyPages: [3] }));
      const s = await inst.provider.start(req(3), live);
      if (!s.ok || s.value.kind !== "async") throw new Error("start");
      await inst.provider.poll(s.value.run, live);
      const f = await inst.provider.fetchPart({ run: s.value.run, offset: 0, limit: null }, live);
      expect(f.ok && f.value.emptyPages).toEqual(emptyPagesSupported ? [3] : []);
    });
  });
}
