"""Deterministic HEURISTIC classifier: weighted features (heading "Nutrition Facts"/"Supplement Facts", serving size, servings per
container, Calories, "% Daily Value", distinct recognised nutrient names with a value token) -> score -> likely_label / uncertain /
other. THRESHOLDS ARE UNCALIBRATED: they were set on synthetic fixtures and tuned in-sample on the 7 user-provided practice images
(not an independent estimate); the Overseer's held-out check scored 0/3. Not an accuracy claim
(see docs/m20-image-extraction.md)."""
from __future__ import annotations

import re

from .models import Classification, Features, Panel, Word
from .names import lookup
from .parse import Signals

THRESHOLDS = {"likely_label_min_score": 9, "likely_label_min_rows": 3, "uncertain_min_score": 4, "max_row_points": 6}
W = {"heading": 3, "serving_size": 2, "servings_per_container": 1, "calories": 2, "dv_header": 1}


def classify(sig: Signals, word_count: int, mean_conf: float | None) -> Classification:
    rows = sig.nutrient_row_matches
    score = (
        W["heading"] * sig.has_heading + W["serving_size"] * sig.has_serving_size
        + W["servings_per_container"] * sig.has_servings_per_container + W["calories"] * sig.has_calories
        + W["dv_header"] * sig.has_dv_header + min(rows, THRESHOLDS["max_row_points"])
    )
    reasons: list[str] = []
    if word_count == 0:
        label = "other"
        reasons.append("no_text")
    elif score >= THRESHOLDS["likely_label_min_score"] and rows >= THRESHOLDS["likely_label_min_rows"]:
        label = "likely_label"
        reasons.append("score_and_rows_above_threshold")
    elif score >= THRESHOLDS["uncertain_min_score"] or sig.has_heading:
        label = "uncertain"
        reasons.append("heading_without_enough_rows" if sig.has_heading and rows < THRESHOLDS["likely_label_min_rows"] else "score_below_likely_threshold")
    else:
        label = "other"
        reasons.append("too_few_label_features")
    return Classification(
        label=label, score=score, thresholds=dict(THRESHOLDS), reasons=reasons,
        features=Features(
            has_heading=sig.has_heading, heading=sig.heading, has_serving_size=sig.has_serving_size, has_servings_per_container=sig.has_servings_per_container,
            has_calories=sig.has_calories, has_daily_value_header=sig.has_dv_header, nutrient_row_matches=rows, word_count=word_count,
            mean_conf=mean_conf,
        ),
    )


# ---------------------------------------------------------------- M22: crop-level recognition (crops only)
# The whole image keeps the M20 rule above unchanged (``--localize none`` output is byte-identical). A crop already isolates one
# region, so a SPARSE panel (1-3 rows, e.g. a single-ingredient Supplement Facts) can be recognised from structure + text evidence:
#   likely_label  <- a facts heading (OCR-tolerant) AND a serving/amount header AND >= 1 amount row (name + number + mass unit)
#                    OR the M20 rule passes AND a heading or serving/amount header is present (abundant numbers alone never suffice)
#   uncertain     <- a heading alone, or a header with %DV / ruled-table geometry / an amount or recognised row, or ruled geometry
#                    with M20 ``uncertain`` evidence
#   other         <- everything else (no heading and no table structure)
# Lines that read as directions, ingredient lists, allergen/"contains"/"free from" claims or warnings never count as amount rows
# (and their rows are never trusted in a crop panel, see pipeline._gate_crop_panel). An amount row also needs a nutrient identity
# (registry name) or table structure (%DV, dagger, below an "Amount per serving" header); crops use a stricter heading rule.
# HEURISTIC, UNCALIBRATED (synthetic composites + 18 practice images, no blind holdout).

CROP_THRESHOLDS = {"crop_min_amount_rows": 1, "crop_min_rules": 3, "heading_word_max_edits": 2, "facts_word_max_edits": 1}
_HEAD_WORDS = {"nutrition": "nutrition_facts", "supplement": "supplement_facts"}
_AMOUNT_HDR_RE = re.compile(r"\bamount\s*per\b|\bper\s*serving\b|^\s*amount\b", re.I)
_DV_ANY_RE = re.compile(r"daily\s*values?|%\s*d\.?\s*v\b", re.I)
NEGATIVE_LINE_RE = re.compile(
    r"suggested\s+use|directions?\b|\bingredients?\b|\bfree\s+(?:from|of)\b|\b\w+-free\b|\bwarnings?\b|\bcaution\b|"
    r"\bkeep\s+out\b|\bstore\b|\bdistributed\b|\bmanufactured\b|\btake\s+\d|\bnon-?gmo\b|\bdo\s+not\s+exceed\b|^\W?\s*contains?\b|\bcontains?\s*:|"
    r"\ballergens?\b|\bmay\s+contain\b|\bconsult\b",
    re.I,
)


