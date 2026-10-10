// Locale-safe decimal parsing (docs/nutrition-normalization.md section 4.1) and decimal rounding. Pure and synchronous.
import { MINOR_EXPONENT } from "@valuescope/contracts";
import type { CurrencyCode } from "@valuescope/contracts";

export type ParseOk = { readonly ok: true; readonly value: number; readonly decimals: number };
export type ParseErr = {
  readonly ok: false;
  readonly reason: "empty" | "no_number" | "range" | "negative" | "ambiguous_separator" | "not_finite" | "price_invalid";
};
export type SeparatorHint = { readonly decimal: "." | ","; readonly group: "," | "." };

/** Marketplace 'US' hint. */
export const US_HINT: SeparatorHint = { decimal: ".", group: "," };

interface Token {
  readonly negative: boolean;
  readonly int: string; // digits only, no leading-zero stripping
  readonly frac: string; // digits only
}
type Lexed = { readonly ok: true; readonly tok: Token } | ParseErr;

const AMBIGUOUS: ParseErr = { ok: false, reason: "ambiguous_separator" };
const DIGITS = /^[0-9]+$/;

/** Grouping-structure rule: head 1 to 3 digits, every following group exactly 3 digits. A lone digit run is fine. */
function groupingOk(intPart: string, sep: string): boolean {
  const parts = intPart.split(sep);
  const head = parts[0];
  if (head === undefined || !DIGITS.test(head)) return false;
  if (parts.length === 1) return true;
  if (head.length > 3) return false;
  for (let i = 1; i < parts.length; i++) {
    const g = parts[i];
    if (g === undefined || g.length !== 3 || !DIGITS.test(g)) return false;
  }
  return true;
}

function count(s: string, ch: string): number {
  return s.split(ch).length - 1;
}

/** Classify a numeric token (digits, '.', ',', ' ') into integer and fraction digits per rules 4 to 8. */
function classify(tok: string, hint: SeparatorHint): { int: string; frac: string } | null {
  const dots = count(tok, ".");
  const commas = count(tok, ",");
  const spaces = count(tok, " ");

  if (spaces > 0) {
    // Rule 7: spaces are grouping; at most one '.' or ',' and it is the decimal separator.
    if (dots + commas > 1) return null;
    if (dots + commas === 1) {
      const sep = dots === 1 ? "." : ",";
      const at = tok.indexOf(sep);
      const intPart = tok.slice(0, at);
      const frac = tok.slice(at + 1);
      if (!DIGITS.test(frac) || !groupingOk(intPart, " ")) return null;
      return { int: intPart.split(" ").join(""), frac };
    }
    if (!groupingOk(tok, " ")) return null;
    return { int: tok.split(" ").join(""), frac: "" };
  }

  if (dots > 0 && commas > 0) {
    // Rule 4: the LAST separator is the decimal one and occurs exactly once.
    const decimal = tok.lastIndexOf(".") > tok.lastIndexOf(",") ? "." : ",";
    const group = decimal === "." ? "," : ".";
    if (count(tok, decimal) !== 1) return null;
    const at = tok.indexOf(decimal);
    const intPart = tok.slice(0, at);
    const frac = tok.slice(at + 1);
    if (!DIGITS.test(frac) || !groupingOk(intPart, group)) return null;
    return { int: intPart.split(group).join(""), frac };
  }

  if (dots + commas === 0) return { int: tok, frac: "" };

  const sep = dots > 0 ? "." : ",";
  const n = dots > 0 ? dots : commas;
  if (n > 1) {
    // Rule 5: repeated kind is grouping.
    if (!groupingOk(tok, sep)) return null;
    return { int: tok.split(sep).join(""), frac: "" };
  }
  // Rule 6: exactly one separator.
  const at = tok.indexOf(sep);
  const head = tok.slice(0, at);
  const tail = tok.slice(at + 1);
  const isGrouping = tail.length === 3 && sep === hint.group && head.length >= 1 && head.length <= 3 && !head.startsWith("0");
  return isGrouping ? { int: head + tail, frac: "" } : { int: head, frac: tail };
}

