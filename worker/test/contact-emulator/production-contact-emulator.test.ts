// Production contact path against the REAL local emulated send_email binding (placeholder destination, offline).
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { contactTransportFrom, handleContact } from "../../src/http/contact";
import { handleWebsiteFirst } from "../../src/http/website-first";

type Binding = { send(m: unknown): Promise<unknown> };
const binding = (env as unknown as { CONTACT_EMAIL: Binding }).CONTACT_EMAIL;
const DEST = "verified-recipient@example.invalid";
const body = { name: "Tester", email: "sender@example.com", subject: "Hello there", message: "A long enough test message.", elapsedMs: 9000 };
const post = (): Request =>
  new Request("https://t.example/api/contact", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("production contact path against the local send_email emulator", () => {
  it("the previous shape (to: undefined) throws TypeError", async () => {
    let caught: unknown;
    try {
      await binding.send({ to: undefined, from: "contact@valuescope.shop", replyTo: "a@example.com", subject: "s", text: "t" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TypeError);
    await new Promise((r) => setTimeout(r, 50));
  });
  it("handleContact with the configured destination returns 202", async () => {
    const res = await handleContact(post(), "req-1", contactTransportFrom(binding, DEST));
    expect(res.status).toBe(202);
  });
  it("a recipient different from the binding destination is rejected with 503", async () => {
    const res = await handleContact(post(), "req-2", contactTransportFrom(binding, "other@example.com"));
    expect(res.status).toBe(503);
    await new Promise((r) => setTimeout(r, 50));
  });
  it("handleWebsiteFirst returns 202 with the configured destination", async () => {
    const res = await handleWebsiteFirst(post(), binding, DEST);
    expect(res.status).toBe(202);
  });
});
