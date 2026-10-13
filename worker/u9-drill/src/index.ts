// U9 queue drill: standalone, zero imports, no application code, no D1, no providers, no secrets beyond DRILL_TOKEN.
// Sends exactly one message per accepted request; the consumer always retries until max_retries, then the DLQ acks.

interface DrillMessage {
  v: 1;
  kind: "u9_drill";
  marker: string;
  startedAt: number;
}

interface Env {
  DRILL_QUEUE: Queue<DrillMessage>;
  DRILL_TOKEN?: string;
}

const MARKER_RE = /^[A-Za-z0-9_-]{8,40}$/;
const MAX_BODY_BYTES = 256;
const RETRY_DELAY_SECONDS = 2;
const sentMarkers = new Set<string>();

const enc = new TextEncoder();

async function digest(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}

async function tokenMatches(header: string | null, token: string): Promise<boolean> {
  const presented = header !== null && header.startsWith("Bearer ") ? header.slice(7) : "";
  const [a, b] = await Promise.all([digest(presented), digest(token)]);
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

function generateMarker(): string {
  const b = crypto.getRandomValues(new Uint8Array(8));
  return "drill-" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

function isDrillMessage(x: unknown): x is DrillMessage {
  if (typeof x !== "object" || x === null) return false;
  const m = x as Record<string, unknown>;
  return m["kind"] === "u9_drill" && m["v"] === 1 && typeof m["marker"] === "string" && MARKER_RE.test(m["marker"]) && typeof m["startedAt"] === "number";
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const token = env.DRILL_TOKEN;
    if (token === undefined || token === "") return json({ error: "not_found" }, 404);
    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/drill/start") return json({ error: "not_found" }, 404);
    if (!(await tokenMatches(request.headers.get("authorization"), token))) return json({ error: "unauthorized" }, 401);

    const declared = Number(request.headers.get("content-length") ?? "0");
    if (declared > MAX_BODY_BYTES) return json({ error: "body_too_large" }, 413);
    const raw = new Uint8Array(await request.arrayBuffer());
    if (raw.byteLength > MAX_BODY_BYTES) return json({ error: "body_too_large" }, 413);

    let marker = "";
    if (raw.byteLength > 0) {
      try {
        const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
        const m = typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>)["marker"] : undefined;
        if (typeof m === "string") marker = m;
      } catch {
        return json({ error: "bad_request" }, 400);
      }
    }
    if (marker === "") marker = generateMarker();
    if (!MARKER_RE.test(marker)) return json({ error: "bad_marker" }, 400);
    if (sentMarkers.has(marker)) return json({ error: "already_sent" }, 409);
    sentMarkers.add(marker);
    try {
      await env.DRILL_QUEUE.send({ v: 1, kind: "u9_drill", marker, startedAt: Date.now() });
    } catch {
      sentMarkers.delete(marker);
      return json({ error: "send_failed" }, 502);
    }
    return json({ sent: 1, marker }, 200);
  },

  async queue(batch: MessageBatch<unknown>, _env: Env): Promise<void> {
    const isDlq = batch.queue.includes("-dlq");
    for (const message of batch.messages) {
      try {
        const body = message.body;
        if (!isDrillMessage(body)) {
          console.log(JSON.stringify({ event: "u9_ignored", queue: batch.queue, attempts: message.attempts, id: message.id }));
          message.ack();
          continue;
        }
        const now = Date.now();
        console.log(
          JSON.stringify({
            event: isDlq ? "u9_dlq" : "u9_delivery",
            queue: batch.queue,
            attempts: message.attempts,
            id: message.id,
            marker: body.marker,
            now,
            elapsedSinceStartMs: now - body.startedAt,
            retryDelaySeconds: isDlq ? null : RETRY_DELAY_SECONDS,
          }),
        );
        if (isDlq) message.ack();
        else message.retry({ delaySeconds: RETRY_DELAY_SECONDS });
      } catch {
        // never throw from the consumer
      }
    }
  },
};
