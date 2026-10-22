import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildHarnessMessage } from "../../src/contact-test-message";
import { DOCUMENTED_CODES, diagnoseSendError } from "../../src/contact-test-diagnostic";

function parseJsonc(text: string): Record<string, unknown> {
  let out = "";
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (inStr) {
      out += c;
      if (c === "\\") out += text[++i] ?? "";
      else if (c === '"') inStr = false;
    } else if (c === '"') {
      inStr = true;
      out += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
    } else out += c;
  }
  return JSON.parse(out) as Record<string, unknown>;
}

const text = readFileSync("wrangler.contact-test.example.jsonc", "utf8");
const cfg = parseJsonc(text);
const prod = parseJsonc(readFileSync("wrangler.production.jsonc", "utf8"));
const src = readFileSync("src/contact-test.ts", "utf8");

describe("wrangler.contact-test.example.jsonc", () => {
  it("has exactly the expected shape", () => {
    expect(cfg).toEqual({
      name: "valuescope-contact-test",
      main: "src/contact-test.ts",
      compatibility_date: prod.compatibility_date,
      workers_dev: true,
      preview_urls: false,
      observability: { enabled: false },
      vars: { CONTACT_TEST_TO: "verified-recipient@example.invalid" },
      send_email: [
        { name: "CONTACT_EMAIL", destination_address: "verified-recipient@example.invalid", allowed_sender_addresses: ["contact@valuescope.shop"] },
      ],
    });
    expect(cfg.name).not.toBe(prod.name);
  });

  it("has no assets, vars, routes, storage, queues, triggers, services or account", () => {
    for (const k of ["assets", "routes", "route", "d1_databases", "queues", "triggers", "kv_namespaces", "r2_buckets", "services", "account_id", "env"]) {
      expect(cfg).not.toHaveProperty(k);
    }
    expect(text).not.toMatch(/account_id|database_id/);
  });

  it("contains only the placeholder and the public sender as email-like strings", () => {
    const found = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) ?? [];
    expect([...new Set(found)].sort()).toEqual(["contact@valuescope.shop", "verified-recipient@example.invalid"]);
  });
});

