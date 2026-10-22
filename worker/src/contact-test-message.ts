// Pure message builder for the TEMPORARY contact live-test harness. No imports, no runtime globals.
// Only an allowlist of string fields is copied; `to` is always the configured recipient. cc/bcc/headers/etc. are never forwarded.

export interface HarnessMessage {
  to: string;
  from?: string;
  subject?: string;
  text?: string;
  replyTo?: string;
}

export function buildHarnessMessage(handlerMessage: unknown, recipient: string): HarnessMessage {
  const out: HarnessMessage = { to: recipient };
  if (typeof handlerMessage !== "object" || handlerMessage === null) return out;
  const m = handlerMessage as Record<string, unknown>;
  if (typeof m["from"] === "string") out.from = m["from"];
  if (typeof m["subject"] === "string") out.subject = m["subject"];
  if (typeof m["text"] === "string") out.text = m["text"];
  if (typeof m["replyTo"] === "string") out.replyTo = m["replyTo"];
  return out;
}
