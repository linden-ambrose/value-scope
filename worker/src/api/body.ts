// Bounded JSON request-body reader (queue-lifecycle.md section 2). The cap is enforced on the STREAM, not on Content-Length.
export const DEFAULT_MAX_BODY_BYTES = 2048;

export type ReadJsonResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly code: "invalid_request" | "payload_too_large"; readonly problem: string };

const bad = (problem: string): ReadJsonResult => ({ ok: false, code: "invalid_request", problem });
const tooLarge: ReadJsonResult = { ok: false, code: "payload_too_large", problem: "body_too_large" };

function isJsonContentType(header: string | null): boolean | "bad_charset" {
  if (header === null) return false;
  const parts = header.split(";").map((p) => p.trim().toLowerCase());
  if (parts[0] !== "application/json") return false;
  for (const p of parts.slice(1)) {
    if (p.startsWith("charset=") && p.slice(8).replace(/"/g, "") !== "utf-8") return "bad_charset";
  }
  return true;
}

/**
 * Reads and strictly parses a JSON body. Never throws. A false or missing Content-Length is not trusted: bytes are
 * counted while reading and the stream is cancelled as soon as more than `maxBytes` arrive. Non-object top levels are
 * returned as parsed values; the caller's validator rejects them.
 */
export async function readJsonBody(request: Request, maxBytes: number = DEFAULT_MAX_BODY_BYTES): Promise<ReadJsonResult> {
  try {
    const ct = isJsonContentType(request.headers.get("content-type"));
    if (ct !== true) return bad(ct === false ? "content_type" : "charset");

    const declared = request.headers.get("content-length");
    if (declared !== null && /^[0-9]+$/.test(declared.trim()) && Number(declared.trim()) > maxBytes) return tooLarge;

    if (request.body === null) return bad("empty_body");
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return tooLarge;
        }
        chunks.push(value);
      }
    } catch {
      return bad("unreadable_body");
    }
    if (total === 0) return bad("empty_body");

    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const c of chunks) {
      bytes.set(c, offset);
      offset += c.byteLength;
    }
    let text: string;
    try {
      // ignoreBOM: true keeps a leading BOM in the text so that JSON.parse rejects it (strict JSON).
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return bad("invalid_encoding");
    }
    try {
      return { ok: true, value: JSON.parse(text) as unknown };
    } catch {
      return bad("invalid_json");
    }
  } catch {
    return bad("unreadable_body");
  }
}
