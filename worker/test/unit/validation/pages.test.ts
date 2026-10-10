import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PAGE_EVIDENCE_KINDS, PAGE_STATES } from "@valuescope/contracts";
import { isAllowedStateEvidence, validatePageFetchState, validatePaginationEvidence } from "../../../src/internal/validate-pages";

const SID = "srch_abcdefghij0123456789";
const SNAP = "snap_abcdefghij0123456789";

const ps = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  searchId: SID, page: 1, state: "fetched_with_results", recordCount: 3, evidenceKind: "provider_page_field",
  fetchedAt: 1000, expiresAt: 2000, snapshotRef: SNAP, ...patch,
});
const ev = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  pagesRequested: 3, pagesAttributable: 2, evidenceKind: "provider_page_field", unattributedRecordCount: 0,
  perPageRecordCounts: [4, 2, 0], fetchedAt: 1000, snapshotRef: SNAP, ...patch,
});
const rs = (r: { ok: boolean; reason?: string; field?: string }): string => (r.ok ? "OK" : `${r.reason}${r.field ? "@" + r.field : ""}`);
const without = (b: Record<string, unknown>, k: string): Record<string, unknown> => {
  const c = { ...b };
  delete c[k];
  return c;
};

describe("state x evidence matrix", () => {
  const nonFetched = { fetchedAt: null, expiresAt: null, recordCount: 0, snapshotRef: null };
  const full = (state: string, evidenceKind: string): Record<string, unknown> => {
    if (state === "fetched_with_results") return ps({ state, evidenceKind });
    if (state === "fetched_empty") return ps({ state, evidenceKind, recordCount: 0 });
    return ps({ state, evidenceKind, ...nonFetched });
  };
  it("classifies every pair; verdict matches isAllowedStateEvidence", () => {
    const table: string[] = [];
    for (const s of PAGE_STATES) for (const e of PAGE_EVIDENCE_KINDS) {
      const r = validatePageFetchState(full(s, e));
      table.push(`${s}|${e}|${rs(r)}`);
      expect(r.ok).toBe(isAllowedStateEvidence(s, e));
    }
    expect(table).toEqual([
      "never_fetched|provider_page_field|inconsistent@evidenceKind",
      "never_fetched|single_page_request|inconsistent@evidenceKind",
      "never_fetched|none|OK",
      "fetched_with_results|provider_page_field|OK",
      "fetched_with_results|single_page_request|OK",
      "fetched_with_results|none|inconsistent@evidenceKind",
      "fetched_empty|provider_page_field|OK",
      "fetched_empty|single_page_request|OK",
      "fetched_empty|none|inconsistent@evidenceKind",
      "failed|provider_page_field|inconsistent@evidenceKind",
      "failed|single_page_request|inconsistent@evidenceKind",
      "failed|none|OK",
      "incomplete|provider_page_field|inconsistent@evidenceKind",
      "incomplete|single_page_request|inconsistent@evidenceKind",
      "incomplete|none|OK",
      "attribution_unknown|provider_page_field|inconsistent@evidenceKind",
      "attribution_unknown|single_page_request|inconsistent@evidenceKind",
      "attribution_unknown|none|OK",
    ]);
  });
  it("accepted pairs are a subset of what migration 0001 CHECKs allow", () => {
    const sql = readFileSync("migrations/0001_init.sql", "utf8");
    const m = /CREATE TABLE page_fetch_state \(([\s\S]*?)\) WITHOUT ROWID;/.exec(sql);
    expect(m).not.toBeNull();
    const body = m?.[1] ?? "";
    const required = new Map<string, string[]>();
    for (const c of body.matchAll(/CHECK \(state <> '(\w+)' OR evidence_kind IN \(([^)]*)\)\)/g)) {
      required.set(c[1] ?? "", [...(c[2] ?? "").matchAll(/'(\w+)'/g)].map((x) => x[1] ?? ""));
    }
    expect([...required.keys()].sort()).toEqual(["fetched_empty", "fetched_with_results"]);
    for (const s of PAGE_STATES) for (const e of PAGE_EVIDENCE_KINDS) {
      const sqlOk = required.get(s)?.includes(e) ?? true;
      if (isAllowedStateEvidence(s, e)) expect(sqlOk, `${s}/${e}`).toBe(true);
    }
    // SQL also forces fetched_at NULL for non-fetched states and NOT NULL fetched_at/expires_at for fetched states.
    expect(body).toContain("state IN ('fetched_with_results','fetched_empty') OR fetched_at IS NULL");
    expect(body).toContain("fetched_at IS NOT NULL AND expires_at IS NOT NULL");
    expect(body).toContain("page BETWEEN 1 AND 5");
  });
});

