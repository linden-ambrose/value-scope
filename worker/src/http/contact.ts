// POST/GET /api/contact (M36). Delivery is one email via the optional CONTACT_EMAIL send binding. The recipient is
// explicit (CONTACT_TO_ADDRESS, which must equal the binding's destination_address; Workers Free rejects a missing
// `to`). Nothing is stored; submitted text is never logged; no IP, user agent or headers are read. The handler receives
// ONLY the sender built from the binding and recipient (never env), so the website-first mode stays DB/queue free.
import type { ContactAcceptedResponse, ContactStatusResponse } from "@valuescope/contracts";
import { readJsonBody } from "../api/body";
import type { ValidationDetail } from "../api/errors";
import type { HandlerResult } from "./contracts";
import { errorResult, jsonResult } from "./headers";

/** Structural subset of the Cloudflare send_email binding (kept loose). */
export interface ContactSender {
  send(message: unknown): Promise<unknown>;
}

export const CONTACT_FROM_ADDRESS = "contact@valuescope.shop";
export const CONTACT_SUBJECT_PREFIX = "[ValueScope contact] ";
export const CONTACT_MAX_BODY_BYTES = 8 * 1024;
export const CONTACT_MIN_ELAPSED_MS = 3000;

/** Returns the binding only when it exposes a send function; anything else means "no transport". */
export function contactSenderFrom(binding: unknown): ContactSender | undefined {
  try {
    return typeof binding === "object" && binding !== null && typeof (binding as { send?: unknown }).send === "function"
      ? (binding as ContactSender)
      : undefined;
  } catch {
    return undefined;
  }
}

export const CONTACT_RECIPIENT_VAR = "CONTACT_TO_ADDRESS";

export interface ContactMessage {
  readonly replyTo: string;
  readonly subject: string;
  readonly text: string;
}

const RECIPIENT_RE = /^[^\s,;<>"'()@]+@[^\s,;<>"'()@.]+(\.[^\s,;<>"'()@.]+)+$/;

/** One plain address: no list, display name, whitespace, control characters; domain contains a dot. */
export function validContactRecipient(v: unknown): v is string {
  // eslint-disable-next-line no-control-regex
  return typeof v === "string" && v.length <= 254 && RECIPIENT_RE.test(v) && !/[\u0000-\u001f\u007f]/.test(v);
}

/** Sender bound to an explicit recipient; undefined unless both the binding and the recipient are usable. */
export function contactTransportFrom(binding: unknown, recipient: unknown): ContactSender | undefined {
  const sender = contactSenderFrom(binding);
  if (sender === undefined || !validContactRecipient(recipient)) return undefined;
  const to: string = recipient;
  return {
    send(message: unknown): Promise<unknown> {
      const m = (typeof message === "object" && message !== null ? message : {}) as Record<string, unknown>;
      const str = (k: string): string => (typeof m[k] === "string" ? (m[k] as string) : "");
      return sender.send({ to, from: CONTACT_FROM_ADDRESS, replyTo: str("replyTo"), subject: str("subject"), text: str("text") });
    },
  };
}

const EMAIL_RE = /^[^\s@,;<>]+@[^\s@,;<>.]+(\.[^\s@,;<>.]+)+$/;
// eslint-disable-next-line no-control-regex
const BAD_CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/;
const CRLF_RE = /[\r\n]/;
const KNOWN = new Set(["name", "email", "subject", "message", "website", "elapsedMs"]);

type Parsed = { readonly name: string; readonly email: string; readonly subject: string; readonly message: string };

