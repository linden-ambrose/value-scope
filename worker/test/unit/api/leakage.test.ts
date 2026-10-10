import { describe, expect, it } from "vitest";
import { API_ERROR_CODES } from "@valuescope/contracts";
import { PUBLIC_FIXTURES } from "../../fixtures/platform/public";
import { errorFixtures } from "../../fixtures/platform/public/errors";

// data-contracts.md section 1 rule 2 list, plus internal field names that must never reach public JSON.
const FORBIDDEN = [
  "brightdata", "bright_data", "snapshot_id", "dataset", "gd_", "fdcid", "foodnutrients", "nutriments", "gtinupc",
  "x-marketplace", "creators", "page_number", "rank_on_page", "bought_past_month",
  "provider_ref", "idempotency_key", "payload_json",
];
// Short internal names would false-positive on prose ("please"), so they are matched against JSON KEYS only.
const FORBIDDEN_KEY = /^(lease|owner)([_a-z]*)$|^(lease|owner)|_(lease|owner)(_|$)/i;

function keysOf(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) for (const x of v) keysOf(x, out);
  else if (typeof v === "object" && v !== null) {
    for (const [k, x] of Object.entries(v)) {
      out.push(k);
      keysOf(x, out);
    }
  }
  return out;
}

export function findLeaks(fixtures: Record<string, unknown>): string[] {
  const hits: string[] = [];
  for (const [name, f] of Object.entries(fixtures)) {
    const json = JSON.stringify(f).toLowerCase();
    for (const t of FORBIDDEN) if (json.includes(t)) hits.push(`${name}:${t}`);
    for (const k of keysOf(f)) if (FORBIDDEN_KEY.test(k)) hits.push(`${name}:key:${k}`);
  }
  return hits;
}

describe("public fixtures: no provider or internal leakage", () => {
  it("covers every endpoint shape and every error code", () => {
    const names = Object.keys(PUBLIC_FIXTURES);
    expect(names.length).toBeGreaterThanOrEqual(30);
    for (const code of API_ERROR_CODES) expect(names).toContain(`error_${code}`);
    for (const s of ["queued", "fetching", "enriching", "complete", "partial", "failed"]) {
      expect(names.some((n) => n.toLowerCase().includes(s))).toBe(true);
    }
  });
  it("contains no forbidden token", () => {
    expect(findLeaks(PUBLIC_FIXTURES)).toEqual([]);
  });
  it("the check can fail (injected leaking fixtures)", () => {
    expect(findLeaks({ ...PUBLIC_FIXTURES, leak: { search: { snapshot_id: "s_1" } } })).toEqual(["leak:snapshot_id"]);
    expect(findLeaks({ leak: { note: "from BrightData" } })).toEqual(["leak:brightdata"]);
    expect(findLeaks({ leak: { x: "gd_l7q7dkf244hwjntr0" } })).toEqual(["leak:gd_"]);
    expect(findLeaks({ leak: { lease_owner: "w1" } })).toEqual(["leak:key:lease_owner"]);
    expect(findLeaks({ leak: { owner: "w1" } })).toEqual(["leak:key:owner"]);
    expect(findLeaks({ ok: { message: "Please try again" } })).toEqual([]);
  });
  it("error fixtures use integers for statuses and ISO timestamps for retry metadata", () => {
    for (const [code, e] of Object.entries(errorFixtures)) {
      expect(Number.isInteger(e.status), code).toBe(true);
      const at = e.body.error.retry?.nextRetryAt;
      if (at) expect(at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    }
  });
  it("money in product fixtures is integer minor units", () => {
    const s = JSON.stringify(PUBLIC_FIXTURES["productDetail"]);
    for (const m of s.matchAll(/"amountMinor":(-?[0-9.]+)/g)) expect(Number.isInteger(Number(m[1]))).toBe(true);
  });
});