describe("validatePageFetchState", () => {
  it("accepts valid rows", () => {
    expect(rs(validatePageFetchState(ps()))).toBe("OK");
    expect(rs(validatePageFetchState(ps({ state: "fetched_empty", evidenceKind: "single_page_request", recordCount: 0 })))).toBe("OK");
    expect(rs(validatePageFetchState(ps({ page: 5 })))).toBe("OK");
    expect(rs(validatePageFetchState(ps({ state: "incomplete", evidenceKind: "none", fetchedAt: null, expiresAt: null, snapshotRef: null, recordCount: 2 })))).toBe("OK");
  });
  const bad: [string, unknown, string][] = [
    ["page 0", ps({ page: 0 }), "out_of_range@page"],
    ["page 6", ps({ page: 6 }), "out_of_range@page"],
    ["page float", ps({ page: 1.5 }), "wrong_type@page"],
    ["page string", ps({ page: "1" }), "wrong_type@page"],
    ["state bad", ps({ state: "ok" }), "invalid_enum@state"],
    ["evidence bad", ps({ evidenceKind: "url_marker" }), "invalid_enum@evidenceKind"],
    ["recordCount negative", ps({ recordCount: -1 }), "out_of_range@recordCount"],
    ["recordCount NaN", ps({ recordCount: NaN }), "wrong_type@recordCount"],
    ["recordCount unsafe", ps({ recordCount: 2 ** 60 }), "wrong_type@recordCount"],
    ["results with 0 rows", ps({ recordCount: 0 }), "inconsistent@recordCount"],
    ["empty with rows", ps({ state: "fetched_empty", evidenceKind: "single_page_request", recordCount: 1 }), "inconsistent@recordCount"],
    ["failed with rows", ps({ state: "failed", evidenceKind: "none", fetchedAt: null, expiresAt: null, recordCount: 1 }), "inconsistent@recordCount"],
    ["fetchedAt null on results", ps({ fetchedAt: null }), "inconsistent@fetchedAt"],
    ["expiresAt null on results", ps({ expiresAt: null }), "inconsistent@expiresAt"],
    ["expires before fetched", ps({ expiresAt: 5 }), "inconsistent@expiresAt"],
    ["fetchedAt set on failed", ps({ state: "failed", evidenceKind: "none", recordCount: 0 }), "inconsistent@fetchedAt"],
    ["single_page on page 2", ps({ evidenceKind: "single_page_request", page: 2 }), "inconsistent@page"],
    ["attribution_unknown + provider field", ps({ state: "attribution_unknown", evidenceKind: "provider_page_field", fetchedAt: null, expiresAt: null, recordCount: 0 }), "inconsistent@evidenceKind"],
    ["snapshotRef bad", ps({ snapshotRef: "x" }), "invalid_id@snapshotRef"],
    ["snapshotRef missing", without(ps(), "snapshotRef"), "missing_field@snapshotRef"],
    ["searchId bad", ps({ searchId: "x" }), "invalid_id@searchId"],
    ["fetchedAt string", ps({ fetchedAt: "1" }), "wrong_type@fetchedAt"],
    ["fetchedAt negative", ps({ fetchedAt: -1 }), "out_of_range@fetchedAt"],
    ["unknown key", ps({ extra: 1 }), "unknown_key"],
    ["array", [], "not_an_object"],
    ["null", null, "not_an_object"],
  ];
  it.each(bad)("rejects %s", (_n, input, expected) => {
    expect(rs(validatePageFetchState(input))).toBe(expected);
  });
});

