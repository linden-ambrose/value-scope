// Nutrition match scoring and confidence tiers (docs/nutrition-normalization.md section 10, data-contracts.md section 8).
// Pure, no I/O. `ratio` is a faithful port of Python difflib.SequenceMatcher(None, a, b).ratio() (autojunk included).
import type { MatchConfidence, MatchMethod } from "@valuescope/contracts";
import { QUANTITY_TOLERANCE } from "./packaging";
import { parseUnit, toBase } from "./units";

/** Bump when scoring or tier rules change (forces re-evaluation of stored matches). */
export const MATCHER_VERSION = "m2-2";

/** Prototype min_match_score: below this no match is stored. */
export const MIN_MATCH_SCORE = 72;
export const MEDIUM_MIN_SCORE = 80;
export const HIGH_MIN_SCORE = 90;
export const HIGH_MIN_BRAND_SIMILARITY = 85;
export const TITLE_WEIGHT = 0.82;
export const BRAND_WEIGHT = 0.18;
export const SEARCH_TITLE_TOKENS = 14;

/** Candidate source precedence (section 5.4); the orchestrator stops at the first usable candidate. */
export const METHOD_PRECEDENCE: readonly MatchMethod[] = ["listing_embedded", "barcode_exact", "label_extraction", "fuzzy_title_brand"];

// ---------------------------------------------------------------------------
// difflib.SequenceMatcher port
// ---------------------------------------------------------------------------

const AUTOJUNK_MIN_LENGTH = 200;

/** Sum of matching-block sizes of Python's SequenceMatcher(None, a, b) (autojunk=True). Sequences are code points. */
function matchingCharCount(a: readonly string[], b: readonly string[]): number {
  const la = a.length;
  const lb = b.length;

  // __chain_b
  const b2j = new Map<string, number[]>();
  b.forEach((elt, j) => {
    const list = b2j.get(elt);
    if (list === undefined) b2j.set(elt, [j]);
    else list.push(j);
  });
  if (lb >= AUTOJUNK_MIN_LENGTH) {
    const ntest = Math.floor(lb / 100) + 1;
    for (const [elt, idxs] of [...b2j]) if (idxs.length > ntest) b2j.delete(elt);
  }
  const none: number[] = [];

  const findLongestMatch = (alo: number, ahi: number, blo: number, bhi: number): readonly [number, number, number] => {
    let besti = alo;
    let bestj = blo;
    let bestsize = 0;
    let j2len = new Map<number, number>();
    for (let i = alo; i < ahi; i++) {
      const newj2len = new Map<number, number>();
      const idxs = b2j.get(a[i] as string) ?? none;
      for (const j of idxs) {
        if (j < blo) continue;
        if (j >= bhi) break;
        const k = (j2len.get(j - 1) ?? 0) + 1;
        newj2len.set(j, k);
        if (k > bestsize) {
          besti = i - k + 1;
          bestj = j - k + 1;
          bestsize = k;
        }
      }
      j2len = newj2len;
    }
    // No junk set (isjunk is None): only the non-junk extension loops can fire (they extend through popular elements).
    while (besti > alo && bestj > blo && a[besti - 1] === b[bestj - 1]) {
      besti--;
      bestj--;
      bestsize++;
    }
    while (besti + bestsize < ahi && bestj + bestsize < bhi && a[besti + bestsize] === b[bestj + bestsize]) bestsize++;
    return [besti, bestj, bestsize];
  };

  let matches = 0;
  const queue: Array<readonly [number, number, number, number]> = [[0, la, 0, lb]];
  while (queue.length > 0) {
    const [alo, ahi, blo, bhi] = queue.pop() as readonly [number, number, number, number];
    const [i, j, k] = findLongestMatch(alo, ahi, blo, bhi);
    if (k > 0) {
      matches += k;
      if (alo < i && blo < j) queue.push([alo, i, blo, j]);
      if (i + k < ahi && j + k < bhi) queue.push([i + k, ahi, j + k, bhi]);
    }
  }
  return matches;
}

/** Python `SequenceMatcher(None, a, b).ratio()`: 2*M/T, 1.0 when both are empty. */
export function ratio(a: string, b: string): number {
  const aa = Array.from(a);
  const bb = Array.from(b);
  const total = aa.length + bb.length;
  if (total === 0) return 1;
  return (2 * matchingCharCount(aa, bb)) / total;
}

