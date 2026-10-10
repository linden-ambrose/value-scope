// Runtime validators for queue messages (data-contracts.md section 10). INTERNAL, pure, synchronous, never throw.
// Error results carry only a reason code and a field path, NEVER input values, so they are safe to log.
// A failed validation is a POISON message: the consumer acks and logs it, it must never be retried.
import type { IdempotencyKey, JobId, ProductId, SearchId, EpochMs } from "@valuescope/contracts";
import { JOB_STAGES, QUEUE_MESSAGE_TYPES } from "./enums";
import type { NutritionLookupMessage, QueueMessage, SearchAdvanceMessage } from "./queue";

export type ValidationReason =
  | "not_an_object"
  | "missing_field"
  | "unknown_key"
  | "wrong_type"
  | "out_of_range"
  | "invalid_id"
  | "invalid_enum"
  | "unsupported_version"
  | "unknown_type"
  | "invalid_idempotency_key"
  | "duplicate_items"
  | "inconsistent";

export type ValidationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: ValidationReason; readonly field?: string };

// Limits. The docs define: v = 1, 1..5 unique productIds, search.advance resend <= 5 (queue-lifecycle.md: "resend_count <= 5",
// "> 5 fails the job"), nutrition resend = 0. The docs are SILENT on the string maxima below; these are my choices.
export const MAX_ID_LENGTH = 64; // ids: srch_/job_ + 20 chars, snap_ + 20; product ids are longer (asin/url/raw) and get MAX_PRODUCT_ID_LENGTH
export const MAX_PRODUCT_ID_LENGTH = 160; // 'unidentified:<MKT>:srch_<20>:<ordinal>' and 'url:<MKT>:<64 hex>' fit well below this
export const MAX_TRACE_LENGTH = 128; // messageId and traceId
export const MAX_RESEND = 5;
export const MAX_PRODUCT_IDS = 5;
export const MAX_BATCH_INDEX = 1_000_000; // docs silent on batchIndex bound; sanity cap

// '<prefix>_' + 20 chars. The 20-char alphabet is not specified ("time-sortable random"); accept [0-9A-Za-z_-].
const SEARCH_ID_RE = /^srch_[0-9A-Za-z_-]{20}$/;
const JOB_ID_RE = /^job_[0-9A-Za-z_-]{20}$/;
const SNAPSHOT_ID_RE = /^snap_[0-9A-Za-z_-]{20}$/;
// ProductId formats: data-contracts.md section 3 key table. Marketplace code: 2..5 upper-case letters (docs do not fix the length).
const PRODUCT_ID_RE = /^(?:asin:[A-Z]{2,5}:[A-Z0-9]{10}|(?:url|raw):[A-Z]{2,5}:[0-9a-f]{64}|unidentified:[A-Z]{2,5}:srch_[0-9A-Za-z_-]{20}:[0-9]{1,9})$/;
const BATCH_INDEX_RE = /^(?:0|[1-9][0-9]{0,6})$/;
const ROUND_RE = /^[1-9][0-9]{0,8}$/;

const ORIGINS = ["api", "consumer", "sweeper"] as const;

const fail = (reason: ValidationReason, field?: string): { ok: false; reason: ValidationReason; field?: string } =>
  field === undefined ? { ok: false, reason } : { ok: false, reason, field };

type Rec = Record<string, unknown>;
type Check<T> = { ok: true; value: T } | { ok: false; reason: ValidationReason; field?: string };

export function isPlainRecord(x: unknown): x is Rec {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return false;
  const proto: unknown = Object.getPrototypeOf(x);
  return proto === Object.prototype || proto === null;
}

/** Own enumerable string keys; callers reject any key not in their allow-list (this covers __proto__ / constructor). */
export function firstUnknownKey(o: Rec, allowed: readonly string[]): string | null {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) return "<key>"; // never echo the key itself
  return null;
}

export function readString(o: Rec, key: string, maxLen: number): Check<string> {
  if (!Object.prototype.hasOwnProperty.call(o, key)) return fail("missing_field", key);
  const v = o[key];
  if (typeof v !== "string") return fail("wrong_type", key);
  if (v.length === 0 || v.length > maxLen) return fail("out_of_range", key);
  return { ok: true, value: v };
}

export function readInt(o: Rec, key: string, min: number, max: number): Check<number> {
  if (!Object.prototype.hasOwnProperty.call(o, key)) return fail("missing_field", key);
  const v = o[key];
  if (typeof v !== "number" || !Number.isSafeInteger(v)) return fail("wrong_type", key);
  if (v < min || v > max) return fail("out_of_range", key);
  return { ok: true, value: v };
}

export function readEnum<T extends string>(o: Rec, key: string, allowed: readonly T[]): Check<T> {
  if (!Object.prototype.hasOwnProperty.call(o, key)) return fail("missing_field", key);
  const v = o[key];
  if (typeof v !== "string") return fail("wrong_type", key);
  const hit = allowed.find((a) => a === v);
  return hit === undefined ? fail("invalid_enum", key) : { ok: true, value: hit };
}

export function readId(o: Rec, key: string, re: RegExp): Check<string> {
  if (!Object.prototype.hasOwnProperty.call(o, key)) return fail("missing_field", key);
  const v = o[key];
  if (typeof v !== "string") return fail("wrong_type", key);
  return v.length <= MAX_PRODUCT_ID_LENGTH && re.test(v) ? { ok: true, value: v } : fail("invalid_id", key);
}

export const ID_PATTERNS = { searchId: SEARCH_ID_RE, jobId: JOB_ID_RE, snapshotId: SNAPSHOT_ID_RE, productId: PRODUCT_ID_RE } as const;

