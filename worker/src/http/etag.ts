// GET /api/searches/{id} ETag (data-contracts.md section 14; queue-lifecycle.md section 15). Pure.
// ETag: "<searchId>-v<version>-<limit>-<section>-<F>-<C>"; F = fresh|stale|expired|none, C = capacity reason or 0.
// section token = <section|all>, plus `@o<offset>` when a cursor is present (e.g. `ranked@o2`), so cursor pages never share
// an ETag. C gets the suffix `~ld` when results.staleReason is `low_demand` (a demand-only stale serve has no capacity
// reason, but its body differs from a staleReason-null body).
// Optional last segment R (`-r...`), so a 304 never hides retry/failure state that changes without a version bump:
//  - failed search: `rf<epochSeconds of failure.retryAfter>` or `rf0` when retryAfter is null (a reset that passes => 200);
//  - non-terminal search with a public retry block: `r<hex8>` = FNV-1a 32 digest of the SANITISED RetryMetadata
//    (attempt, maxAttempts, nextRetryAt, lastError code + at; never raw job text);
//  - terminal-succeeded (complete/partial), or non-terminal without retry state: omitted (ETag unchanged, 1-row 304 path).
// Optional segment G (`-g<hex8>`, M29) before R: present whenever a stored result blob is served; FNV-1a 32 digest of the
// sorted label_usable product ids of the served search (the E2 label gate input). It changes the tag of every pre-M29 blob
// and whenever label eligibility of a served product changes (no search version bump happens on label ingest).
// Statement cost: a terminal fresh 304 stays 1 statement without a served blob (+1, the label_evidence read, with one);
// failed / non-terminal searches pay +1 (the jobs PK read).
// The caller computes F, C and R BEFORE comparing If-None-Match; a stored version alone never decides a 304.

export type EtagF = "fresh" | "stale" | "expired" | "none";

export interface EtagParts {
  readonly searchId: string;
  readonly version: number;
  readonly limit: number;
  /** Omitted section => "all" (doc names no token for "top `limit` of each"). */
  readonly section: string | undefined;
  readonly f: EtagF;
  /** CapacityView.etagClass; forced to "0" unless F is stale/expired. */
  readonly c: string;
  /** Decoded cursor offset when a cursor was sent (undefined = no cursor). */
  readonly cursorOffset?: number;
  /** results.staleReason === "low_demand" (only meaningful while F is stale/expired). */
  readonly lowDemand?: boolean;
  /** R token from failedEtagToken / retryEtagToken; undefined (or "") => segment omitted. */
  readonly r?: string;
  /** G token from labelGateEtagToken (M29); undefined (or "") => segment omitted. */
  readonly g?: string;
}

/** M29 G token: `g<hex8>` over the sorted label_usable product ids of the served search. */
export function labelGateEtagToken(labelUsableIds: readonly string[]): string {
  return `g${fnv1a8(JSON.stringify([...labelUsableIds].sort()))}`;
}

export interface RetryDigestInput {
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly nextRetryAt: string | null;
  readonly lastError: { readonly code: string; readonly at: string } | null;
}

/** 32-bit FNV-1a, lower-case hex, 8 chars. Change detection only (not a security boundary). */
export function fnv1a8(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** Failed search: `rf<epochSeconds>` of the derived failure.retryAfter, `rf0` when it is null or unparsable. */
export function failedEtagToken(retryAfter: string | null): string {
  const t = retryAfter === null ? Number.NaN : Date.parse(retryAfter);
  return Number.isFinite(t) && t >= 0 ? `rf${Math.floor(t / 1000)}` : "rf0";
}

/** Non-terminal search: `r<hex8>` digest of the sanitised public retry block; undefined when there is none. */
export function retryEtagToken(retry: RetryDigestInput | null): string | undefined {
  if (retry === null) return undefined;
  const canon = JSON.stringify([retry.attempt, retry.maxAttempts, retry.nextRetryAt, retry.lastError?.code ?? null, retry.lastError?.at ?? null]);
  return `r${fnv1a8(canon)}`;
}

export function buildEtag(p: EtagParts): string {
  const notFresh = p.f === "stale" || p.f === "expired";
  const c = (notFresh ? p.c : "0") + (notFresh && p.lowDemand === true ? "~ld" : "");
  const section = (p.section ?? "all") + (p.cursorOffset === undefined ? "" : `@o${p.cursorOffset}`);
  const r = p.r === undefined || p.r === "" ? "" : `-${p.r}`;
  const g = p.g === undefined || p.g === "" ? "" : `-${p.g}`;
  return `"${p.searchId}-v${p.version}-${p.limit}-${section}-${p.f}-${c}${g}${r}"`;
}

/**
 * RFC 9110 section 13.1.2: If-None-Match uses the WEAK comparison (W/ prefixes ignored); `*` matches any current
 * representation. A malformed list yields no match (the request is answered normally, never a wrong 304).
 */
export function ifNoneMatchMatches(header: string | null, etag: string): boolean {
  if (header === null) return false;
  const h = header.trim();
  if (h === "*") return true;
  const target = opaque(etag);
  if (target === null) return false;
  let i = 0;
  const n = h.length;
  while (i < n) {
    while (i < n && (h[i] === " " || h[i] === "\t" || h[i] === ",")) i++;
    if (i >= n) break;
    if (h.startsWith("W/", i)) i += 2;
    if (h[i] !== '"') return false;
    const end = h.indexOf('"', i + 1);
    if (end < 0) return false;
    const tag = h.slice(i, end + 1);
    if (tag === target) return true;
    i = end + 1;
    while (i < n && (h[i] === " " || h[i] === "\t")) i++;
    if (i < n && h[i] !== ",") return false;
  }
  return false;
}

function opaque(etag: string): string | null {
  const e = etag.startsWith("W/") ? etag.slice(2) : etag;
  return e.length >= 2 && e.startsWith('"') && e.endsWith('"') ? e : null;
}