describe("src/contact-test.ts source", () => {
  it("has no console, DB access, hardcoded token or unexpected imports", () => {
    expect(src).not.toContain("console.");
    expect(src).not.toContain("env.DB");
    const imports = [...src.matchAll(/^import\s[^;]*?from\s+"([^"]+)"/gms)].map((m) => m[1]);
    expect(imports.sort()).toEqual(["./contact-test-diagnostic", "./contact-test-message", "./http/contact", "./http/headers"]);
    expect(src).not.toMatch(/["'`][A-Za-z0-9_-]{32,}["'`]/);
    expect(src).not.toMatch(/[A-Za-z0-9._%+-]+@(?!valuescope\.shop)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  });
  it("keeps the diagnostic module import-free and console-free", () => {
    const diag = readFileSync("src/contact-test-diagnostic.ts", "utf8");
    expect(diag).not.toContain("console.");
    expect(diag).not.toMatch(/^import\s/m);
    const msg = readFileSync("src/contact-test-message.ts", "utf8");
    expect(msg).not.toContain("console.");
    expect(msg).not.toMatch(/^import\s/m);
  });
});

describe("diagnoseSendError", () => {
  const clean = (d: unknown): void => {
    const j = JSON.stringify(d);
    for (const bad of ["@", "example.com", "valuescope.shop", "stack", "at ", "http"]) expect(j).not.toContain(bad);
  };
  it("labels the three emulator shapes", () => {
    const a = diagnoseSendError(new TypeError("Cannot read properties of undefined (reading 'email')"));
    expect(a).toEqual({ errorName: "TypeError", errorCode: null, classification: "recipient_missing", keywords: ["undefined"] });
    const b = diagnoseSendError(new Error("email to other@example.com not allowed"));
    expect(b).toEqual({ errorName: "Error", errorCode: null, classification: "destination_not_allowed", keywords: ["allowed", "not", "to"] });
    const c = diagnoseSendError(new Error("email from x@valuescope.shop not allowed"));
    expect(c).toEqual({ errorName: "Error", errorCode: null, classification: "sender_not_allowed", keywords: ["allowed", "from", "not"] });
    for (const d of [a, b, c]) clean(d);
  });
  it("handles structured codes, causes and text rules", () => {
    const withCode = (code: unknown, msg = "x") => Object.assign(new Error(msg), { code });
    expect(diagnoseSendError(withCode("E_SENDER_NOT_VERIFIED"))).toMatchObject({ errorCode: "E_SENDER_NOT_VERIFIED", classification: "sender_not_verified" });
    expect(diagnoseSendError(new Error("outer", { cause: withCode("E_INTERNAL_SERVER_ERROR") }))).toMatchObject({ errorCode: "E_INTERNAL_SERVER_ERROR", classification: "internal_error" });
    expect(diagnoseSendError(withCode("E_FOO_BAR"))).toMatchObject({ errorCode: "unlisted", classification: "unlisted_code" });
    expect(diagnoseSendError(new Error("boom", { cause: withCode("E_FOO_BAR") }))).toMatchObject({ errorCode: "unlisted" });
    const map: Record<string, string> = {
      E_FIELD_MISSING: "field_missing", E_VALIDATION_ERROR: "validation_error", E_RECIPIENT_NOT_ALLOWED: "destination_not_allowed",
      E_SENDER_NOT_VERIFIED: "sender_not_verified", E_SENDER_DOMAIN_NOT_AVAILABLE: "sender_domain_unavailable",
      E_RATE_LIMIT_EXCEEDED: "rate_limited", E_DAILY_LIMIT_EXCEEDED: "rate_limited", E_ACCOUNT_SUSPENDED: "account_suspended",
      E_RECIPIENT_SUPPRESSED: "recipient_suppressed", E_DELIVERY_FAILED: "delivery_failed", E_INTERNAL_SERVER_ERROR: "internal_error",
    };
    for (const c of DOCUMENTED_CODES) expect(diagnoseSendError(withCode(c))).toMatchObject({ errorCode: c, classification: map[c] ?? "listed_code_other" });
    expect(DOCUMENTED_CODES).toHaveLength(21);
    expect(diagnoseSendError(new Error("E_ADMIN@example.com ... E_SENDER_NOT_VERIFIED"))).toMatchObject({ errorCode: null });
    expect(diagnoseSendError(new Error("failed E_SENDER_DOMAIN_NOT_AVAILABLE now"))).toMatchObject({ errorCode: null });
    expect(diagnoseSendError(new Error("Recipient address not in allowed_destination_addresses"))).toMatchObject({ classification: "destination_not_allowed" });
    expect(diagnoseSendError(new Error("rate limit hit"))).toMatchObject({ classification: "rate_limited" });
    expect(diagnoseSendError(new Error("please upgrade"))).toMatchObject({ classification: "not_entitled" });
    expect(diagnoseSendError(new Error("Cannot read properties of undefined (reading 'foo')"))).toMatchObject({ classification: "property_of_undefined" });
  });
  it("rejects malformed codes", () => {
    for (const code of ["e_lower", "E_" + "A".repeat(65), "E_A@example.com", 42, ["E_FIELD_MISSING"]]) {
      const d = diagnoseSendError(Object.assign(new Error("x"), { code }));
      expect(d.errorCode).toBeNull();
      clean(d);
    }
  });
  it("classifies generic and non-Error throws without echoing input", () => {
    expect(diagnoseSendError(new Error("boom"))).toEqual({ errorName: "Error", errorCode: null, classification: "unclassified", keywords: [] });
    class Weird extends Error { override name = "Weird@example.com"; }
    expect(diagnoseSendError(new Weird("x")).errorName).toBe("other_error");
    for (const v of ["leak victim@example.com", 42, null, undefined]) {
      const d = diagnoseSendError(v);
      expect(d).toEqual({ errorName: "non_error", errorCode: null, classification: "unclassified", keywords: [] });
    }
    expect(diagnoseSendError({ a: 1 }).errorName).toBe("unknown_object");
    expect(diagnoseSendError({ name: 1, message: 2, code: 3 })).toEqual({ errorName: "unknown_object", errorCode: null, classification: "unclassified", keywords: [] });
    const hostile = { get name(): string { throw new Error("no"); } };
    expect(diagnoseSendError(hostile).errorName).toBe("unknown_object");
    const px = new Proxy({}, { get() { throw new Error("trap"); } });
    expect(diagnoseSendError(px)).toEqual({ errorName: "unknown_object", errorCode: null, classification: "unclassified", keywords: [] });
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(diagnoseSendError(proxy).errorName).toBe("unknown_object");
  });
  it("never leaks addresses, URLs, tokens or visitor text from a message", () => {
    const tok = "a1".repeat(32);
    const err = new Error(`fail v@example.com https://evil.example/x?t=${tok} subject: Secret Subject body: Secret Body`);
    const j = JSON.stringify(diagnoseSendError(err));
    for (const bad of ["@", "example", "https", tok, "Secret", "stack", "at "]) expect(j).not.toContain(bad);
  });
});

describe("buildHarnessMessage", () => {
  it("forwards only allowlisted string fields and forces the recipient", () => {
    const m = buildHarnessMessage(
      { to: "attacker@example.com", cc: "c@example.com", bcc: ["b@example.com"], headers: { X: "1" }, attachments: [1], html: "<b>", from: "f@valuescope.shop", subject: "S", text: "T", replyTo: "r@example.net", extra: 1 },
      "dest@example.invalid",
    );
    expect(m).toEqual({ to: "dest@example.invalid", from: "f@valuescope.shop", subject: "S", text: "T", replyTo: "r@example.net" });
    expect(Object.keys(m).sort()).toEqual(["from", "replyTo", "subject", "text", "to"]);
  });
  it("handles arrays, non-strings and non-objects", () => {
    expect(buildHarnessMessage({ to: ["a@b.com", "c@d.com"], from: 1, subject: null, text: {}, replyTo: 5 }, "d@e.invalid")).toEqual({ to: "d@e.invalid" });
    for (const v of [null, undefined, "x", 3]) expect(buildHarnessMessage(v, "d@e.invalid")).toEqual({ to: "d@e.invalid" });
  });
});