def negative_line_indices(line_texts: list[str]) -> set[int]:
    return {i for i, t in enumerate(line_texts) if NEGATIVE_LINE_RE.search(t)}


_MASS_UNITS = {"g", "mg", "mcg"}
_LAYOUT_FLAGS = {"segment_ambiguous", "segment_straddle", "overlapping_words", "too_many_columns", "dual_column_unlabeled", "column_ambiguous"}
_TRUSTED = ("present", "zero", "less_than")


def _edits(a: str, b: str) -> int:
    """Levenshtein distance (small strings only)."""
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def tolerant_heading(texts: list[str]) -> str | None:
    """Crop heading: ``nutrition_facts`` / ``supplement_facts`` when a line STARTS with "<nutrition|supplement> facts" (glued
    "SupplementFacts" too). Exact words may be followed by other OCR text on the same line (<= 6 words in all); an OCR-tolerant match (<= 2 edits on the
    first word, <= 1 on "facts") needs a short line of <= 3 words. Any real word before the heading ("See Supplement Facts",
    "Other ...") rejects it. Accepted on purpose: "Nutrition Fats" (1 edit; a panel heading is the only short line of that shape)."""
    for text in texts:
        toks = [re.sub(r"[^a-z]", "", t.lower()) for t in text.split()]
        toks = [t for t in toks if t]
        if not toks:
            continue
        t = toks[0]
        if len(t) == 1 and len(toks) > 1:  # a stray OCR mark ("|", "\\", "a") before the heading
            toks, t = toks[1:], toks[1]
        for word, kind in _HEAD_WORDS.items():
            nxt = toks[1] if len(toks) > 1 else None
            if (t == word and nxt == "facts" or t == word + "facts") and len(toks) <= 6:
                return kind
            if len(toks) > 3:
                continue
            if nxt is not None and _edits(t, word) <= CROP_THRESHOLDS["heading_word_max_edits"] and _edits(nxt, "facts") <= CROP_THRESHOLDS["facts_word_max_edits"]:
                return kind
            if len(t) >= 12 and _edits(t, word + "facts") <= CROP_THRESHOLDS["heading_word_max_edits"]:
                return kind
    return None


_DAGGER_RE = re.compile(r"[\u2020\u2021]")
_BASE_NAME_RE = re.compile(r"[({\[]")


