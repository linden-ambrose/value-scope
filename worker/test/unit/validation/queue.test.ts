import { describe, expect, it } from "vitest";
import { validateQueueMessage } from "../../../src/internal/validate-queue";

const SID = "srch_abcdefghij0123456789";
const JID = "job_abcdefghij0123456789";
const P1 = "asin:US:B0ABC12345";
const P2 = "url:US:" + "a".repeat(64);

const search = (): Record<string, unknown> => ({
  v: 1, type: "search.advance", messageId: "m1", idempotencyKey: `search.advance:${JID}`, enqueuedAt: 1000,
  origin: "api", traceId: "t1", resend: 0, jobId: JID, searchId: SID, stage: "poll",
});
const nutr = (): Record<string, unknown> => ({
  v: 1, type: "nutrition.lookup", messageId: "m2", idempotencyKey: `nutrition.lookup:${SID}:0:1`, enqueuedAt: 0,
  origin: "consumer", traceId: "t2", resend: 0, searchId: SID, productIds: [P1, P2], round: 1,
});
const with_ = (b: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> => ({ ...b, ...patch });
const without = (b: Record<string, unknown>, k: string): Record<string, unknown> => {
  const c = { ...b };
  delete c[k];
  return c;
};
const reason = (x: unknown): string => {
  const r = validateQueueMessage(x);
  return r.ok ? "OK" : r.reason + (r.field ? `@${r.field}` : "");
};

describe("validateQueueMessage valid", () => {
  it("accepts search.advance and nutrition.lookup", () => {
    expect(validateQueueMessage(search()).ok).toBe(true);
    expect(validateQueueMessage(nutr()).ok).toBe(true);
  });
  it("accepts sweeper nutrition (null searchId, 'sweep' key) and resend bound 5", () => {
    expect(reason(with_(nutr(), { searchId: null, idempotencyKey: "nutrition.lookup:sweep:3:2", round: 2, origin: "sweeper" }))).toBe("OK");
    expect(reason(with_(search(), { resend: 5 }))).toBe("OK");
  });
  it("accepts every documented ProductId kind", () => {
    const ids = [P1, P2, "raw:US:" + "0".repeat(64), `unidentified:US:${SID}:12`];
    expect(reason(with_(nutr(), { productIds: ids }))).toBe("OK");
  });
  it("returns a fresh productIds array", () => {
    const m = nutr();
    const r = validateQueueMessage(m);
    expect(r.ok && r.value.type === "nutrition.lookup" && r.value.productIds !== m["productIds"]).toBe(true);
  });
});

const cases: [string, unknown, string][] = [
  ["v=0", with_(search(), { v: 0 }), "unsupported_version@v"],
  ["v=2", with_(search(), { v: 2 }), "unsupported_version@v"],
  ["v='1'", with_(search(), { v: "1" }), "unsupported_version@v"],
  ["v=null", with_(search(), { v: null }), "unsupported_version@v"],
  ["v missing", without(search(), "v"), "missing_field@v"],
  ["type missing", without(search(), "type"), "missing_field@type"],
  ["type number", with_(search(), { type: 5 }), "wrong_type@type"],
  ["unknown type", with_(search(), { type: "search.other" }), "unknown_type@type"],
  ["unknown key", with_(search(), { extra: 1 }), "unknown_key"],
  ["nutrition key on search", with_(search(), { round: 1 }), "unknown_key"],
  ["messageId empty", with_(search(), { messageId: "" }), "out_of_range@messageId"],
  ["messageId long", with_(search(), { messageId: "x".repeat(129) }), "out_of_range@messageId"],
  ["messageId number", with_(search(), { messageId: 1 }), "wrong_type@messageId"],
  ["traceId long", with_(search(), { traceId: "x".repeat(129) }), "out_of_range@traceId"],
  ["traceId missing", without(search(), "traceId"), "missing_field@traceId"],
  ["enqueuedAt negative", with_(search(), { enqueuedAt: -1 }), "out_of_range@enqueuedAt"],
  ["enqueuedAt float", with_(search(), { enqueuedAt: 1.5 }), "wrong_type@enqueuedAt"],
  ["enqueuedAt NaN", with_(search(), { enqueuedAt: NaN }), "wrong_type@enqueuedAt"],
  ["enqueuedAt Infinity", with_(search(), { enqueuedAt: Infinity }), "wrong_type@enqueuedAt"],
  ["enqueuedAt string", with_(search(), { enqueuedAt: "1" }), "wrong_type@enqueuedAt"],
  ["origin bad", with_(search(), { origin: "cron" }), "invalid_enum@origin"],
  ["origin missing", without(search(), "origin"), "missing_field@origin"],
  ["resend bound+1", with_(search(), { resend: 6 }), "out_of_range@resend"],
  ["resend negative", with_(search(), { resend: -1 }), "out_of_range@resend"],
  ["resend float", with_(search(), { resend: 1.5 }), "wrong_type@resend"],
  ["resend missing", without(search(), "resend"), "missing_field@resend"],
  ["nutrition resend 1", with_(nutr(), { resend: 1 }), "out_of_range@resend"],
  ["jobId bad", with_(search(), { jobId: "job_short" }), "invalid_id@jobId"],
  ["jobId is searchId", with_(search(), { jobId: SID }), "invalid_id@jobId"],
  ["jobId missing", without(search(), "jobId"), "missing_field@jobId"],
  ["searchId bad", with_(search(), { searchId: "x" }), "invalid_id@searchId"],
  ["searchId null on search", with_(search(), { searchId: null }), "wrong_type@searchId"],
  ["stage bad", with_(search(), { stage: "done" }), "invalid_enum@stage"],
  ["stage missing", without(search(), "stage"), "missing_field@stage"],
  ["search key wrong prefix", with_(search(), { idempotencyKey: `search_fetch:${JID}` }), "invalid_idempotency_key@idempotencyKey"],
  ["search key other job", with_(search(), { idempotencyKey: "search.advance:job_zzzzzzzzzzzzzzzzzzzz" }), "invalid_idempotency_key@idempotencyKey"],
  ["search key trailing", with_(search(), { idempotencyKey: `search.advance:${JID}:` }), "invalid_idempotency_key@idempotencyKey"],
  ["key huge", with_(search(), { idempotencyKey: "k".repeat(300) }), "invalid_idempotency_key@idempotencyKey"],
  ["key not string", with_(search(), { idempotencyKey: 1 }), "wrong_type@idempotencyKey"],
  ["key missing", without(search(), "idempotencyKey"), "missing_field@idempotencyKey"],
  ["nutr key other search", with_(nutr(), { idempotencyKey: "nutrition.lookup:srch_zzzzzzzzzzzzzzzzzzzz:0:1" }), "invalid_idempotency_key@idempotencyKey"],
  ["nutr key round mismatch", with_(nutr(), { idempotencyKey: `nutrition.lookup:${SID}:0:2` }), "invalid_idempotency_key@idempotencyKey"],
  ["nutr key sweep but searchId set", with_(nutr(), { idempotencyKey: "nutrition.lookup:sweep:0:1" }), "invalid_idempotency_key@idempotencyKey"],
  ["nutr key searchId but null", with_(nutr(), { searchId: null }), "invalid_idempotency_key@idempotencyKey"],
  ["nutr key batch negative", with_(nutr(), { idempotencyKey: `nutrition.lookup:${SID}:-1:1` }), "invalid_idempotency_key@idempotencyKey"],
  ["nutr key batch leading zero", with_(nutr(), { idempotencyKey: `nutrition.lookup:${SID}:01:1` }), "invalid_idempotency_key@idempotencyKey"],
  ["nutr key batch missing", with_(nutr(), { idempotencyKey: `nutrition.lookup:${SID}:1` }), "invalid_idempotency_key@idempotencyKey"],
  ["nutr key extra part", with_(nutr(), { idempotencyKey: `nutrition.lookup:${SID}:0:1:9` }), "invalid_idempotency_key@idempotencyKey"],
  ["nutr key search.advance prefix", with_(nutr(), { idempotencyKey: `search.advance:${JID}` }), "invalid_idempotency_key@idempotencyKey"],
  ["productIds empty", with_(nutr(), { productIds: [] }), "out_of_range@productIds"],
  ["productIds 6", with_(nutr(), { productIds: [1, 2, 3, 4, 5, 6].map((i) => `asin:US:B0ABC1234${i}`) }), "out_of_range@productIds"],
  ["productIds dup", with_(nutr(), { productIds: [P1, P2, P1] }), "duplicate_items@productIds[2]"],
  ["productIds not array", with_(nutr(), { productIds: P1 }), "wrong_type@productIds"],
  ["productIds missing", without(nutr(), "productIds"), "missing_field@productIds"],
  ["productIds item number", with_(nutr(), { productIds: [1] }), "wrong_type@productIds[0]"],
  ["productIds item bad", with_(nutr(), { productIds: ["asin:US:short"] }), "invalid_id@productIds[0]"],
  ["productIds item lowercase mkt", with_(nutr(), { productIds: ["asin:us:B0ABC12345"] }), "invalid_id@productIds[0]"],
  ["productIds item huge", with_(nutr(), { productIds: ["a".repeat(100000)] }), "invalid_id@productIds[0]"],
  ["productIds dup differing in case (id regex, not duplicate_items)", with_(nutr(), { productIds: [P1, "asin:US:b0abc12345"] }), "invalid_id@productIds[1]"],
  ["round 0", with_(nutr(), { round: 0 }), "out_of_range@round"],
  ["round float", with_(nutr(), { round: 1.5 }), "wrong_type@round"],
  ["round string", with_(nutr(), { round: "1" }), "wrong_type@round"],
  ["round missing", without(nutr(), "round"), "missing_field@round"],
  ["nutr searchId missing", without(nutr(), "searchId"), "missing_field@searchId"],
  ["nutr searchId bad", with_(nutr(), { searchId: "srch_x" }), "invalid_id@searchId"],
  ["nutr searchId undefined", with_(nutr(), { searchId: undefined }), "wrong_type@searchId"],
];

describe("validateQueueMessage rejects", () => {
  it.each(cases)("%s", (_n, input, expected) => {
    expect(reason(input)).toBe(expected);
  });
});

describe("hostile and non-plain input", () => {
  class Foo { v = 1; }
  const protoPayload = JSON.parse(`{"__proto__":{"x":1},"v":1,"type":"search.advance"}`) as unknown;
  const ctorPayload = with_(search(), { constructor: { prototype: {} } });
  const hostile: [string, unknown][] = [
    ["null", null], ["undefined", undefined], ["number", 1], ["NaN", NaN], ["string", "x"], ["bool", true],
    ["symbol", Symbol("s")], ["bigint", 1n], ["function", () => 1], ["array", [search()]], ["empty array", []],
    ["Map", new Map()], ["Date", new Date()], ["class instance", new Foo()], ["Object.create(proto)", Object.create({ v: 1 }) as unknown],
    ["proxy throwing", new Proxy({}, { ownKeys() { throw new Error("boom"); }, getPrototypeOf() { throw new Error("boom"); } })],
    ["empty object", {}],
  ];
  it.each(hostile)("%s is rejected without throwing", (_n, input) => {
    expect(() => validateQueueMessage(input)).not.toThrow();
    expect(validateQueueMessage(input).ok).toBe(false);
  });
  it("Proxy with throwing getPrototypeOf returns not_an_object", () => {
    expect(reason(new Proxy({}, { getPrototypeOf() { throw new Error("x"); } }))).toBe("not_an_object");
  });
  it("non-objects report not_an_object", () => {
    for (const x of [null, 1, "s", [], new Map(), new Date(), new Foo()]) expect(reason(x)).toBe("not_an_object");
  });
  it("prototype-pollution keys are unknown keys", () => {
    expect(reason(protoPayload)).toBe("unknown_key");
    expect(reason(with_(JSON.parse(`{"__proto__":{"a":1}}`) as Record<string, unknown>, search()))).toBe("unknown_key");
    expect(reason(ctorPayload)).toBe("unknown_key");
    expect(({} as Record<string, unknown>)["x"]).toBeUndefined();
  });
  it("errors never echo input values", () => {
    const secret = "SECRET-VALUE-123";
    for (const patch of [{ messageId: 5, traceId: secret }, { origin: secret }, { stage: secret }, { jobId: secret }, { idempotencyKey: secret }, { type: secret }, { [secret]: 1 }]) {
      expect(JSON.stringify(validateQueueMessage(with_(search(), patch)))).not.toContain(secret);
    }
  });
  it("deeply nested garbage does not throw", () => {
    let deep: unknown = "x";
    for (let i = 0; i < 20000; i++) deep = [deep];
    const nested: Record<string, unknown> = { a: { b: { c: deep } } };
    expect(() => validateQueueMessage(nested)).not.toThrow();
    expect(() => validateQueueMessage(with_(nutr(), { productIds: deep }))).not.toThrow();
    expect(validateQueueMessage(with_(nutr(), { productIds: deep })).ok).toBe(false);
  });
});
