import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const TOKEN = "t".repeat(40);
const TO = "verified@example.invalid";
type Entry = { fetch(request: Request, env: Record<string, unknown>): Promise<Response> };

async function load(): Promise<Entry> {
  vi.resetModules();
  return (await import("../../src/contact-test")).default as Entry;
}

const valid = { name: "Tester", email: "sender@example.com", subject: "Hello there", message: "A long enough test message." };
const post = (body: unknown, token: string | null = TOKEN, path = "/api/contact"): Request =>
  new Request(`https://t.example${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token === null ? {} : { Authorization: `Bearer ${token}` }) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const get = (path: string, token: string | null = TOKEN): Request =>
  new Request(`https://t.example${path}`, { headers: token === null ? {} : { Authorization: `Bearer ${token}` } });

let spies: ReturnType<typeof vi.spyOn>[];
beforeEach(() => {
  spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
});
afterEach(() => {
  for (const s of spies) expect(s).not.toHaveBeenCalled();
  vi.restoreAllMocks();
});

describe("contact-test entry", () => {
  it("fails closed when the token secret is missing or short", async () => {
    const w = await load();
    const send = vi.fn();
    for (const t of [undefined, "", "short", "x".repeat(31)]) {
      const env = { CONTACT_EMAIL: { send }, CONTACT_TEST_TOKEN: t };
      expect((await w.fetch(get("/health", t ?? "x"), env)).status).toBe(404);
      expect((await w.fetch(post(valid, t ?? "x"), env)).status).toBe(404);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("returns 404 for no, wrong or prefix tokens without sending or reading the body", async () => {
    const w = await load();
    const send = vi.fn();
    const env = { CONTACT_EMAIL: { send }, CONTACT_TEST_TOKEN: TOKEN, CONTACT_TEST_TO: TO };
    for (const t of [null, "wrong".repeat(10), TOKEN.slice(0, 20), TOKEN + "x"]) {
      const req = post(valid, t);
      const res = await w.fetch(req, env);
      expect(res.status).toBe(404);
      expect(((await res.json()) as { error?: { code?: string } }).error?.code).toBe("not_found");
      expect(req.bodyUsed).toBe(false);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("serves /health to authorized callers", async () => {
    const w = await load();
    const withB = await w.fetch(get("/health"), { CONTACT_EMAIL: { send: vi.fn() }, CONTACT_TEST_TOKEN: TOKEN, CONTACT_TEST_TO: TO });
    expect(withB.status).toBe(200);
    expect(await withB.json()).toEqual({ ok: true, contactBinding: true, recipientConfigured: true });
    const without = await w.fetch(get("/health"), { CONTACT_TEST_TOKEN: TOKEN });
    expect(await without.json()).toEqual({ ok: true, contactBinding: false, recipientConfigured: false });
  });

  it("accepts a valid submission and sends once with the expected message", async () => {
    const w = await load();
    const send = vi.fn().mockResolvedValue(undefined);
    const res = await w.fetch(post(valid), { CONTACT_EMAIL: { send }, CONTACT_TEST_TOKEN: TOKEN, CONTACT_TEST_TO: TO });
    expect(res.status).toBe(202);
    expect(send).toHaveBeenCalledTimes(1);
    const m = send.mock.calls[0]![0] as { to?: unknown; from: string; replyTo: string };
    expect(m).toEqual({ to: TO, from: "contact@valuescope.shop", replyTo: "sender@example.com", subject: expect.any(String), text: expect.any(String) });
    expect(m.from).toBe("contact@valuescope.shop");
    expect(m.replyTo).toBe("sender@example.com");
  });

  it("rejects invalid payloads without sending", async () => {
    const w = await load();
    const send = vi.fn();
    const env = { CONTACT_EMAIL: { send }, CONTACT_TEST_TOKEN: TOKEN, CONTACT_TEST_TO: TO };
    const { email: _e, ...noEmail } = valid;
    for (const b of [noEmail, { ...valid, email: "not-an-email" }, { ...valid, website: "http://spam.example" }]) {
      expect((await w.fetch(post(b), env)).status).toBe(400);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it("returns 503 without cfErrorCode when the binding is absent", async () => {
    const w = await load();
    const res = await w.fetch(post(valid), { CONTACT_TEST_TOKEN: TOKEN, CONTACT_TEST_TO: TO });
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain("cfErrorCode");
  });

  it("surfaces only a sanitized Cloudflare error code", async () => {
    const w = await load();
    const send = vi.fn().mockRejectedValue(Object.assign(new Error("secret text victim@example.com"), { code: "E_SENDER_NOT_VERIFIED" }));
    const res = await w.fetch(post(valid), { CONTACT_EMAIL: { send }, CONTACT_TEST_TOKEN: TOKEN, CONTACT_TEST_TO: TO });
    const raw = await res.text();
    expect(res.status).toBe(503);
    expect((JSON.parse(raw) as { cfErrorCode?: string }).cfErrorCode).toBe("E_SENDER_NOT_VERIFIED");
    expect(raw).not.toContain("secret text");
    expect(raw).not.toContain("victim@example.com");
  });

  it("does not extract codes from message text and falls back to unknown", async () => {
    const w = await load();
    const env = (err: unknown) => ({ CONTACT_EMAIL: { send: vi.fn().mockRejectedValue(err) }, CONTACT_TEST_TOKEN: TOKEN, CONTACT_TEST_TO: TO });
    const a = await w.fetch(post(valid), env(new Error("failed: E_RECIPIENT_NOT_ALLOWED for victim@example.com")));
    expect(((await a.json()) as { cfErrorCode?: string }).cfErrorCode).toBe("unknown");
    const b = await w.fetch(post(valid), env(Object.assign(new Error("x"), { code: "E_RECIPIENT_NOT_ALLOWED" })));
    expect(((await b.json()) as { cfErrorCode?: string }).cfErrorCode).toBe("E_RECIPIENT_NOT_ALLOWED");
    const c = await w.fetch(post(valid), env(Object.assign(new Error("x"), { code: "bad code@example.com" })));
    expect(await c.text()).not.toContain("example.com");
  });

  it("returns recipient_not_configured without calling the binding or using the cap", async () => {
    const w = await load();
    const send = vi.fn().mockResolvedValue(undefined);
    for (const to of [undefined, "", 5, "a@b.com, c@d.com", "<a@b.com>", "a@b@c.com", "a b@c.com", "a@b.com;c@d.com", '"a"@b.com', "a".repeat(250) + "@b.com", "nodomain"]) {
      const res = await w.fetch(post(valid), { CONTACT_EMAIL: { send }, CONTACT_TEST_TOKEN: TOKEN, CONTACT_TEST_TO: to });
      expect(res.status).toBe(503);
      const body = (await res.json()) as { cfErrorCode?: string; diagnostic?: unknown; error?: { code?: string } };
      expect(body.error?.code).toBe("service_unavailable");
      expect(body.cfErrorCode).toBe("unknown");
      expect(body.diagnostic).toEqual({ errorName: "none", errorCode: null, classification: "recipient_not_configured", keywords: [] });
    }
    expect(send).not.toHaveBeenCalled();
    const env = { CONTACT_EMAIL: { send }, CONTACT_TEST_TOKEN: TOKEN, CONTACT_TEST_TO: TO };
    for (let i = 0; i < 5; i++) expect((await w.fetch(post(valid), env)).status).toBe(202);
    expect(send).toHaveBeenCalledTimes(5);
  });

  it("uses the env recipient, never the visitor email, and strips extra fields", async () => {
    const w = await load();
    const send = vi.fn().mockResolvedValue(undefined);
    await w.fetch(post({ ...valid, email: "other@example.org" }), { CONTACT_EMAIL: { send }, CONTACT_TEST_TOKEN: TOKEN, CONTACT_TEST_TO: TO });
    const m = send.mock.calls[0]![0] as Record<string, unknown>;
    expect(m.to).toBe(TO);
    expect(m.replyTo).toBe("other@example.org");
    expect(Object.keys(m).sort()).toEqual(["from", "replyTo", "subject", "text", "to"]);
  });

  it("returns 404 for unknown paths and wrong methods", async () => {
    const w = await load();
    const send = vi.fn();
    const env = { CONTACT_EMAIL: { send }, CONTACT_TEST_TOKEN: TOKEN, CONTACT_TEST_TO: TO };
    for (const p of ["/", "/api/searches", "/admin/x", "/index.html", "/privacy"]) {
      expect((await w.fetch(get(p), env)).status).toBe(404);
      expect((await w.fetch(post(valid, TOKEN, p), env)).status).toBe(404);
    }
    expect((await w.fetch(get("/api/contact"), env)).status).toBe(404);
    expect((await w.fetch(new Request("https://t.example/health", { method: "POST", headers: { Authorization: `Bearer ${TOKEN}` } }), env)).status).toBe(404);
    expect(send).not.toHaveBeenCalled();
  });

  it("caps send attempts per isolate at five", async () => {
    const w = await load();
    const send = vi.fn().mockResolvedValue(undefined);
    const env = { CONTACT_EMAIL: { send }, CONTACT_TEST_TOKEN: TOKEN, CONTACT_TEST_TO: TO };
    for (let i = 0; i < 5; i++) expect((await w.fetch(post(valid), env)).status).toBe(202);
    const res = await w.fetch(post(valid), env);
    expect(res.status).toBe(429);
    expect(send).toHaveBeenCalledTimes(5);
    const fresh = await load();
    expect((await fresh.fetch(post(valid), env)).status).toBe(202);
  });
  it("adds an allowlist diagnostic on authorised send failure and nothing sensitive", async () => {
    const w = await load();
    const send = vi.fn().mockRejectedValue(new Error("email to victim@example.com not allowed"));
    const res = await w.fetch(post(valid), { CONTACT_EMAIL: { send }, CONTACT_TEST_TOKEN: TOKEN, CONTACT_TEST_TO: TO });
    const raw = await res.text();
    expect(res.status).toBe(503);
    const body = JSON.parse(raw) as { cfErrorCode?: string; diagnostic?: unknown };
    expect(body.cfErrorCode).toBe("unknown");
    expect(body.diagnostic).toEqual({ errorName: "Error", errorCode: null, classification: "destination_not_allowed", keywords: ["allowed", "not", "to"] });
    for (const bad of ["example.com", "Hello there", "A long enough", "stack", "Tester"]) expect(raw).not.toContain(bad);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("gives no diagnostic and no send for unauthorised or wrong-token posts", async () => {
    const w = await load();
    const send = vi.fn().mockRejectedValue(new Error("boom"));
    const env = { CONTACT_EMAIL: { send }, CONTACT_TEST_TOKEN: TOKEN, CONTACT_TEST_TO: TO };
    const bodies: string[] = [];
    for (const t of [null, "wrong".repeat(10)]) {
      const res = await w.fetch(post(valid, t), env);
      expect(res.status).toBe(404);
      const raw = await res.text();
      expect(raw).not.toContain("diagnostic");
      bodies.push(JSON.stringify(Object.keys((JSON.parse(raw) as Record<string, unknown>))));
    }
    expect(bodies[0]).toBe(bodies[1]);
    expect(send).not.toHaveBeenCalled();
  });

  it("still returns 429 without a diagnostic once capped", async () => {
    const w = await load();
    const send = vi.fn().mockRejectedValue(new Error("boom"));
    const env = { CONTACT_EMAIL: { send }, CONTACT_TEST_TOKEN: TOKEN, CONTACT_TEST_TO: TO };
    for (let i = 0; i < 5; i++) expect((await w.fetch(post(valid), env)).status).toBe(503);
    const res = await w.fetch(post(valid), env);
    expect(res.status).toBe(429);
    expect(await res.text()).not.toContain("diagnostic");
    expect(send).toHaveBeenCalledTimes(5);
  });
});
