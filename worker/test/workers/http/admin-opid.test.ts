// M6 closeout D: a reused admin opId whose canonical request meaning differs is refused (seed), with no write and no echo.
import { beforeEach, describe, expect, it } from "vitest";
import type { AdminBudgetSummary } from "@valuescope/contracts";
import { DbError } from "../../../src/db/core";
import { seed } from "../../../src/db/ledger";
import { createReadRepo, LEDGER_OPERATION_SQL } from "../../../src/db/read";
import { requestDigest } from "../../../src/http/handlers-admin";
import { countingDb } from "../../../src/stages/statements";
import { adminHarness, json, TOKEN } from "./admin-fixtures";
import { openPeriod, rawDb, resetDb, rows, T0 } from "./http-fixtures";
import type { EpochMs } from "@valuescope/contracts";

const PK = "2033-04";
type Op = { changed: boolean; budget: AdminBudgetSummary };
type Err = { error: { code: string; details?: { field: string; problem: string }[] } };
const ledgerRows = () => rows("SELECT entry_id, kind, state, units_consumed, units_adjust, reason FROM budget_ledger WHERE provider = 'fake' ORDER BY entry_id");
const NOTE_CANARY = "NOTE-CANARY-xyz";

beforeEach(async () => {
  await resetDb();
  await openPeriod();
});

describe("db/read readLedgerOperation", () => {
  it("one PK read; null when absent; returns only state + reason", async () => {
    const c = countingDb(rawDb);
    const repo = createReadRepo(c.db, "fake");
    expect(await repo.readLedgerOperation("fake", PK, "seed:none")).toBeNull();
    await seed({ db: rawDb, clock: { now: () => T0 as EpochMs } }, "fake", PK, "k1", 5, "d:0123456789abcdef:hello");
    const before = c.count();
    expect(await repo.readLedgerOperation("fake", PK, "seed:k1")).toEqual({ state: "reconciled", reason: "d:0123456789abcdef:hello" });
    expect(c.count() - before).toBe(1);
    expect(LEDGER_OPERATION_SQL).toMatch(/WHERE provider = \?1 AND period_key = \?2 AND entry_id = \?3$/);
  });

  it("strict: invalid inputs are invalid_input; an unknown state or non-text reason is corrupt_state", async () => {
    const repo = createReadRepo(rawDb, "fake");
    await expect(repo.readLedgerOperation("fake", "2033-13", "seed:x")).rejects.toMatchObject({ code: "invalid_input" });
    await expect(repo.readLedgerOperation("fake", PK, "")).rejects.toBeInstanceOf(DbError);
    const fake = (row: Record<string, unknown>) => ({ prepare: () => ({ bind: () => ({ first: async () => row }) }) }) as never;
    await expect(createReadRepo(fake({ state: "bogus", reason: null }), "fake").readLedgerOperation("fake", PK, "seed:x")).rejects.toMatchObject({ code: "corrupt_state" });
    await expect(createReadRepo(fake({ state: "reconciled", reason: 7 }), "fake").readLedgerOperation("fake", PK, "seed:x")).rejects.toMatchObject({ code: "corrupt_state" });
    expect(await createReadRepo(fake({ state: "reconciled", reason: null }), "fake").readLedgerOperation("fake", PK, "seed:x")).toEqual({ state: "reconciled", reason: null });
  });
});