describe("validatePaginationEvidence", () => {
  it("accepts R1, R2, R3, R4, R5 and R6-style evidence", () => {
    const ok: Record<string, unknown>[] = [
      ev({ pagesRequested: 1, pagesAttributable: 1, evidenceKind: "single_page_request", perPageRecordCounts: [10] }), // R1
      ev({ pagesRequested: 1, pagesAttributable: 1, evidenceKind: "single_page_request", perPageRecordCounts: [0] }), // R2
      ev(), // R3
      ev({ unattributedRecordCount: 3 }), // R4
      ev({ pagesAttributable: 0, evidenceKind: "none", unattributedRecordCount: 9, perPageRecordCounts: [0, 0, 0] }), // R5
      ev({ pagesAttributable: 0, evidenceKind: "none", perPageRecordCounts: [0, 0, 0] }), // multi-page empty snapshot
      ev({ pagesAttributable: 3, perPageRecordCounts: [4, 2, 0] }), // R6 page 3 proven empty
    ];
    ok.forEach((o) => expect(rs(validatePaginationEvidence(o))).toBe("OK"));
  });
  const bad: [string, unknown, string][] = [
    ["pagesRequested 0", ev({ pagesRequested: 0, perPageRecordCounts: [] }), "out_of_range@pagesRequested"],
    ["pagesRequested 6", ev({ pagesRequested: 6, perPageRecordCounts: [1, 1, 1, 1, 1, 1] }), "out_of_range@pagesRequested"],
    ["attributable > requested", ev({ pagesAttributable: 4 }), "out_of_range@pagesAttributable"],
    ["attributable negative", ev({ pagesAttributable: -1 }), "out_of_range@pagesAttributable"],
    ["counts length short", ev({ perPageRecordCounts: [1, 1] }), "out_of_range@perPageRecordCounts"],
    ["counts length long", ev({ perPageRecordCounts: [1, 1, 1, 1] }), "out_of_range@perPageRecordCounts"],
    ["counts not array", ev({ perPageRecordCounts: "x" }), "wrong_type@perPageRecordCounts"],
    ["counts negative", ev({ perPageRecordCounts: [1, -1, 0] }), "out_of_range@perPageRecordCounts[1]"],
    ["counts float", ev({ perPageRecordCounts: [1, 0.5, 0] }), "wrong_type@perPageRecordCounts[1]"],
    ["counts NaN", ev({ perPageRecordCounts: [1, NaN, 0] }), "wrong_type@perPageRecordCounts[1]"],
    ["unattributed negative", ev({ unattributedRecordCount: -1 }), "out_of_range@unattributedRecordCount"],
    ["unattributed float", ev({ unattributedRecordCount: 0.5 }), "wrong_type@unattributedRecordCount"],
    ["rows on more pages than attributable", ev({ pagesAttributable: 1, perPageRecordCounts: [1, 1, 0] }), "inconsistent@pagesAttributable"],
    ["none with rows", ev({ evidenceKind: "none", pagesAttributable: 0, perPageRecordCounts: [1, 0, 0] }), "inconsistent@pagesAttributable"],
    ["none with attributable pages", ev({ evidenceKind: "none", perPageRecordCounts: [0, 0, 0] }), "inconsistent@evidenceKind"],
    ["evidence but nothing attributable", ev({ pagesAttributable: 0, perPageRecordCounts: [0, 0, 0] }), "inconsistent@pagesAttributable"],
    ["single_page with 3 pages", ev({ evidenceKind: "single_page_request" }), "inconsistent@pagesRequested"],
    ["single_page with unattributed", ev({ pagesRequested: 1, pagesAttributable: 1, evidenceKind: "single_page_request", perPageRecordCounts: [1], unattributedRecordCount: 1 }), "inconsistent@unattributedRecordCount"],
    ["single_page not attributable", ev({ pagesRequested: 1, pagesAttributable: 0, evidenceKind: "single_page_request", perPageRecordCounts: [0] }), "inconsistent@pagesAttributable"],
    ["evidence bad enum", ev({ evidenceKind: "url_marker" }), "invalid_enum@evidenceKind"],
    ["snapshotRef bad", ev({ snapshotRef: "snap_x" }), "invalid_id@snapshotRef"],
    ["fetchedAt missing", without(ev(), "fetchedAt"), "missing_field@fetchedAt"],
    ["fetchedAt null", ev({ fetchedAt: null }), "wrong_type@fetchedAt"],
    ["unknown key", ev({ x: 1 }), "unknown_key"],
    ["string", "x", "not_an_object"],
    ["1 page, evidence none", ev({ pagesRequested: 1, pagesAttributable: 0, evidenceKind: "none", perPageRecordCounts: [0] }), "inconsistent@evidenceKind"],
    ["1 page, evidence none, unattributed 3", ev({ pagesRequested: 1, pagesAttributable: 0, evidenceKind: "none", unattributedRecordCount: 3, perPageRecordCounts: [0] }), "inconsistent@evidenceKind"],
    ["1 page, provider_page_field", ev({ pagesRequested: 1, pagesAttributable: 1, evidenceKind: "provider_page_field", perPageRecordCounts: [2] }), "inconsistent@evidenceKind"],
  ];
  it.each(bad)("rejects %s", (_n, input, expected) => {
    expect(rs(validatePaginationEvidence(input))).toBe(expected);
  });
});