function lex(input: string, hint: SeparatorHint): Lexed {
  let t = input.replace(/[      ]/g, " ").trim();
  if (t === "") return { ok: false, reason: "empty" };
  t = t.replace(/US\$|[$€£¥]/g, "");
  // Rule 2: a hyphen between digits is a range separator (U+2212 is treated like a hyphen here, a safe superset).
  if (/[0-9]\s*[-–−]\s*[0-9]/.test(t)) return { ok: false, reason: "range" };
  const m = /[0-9][0-9., ]*[0-9]|[0-9]/.exec(t);
  if (m === null) return { ok: false, reason: "no_number" };
  const prev = m.index > 0 ? t.charAt(m.index - 1) : "";
  // ASSUMPTION (doc silent): a separator glued in front of the first digit (".5", ",5") is not guessed.
  if (prev === "." || prev === ",") return AMBIGUOUS;
  const before = t.slice(0, m.index).trimEnd();
  const signCh = before.charAt(before.length - 1);
  const negative = signCh === "-" || signCh === "\u2212"; // whitespace between sign and digit is allowed ("- 5")
  // Never return a number from a prefix of a longer expression: exponent ("1e5"), fraction ("1/2"), operators ("3x4", "5+3", "5%").
  // Closest documented reason is ambiguous_separator (no dedicated reason exists; see NEEDS in handoff).
  // Vulgar fractions, fraction slash, super/subscript digits and full-width digits next to the token: never a partial number.
  const ODD = "\u00bc-\u00be\u2150-\u215e\u2044\u00b2\u00b3\u00b9\u2070-\u2079\u2080-\u2089\uff10-\uff19";
  if (new RegExp(`^\\s*[${ODD}]`).test(t.slice(m.index + m[0].length)) || new RegExp(`[${ODD}]\\s*$`).test(t.slice(0, m.index))) return AMBIGUOUS;
  if (/^(?:[eE][+-]?[0-9]|\s*[/*\u00d7\u00f7^+%]|\s*[xX]\s*[0-9])/.test(t.slice(m.index + m[0].length))) return AMBIGUOUS;
  const cls = classify(m[0], hint);
  if (cls === null) return AMBIGUOUS;
  return { ok: true, tok: { negative, int: cls.int, frac: cls.frac } };
}

function isZero(tok: Token): boolean {
  return /^0*$/.test(tok.int) && /^0*$/.test(tok.frac);
}

function toNumber(tok: Token): number {
  return Number(tok.frac === "" ? tok.int : `${tok.int}.${tok.frac}`);
}

/** Pure. Signed ("-5" => -5). Digits are classified as text; Number() only sees a sanitised digit string. */
export function parseDecimalString(input: string, hint: SeparatorHint): ParseOk | ParseErr {
  const lx = lex(input, hint);
  if (!lx.ok) return lx;
  const v = toNumber(lx.tok);
  if (!Number.isFinite(v)) return { ok: false, reason: "not_finite" };
  const signed = lx.tok.negative && v !== 0 ? -v : v;
  return { ok: true, value: signed, decimals: lx.tok.frac.length };
}

/** Decimal places of a finite number as printed by JS (shortest round-trip); exponent forms report 0. */
function numberDecimals(n: number): number {
  const s = String(n);
  if (s.includes("e")) return 0;
  const at = s.indexOf(".");
  return at < 0 ? 0 : s.length - at - 1;
}

/** Amounts (nutrients, quantities): rejects negatives and ranges. null/undefined => empty; other non-string/number => no_number. */
export function parseAmount(input: unknown, hint: SeparatorHint): ParseOk | ParseErr {
  if (input === null || input === undefined) return { ok: false, reason: "empty" };
  if (typeof input === "number") {
    if (!Number.isFinite(input)) return { ok: false, reason: "not_finite" };
    if (input < 0) return { ok: false, reason: "negative" };
    return { ok: true, value: input === 0 ? 0 : input, decimals: numberDecimals(input) };
  }
  if (typeof input !== "string") return { ok: false, reason: "no_number" };
  const r = parseDecimalString(input, hint);
  if (!r.ok) return r;
  if (r.value < 0) return { ok: false, reason: "negative" };
  return r;
}

/**
 * Prices as integer minor units via decimal-string arithmetic (no float multiplication).
 * More decimals than the currency exponent (ignoring trailing zeros), unknown currency, or an unsafe integer => price_invalid.
 * A numeric input is read as major units through its shortest decimal text (US hint, exponent forms rejected).
 */
export function parsePriceMinor(
  input: unknown,
  currency: CurrencyCode,
  hint: SeparatorHint,
): { readonly ok: true; readonly amountMinor: number } | ParseErr {
  if (input === null || input === undefined) return { ok: false, reason: "empty" };
  const exp = MINOR_EXPONENT[currency];
  let text: string;
  let h = hint;
  if (typeof input === "number") {
    if (!Number.isFinite(input)) return { ok: false, reason: "not_finite" };
    if (input < 0) return { ok: false, reason: "negative" };
    text = String(input);
    if (text.includes("e")) return { ok: false, reason: "price_invalid" };
    h = US_HINT;
  } else if (typeof input === "string") {
    text = input;
  } else {
    return { ok: false, reason: "no_number" };
  }
  const lx = lex(text, h);
  if (!lx.ok) return lx;
  if (lx.tok.negative && !isZero(lx.tok)) return { ok: false, reason: "negative" };
  if (exp === undefined) return { ok: false, reason: "price_invalid" };
  const frac = lx.tok.frac.replace(/0+$/, "");
  if (frac.length > exp) return { ok: false, reason: "price_invalid" };
  const minorDigits = (lx.tok.int + frac.padEnd(exp, "0")).replace(/^0+(?=[0-9])/, "");
  const minor = Number(minorDigits);
  if (!Number.isSafeInteger(minor)) return { ok: false, reason: "price_invalid" };
  return { ok: true, amountMinor: minor };
}

/**
 * Round half up (half away from zero for negatives) at `decimals` places. The value is first cleaned to 15
 * significant digits so binary noise (e.g. 1.0049999999999999) does not decide a tie. Non-finite input is returned as is.
 */
export function roundHalfUp(x: number, decimals: number): number {
  if (!Number.isFinite(x)) return x;
  const neg = x < 0;
  const clean = Math.abs(x).toPrecision(15);
  const asNum = Number(clean);
  const s = String(asNum);
  if (s.includes("e")) {
    // Exponent form (tiny or huge): no decimal text to inspect; plain scaling is adequate there.
    const f = 10 ** decimals;
    const r = Math.round(asNum * f) / f;
    return neg && r !== 0 ? -r : r;
  }
  const at = s.indexOf(".");
  const intPart = at < 0 ? s : s.slice(0, at);
  const frac = at < 0 ? "" : s.slice(at + 1);
  const keep = frac.slice(0, decimals).padEnd(decimals, "0");
  const next = frac.charAt(decimals);
  let digits = intPart + keep;
  if (next >= "5" && next !== "") {
    // increment the digit string
    const arr = digits.split("");
    let i = arr.length - 1;
    while (i >= 0) {
      const d = arr[i];
      if (d === "9") {
        arr[i] = "0";
        i--;
      } else {
        arr[i] = String(Number(d) + 1);
        break;
      }
    }
    if (i < 0) arr.unshift("1");
    digits = arr.join("");
  }
  const scaled = decimals === 0 ? digits : `${digits.slice(0, digits.length - decimals)}.${digits.slice(digits.length - decimals)}`;
  const out = Number(scaled);
  return neg && out !== 0 ? -out : out;
}
