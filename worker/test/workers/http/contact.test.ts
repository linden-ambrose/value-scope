import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../../../src/index";
import { CONTACT_FROM_ADDRESS } from "../../../src/http/contact";
import { harness } from "./http-fixtures";

const BASE = "https://valuescope.test";
const SECRET = "ZZ-SECRET-TEXT-7731";
const boom = (name: string) => () => { throw new Error(`${name} accessed`); };

interface Sent { to?: unknown; from: string; replyTo: string; subject: string; text: string }
function mockSend(impl?: () => Promise<unknown>) {
  const sent: Sent[] = [];
  const send = vi.fn(async (m: unknown) => { sent.push(m as Sent); return impl ? impl() : undefined; });
  return { send, sent, binding: { send } };
}
/** Website-first env: DB and queues throw if touched. */
function wfEnv(binding?: unknown): Env {
  const e: Record<string, unknown> = { SCRAPING_ENABLED: "false", VALUESCOPE_MODE: "website_first" };
  for (const k of ["DB", "SEARCH_QUEUE", "NUTRITION_QUEUE"]) Object.defineProperty(e, k, { get: boom(k), enumerable: true });
  if (binding !== undefined) e["CONTACT_EMAIL"] = binding;
  return e as unknown as Env;
}
const good = () => ({ name: "Ann", email: "ann@example.com", subject: "Hello there", message: `A message ${SECRET} body`, elapsedMs: 9000 });
const jsonInit = (body: unknown, method = "POST"): RequestInit => ({ method, headers: { "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
const call = (init: RequestInit | undefined, env: Env) =>
  (worker.fetch as (r: Request, e: Env) => Promise<Response>)(new Request(BASE + "/api/contact", init), env);

let fetchSpy: ReturnType<typeof vi.spyOn>;
let outputs: unknown[][];
beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch");
  outputs = [];
  for (const m of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { outputs.push(a); });
});
afterEach(() => {
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(JSON.stringify(outputs)).not.toContain(SECRET);
  expect(JSON.stringify(outputs)).not.toContain("ann@example.com");
  vi.restoreAllMocks();
});

type Err = { error: { code: string; details?: { field: string; problem: string }[] } };

describe("GET /api/contact", () => {
  it("true only with a send function", async () => {
    expect(await (await call(undefined, wfEnv(mockSend().binding))).json()).toEqual({ available: true });
    expect(await (await call(undefined, wfEnv())).json()).toEqual({ available: false });
    expect(await (await call(undefined, wfEnv({ send: "no" }))).json()).toEqual({ available: false });
    const r = await call(undefined, wfEnv());
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toBe("no-store");
  });
  it("405 with Allow", async () => {
    for (const method of ["PUT", "DELETE", "PATCH"]) {
      const r = await call({ method }, wfEnv(mockSend().binding));
      expect(r.status).toBe(405);
      expect(r.headers.get("Allow")).toBe("GET, POST");
    }
  });
});

describe("POST /api/contact delivery", () => {
  it("202 only after send resolves; fields and sender correct", async () => {
    let resolve!: () => void;
    const gate = new Promise<void>((r) => { resolve = r; });
    const m = mockSend(() => gate);
    let done = false;
    const p = call(jsonInit(good()), wfEnv(m.binding)).then((r) => { done = true; return r; });
    await new Promise((r) => setTimeout(r, 20));
    expect(m.send).toHaveBeenCalledTimes(1);
    expect(done).toBe(false);
    resolve();
    const res = await p;
    expect(res.status).toBe(202);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    const b = (await res.json()) as { accepted: boolean; requestId: string };
    expect(b.accepted).toBe(true);
    const s = m.sent[0] as Sent;
    expect(s.to).toBeUndefined();
    expect(s.from).toBe(CONTACT_FROM_ADDRESS);
    expect(s.from).toBe("contact@valuescope.shop");
    expect(s.replyTo).toBe("ann@example.com");
    expect(s.subject).toBe("[ValueScope contact] Hello there");
    for (const f of ["Ann", "ann@example.com", "Hello there", SECRET, b.requestId]) expect(s.text).toContain(f);
    expect(s.text).not.toMatch(/user-agent|cf-connecting/i);
  });
  it("name absent => (not given); elapsedMs absent allowed", async () => {
    const m = mockSend();
    const { name: _n, elapsedMs: _e, ...rest } = good();
    expect((await call(jsonInit(rest), wfEnv(m.binding))).status).toBe(202);
    expect(m.sent[0]?.text).toContain("(not given)");
  });
  it("send rejects or throws => 503, no accepted, no provider detail", async () => {
    for (const impl of [() => Promise.reject(new Error("cloudflare-detail")), () => { throw new Error("cloudflare-detail"); }]) {
      const res = await call(jsonInit(good()), wfEnv(mockSend(impl as never).binding));
      expect(res.status).toBe(503);
      const t = await res.text();
      expect(t).not.toContain("accepted");
      expect(t).not.toContain("cloudflare");
      expect((JSON.parse(t) as Err).error.code).toBe("service_unavailable");
    }
  });
  it("no binding => 503 and nothing sent", async () => {
    const res = await call(jsonInit(good()), wfEnv());
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("accepted");
  });
});

describe("POST /api/contact validation", () => {
  const cases: [string, Record<string, unknown>, string, string?][] = [
    ["email missing", { ...good(), email: undefined }, "email", "required"],
    ["email shape", { ...good(), email: "nope" }, "email", "malformed"],
    ["email multiple", { ...good(), email: "a@b.co,c@d.co" }, "email", "malformed"],
    ["email angle", { ...good(), email: "<a@b.co>" }, "email", "malformed"],
    ["email whitespace", { ...good(), email: "a b@c.co" }, "email", "malformed"],
    ["email CRLF", { ...good(), email: "a@b.co\r\nBcc: x@y.co" }, "email", "malformed"],
    ["email long", { ...good(), email: "a".repeat(250) + "@b.co" }, "email", "too_long"],
    ["subject empty", { ...good(), subject: "   " }, "subject", "required"],
    ["subject LF", { ...good(), subject: "a\nb" }, "subject", "invalid_characters"],
    ["subject CR", { ...good(), subject: "a\rb" }, "subject", "invalid_characters"],
    ["subject long", { ...good(), subject: "s".repeat(151) }, "subject", "too_long"],
    ["message short", { ...good(), message: "short" }, "message", "too_short"],
    ["message long", { ...good(), message: "m".repeat(5001) }, "message", "too_long"],
    ["message control", { ...good(), message: "hello there\u0000 world" }, "message", "invalid_characters"],
    ["name long", { ...good(), name: "n".repeat(101) }, "name", "too_long"],
    ["unknown key", { ...good(), extra: 1 }, "body", "unknown_key"],
    ["honeypot", { ...good(), website: "http://spam" }, "body", "rejected"],
    ["fast", { ...good(), elapsedMs: 2999 }, "body", "rejected"],
    ["elapsed type", { ...good(), elapsedMs: "9000" }, "body", "rejected"],
  ];
  for (const [label, body, field, problem] of cases) {
    it(`400 ${label}, send never called`, async () => {
      const m = mockSend();
      const res = await call(jsonInit(body), wfEnv(m.binding));
      expect(res.status).toBe(400);
      const e = (await res.json()) as Err;
      expect(e.error.code).toBe("invalid_request");
      expect(e.error.details).toContainEqual({ field, problem });
      expect(JSON.stringify(e)).not.toMatch(/honeypot|website|spam|elapsed/i);
      expect(m.send).not.toHaveBeenCalled();
    });
  }
  it("message allows newline and tab; whitespace-only honeypot ok", async () => {
    const m = mockSend();
    const res = await call(jsonInit({ ...good(), message: "line one\n\tline two", website: "  " }), wfEnv(m.binding));
    expect(res.status).toBe(202);
  });
  it("non-JSON, bad JSON => 400; oversized => 413", async () => {
    const m = mockSend();
    expect((await call({ method: "POST", headers: { "Content-Type": "text/plain" }, body: "x" }, wfEnv(m.binding))).status).toBe(400);
    expect((await call(jsonInit("{bad"), wfEnv(m.binding))).status).toBe(400);
    expect((await call(jsonInit({ ...good(), message: "m".repeat(9000) }), wfEnv(m.binding))).status).toBe(413);
    expect((await call(jsonInit("[1]"), wfEnv(m.binding))).status).toBe(400);
    expect(m.send).not.toHaveBeenCalled();
  });
});

describe("full mode", () => {
  it("GET and POST through the full router", async () => {
    const m = mockSend();
    const h = harness({ contact: m.binding });
    const g = await h.call("/api/contact");
    expect(await g.json()).toEqual({ available: true });
    const p = await h.call("/api/contact", jsonInit(good()));
    expect(p.status).toBe(202);
    expect(m.sent[0]?.from).toBe(CONTACT_FROM_ADDRESS);
    expect((await h.call("/api/contact", { method: "PUT" })).status).toBe(405);
    const none = harness();
    expect(await (await none.call("/api/contact")).json()).toEqual({ available: false });
    expect((await none.call("/api/contact", jsonInit(good()))).status).toBe(503);
  });
});