describe("never throws", () => {
  class Foo {}
  let deep: unknown = 1;
  for (let i = 0; i < 20000; i++) deep = { a: deep };
  const protoThrower = new Proxy({}, { getPrototypeOf() { throw new Error("x"); } });
  it("Proxy with throwing getPrototypeOf returns not_an_object", () => {
    expect(rs(validatePageFetchState(protoThrower))).toBe("not_an_object");
    expect(rs(validatePaginationEvidence(protoThrower))).toBe("not_an_object");
  });
  const thrower = new Proxy({}, { ownKeys() { throw new Error("x"); }, getPrototypeOf() { throw new Error("x"); } });
  const values: unknown[] = [
    null, undefined, 0, NaN, Infinity, -1, "", "x", true, Symbol("s"), 1n, () => 1, [], [[]], {}, new Map(), new Date(),
    new Foo(), Object.create(null), JSON.parse('{"__proto__":{"a":1}}'), deep, [deep], thrower,
    { get page() { throw new Error("getter"); } },
    ps({ page: deep }), ev({ perPageRecordCounts: deep }), ps({ searchId: { toString() { throw new Error("t"); } } }),
  ];
  it.each(values.map((v, i) => [i, v] as [number, unknown]))("value #%i", (_i, v) => {
    expect(() => validatePageFetchState(v)).not.toThrow();
    expect(() => validatePaginationEvidence(v)).not.toThrow();
    expect(validatePageFetchState(v).ok).toBe(false);
    expect(validatePaginationEvidence(v).ok).toBe(false);
  });
});

describe("pinned current behaviour", () => {
  it("pagesAttributable vs empty pages is NOT cross-checked here (accepted by this validator, to be caught by the derivePageStates/consumer cross-check, M2)", () => {
    expect(rs(validatePaginationEvidence(ev({ pagesRequested: 5, pagesAttributable: 5, evidenceKind: "provider_page_field", perPageRecordCounts: [1, 0, 0, 0, 0] })))).toBe("OK");
  });
  it("incomplete keeps persisted rows (queue-lifecycle ingest_failed, rule R8): recordCount > 0 accepted", () => {
    expect(rs(validatePageFetchState(ps({ state: "incomplete", evidenceKind: "none", fetchedAt: null, expiresAt: null, recordCount: 7 })))).toBe("OK");
  });
  it("expiresAt on non-fetched states is accepted (docs silent, SQL allows it)", () => {
    expect(rs(validatePageFetchState(ps({ state: "failed", evidenceKind: "none", fetchedAt: null, expiresAt: 5, recordCount: 0 })))).toBe("OK");
  });
});
