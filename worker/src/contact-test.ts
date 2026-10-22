// TEMPORARY live-test harness for the CONTACT_EMAIL send binding. Standalone Worker: no D1, queues, providers, assets,
// admin or scheduled code. Fails closed (404 for everything) unless CONTACT_TEST_TOKEN (>= 32 chars) is set, and every
// request needs `Authorization: Bearer <token>`. It uses the REAL binding; there is no fake delivery path.
import { contactSenderFrom, handleContact, type ContactSender } from "./http/contact";
import { errorResult, jsonResult, safeRequestId, toResponse } from "./http/headers";
import { diagnoseSendError, type SendDiagnostic } from "./contact-test-diagnostic";
import { buildHarnessMessage } from "./contact-test-message";

export interface ContactTestEnv {
  CONTACT_EMAIL?: unknown;
  CONTACT_TEST_TOKEN?: string;
  /** Plain var set in the private config to the verified destination address. Never taken from the request. */
  CONTACT_TEST_TO?: unknown;
}

const RECIPIENT_RE = /^[^\s,;<>"'()@]+@[^\s,;<>"'()@]+$/;
function validRecipient(v: unknown): v is string {
  return typeof v === "string" && v.length <= 254 && RECIPIENT_RE.test(v);
}
const RECIPIENT_NOT_CONFIGURED: SendDiagnostic = { errorName: "none", errorCode: null, classification: "recipient_not_configured", keywords: [] };

const MIN_TOKEN_LENGTH = 32;
/** Best-effort abuse cap: per isolate only (module state resets on a new isolate), not a real rate limit. */
export const MAX_SENDS_PER_ISOLATE = 5;
let sendAttempts = 0;

async function sha256(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

async function authorized(request: Request, token: string): Promise<boolean> {
  const header = request.headers.get("Authorization") ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice(7) : "";
  const [a, b] = await Promise.all([sha256(presented), sha256(token)]);
  let diff = header.startsWith("Bearer ") ? 0 : 1;
  for (let i = 0; i < 32; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export default {
  async fetch(request: Request, env: ContactTestEnv): Promise<Response> {
    const requestId = safeRequestId(crypto.randomUUID());
    const notFound = (): Response => toResponse(errorResult("not_found", { requestId }), requestId);

    const token = env?.CONTACT_TEST_TOKEN;
    if (typeof token !== "string" || token.length < MIN_TOKEN_LENGTH) return notFound();
    if (!(await authorized(request, token))) return notFound();

    const path = new URL(request.url).pathname;
    const binding = contactSenderFrom(env.CONTACT_EMAIL);

    if (request.method === "GET" && path === "/health") {
      return toResponse(jsonResult(200, { ok: true, contactBinding: binding !== undefined, recipientConfigured: validRecipient(env.CONTACT_TEST_TO) }), requestId);
    }
    if (request.method !== "POST" || path !== "/api/contact") return notFound();

    const recipient = env.CONTACT_TEST_TO;
    let captured: SendDiagnostic | undefined;
    let capped = false;
    const wrapped: ContactSender | undefined =
      binding === undefined
        ? undefined
        : {
            async send(message: unknown): Promise<unknown> {
              if (!validRecipient(recipient)) {
                captured = RECIPIENT_NOT_CONFIGURED;
                throw new Error("recipient");
              }
              if (sendAttempts >= MAX_SENDS_PER_ISOLATE) {
                capped = true;
                throw new Error("cap");
              }
              sendAttempts += 1;
              try {
                return await binding.send(buildHarnessMessage(message, recipient));
              } catch (err) {
                captured = diagnoseSendError(err);
                throw err;
              }
            },
          };

    const r = await handleContact(request, requestId, wrapped);
    if (capped) {
      return toResponse(errorResult("rate_limited", { requestId }), requestId);
    }
    if (r.status === 503 && captured !== undefined && typeof r.body === "object" && r.body !== null) {
      return toResponse({ ...r, body: { ...(r.body as Record<string, unknown>), cfErrorCode: captured.errorCode ?? "unknown", diagnostic: captured } }, requestId);
    }
    return toResponse(r, requestId);
  },
};
