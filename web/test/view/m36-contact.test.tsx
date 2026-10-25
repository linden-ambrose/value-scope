// M36: contact form (fail-closed availability, validation, accessibility, honest outcomes), Privacy disclosure,
// article review-flag resolution and the contact client methods.
import { afterEach, describe, expect, it, vi } from "vitest";
import { act } from "preact/test-utils";
import type { ContactRequest } from "@valuescope/contracts";
import type { ApiClient, ApiOutcome } from "../../src/types";
import { createApiClient } from "../../src/api/client";
import { createPreviewClient } from "../../src/preview/client";
import { ARTICLES } from "../../src/learn/index";
import { CONTACT_SENT, CONTACT_UNAVAILABLE, validateContact } from "../../src/pages/ContactForm";
import { fakeClient, fakeController, mount } from "./helpers";

let unmounters: Array<() => Promise<void>> = [];
afterEach(async () => { for (const u of unmounters) await u(); unmounters = []; vi.restoreAllMocks(); });

const EMAIL_LIKE = /@[a-z0-9-]+\.[a-z]{2,}|mailto:/i;
const available: ApiOutcome<{ available: boolean }> = { kind: "ok", status: 200, body: { available: true }, etag: null, retryAfterMs: null };
const accepted202 = { kind: "ok", status: 202, body: { accepted: true, requestId: "req_1" }, etag: null, retryAfterMs: null } as const;
const apiError = (status: number, code: string, details?: { field: string; problem: string }[]): ApiOutcome<never> => ({
  kind: "api_error", status, retryAfterMs: null,
  error: { code: code as never, message: "x", retryable: false, requestId: "r", retry: null, ...(details ? { details } : {}) },
});