const BASE_KEYS = ["v", "type", "messageId", "idempotencyKey", "enqueuedAt", "origin", "traceId", "resend"] as const;
const SEARCH_KEYS = [...BASE_KEYS, "jobId", "searchId", "stage"] as const;
const NUTRITION_KEYS = [...BASE_KEYS, "searchId", "productIds", "round"] as const;

export function validateQueueMessage(input: unknown): ValidationResult<QueueMessage> {
  try {
    return validateInner(input);
  } catch {
    return fail("not_an_object"); // hostile input (throwing getter / Proxy): treated as malformed
  }
}

function validateInner(input: unknown): ValidationResult<QueueMessage> {
  if (!isPlainRecord(input)) return fail("not_an_object");
  const o = input;

  if (!Object.prototype.hasOwnProperty.call(o, "v")) return fail("missing_field", "v");
  if (o["v"] !== 1) return fail("unsupported_version", "v");

  if (!Object.prototype.hasOwnProperty.call(o, "type")) return fail("missing_field", "type");
  const t = o["type"];
  if (typeof t !== "string") return fail("wrong_type", "type");
  const type = QUEUE_MESSAGE_TYPES.find((q) => q === t);
  if (type === undefined) return fail("unknown_type", "type");

  const allowed: readonly string[] = type === "search.advance" ? SEARCH_KEYS : NUTRITION_KEYS;
  if (firstUnknownKey(o, allowed) !== null) return fail("unknown_key");

  const messageId = readString(o, "messageId", MAX_TRACE_LENGTH);
  if (!messageId.ok) return messageId;
  const idemRaw = readString(o, "idempotencyKey", 256);
  if (!idemRaw.ok) return idemRaw.reason === "out_of_range" ? fail("invalid_idempotency_key", "idempotencyKey") : idemRaw;
  const enq = readInt(o, "enqueuedAt", 0, Number.MAX_SAFE_INTEGER);
  if (!enq.ok) return enq;
  const origin = readEnum(o, "origin", ORIGINS);
  if (!origin.ok) return origin;
  const traceId = readString(o, "traceId", MAX_TRACE_LENGTH);
  if (!traceId.ok) return traceId;

  const common = {
    v: 1 as const,
    messageId: messageId.value,
    idempotencyKey: idemRaw.value as IdempotencyKey,
    enqueuedAt: enq.value as EpochMs,
    origin: origin.value,
    traceId: traceId.value,
  };

  if (type === "search.advance") {
    const resend = readInt(o, "resend", 0, MAX_RESEND);
    if (!resend.ok) return resend;
    const jobId = readId(o, "jobId", JOB_ID_RE);
    if (!jobId.ok) return jobId;
    const searchId = readId(o, "searchId", SEARCH_ID_RE);
    if (!searchId.ok) return searchId;
    const stage = readEnum(o, "stage", JOB_STAGES);
    if (!stage.ok) return stage;
    if (idemRaw.value !== `search.advance:${jobId.value}`) return fail("invalid_idempotency_key", "idempotencyKey");
    const msg: SearchAdvanceMessage = {
      ...common, type: "search.advance", resend: resend.value,
      jobId: jobId.value as JobId, searchId: searchId.value as SearchId, stage: stage.value,
    };
    return { ok: true, value: msg };
  }

  // nutrition.lookup: resend is always 0 (data-contracts.md section 10)
  const resend = readInt(o, "resend", 0, 0);
  if (!resend.ok) return resend;
  if (!Object.prototype.hasOwnProperty.call(o, "searchId")) return fail("missing_field", "searchId");
  let searchId: string | null = null;
  if (o["searchId"] !== null) {
    const s = readId(o, "searchId", SEARCH_ID_RE);
    if (!s.ok) return s;
    searchId = s.value;
  }
  if (!Object.prototype.hasOwnProperty.call(o, "productIds")) return fail("missing_field", "productIds");
  const pids = o["productIds"];
  if (!Array.isArray(pids)) return fail("wrong_type", "productIds");
  if (pids.length < 1 || pids.length > MAX_PRODUCT_IDS) return fail("out_of_range", "productIds");
  const seen = new Set<string>();
  for (let i = 0; i < pids.length; i++) {
    const p: unknown = pids[i];
    if (typeof p !== "string") return fail("wrong_type", `productIds[${i}]`);
    if (p.length > MAX_PRODUCT_ID_LENGTH || !PRODUCT_ID_RE.test(p)) return fail("invalid_id", `productIds[${i}]`);
    if (seen.has(p)) return fail("duplicate_items", `productIds[${i}]`);
    seen.add(p);
  }
  const round = readInt(o, "round", 1, 999_999_999);
  if (!round.ok) return round;

  // 'nutrition.lookup:<searchId or "sweep">:<batchIndex>:<round>'; the parts must agree with the body.
  const parts = idemRaw.value.split(":");
  const [pfx, ps, pb, pr] = parts;
  const keySearch = searchId === null ? "sweep" : searchId;
  if (
    parts.length !== 4 || pfx !== "nutrition.lookup" || ps !== keySearch ||
    pb === undefined || !BATCH_INDEX_RE.test(pb) || Number(pb) > MAX_BATCH_INDEX ||
    pr === undefined || !ROUND_RE.test(pr) || Number(pr) !== round.value
  ) return fail("invalid_idempotency_key", "idempotencyKey");

  const msg: NutritionLookupMessage = {
    ...common, type: "nutrition.lookup", resend: 0,
    searchId: searchId as SearchId | null, productIds: [...seen] as ProductId[], round: round.value,
  };
  return { ok: true, value: msg };
}
