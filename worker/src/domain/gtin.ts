// GTIN normalisation (data-contracts.md section 3): strip non-digits, accept 8..14 digits,
// left-pad to 14, validate the GS1 mod-10 check digit. Failures are explicit values, never exceptions.
import type { Gtin14 } from "@valuescope/contracts";

export type GtinFailureReason = "not_text_or_number" | "length" | "all_zero" | "check_digit";
export type GtinResult =
  | { readonly ok: true; readonly gtin: Gtin14 }
  | { readonly ok: false; readonly reason: GtinFailureReason };

/** GS1 mod-10 over a 14-digit string (weights 3,1,3,... from the left, check digit last). */
export function hasValidGtin14CheckDigit(digits14: string): boolean {
  if (!/^[0-9]{14}$/.test(digits14)) return false;
  let sum = 0;
  for (let i = 0; i < 14; i++) sum += Number(digits14[i]) * (i % 2 === 0 ? 3 : 1);
  return sum % 10 === 0;
}

export function normalizeGtin(input: unknown): GtinResult {
  let text: string;
  if (typeof input === "string") text = input;
  else if (typeof input === "number" && Number.isSafeInteger(input) && input >= 0) text = String(input);
  else return { ok: false, reason: "not_text_or_number" };
  const digits = text.replace(/[^0-9]/g, "");
  if (digits.length < 8 || digits.length > 14) return { ok: false, reason: "length" };
  const padded = digits.padStart(14, "0");
  if (/^0+$/.test(padded)) return { ok: false, reason: "all_zero" };
  if (!hasValidGtin14CheckDigit(padded)) return { ok: false, reason: "check_digit" };
  return { ok: true, gtin: padded as Gtin14 };
}
