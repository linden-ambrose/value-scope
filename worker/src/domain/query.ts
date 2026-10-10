// Search query normalisation and dedupe keys (queue-lifecycle.md section 2). Pure and synchronous; never throws.
// Keys are plain strings: '|' is never an allowed query character, so "<marketplace>|<query>|<pages>" is unambiguous.
import type { Marketplace, PagesRequested } from "@valuescope/contracts";

export type QueryRejection =
  | "not_a_string"
  | "too_short"
  | "too_long"
  | "too_many_tokens"
  | "disallowed_character"
  | "url_like";

export type QueryNormalization =
  | { readonly ok: true; readonly queryNormalized: string; readonly queryDisplay: string }
  | { readonly ok: false; readonly reason: QueryRejection };

/** Cheap pre-check on the raw input (UTF-16 code units) so huge strings are rejected before the heavy steps. */
const MAX_RAW_CODE_UNITS = 1000;
const MIN_CODE_POINTS = 2;
const MAX_CODE_POINTS = 100;
const MAX_TOKENS = 12;

/** ASCII whitespace controls (and NEL) become spaces, so tabs and newlines separate tokens instead of joining them. */
const WHITESPACE_CONTROLS = /[\t\n\v\f\r\u0085]/g;
/** Remaining control characters, zero-width characters and bidi controls are removed. */
const REMOVED = /[\p{Cc}​-‍⁠﻿‎‏‪-‮⁦-⁩]/gu;
const WHITESPACE_RUN = /\s+/gu;
/** Checked after lower-casing. Precedence: url_like is tested BEFORE the charset rule, so 'https://x' reports url_like. */
const URL_LIKE = /http|:\/\/|www\./;
const ALLOWED = /^[\p{L}\p{N} &'\-.,+%\/]+$/u;

function reject(reason: QueryRejection): QueryNormalization {
  return { ok: false, reason };
}

/**
 * Steps 2 and 4 (display form): NFKC, remove control/zero-width/bidi characters, collapse whitespace, trim.
 * Case is preserved here; step 3 (lower-casing) is applied by the caller.
 */
function cleanDisplay(raw: string): string {
  return raw
    .normalize("NFKC")
    .replace(WHITESPACE_CONTROLS, " ")
    .replace(REMOVED, "")
    .replace(WHITESPACE_RUN, " ")
    .trim();
}

/**
 * Normalises a raw search query. Failure reasons are checked in this order:
 * not_a_string, too_long (raw), too_short, too_long, too_many_tokens, url_like, disallowed_character.
 */
export function normalizeQuery(raw: unknown): QueryNormalization {
  if (typeof raw !== "string") return reject("not_a_string");
  if (raw.length > MAX_RAW_CODE_UNITS) return reject("too_long");

  const queryDisplay = cleanDisplay(raw);
  const queryNormalized = queryDisplay.toLowerCase();

  const codePoints = [...queryNormalized].length;
  if (codePoints < MIN_CODE_POINTS) return reject("too_short");
  if (codePoints > MAX_CODE_POINTS) return reject("too_long");

  const tokens = queryNormalized.split(" ").length;
  if (tokens > MAX_TOKENS) return reject("too_many_tokens");

  if (URL_LIKE.test(queryNormalized)) return reject("url_like");
  if (!ALLOWED.test(queryNormalized)) return reject("disallowed_character");

  return { ok: true, queryNormalized, queryDisplay };
}

/** Dedupe triple for `searches.search_key`: "<marketplace>|<queryNormalized>|<pages>". */
export function searchKey(marketplace: Marketplace, queryNormalized: string, pages: PagesRequested): string {
  return `${marketplace}|${queryNormalized}|${pages}`;
}

/** Key for `recent_queries.query_key`: "<marketplace>|<queryNormalized>". */
export function queryKey(marketplace: Marketplace, queryNormalized: string): string {
  return `${marketplace}|${queryNormalized}`;
}
