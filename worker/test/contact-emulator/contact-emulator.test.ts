// Regression against the REAL local emulated send_email binding (placeholder destination, offline).
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import harness from "../../src/contact-test";

type Env = Record<string, unknown> & { CONTACT_EMAIL: { send(m: unknown): Promise<unknown> } };
const e = env as unknown as Env;
const token = e["CONTACT_TEST_TOKEN"] as string;
const valid = { name: "Tester", email: "sender@example.com", subject: "Hello there", message: "A long enough test message." };
const post = (): Request =>
  new Request("https://t.example/api/contact", {
    method: "POST",
    headers: { "content-type": "application/json", Authorization: `Bearer ${token}` },
    body: JSON.stringify(valid),
  });
const run = (over: Record<string, unknown>): Promise<Response> =>
  (harness as { fetch(r: Request, env: unknown): Promise<Response> }).fetch(post(), { ...e, ...over });

describe("contact harness against the local send_email emulator", () => {
  it("accepts the corrected message structure", async () => {
    expect(typeof e["CONTACT_TEST_TO"]).toBe("string");
    expect((await run({})).status).toBe(202);
  });
  it("rejects an arbitrary recipient as destination_not_allowed", async () => {
    const res = await run({ CONTACT_TEST_TO: "someone-else@example.com" });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { diagnostic?: { classification?: string } };
    expect(body.diagnostic?.classification).toBe("destination_not_allowed");
  });
  it("documents the original failure: a missing `to` throws TypeError", async () => {
    let caught: unknown;
    try {
      await e.CONTACT_EMAIL.send({ to: undefined, from: "contact@valuescope.shop", replyTo: "a@example.com", subject: "s", text: "t" });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(TypeError);
    await new Promise((r) => setTimeout(r, 50));
  });
});
