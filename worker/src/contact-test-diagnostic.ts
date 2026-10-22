// Redacted send-failure diagnostic for the TEMPORARY contact live-test harness (src/contact-test.ts). Pure: no runtime
// globals, so unit tests can import it.

const CODE_RE = /^E_[A-Z0-9_]{1,64}$/;
const MAX_SCAN = 2000;
export const DOCUMENTED_CODES = [
  "E_VALIDATION_ERROR", "E_FIELD_MISSING", "E_TOO_MANY_RECIPIENTS", "E_TOO_MANY_ATTACHMENTS", "E_SENDER_NOT_VERIFIED",
  "E_RECIPIENT_NOT_ALLOWED", "E_RECIPIENT_SUPPRESSED", "E_ACCOUNT_SUSPENDED", "E_SENDER_DOMAIN_NOT_AVAILABLE", "E_CONTENT_TOO_LARGE",
  "E_DELIVERY_FAILED", "E_RATE_LIMIT_EXCEEDED", "E_DAILY_LIMIT_EXCEEDED", "E_INTERNAL_SERVER_ERROR", "E_HEADER_NOT_ALLOWED",
  "E_HEADER_USE_API_FIELD", "E_HEADER_VALUE_INVALID", "E_HEADER_VALUE_TOO_LONG", "E_HEADER_NAME_INVALID", "E_HEADERS_TOO_LARGE", "E_HEADERS_TOO_MANY",
] as const;
const DOCUMENTED = new Set<string>(DOCUMENTED_CODES);
const CODE_CLASS: Record<string, string> = {
  E_FIELD_MISSING: "field_missing",
  E_VALIDATION_ERROR: "validation_error",
  E_RECIPIENT_NOT_ALLOWED: "destination_not_allowed",
  E_SENDER_NOT_VERIFIED: "sender_not_verified",
  E_SENDER_DOMAIN_NOT_AVAILABLE: "sender_domain_unavailable",
  E_RATE_LIMIT_EXCEEDED: "rate_limited",
  E_DAILY_LIMIT_EXCEEDED: "rate_limited",
  E_ACCOUNT_SUSPENDED: "account_suspended",
  E_RECIPIENT_SUPPRESSED: "recipient_suppressed",
  E_DELIVERY_FAILED: "delivery_failed",
  E_INTERNAL_SERVER_ERROR: "internal_error",
};
const NAME_ALLOW = new Set(["Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError", "DOMException", "AbortError", "TimeoutError"]);
const KEYWORDS = ["allowed", "binding", "destination", "domain", "from", "invalid", "limit", "missing", "not", "onboard", "permission", "plan", "quota", "recipient", "sender", "to", "undefined", "unverified", "verified"] as const;
const KEYWORD_RES = KEYWORDS.map((k) => [k, new RegExp(`\\b${k}\\b`, "i")] as const);

export interface SendDiagnostic {
  errorName: string;
  errorCode: string | null;
  classification: string;
  keywords: string[];
}

function codeOf(o: unknown): string | null {
  if (typeof o !== "object" || o === null) return null;
  const code = (o as { code?: unknown }).code;
  if (typeof code !== "string") return null;
  if (DOCUMENTED.has(code)) return code;
  return CODE_RE.test(code) ? "unlisted" : null;
}

function classify(code: string | null, msg: string): string {
  if (code === "unlisted") return "unlisted_code";
  if (code !== null) return CODE_CLASS[code] ?? "listed_code_other";
  if (/Cannot read propert(y|ies) of (undefined|null) \(reading '(email|to)'\)/.test(msg)) return "recipient_missing";
  if (/^email to .* not allowed$/s.test(msg) || /not in allowed_destination_addresses/i.test(msg)) return "destination_not_allowed";
  if (/^email from .* not allowed$/s.test(msg)) return "sender_not_allowed";
  if (/sender.*not verified/i.test(msg)) return "sender_not_verified";
  if (/domain.*not available/i.test(msg)) return "sender_domain_unavailable";
  if (/rate.?limit|too many/i.test(msg)) return "rate_limited";
  if (/\bnot (enabled|entitled|available on)\b|\bupgrade\b|\bplan\b/i.test(msg)) return "not_entitled";
  if (/Cannot read propert/.test(msg)) return "property_of_undefined";
  return "unclassified";
}

/** Pure, never throws. Output fields come only from fixed sets or a validated E_ code; no input text is echoed. */
export function diagnoseSendError(err: unknown): SendDiagnostic {
  if (typeof err !== "object" && typeof err !== "function") {
    return { errorName: "non_error", errorCode: null, classification: "unclassified", keywords: [] };
  }
  if (err === null) return { errorName: "non_error", errorCode: null, classification: "unclassified", keywords: [] };
  try {
    const o = err as { name?: unknown; message?: unknown; cause?: unknown };
    const name = o.name;
    const errorName = typeof name === "string" ? (NAME_ALLOW.has(name) ? name : "other_error") : "unknown_object";
    const errorCode = codeOf(err) ?? codeOf(o.cause);
    const msg = typeof o.message === "string" ? o.message.slice(0, MAX_SCAN) : "";
    const keywords = KEYWORD_RES.filter(([, re]) => re.test(msg)).map(([k]) => k).sort();
    return { errorName, errorCode, classification: classify(errorCode, msg), keywords };
  } catch {
    return { errorName: "unknown_object", errorCode: null, classification: "unclassified", keywords: [] };
  }
}
