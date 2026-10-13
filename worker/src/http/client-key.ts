// Per-client creation counter key (queue-lifecycle.md section 9, DAILY_IP_SEARCH_LIMIT; architecture.md section 11 Privacy):
//   ip:<bucket>:<yyyymmdd UTC>, bucket = clientBucket() below.
// The client address is read ONLY from CF-Connecting-IP (set by Cloudflare; X-Forwarded-For is client-controlled).
// Bucket, in order: (1) IP_HASH_SALT set and an address => HMAC-SHA256(IP_HASH_SALT, identity), 32 hex; (2) salt MISSING and an
// address => `u` + unsalted SHA-256(identity), 32 hex (privacy-weaker: a known address can be confirmed by hashing it; the
// caller alerts `ip_hash_salt_missing`), so distinct clients never share one bucket (one client cannot lock everyone out);
// (3) no parseable address at all => the shared fail-safe bucket `unknown` (the limit still bites). The raw address is never
// stored or logged.

export const UNKNOWN_CLIENT = "unknown";
const DAY_MS = 86_400_000;

export function utcDayKey(nowMs: number): string {
  const d = new Date(nowMs);
  const p2 = (n: number): string => String(n).padStart(2, "0");
  return `${String(d.getUTCFullYear()).padStart(4, "0")}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}`;
}

/** Start of the next UTC day (the counter window end). */
export function nextUtcMidnight(nowMs: number): number {
  return (Math.floor(nowMs / DAY_MS) + 1) * DAY_MS;
}

function parseIpv4(s: string): number[] | null {
  const parts = s.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    out.push(n);
  }
  return out;
}

/** 8 hextets, or null. Accepts `::` compression, a trailing dotted IPv4 and strips a zone id. */
function parseIpv6(raw: string): number[] | null {
  let s = raw;
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  if (s.length === 0 || s.length > 45) return null;
  let tail: number[] = [];
  const lastColon = s.lastIndexOf(":");
  if (s.slice(lastColon + 1).includes(".")) {
    const v4 = parseIpv4(s.slice(lastColon + 1));
    if (v4 === null) return null;
    tail = [(v4[0]! << 8) | v4[1]!, (v4[2]! << 8) | v4[3]!];
    s = s.slice(0, lastColon + 1); // keeps "...::" intact; a single trailing ":" separator is dropped below
    if (!s.endsWith("::")) s = s.slice(0, -1);
  }
  const hex = (g: string): number | null => (/^[0-9a-fA-F]{1,4}$/.test(g) ? parseInt(g, 16) : null);
  const dbl = s.indexOf("::");
  if (dbl !== s.lastIndexOf("::")) return null;
  const want = 8 - tail.length;
  let groups: number[];
  if (dbl >= 0) {
    const left = s.slice(0, dbl);
    const right = s.slice(dbl + 2);
    const l = left === "" ? [] : left.split(":").map(hex);
    const r = right === "" ? [] : right.split(":").map(hex);
    if (l.some((x) => x === null) || r.some((x) => x === null)) return null;
    const fill = want - l.length - r.length;
    if (fill < 1) return null;
    groups = [...(l as number[]), ...new Array<number>(fill).fill(0), ...(r as number[])];
  } else {
    const g = s.split(":").map(hex);
    if (g.length !== want || g.some((x) => x === null)) return null;
    groups = g as number[];
  }
  const all = [...groups, ...tail];
  return all.length === 8 ? all : null;
}

/** Canonical client identity: `v4:a.b.c.d` or `v6:<first four hextets>::/64`; IPv4-mapped IPv6 counts as IPv4. Null if unparseable. */
export function clientIdentity(ip: string | null): string | null {
  if (ip === null) return null;
  const s = ip.trim();
  if (s.length === 0 || s.length > 64) return null;
  const v4 = parseIpv4(s);
  if (v4 !== null) return `v4:${v4.join(".")}`;
  if (!s.includes(":")) return null;
  const v6 = parseIpv6(s);
  if (v6 === null) return null;
  if (v6.slice(0, 5).every((x) => x === 0) && v6[5] === 0xffff) {
    return `v4:${v6[6]! >> 8}.${v6[6]! & 255}.${v6[7]! >> 8}.${v6[7]! & 255}`;
  }
  return `v6:${v6.slice(0, 4).map((x) => x.toString(16)).join(":")}::/64`;
}

async function hmacHex(secret: string, data: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(data)));
  let out = "";
  for (const b of sig.slice(0, 16)) out += b.toString(16).padStart(2, "0");
  return out;
}

async function sha256Hex(data: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data)));
  let out = "";
  for (const b of d.slice(0, 16)) out += b.toString(16).padStart(2, "0");
  return out;
}

export interface ClientBucket {
  readonly bucket: string;
  /** True when an address was present but IP_HASH_SALT is not: the caller raises `ip_hash_salt_missing` (no value). */
  readonly saltMissing: boolean;
}

export async function clientBucket(request: Request, salt: string | null): Promise<ClientBucket> {
  const id = clientIdentity(request.headers.get("CF-Connecting-IP"));
  if (id === null) return { bucket: UNKNOWN_CLIENT, saltMissing: false };
  if (salt === null || salt.length === 0) return { bucket: `u${await sha256Hex(id)}`, saltMissing: true };
  return { bucket: await hmacHex(salt, id), saltMissing: false };
}

export async function clientCounterKey(request: Request, salt: string | null, nowMs: number): Promise<string> {
  return `ip:${(await clientBucket(request, salt)).bucket}:${utcDayKey(nowMs)}`;
}
