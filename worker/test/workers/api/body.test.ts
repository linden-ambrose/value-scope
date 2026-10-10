import { describe, expect, it } from "vitest";
import { readJsonBody } from "../../../src/api/body";

const enc = new TextEncoder();
const JSON_CT = { "content-type": "application/json" };
const req = (body: BodyInit | null, headers: Record<string, string> = JSON_CT) =>
  new Request("http://localhost/api/searches", { method: "POST", headers, body });

/** A JSON object body of exactly `n` bytes. */
function jsonOfSize(n: number): string {
  const head = '{"query":"';
  const tail = '"}';
  return head + "a".repeat(n - head.length - tail.length) + tail;
}

function chunked(chunks: Uint8Array[], onCancel?: () => void): ReadableStream<Uint8Array> {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(c) {
      if (i < chunks.length) c.enqueue(chunks[i++]!);
      else c.close();
    },
    cancel() {
      onCancel?.();
    },
  });
}

describe("readJsonBody", () => {
  it("accepts a normal body and charset parameter", async () => {
    expect(await readJsonBody(req('{"query":"whey"}'))).toEqual({ ok: true, value: { query: "whey" } });
    expect(await readJsonBody(req('{"a":1}', { "content-type": "Application/JSON; charset=UTF-8" }))).toEqual({ ok: true, value: { a: 1 } });
  });
  it("accepts exactly 2048 bytes and rejects 2049", async () => {
    expect(jsonOfSize(2048).length).toBe(2048);
    expect((await readJsonBody(req(jsonOfSize(2048)))).ok).toBe(true);
    expect(await readJsonBody(req(jsonOfSize(2049)))).toMatchObject({ ok: false, code: "payload_too_large" });
  });
  it("counts bytes, not characters (multibyte)", async () => {
    const head = '{"query":"';
    const tail = '"}';
    const pad = "é".repeat((2048 - head.length - tail.length) / 2); // 2 bytes each
    const exact = head + pad + tail;
    expect(enc.encode(exact).byteLength).toBe(2048);
    expect((await readJsonBody(req(exact))).ok).toBe(true);
    expect(await readJsonBody(req(head + pad + "é" + tail))).toMatchObject({ code: "payload_too_large" });
  });
  it("rejects a chunked body without Content-Length mid-stream and cancels the source", async () => {
    let cancelled = false;
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++;
        c.enqueue(enc.encode("x".repeat(1000)));
      },
      cancel() {
        cancelled = true;
      },
    });
    const r = new Request("http://localhost/api/searches", { method: "POST", headers: JSON_CT, body: stream, duplex: "half" } as RequestInit);
    expect(r.headers.get("content-length")).toBeNull();
    expect(await readJsonBody(r)).toMatchObject({ ok: false, code: "payload_too_large" });
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(10);
  });
  it("accepts a multi-chunk body whose total is within the cap", async () => {
    const parts = ['{"query"', ':"wh', 'ey"}'].map((s) => enc.encode(s));
    const r = new Request("http://localhost/x", { method: "POST", headers: JSON_CT, body: chunked(parts), duplex: "half" } as RequestInit);
    expect(await readJsonBody(r)).toEqual({ ok: true, value: { query: "whey" } });
  });
  it("rejects early on a large Content-Length without reading the body (deterministic stub)", async () => {
    const stub = {
      headers: new Headers({ "content-type": "application/json", "content-length": "3000" }),
      get body(): never {
        throw new Error("body must not be read");
      },
    } as unknown as Request;
    expect(await readJsonBody(stub)).toMatchObject({ ok: false, code: "payload_too_large" });
  });
  it("does not trust a false small Content-Length", async () => {
    const r = req(jsonOfSize(3000), { ...JSON_CT, "content-length": "10" });
    expect(await readJsonBody(r)).toMatchObject({ ok: false, code: "payload_too_large" });
  });
  it("rejects wrong or missing content type", async () => {
    for (const h of [{ "content-type": "text/plain" }, {}, { "content-type": "application/jsonx" }, { "content-type": "application/json; charset=latin1" }]) {
      expect(await readJsonBody(req('{"a":1}', h as Record<string, string>))).toMatchObject({ ok: false, code: "invalid_request" });
    }
  });
  it("rejects empty and missing bodies", async () => {
    expect(await readJsonBody(req(""))).toMatchObject({ ok: false, code: "invalid_request", problem: "empty_body" });
    expect(await readJsonBody(req(null))).toMatchObject({ ok: false, code: "invalid_request", problem: "empty_body" });
  });
  it("rejects invalid JSON, trailing garbage, BOM, bad UTF-8", async () => {
    for (const b of ["{", "{'a':1}", '{"a":1}x', "undefined", '{"a":1,}']) {
      expect(await readJsonBody(req(b))).toMatchObject({ ok: false, code: "invalid_request" });
    }
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode('{"a":1}')]);
    expect(await readJsonBody(req(bom))).toMatchObject({ ok: false, code: "invalid_request" });
    expect(await readJsonBody(req(new Uint8Array([0x7b, 0x22, 0xff, 0x22, 0x7d])))).toMatchObject({ ok: false, code: "invalid_request", problem: "invalid_encoding" });
  });
  it("returns non-object top levels as values for the validator to reject", async () => {
    expect(await readJsonBody(req("[1]"))).toEqual({ ok: true, value: [1] });
    expect(await readJsonBody(req("null"))).toEqual({ ok: true, value: null });
    expect(await readJsonBody(req('"s"'))).toEqual({ ok: true, value: "s" });
  });
  it("handles deeply nested JSON within the cap without throwing", async () => {
    const depth = 1000;
    const nested = "[".repeat(depth) + "]".repeat(depth);
    const out = await readJsonBody(req(nested));
    expect(out.ok === true || out.code === "invalid_request").toBe(true);
    const objs = '{"a":'.repeat(400) + "1" + "}".repeat(400);
    const out2 = await readJsonBody(req(objs));
    expect(typeof out2.ok).toBe("boolean");
  });
  it("a source that errors mid-read yields a clean error", async () => {
    const s = new ReadableStream<Uint8Array>({ pull(c) { c.error(new Error("boom")); } });
    const r = new Request("http://localhost/x", { method: "POST", headers: JSON_CT, body: s, duplex: "half" } as RequestInit);
    expect(await readJsonBody(r)).toMatchObject({ ok: false, code: "invalid_request", problem: "unreadable_body" });
  });
  it("honours a custom cap", async () => {
    expect(await readJsonBody(req('{"a":"123456"}'), 5)).toMatchObject({ code: "payload_too_large" });
  });
});