describe("admin seed opId conflict", () => {
  const body = { opId: "seed-op-1", periodKey: PK, consumedExternally: 193, note: `prototype run ${NOTE_CANARY}` };

  it("digest: sorted-key canonical JSON without opId, 16 hex; key order and opId do not matter", async () => {
    const a = await requestDigest({ opId: "x", periodKey: PK, consumedExternally: 1, note: "n" });
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(await requestDigest({ note: "n", consumedExternally: 1, periodKey: PK, opId: "y" })).toBe(a);
    expect(await requestDigest({ opId: "x", periodKey: PK, consumedExternally: 2, note: "n" })).not.toBe(a);
  });

  it("exact replay => changed:false; stored reason carries the digest prefix within 100 chars", async () => {
    const h = adminHarness();
    const r1 = await json<Op>(await h.admin("/api/admin/budget/seed", { body }));
    expect(r1.changed).toBe(true);
    const stored = (await rows<{ reason: string }>("SELECT reason FROM budget_ledger WHERE entry_id = 'seed:seed-op-1'"))[0]!.reason;
    expect(stored).toMatch(/^d:[0-9a-f]{16}:prototype_run_NOTE-CANARY-xyz$/);
    expect(stored.length).toBeLessThanOrEqual(100);
    const before = await ledgerRows();
    expect(await json<Op>(await h.admin("/api/admin/budget/seed", { body }))).toEqual({ ...r1, changed: false });
    expect(await ledgerRows()).toEqual(before);
  });

  it.each([
    ["different amount", { consumedExternally: 194 }],
    ["different note", { note: "another note" }],
  ] as const)("same opId + %s => 400 opId reused_with_different_request, NO write, no echo", async (_n, change) => {
    const h = adminHarness();
    await h.admin("/api/admin/budget/seed", { body });
    const before = await ledgerRows();
    const res = await h.admin("/api/admin/budget/seed", { body: { ...body, ...change } });
    expect(res.status).toBe(400);
    const text = await res.text();
    const e = (JSON.parse(text) as Err).error;
    expect(e.code).toBe("invalid_request");
    expect(e.details).toEqual([{ field: "opId", problem: "reused_with_different_request" }]);
    expect(await ledgerRows()).toEqual(before);
    const everything = text + JSON.stringify(h.records) + JSON.stringify(h.alertsSeen);
    for (const s of [TOKEN, NOTE_CANARY, "prototype", "seed-op-1"]) expect(everything).not.toContain(s);
    expect(everything).not.toMatch(/[0-9a-f]{16}/);
  });

  it("A-B-A with distinct opIds still applies every operation", async () => {
    const h = adminHarness();
    const s = async (opId: string, n: number) => json<Op>(await h.admin("/api/admin/budget/seed", { body: { ...body, opId, consumedExternally: n } }));
    expect(await s("a1", 10)).toMatchObject({ changed: true, budget: { consumed: 10 } });
    expect(await s("b1", 20)).toMatchObject({ changed: true, budget: { consumed: 30 } });
    expect(await s("a2", 10)).toMatchObject({ changed: true, budget: { consumed: 40 } });
  });

  it("an existing seed entry without a stored digest cannot be verified => refused (fail closed), no write", async () => {
    await seed({ db: rawDb, clock: { now: () => T0 as EpochMs } }, "fake", PK, "legacy-op", 5, "legacy_note");
    const h = adminHarness();
    const before = await ledgerRows();
    const res = await h.admin("/api/admin/budget/seed", { body: { ...body, opId: "legacy-op", consumedExternally: 5, note: "legacy_note" } });
    expect(res.status).toBe(400);
    expect(await ledgerRows()).toEqual(before);
  });
});

describe("admin reconcile opId conflict", () => {
  it("lost insert race: the pre-check saw 'absent' but a different request already owns the opId => 400, nothing applied", async () => {
    const first = adminHarness();
    const r0 = await first.admin("/api/admin/budget/reconcile", { body: { opId: "race-1", periodKey: PK, remainingCredits: 900 } });
    expect(r0.status).toBe(200);
    const before = await ledgerRows();
    let hidden = false;
    const racing = new Proxy(rawDb, {
      get(t, k, r) {
        if (k !== "prepare") return Reflect.get(t, k, r);
        return (sql: string) => {
          const st = t.prepare(sql);
          if (sql !== LEDGER_OPERATION_SQL || hidden) return st;
          hidden = true; // the very first operation read answers "absent" (the concurrent writer had not landed yet)
          return { bind: () => ({ first: async () => null }) } as never;
        };
      },
    });
    const h = adminHarness({ db: racing as never });
    const res = await h.admin("/api/admin/budget/reconcile", { body: { opId: "race-1", periodKey: PK, remainingCredits: 700 } });
    expect(hidden).toBe(true);
    expect(res.status).toBe(400);
    expect(((await res.json()) as Err).error.details).toEqual([{ field: "opId", problem: "reused_with_different_request" }]);
    expect(await ledgerRows()).toEqual(before);
  });
});