async function at(over: Partial<ApiClient>, path = "/contact") {
  const r = await mount({ path, controller: fakeController(), client: fakeClient(over) });
  unmounters.push(r.unmount);
  await act(async () => { await Promise.resolve(); });
  return r;
}
const q = <T extends Element>(c: HTMLElement, sel: string) => c.querySelector(sel) as T;
async function type(c: HTMLElement, id: string, value: string) {
  const el = q<HTMLInputElement>(c, `#${id}`);
  el.value = value;
  await act(async () => { el.dispatchEvent(new Event("input", { bubbles: true })); });
}
async function fillValid(c: HTMLElement) {
  await type(c, "contact-name", "  Sam  ");
  await type(c, "contact-email", " sam@example.org ");
  await type(c, "contact-subject", "Wrong protein value");
  await type(c, "contact-message", "The label says 24 g, not 42 g.");
}
async function submit(c: HTMLElement) {
  await act(async () => { q<HTMLFormElement>(c, "form.contact-form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await act(async () => { await Promise.resolve(); });
}
const values = (c: HTMLElement) => ["name", "email", "subject", "message"].map((f) => q<HTMLInputElement>(c, `#contact-${f}`).value);

describe("contact form availability (fails closed)", () => {
  it.each([
    ["status says unavailable", { getContactStatus: vi.fn(async () => ({ ...available, body: { available: false } })) }],
    ["status request fails", { getContactStatus: vi.fn(async (): Promise<ApiOutcome<never>> => ({ kind: "network_error", reason: "offline" })) }],
    ["status is a 503", { getContactStatus: vi.fn(async () => apiError(503, "service_unavailable")) }],
    ["client has no contact methods", {}],
  ] as [string, Partial<ApiClient>][])("%s: honest notice, disabled form, no email address", async (_n, over) => {
    const sendContact = vi.fn(async () => accepted202);
    const { container } = await at({ ...over, sendContact });
    const main = q<HTMLElement>(container, "main");
    expect(main.querySelector(".contact-unavailable")?.textContent).toBe(CONTACT_UNAVAILABLE);
    expect(q<HTMLFieldSetElement>(container, ".contact-fieldset").disabled).toBe(true);
    expect(q<HTMLButtonElement>(container, "button[type=submit]").disabled).toBe(true);
    expect(main.textContent).not.toMatch(EMAIL_LIKE);
    expect(main.innerHTML).not.toMatch(/mailto:/i);
    await submit(container);
    expect(sendContact).not.toHaveBeenCalled();
    expect(main.textContent).not.toContain(CONTACT_SENT);
    // The wrong-value guidance is kept.
    expect(main.querySelector("#reporting")?.textContent).toBe("When reporting a wrong value");
  });
  it("the preview client reports the form as unavailable", async () => {
    const o = await createPreviewClient().getContactStatus!();
    expect(o).toMatchObject({ kind: "ok", body: { available: false } });
  });
});

describe("contact form validation and accessibility", () => {
  it("mirrors the server limits", () => {
    const ok = { name: "", email: "a@b.co", subject: "s", message: "0123456789" };
    expect(validateContact(ok)).toEqual({});
    expect(validateContact({ ...ok, name: "n".repeat(100), subject: "s".repeat(150), message: "m".repeat(5000) })).toEqual({});
    expect(validateContact({ ...ok, name: "n".repeat(101) }).name).toMatch(/100 characters or fewer/);
    expect(validateContact({ ...ok, email: "" }).email).toMatch(/so we can reply/);
    expect(validateContact({ ...ok, email: `${"a".repeat(245)}@b.example` }).email).toMatch(/254 characters or fewer/);
    for (const bad of ["a@b.co, c@d.co", "a@b.co c@d.co", "a@b", "ab.co", "a@b.co;c@d.co", "<a@b.co>"]) {
      expect(validateContact({ ...ok, email: bad }).email, bad).toBeDefined();
    }
    expect(validateContact({ ...ok, subject: "   " }).subject).toMatch(/Enter a subject/);
    expect(validateContact({ ...ok, subject: "s".repeat(151) }).subject).toMatch(/150 characters or fewer/);
    expect(validateContact({ ...ok, subject: "line\r\nBcc: x" }).subject).toMatch(/single line/);
    expect(validateContact({ ...ok, message: " 012345678 " }).message).toMatch(/at least 10/);
    expect(validateContact({ ...ok, message: "m".repeat(5001) }).message).toMatch(/5000 characters or fewer/);
  });

  it("failed submit shows a focused error summary and per-field aria wiring; nothing is sent", async () => {
    const sendContact = vi.fn(async () => accepted202);
    const { container } = await at({ getContactStatus: vi.fn(async () => available), sendContact });
    expect(q<HTMLFieldSetElement>(container, ".contact-fieldset").disabled).toBe(false);
    for (const f of ["name", "email", "subject", "message"]) {
      const el = q<HTMLInputElement>(container, `#contact-${f}`);
      expect(container.querySelector(`label[for="contact-${f}"]`), f).not.toBeNull();
      expect(el.getAttribute("aria-invalid"), f).toBeNull();
    }
    expect(container.querySelector('label[for="contact-email"]')?.textContent).toMatch(/so we can reply/);
    await type(container, "contact-message", "short");
    await submit(container);
    expect(sendContact).not.toHaveBeenCalled();
    const summary = q<HTMLElement>(container, ".error-summary");
    expect(summary.getAttribute("role")).toBe("alert");
    expect(document.activeElement).toBe(summary);
    expect(summary.querySelectorAll("li a")).toHaveLength(3);
    for (const f of ["email", "subject", "message"]) {
      const el = q<HTMLInputElement>(container, `#contact-${f}`);
      expect(el.getAttribute("aria-invalid"), f).toBe("true");
      expect(el.getAttribute("aria-describedby"), f).toContain(`contact-${f}-error`);
      expect(container.querySelector(`#contact-${f}-error`)?.textContent, f).not.toBe("");
    }
    expect(q<HTMLInputElement>(container, "#contact-name").getAttribute("aria-invalid")).toBeNull();
    // Summary links move focus to the field.
    await act(async () => { (summary.querySelector("li a") as HTMLAnchorElement).click(); });
    expect(document.activeElement).toBe(q(container, "#contact-email"));
  });

  it("shows live character counts for subject and message", async () => {
    const { container } = await at({ getContactStatus: vi.fn(async () => available) });
    expect(q(container, "#contact-subject-count").textContent).toBe("0 of 150 characters");
    expect(q(container, "#contact-message-count").textContent).toBe("0 of 5000 characters");
    await type(container, "contact-subject", "Hello");
    await type(container, "contact-message", "Twelve chars");
    expect(q(container, "#contact-subject-count").textContent).toBe("5 of 150 characters");
    expect(q(container, "#contact-message-count").textContent).toBe("12 of 5000 characters");
    expect(q(container, "#contact-subject").getAttribute("aria-describedby")).toContain("contact-subject-count");
  });

  it("the honeypot is hidden from assistive tech and not focusable", async () => {
    const { container } = await at({ getContactStatus: vi.fn(async () => available) });
    const hp = q<HTMLInputElement>(container, 'input[name="website"]');
    expect(hp.tabIndex).toBe(-1);
    expect(hp.getAttribute("autocomplete")).toBe("off");
    expect(hp.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(hp.closest(".hp-field")).not.toBeNull();
  });
});

describe("contact form outcomes", () => {
  it("202 accepted:true shows the confirmation; the payload is trimmed and carries honeypot and timing", async () => {
    const sendContact = vi.fn(async (_b: ContactRequest) => accepted202);
    const { container } = await at({ getContactStatus: vi.fn(async () => available), sendContact });
    await fillValid(container);
    await submit(container);
    expect(sendContact).toHaveBeenCalledTimes(1);
    const body = sendContact.mock.calls[0]![0];
    expect(body).toMatchObject({ name: "Sam", email: "sam@example.org", subject: "Wrong protein value", message: "The label says 24 g, not 42 g.", website: "" });
    expect(typeof body.elapsedMs).toBe("number");
    expect(body.elapsedMs).toBeGreaterThanOrEqual(0);
    const done = q<HTMLElement>(container, ".contact-sent");
    expect(done.textContent).toBe(CONTACT_SENT);
    expect(done.getAttribute("role")).toBe("status");
    expect(document.activeElement).toBe(done);
  });

  it("omits a blank name", async () => {
    const sendContact = vi.fn(async (_b: ContactRequest) => accepted202);
    const { container } = await at({ getContactStatus: vi.fn(async () => available), sendContact });
    await fillValid(container);
    await type(container, "contact-name", "   ");
    await submit(container);
    expect("name" in sendContact.mock.calls[0]![0]).toBe(false);
  });

  it.each([
    ["503", apiError(503, "service_unavailable"), /cannot deliver messages right now/],
    ["413", apiError(413, "payload_too_large"), /too large/],
    ["network error", { kind: "network_error", reason: "offline" } as ApiOutcome<never>, /could not be reached/],
    ["timeout", { kind: "network_error", reason: "timeout" } as ApiOutcome<never>, /took too long/],
    ["unreadable 202", { kind: "network_error", reason: "bad_response" } as ApiOutcome<never>, /could not be understood/],
    ["200 instead of 202", { ...accepted202, status: 200 } as ApiOutcome<never>, /not confirmed/],
    ["400 rejected body", apiError(400, "invalid_request", [{ field: "body", problem: "rejected" }]), /could not be accepted/],
  ])("%s: not sent, text preserved, never success", async (_n, outcome, reason) => {
    const sendContact = vi.fn(async () => outcome);
    const { container } = await at({ getContactStatus: vi.fn(async () => available), sendContact });
    await fillValid(container);
    const before = values(container);
    await submit(container);
    const box = q<HTMLElement>(container, ".contact-not-sent");
    expect(box.textContent).toContain("Your message was not sent.");
    expect(box.textContent).toMatch(reason);
    expect(box.getAttribute("role")).toBe("alert");
    expect(container.textContent).not.toContain("Message sent");
    expect(container.querySelector(".contact-sent")).toBeNull();
    expect(values(container)).toEqual(before);
  });

  it("503 also switches the form to its unavailable (disabled) state", async () => {
    const { container } = await at({ getContactStatus: vi.fn(async () => available), sendContact: vi.fn(async () => apiError(503, "service_unavailable")) });
    await fillValid(container);
    await submit(container);
    expect(q<HTMLFieldSetElement>(container, ".contact-fieldset").disabled).toBe(true);
    expect(q<HTMLElement>(container, ".contact-not-sent").textContent).toMatch(/not available at the moment/);
  });

  it("400 maps field details onto the fields", async () => {
    const sendContact = vi.fn(async () => apiError(400, "invalid_request", [{ field: "email", problem: "malformed" }, { field: "subject", problem: "too_long" }]));
    const { container } = await at({ getContactStatus: vi.fn(async () => available), sendContact });
    await fillValid(container);
    const before = values(container);
    await submit(container);
    expect(q(container, "#contact-email").getAttribute("aria-invalid")).toBe("true");
    expect(q(container, "#contact-email-error").textContent).toMatch(/single, complete email address/);
    expect(q(container, "#contact-subject-error").textContent).toMatch(/too long/);
    expect(container.querySelectorAll(".error-summary li")).toHaveLength(2);
    expect(q(container, ".contact-not-sent").textContent).toContain("Your message was not sent.");
    expect(values(container)).toEqual(before);
  });

  it("blocks double submits and shows a busy state", async () => {
    let resolve: (o: typeof accepted202) => void = () => undefined;
    const sendContact = vi.fn(() => new Promise<typeof accepted202>((r) => { resolve = r; }));
    const { container } = await at({ getContactStatus: vi.fn(async () => available), sendContact });
    await fillValid(container);
    await submit(container);
    await submit(container);
    expect(sendContact).toHaveBeenCalledTimes(1);
    const btn = q<HTMLButtonElement>(container, "button[type=submit]");
    expect(btn.disabled).toBe(true);
    expect(btn.textContent).toBe("Sending…");
    expect(q(container, "form.contact-form").getAttribute("aria-busy")).toBe("true");
    await act(async () => { resolve(accepted202); await Promise.resolve(); });
    expect(q(container, ".contact-sent").textContent).toBe(CONTACT_SENT);
  });

  it("never writes the message to localStorage or sessionStorage", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const { container } = await at({ getContactStatus: vi.fn(async () => available), sendContact: vi.fn(async () => apiError(503, "service_unavailable")) });
    await fillValid(container);
    await submit(container);
    expect(setItem).not.toHaveBeenCalled();
    const all = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage });
    expect(all).not.toContain("Wrong protein value");
  });
});

describe("privacy discloses the contact form", () => {
  it("states what is collected, how it is delivered, that it is not stored or logged, and has no review markers", async () => {
    const { container } = await at({}, "/privacy");
    const sec = q<HTMLElement>(container, "#contact-form");
    expect(sec.textContent).toBe("Contact form");
    const list = sec.nextElementSibling as HTMLElement;
    const t = list.textContent ?? "";
    for (const s of [
      "name (optional), your email address, a subject and your message",
      "says on the Contact page whether it is available. While it is unavailable, nothing can be sent",
      "does not store your message and does not log its contents",
      "Any reply is sent to the email address you give",
    ]) expect(t, s).toContain(s);
    expect(list.querySelector(".owner-review:not(.legal-review)")).toBeNull();
    expect(list.querySelector(".legal-review")).toBeNull();
    expect(t).not.toMatch(/currently switched off|not running yet|will be delivered|\[(OWNER|LEGAL) REVIEW\]/);
    const main = q<HTMLElement>(container, "main").textContent ?? "";
    expect(main).toContain("ValueScope is hosted using Cloudflare Workers.");
    expect(main).not.toContain("Log retention details to be confirmed");
    expect(main).not.toMatch(EMAIL_LIKE);
  });
  it("affiliate ranking statement stands; the future-change paragraph has no markers and says links are not active", async () => {
    const { container } = await at({}, "/affiliate-disclosure");
    const p = q<HTMLElement>(container, "#rankings").nextElementSibling as HTMLElement;
    expect(p.textContent).toBe("Rankings are calculated only from label values. No payment, link or relationship affects which product ranks where.");
    const future = q<HTMLElement>(container, "#future").nextElementSibling as HTMLElement;
    expect(future.querySelector(".owner-review:not(.legal-review)")).toBeNull();
    expect(future.querySelector(".legal-review")).toBeNull();
    expect(future.textContent).toContain("Affiliate links and commissions are not active.");
  });
});

describe("article review flags (M36)", () => {
  it("all 11 flags are resolved and the unsourced milligram claim is gone", () => {
    const flags = ARTICLES.flatMap((a) => a.sections.flatMap((s) => s.blocks.filter((b) => b.kind === "review")));
    expect(flags).toHaveLength(0);
    const text = JSON.stringify(ARTICLES);
    expect(text).not.toMatch(/Many labels state|tend to have similar serving sizes/);
    const ratios = JSON.stringify(ARTICLES.find((a) => a.sections.some((s) => s.id === "epa-dha")));
    expect(ratios).not.toMatch(/usually in milligrams|usually listed in grams/);
  });
});

describe("contact client methods", () => {
  function fetchReturning(status: number, body: unknown) {
    return vi.fn(async (_u: string, _i?: RequestInit) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
  }
  it("GET /api/contact validates {available:boolean}", async () => {
    const f = fetchReturning(200, { available: false });
    const c = createApiClient({ fetch: f as unknown as typeof fetch });
    expect(await c.getContactStatus!()).toMatchObject({ kind: "ok", body: { available: false } });
    expect(f.mock.calls[0]![0]).toBe("/api/contact");
    expect(f.mock.calls[0]![1]?.method).toBe("GET");
    const bad = createApiClient({ fetch: fetchReturning(200, { available: "yes" }) as unknown as typeof fetch });
    expect(await bad.getContactStatus!()).toEqual({ kind: "network_error", reason: "bad_response" });
  });
  it("POST /api/contact sends JSON without credentials and validates the 202 body", async () => {
    const f = fetchReturning(202, { accepted: true, requestId: "req_1" });
    const c = createApiClient({ fetch: f as unknown as typeof fetch });
    const body: ContactRequest = { email: "a@b.co", subject: "s", message: "0123456789", website: "", elapsedMs: 4000 };
    expect(await c.sendContact!(body)).toMatchObject({ kind: "ok", status: 202, body: { accepted: true } });
    const init = f.mock.calls[0]![1]!;
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("omit");
    expect(JSON.parse(String(init.body))).toEqual(body);
    for (const wrong of [{ accepted: false, requestId: "r" }, { accepted: true }, {}]) {
      const w = createApiClient({ fetch: fetchReturning(202, wrong) as unknown as typeof fetch });
      expect(await w.sendContact!(body)).toEqual({ kind: "network_error", reason: "bad_response" });
    }
    const err = createApiClient({ fetch: fetchReturning(503, { error: { code: "service_unavailable", message: "m", retryable: true, requestId: "r", retry: null } }) as unknown as typeof fetch });
    expect(await err.sendContact!(body)).toMatchObject({ kind: "api_error", status: 503 });
  });
});