// ---------------------------------------------------------------------------
// Normalisation and scoring (prototype port)
// ---------------------------------------------------------------------------

export const STOP_WORDS: ReadonlySet<string> = new Set([
  "amazon", "new", "pack", "count", "ct", "oz", "ounce", "ounces", "lb", "lbs", "pound", "pounds", "fl", "fluid", "size", "variety", "bundle",
]);

/** lower-case, `&` -> ` and `, non [a-z0-9] -> space, stop words dropped, single-space joined. */
export function normalizeText(value: string | null | undefined): string {
  if (value === null || value === undefined || value === "") return "";
  const text = value.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ");
  return text
    .split(" ")
    .filter((t) => t !== "" && !STOP_WORDS.has(t))
    .join(" ");
}

function sortedUniqueTokens(normalized: string): string {
  // Python sorted() on ASCII tokens is code-unit order, equal to the default JS sort.
  return [...new Set(normalized.split(" ").filter((t) => t !== ""))].sort().join(" ");
}

/** 0..100; 0 when either side normalises to empty. */
export function similarity(left: string | null | undefined, right: string | null | undefined): number {
  const a = normalizeText(left);
  const b = normalizeText(right);
  if (a === "" || b === "") return 0;
  const direct = ratio(a, b);
  const sorted = ratio(sortedUniqueTokens(a), sortedUniqueTokens(b));
  return Math.max(direct, sorted) * 100;
}

/** 0.82 * title + 0.18 * brand when both raw brands are non-empty (prototype), else the title score. */
export function candidateScore(
  listingTitle: string | null | undefined,
  listingBrand: string | null | undefined,
  candidateTitle: string | null | undefined,
  candidateBrand: string | null | undefined,
): number {
  const title = similarity(listingTitle, candidateTitle);
  if (listingBrand && candidateBrand) return TITLE_WEIGHT * title + BRAND_WEIGHT * similarity(listingBrand, candidateBrand);
  return title;
}