function validate(body: unknown): { ok: true; value: Parsed } | { ok: false; details: ValidationDetail[] } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return { ok: false, details: [{ field: "body", problem: "not_an_object" }] };
  const r = body as Record<string, unknown>;
  const d: ValidationDetail[] = [];
  if (Object.keys(r).some((k) => !KNOWN.has(k))) d.push({ field: "body", problem: "unknown_key" });

  const str = (k: string, required: boolean): string => {
    const v = r[k];
    if (v === undefined || v === null) {
      if (required) d.push({ field: k, problem: "required" });
      return "";
    }
    if (typeof v !== "string") {
      d.push({ field: k, problem: "not_a_string" });
      return "";
    }
    return v.trim();
  };
  const name = str("name", false);
  if (name.length > 100) d.push({ field: "name", problem: "too_long" });
  else if (BAD_CONTROL_RE.test(name) || CRLF_RE.test(name)) d.push({ field: "name", problem: "invalid_characters" });

  const email = str("email", true);
  if (email.length > 254) d.push({ field: "email", problem: "too_long" });
  else if (email.length > 0 && !EMAIL_RE.test(email)) d.push({ field: "email", problem: "malformed" });

  const subject = str("subject", true);
  if (subject.length > 150) d.push({ field: "subject", problem: "too_long" });
  else if (CRLF_RE.test(subject) || BAD_CONTROL_RE.test(subject)) d.push({ field: "subject", problem: "invalid_characters" });
  else if (r["subject"] !== undefined && r["subject"] !== null && typeof r["subject"] === "string" && subject.length === 0) d.push({ field: "subject", problem: "required" });

  const message = str("message", true);
  if (message.length > 5000) d.push({ field: "message", problem: "too_long" });
  else if (BAD_CONTROL_RE.test(message)) d.push({ field: "message", problem: "invalid_characters" });
  else if (typeof r["message"] === "string" && message.length < 10) d.push({ field: "message", problem: "too_short" });

  if (typeof r["email"] === "string" && r["email"].trim().length === 0) d.push({ field: "email", problem: "required" });

  // Bot filters: generic details that do not reveal the honeypot or the timing rule.
  const hp = r["website"];
  if (hp !== undefined && hp !== null && (typeof hp !== "string" || hp.trim().length > 0)) d.push({ field: "body", problem: "rejected" });
  const el = r["elapsedMs"];
  if (el !== undefined && el !== null && (typeof el !== "number" || !Number.isFinite(el) || el < CONTACT_MIN_ELAPSED_MS)) {
    d.push({ field: "body", problem: "rejected" });
  }
  if (d.length > 0) {
    // De-duplicate (email "required" may be pushed twice).
    const seen = new Set<string>();
    return { ok: false, details: d.filter((x) => (seen.has(`${x.field}:${x.problem}`) ? false : (seen.add(`${x.field}:${x.problem}`), true))) };
  }
  return { ok: true, value: { name, email, subject, message } };
}

export async function handleContact(request: Request, requestId: string, sender: ContactSender | undefined): Promise<HandlerResult> {
  if (request.method === "GET") {
    const body: ContactStatusResponse = { available: sender !== undefined };
    return jsonResult(200, body);
  }
  if (request.method !== "POST") return errorResult("method_not_allowed", { requestId, allow: ["GET", "POST"] });

  const body = await readJsonBody(request, CONTACT_MAX_BODY_BYTES);
  if (!body.ok) {
    return body.code === "payload_too_large"
      ? errorResult("payload_too_large", { requestId })
      : errorResult("invalid_request", { requestId, details: [{ field: "body", problem: body.problem }] });
  }
  const v = validate(body.value);
  if (!v.ok) return errorResult("invalid_request", { requestId, details: v.details });
  if (sender === undefined) return errorResult("service_unavailable", { requestId });

  const { name, email, subject, message } = v.value;
  const text = [`Name: ${name === "" ? "(not given)" : name}`, `Email: ${email}`, `Subject: ${subject}`, `Request ID: ${requestId}`, "", message].join("\n");
  try {
    await sender.send({ from: CONTACT_FROM_ADDRESS, replyTo: email, subject: CONTACT_SUBJECT_PREFIX + subject, text });
  } catch {
    return errorResult("service_unavailable", { requestId });
  }
  const ok: ContactAcceptedResponse = { accepted: true, requestId };
  return jsonResult(202, ok);
}