def _column_aligned(r, words: list[Word]) -> bool:
    """The amount sits in a separate column: a horizontal gap of >= 1.5 text heights before it, and nothing but a unit, a %DV or a
    short mark (dagger read as "t", "+") after it ("Do not exceed 3000 mg per day" is running text, not a table row)."""
    b = r.bbox
    ws = sorted((w for w in words if b.top <= w.top + w.height / 2 <= b.top + b.height and b.left <= w.left < b.left + b.width), key=lambda w: w.left)
    if not ws or r.amount_text is None:
        return False
    idx = next((i for i, w in enumerate(ws) if any(c.isdigit() for c in w.text) and r.amount_text in w.text), None)
    if not idx:
        return False
    hs = sorted(w.height for w in ws)
    gap = ws[idx].left - (ws[idx - 1].left + ws[idx - 1].width)
    tail = ws[idx + 1:]
    if tail and tail[0].text.lower().strip(".") in ("g", "mg", "mcg", "ug", "\u00b5g", "iu", "kcal"):
        tail = tail[1:]
    return gap >= 1.5 * hs[len(hs) // 2] and all(len(w.text) <= 2 or "%" in w.text for w in tail)


def is_table_amount_row(r, amount_header_line: int | None, words: list[Word] | None = None) -> bool:
    """An amount row counts for crop recognition only with a nutrient identity (registry name/alias, ignoring a "(as ...)" source
    form) OR nutrient-table structure (a %DV value, a dagger, a line below an "Amount per serving" header, or an amount in its own
    right-hand column)."""
    known = r.suggested_nutrient_id is not None or lookup(_BASE_NAME_RE.split(r.name, maxsplit=1)[0])[1]
    structure = r.dv_percent is not None or _DAGGER_RE.search(r.original_text) is not None or (
        amount_header_line is not None and r.line_index > amount_header_line) or _column_aligned(r, words or [])
    return bool(known or structure)


def crop_evidence(sig: Signals, panel: Panel, line_texts: list[str], words: list[Word], rules: float) -> dict[str, int | float | bool | str | None]:
    """Structure + text evidence of one OCRed crop (counts/booleans only, no text)."""
    heading = tolerant_heading(line_texts)  # crops use their own, stricter heading rule (no "See Supplement Facts")
    negative_lines = negative_line_indices(line_texts)
    hdr = [i for i, t in enumerate(line_texts) if _AMOUNT_HDR_RE.search(t)]
    amount_rows = 0
    with_amount = coherent = intact = 0
    for r in panel.rows:
        if r.amount_text is not None:
            with_amount += 1
            coherent += r.status in _TRUSTED and r.unit is not None
            intact += not (set(r.flags) & _LAYOUT_FLAGS)
        if (r.status in _TRUSTED and r.unit in _MASS_UNITS and r.line_index not in negative_lines and not NEGATIVE_LINE_RE.search(r.original_text)
                and sum(c.isalpha() for c in r.name) >= 3 and is_table_amount_row(r, hdr[0] if hdr else None, words)):
            amount_rows += 1
    nums = [w.conf for w in words if any(c.isdigit() for c in w.text)]
    spc = panel.servings_per_container
    return {
        "heading": heading,
        "serving_size": sig.has_serving_size,
        "servings_per_container": sig.has_servings_per_container,
        "serving_parsed": bool((panel.serving_size is not None and (panel.serving_size.grams is not None or panel.serving_size.ml is not None
                                                                     or panel.serving_size.household_text))
                               or (spc is not None and spc.value is not None)),
        "amount_header": any(_AMOUNT_HDR_RE.search(t) for t in line_texts),
        "daily_value": sig.has_dv_header or any(_DV_ANY_RE.search(t) for t in line_texts),
        "amount_rows": amount_rows,
        "recognised_rows": sig.nutrient_row_matches,
        "rules": int(rules),
        "negative_lines": len(negative_lines),
        "unit_coherence": round(coherent / with_amount, 3) if with_amount else 0.0,
        "row_integrity": round(intact / with_amount, 3) if with_amount else 0.0,
        "numeric_conf": round(sum(nums) / len(nums) / 100.0, 3) if nums else 0.0,
    }


def variant_quality(ev: dict) -> float:
    """Bounded (0..10) OCR-variant quality: readable heading, parsed serving header, amount/%DV header, number+unit coherence and
    mean confidence of numeric tokens. Deliberately NOT the row count (more garbage rows must not win)."""
    return round(3.0 * bool(ev["heading"]) + 2.0 * bool(ev["serving_parsed"]) + 1.0 * bool(ev["amount_header"] or ev["daily_value"])
                 + 2.0 * float(ev["unit_coherence"]) + 2.0 * float(ev["numeric_conf"]), 4)


def classify_crop(sig: Signals, panel: Panel, line_texts: list[str], words: list[Word], mean_conf: float | None, rules: float) -> tuple[Classification, dict]:
    """M22 crop classifier (see the block comment above). Returns (classification, evidence)."""
    base = classify(sig, len(words), mean_conf)
    ev = crop_evidence(sig, panel, line_texts, words, rules)
    heading = ev["heading"] is not None
    header = bool(ev["serving_size"] or ev["servings_per_container"] or ev["amount_header"])
    ruled = ev["rules"] >= CROP_THRESHOLDS["crop_min_rules"]
    if not words:
        label, reason = "other", "no_text"
    elif heading and header and ev["amount_rows"] >= CROP_THRESHOLDS["crop_min_amount_rows"]:
        label, reason = "likely_label", "crop_heading_header_amount_row"
    elif base.label == "likely_label" and (heading or header):
        label, reason = "likely_label", "score_and_rows_above_threshold"
    elif heading:
        label, reason = "uncertain", "crop_heading_without_header_or_amount_row"
    elif header and (ev["daily_value"] or ruled or ev["amount_rows"] or ev["recognised_rows"]):
        label, reason = "uncertain", "crop_header_without_heading"
    elif ruled and base.label != "other":
        label, reason = "uncertain", "crop_ruled_without_heading"
    else:
        label, reason = "other", "crop_no_heading_no_structure"
    feats = base.features.model_copy(update={"has_heading": heading, "heading": ev["heading"]})
    cls = Classification(label=label, score=base.score, thresholds={**base.thresholds, **CROP_THRESHOLDS}, reasons=[reason], features=feats)  # type: ignore[arg-type]
    return cls, ev