/** Brand tokens first, then the first 14 title tokens, de-duplicated in order. */
export function searchText(title: string | null | undefined, brand: string | null | undefined): string {
  const parts: string[] = [];
  const brandNorm = normalizeText(brand);
  if (brandNorm !== "") parts.push(brandNorm);
  const titleTokens = normalizeText(title).split(" ").filter((t) => t !== "").slice(0, SEARCH_TITLE_TOKENS);
  parts.push(...titleTokens);
  // Prototype keeps the brand as ONE part (a multi-word brand is a single entry) and drops exact duplicate entries.
  const seen = new Set<string>();
  const out: string[] = [];
  for (const p of parts) {
    if (!seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
  }
  return out.join(" ");
}

// ---------------------------------------------------------------------------
// Pack / size cues
// ---------------------------------------------------------------------------

export interface PackSizeCues {
  /** `pack of N`, `N-pack`, `N pk`, `case of N`, `N x qty`. */
  readonly packCounts: readonly number[];
  /** `N count`, `N ct`. */
  readonly pieceCounts: readonly number[];
  /** Net mass in grams (includes N x qty totals). */
  readonly massG: readonly number[];
  /** Net volume in millilitres (includes N x qty totals). */
  readonly volumeMl: readonly number[];
  /** Unresolved net-size ranges ("3-5 lb", "5 to 10 lb"), canonicalised as `lo-hi unit`. A range is never a size. */
  readonly ranges: readonly string[];
}

export type PackConflictReason = "pack_count_differs" | "piece_count_differs" | "net_mass_differs" | "net_volume_differs";

const NUM = "(\\d+(?:\\.\\d+)?)";
const UNIT = "(fl\\.?\\s*oz\\.?|fluid\\s+ounces?|[a-z]+\\.?)";

// Optional whitespace with an optional single hyphen ("2 lb", "2-lb", "2 - lb"); unambiguous so it cannot backtrack badly.
const SEP = "\\s*(?:-\\s*)?";
// A quantity is not taken when it is the upper end of a range ("5-10 lb", "5 to 10 lb"): ranges are ambiguous (Q6) and yield no cue.
const NOT_RANGE_END = "(?<![\\d.])(?<!\\d\\s*(?:-|\\u2013|to)\\s*)";

function num(s: string | undefined): number | null {
  if (s === undefined) return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function addUnique(list: number[], v: number): void {
  if (!list.some((x) => x === v)) list.push(v);
}

/** Extract pack-count, piece-count and net-quantity cues from a title or candidate name. Unknown units are ignored. */
export function extractPackSizeCues(text: string | null | undefined): PackSizeCues {
  const packCounts: number[] = [];
  const pieceCounts: number[] = [];
  const massG: number[] = [];
  const volumeMl: number[] = [];
  const ranges: string[] = [];
  if (text === null || text === undefined) return { packCounts, pieceCounts, massG, volumeMl, ranges };
  // thousands separators, then lower-case
  const t = text.toLowerCase().replace(/(\d),(?=\d{3}(?!\d))/g, "$1");

  const addQty = (value: number | null, unitText: string, multiplier: number): boolean => {
    if (value === null) return false;
    const unit = parseUnit(unitText);
    if (unit === null) return false;
    const base = toBase({ value, unit });
    if (base === null) return false;
    if (base.kind === "mass") {
      addUnique(massG, base.g);
      if (multiplier !== 1) addUnique(massG, base.g * multiplier);
    } else if (base.kind === "volume") {
      addUnique(volumeMl, base.ml);
      if (multiplier !== 1) addUnique(volumeMl, base.ml * multiplier);
    } else {
      return false;
    }
    return true;
  };

  // N x qty (also "6x12oz")
  const multi = new RegExp(`(?<![\\d.])${NUM}\\s*(?:x|\\u00d7)\\s*${NUM}${SEP}${UNIT}`, "g");
  const consumed: Array<[number, number]> = [];
  for (const m of t.matchAll(multi)) {
    const n = num(m[1]);
    const q = num(m[2]);
    if (n !== null && q !== null && addQty(q, m[3] as string, n)) {
      addUnique(packCounts, n);
      consumed.push([m.index as number, (m.index as number) + m[0].length]);
    }
  }
  const isConsumed = (idx: number): boolean => consumed.some(([s, e]) => idx >= s && idx < e);

  for (const m of t.matchAll(new RegExp(`\\b(?:pack|case|box|set)\\s+of\\s+${NUM}\\b`, "g"))) {
    const n = num(m[1]);
    if (n !== null) addUnique(packCounts, n);
  }
  for (const m of t.matchAll(new RegExp(`(?<![\\d.])${NUM}${SEP}(?:packs?|pks?)\\b`, "g"))) {
    const n = num(m[1]);
    if (n !== null && !isConsumed(m.index as number)) addUnique(packCounts, n);
  }
  for (const m of t.matchAll(new RegExp(`(?<![\\d.])${NUM}${SEP}(?:counts?|cts?)\\b`, "g"))) {
    const n = num(m[1]);
    if (n !== null && !isConsumed(m.index as number)) addUnique(pieceCounts, n);
  }
  for (const m of t.matchAll(new RegExp(`${NOT_RANGE_END}${NUM}${SEP}${UNIT}`, "g"))) {
    if (isConsumed(m.index as number)) continue;
    addQty(num(m[1]), m[2] as string, 1);
  }
  // Unresolved size ranges (only mass/volume units count).
  const rangeRe = new RegExp(`(?<![\\d.])${NUM}\\s*(?:-|\\u2013|\\bto\\b)\\s*${NUM}${SEP}${UNIT}`, "g");
  for (const m of t.matchAll(rangeRe)) {
    const unit = parseUnit(m[3] as string);
    const lo = num(m[1]);
    const hi = num(m[2]);
    if (unit === null || lo === null || hi === null || unit === "piece") continue;
    const key = `${lo}-${hi} ${unit}`;
    if (!ranges.includes(key)) ranges.push(key);
  }
  // Unit-less multipack counts: "x12", "12x" (not part of "N x qty"), and dozens (12 pieces each).
  for (const m of t.matchAll(/(?<![a-z0-9.])(?<!\d\s*)x\s*(\d+)\b/g)) {
    const n = num(m[1]);
    if (n !== null && !isConsumed(m.index as number)) addUnique(pieceCounts, n);
  }
  for (const m of t.matchAll(/(?<![\d.])(\d+(?:\.\d+)?)\s*x\b(?!\s*\d)/g)) {
    const n = num(m[1]);
    if (n !== null && !isConsumed(m.index as number)) addUnique(pieceCounts, n);
  }
  for (const m of t.matchAll(/(?<![a-z0-9.])(?:(\d+(?:\.\d+)?)\s*)?(?:dozen|doz|dz)\b/g)) {
    const k = m[1] === undefined ? 1 : num(m[1]);
    if (k !== null && k * 12 <= 1e6) addUnique(pieceCounts, k * 12);
  }
  return { packCounts, pieceCounts, massG, volumeMl, ranges };
}

function sameWithin(a: number, b: number): boolean {
  return Math.abs(a - b) <= QUANTITY_TOLERANCE * Math.max(a, b);
}

/** A dimension conflicts only when both sides state it and no value of one side agrees with a value of the other. */
function dimensionConflicts(a: readonly number[], b: readonly number[], tolerant: boolean): boolean {
  if (a.length === 0 || b.length === 0) return false;
  return !a.some((x) => b.some((y) => (tolerant ? sameWithin(x, y) : x === y)));
}

export function comparePackSizeCues(a: PackSizeCues, b: PackSizeCues): { readonly conflict: boolean; readonly reasons: readonly PackConflictReason[] } {
  const reasons: PackConflictReason[] = [];
  if (dimensionConflicts(a.packCounts, b.packCounts, false)) reasons.push("pack_count_differs");
  if (dimensionConflicts(a.pieceCounts, b.pieceCounts, false)) reasons.push("piece_count_differs");
  if (dimensionConflicts(a.massG, b.massG, true)) reasons.push("net_mass_differs");
  if (dimensionConflicts(a.volumeMl, b.volumeMl, true)) reasons.push("net_volume_differs");
  return { conflict: reasons.length > 0, reasons };
}

/**
 * Unresolved size range on either side while the other side states a net size or a different range. Identical range
 * sets are not ambiguous; a range with nothing to compare against on the other side is not ambiguous either.
 */
export function comparePackSizeAmbiguity(a: PackSizeCues, b: PackSizeCues): boolean {
  const hasSize = (c: PackSizeCues): boolean => c.massG.length > 0 || c.volumeMl.length > 0;
  if (a.ranges.length > 0 && b.ranges.length > 0) {
    const same = a.ranges.length === b.ranges.length && a.ranges.every((r) => b.ranges.includes(r));
    return !same;
  }
  return (a.ranges.length > 0 && hasSize(b)) || (b.ranges.length > 0 && hasSize(a));
}

export function detectSizeAmbiguity(listingTitle: string | null | undefined, candidateName: string | null | undefined): boolean {
  return comparePackSizeAmbiguity(extractPackSizeCues(listingTitle), extractPackSizeCues(candidateName));
}

/** Pack/size conflict between a listing title and a candidate name. */
export function detectPackConflict(listingTitle: string | null | undefined, candidateName: string | null | undefined): { readonly conflict: boolean; readonly reasons: readonly PackConflictReason[] } {
  return comparePackSizeCues(extractPackSizeCues(listingTitle), extractPackSizeCues(candidateName));
}

// ---------------------------------------------------------------------------
// Confidence tiers (total function)
// ---------------------------------------------------------------------------

export type ConfidenceTier = MatchConfidence | "none";

export type BrandRelation =
  | { readonly kind: "missing" } // absent on at least one side
  | { readonly kind: "both"; readonly similarity: number };

export type ConfidenceInput =
  | { readonly method: "barcode_exact"; readonly gtinEqual: boolean }
  | { readonly method: "listing_embedded"; readonly basisIdentified: boolean; readonly listsVariations: boolean }
  | {
      readonly method: "label_extraction";
      readonly extractionConfidence: number;
      readonly basisStated: boolean;
      readonly sameListingImage: boolean;
      /** Lowest per-field confidence; NaN or missing counts as below 0.8. */
      readonly minFieldConfidence: number;
    }
  | { readonly method: "fuzzy_title_brand"; readonly score: number; readonly brand: BrandRelation; readonly packConflict: boolean; readonly sizeAmbiguity?: boolean };

export interface ConfidenceDecision {
  readonly confidence: ConfidenceTier;
  /** True when a pack-size conflict is what kept a fuzzy match below `high`. Always recorded by callers. */
  readonly cappedByPackConflict: boolean;
  /** Present (true) only when an unresolved size range is what kept a fuzzy match below `high`. Never set for barcode_exact. */
  readonly cappedBySizeAmbiguity?: boolean;
}

/** Scores are compared after rounding to 1e-9 so 0.82*x + 0.18*y float noise cannot flip a boundary. */
function roundScore(score: number): number {
  return Math.round(score * 1e9) / 1e9;
}

/** Every input maps to exactly one tier. `none` = no match stored (score < 72, invalid input, or GTIN mismatch). */
export function classifyConfidence(input: ConfidenceInput): ConfidenceDecision {
  const no = (confidence: ConfidenceTier, capped = false, ambiguous = false): ConfidenceDecision =>
    ambiguous ? { confidence, cappedByPackConflict: capped, cappedBySizeAmbiguity: true } : { confidence, cappedByPackConflict: capped };
  switch (input.method) {
    case "barcode_exact":
      return no(input.gtinEqual ? "verified" : "none");
    case "listing_embedded":
      // Never `verified`. An unidentified basis is not covered by the doc; treated as `medium` (see NEEDS).
      return no(input.basisIdentified && !input.listsVariations ? "high" : "medium");
    case "label_extraction": {
      const c = input.extractionConfidence;
      if (!(c >= 0.7)) return no("low");
      if (c >= 0.9 && input.basisStated && input.sameListingImage && input.minFieldConfidence >= 0.8) return no("high");
      return no("medium");
    }
    case "fuzzy_title_brand": {
      const s = roundScore(input.score);
      if (!(s >= MIN_MATCH_SCORE)) return no("none"); // also NaN
      if (s < MEDIUM_MIN_SCORE) return no("low");
      const brandOk = input.brand.kind === "both" && input.brand.similarity >= HIGH_MIN_BRAND_SIMILARITY;
      if (s >= HIGH_MIN_SCORE && brandOk) {
        const ambiguous = input.sizeAmbiguity === true;
        return input.packConflict || ambiguous ? no("medium", input.packConflict, ambiguous) : no("high");
      }
      return no("medium");
    }
  }
}

// ---------------------------------------------------------------------------
// Fuzzy candidate evaluation
// ---------------------------------------------------------------------------

export interface FuzzyCandidate {
  readonly title: string | null;
  readonly brand: string | null;
}

export interface FuzzyEvaluation {
  readonly score: number;
  readonly titleSimilarity: number;
  readonly brandSimilarity: number | null;
  readonly packConflict: boolean;
  readonly packConflictReasons: readonly PackConflictReason[];
  readonly confidence: ConfidenceTier;
  readonly cappedByPackConflict: boolean;
  /** Unresolved size range vs a stated size or a different range (see comparePackSizeAmbiguity). */
  readonly sizeAmbiguity: boolean;
  readonly cappedBySizeAmbiguity: boolean;
}

export function evaluateFuzzyCandidate(listing: FuzzyCandidate, candidate: FuzzyCandidate): FuzzyEvaluation {
  const titleSimilarity = similarity(listing.title, candidate.title);
  const bothBrands = Boolean(listing.brand) && Boolean(candidate.brand);
  const brandSimilarity = bothBrands ? similarity(listing.brand, candidate.brand) : null;
  const score = candidateScore(listing.title, listing.brand, candidate.title, candidate.brand);
  const conflict = detectPackConflict(listing.title, candidate.title);
  const brandPresent = normalizeText(listing.brand) !== "" && normalizeText(candidate.brand) !== "";
  const brand: BrandRelation = brandPresent && brandSimilarity !== null ? { kind: "both", similarity: brandSimilarity } : { kind: "missing" };
  const sizeAmbiguity = detectSizeAmbiguity(listing.title, candidate.title);
  const decision = classifyConfidence({ method: "fuzzy_title_brand", score, brand, packConflict: conflict.conflict, sizeAmbiguity });
  return {
    score,
    titleSimilarity,
    brandSimilarity,
    packConflict: conflict.conflict,
    packConflictReasons: conflict.reasons,
    confidence: decision.confidence,
    cappedByPackConflict: decision.cappedByPackConflict,
    sizeAmbiguity,
    cappedBySizeAmbiguity: decision.cappedBySizeAmbiguity === true,
  };
}

/** Candidates with score >= 72, best first; ties keep input order (stable). Returns indices into `candidates`. */
export function rankFuzzyCandidates(listing: FuzzyCandidate, candidates: readonly FuzzyCandidate[]): ReadonlyArray<{ readonly index: number; readonly evaluation: FuzzyEvaluation }> {
  return candidates
    .map((c, index) => ({ index, evaluation: evaluateFuzzyCandidate(listing, c) }))
    .filter((r) => r.evaluation.confidence !== "none")
    .sort((x, y) => y.evaluation.score - x.evaluation.score || x.index - y.index);
}
