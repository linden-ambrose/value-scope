"""M24: row completion from other reads of the same crop (gated), conservative OCR name repair, OCR bracket normalisation,
wrapped-name joining. Synthetic data only; every test fails if its feature is reverted."""
from __future__ import annotations

import pytest

from labels_support import words_from_text
from value_scope.labels import pipeline as P
from value_scope.labels.classify import classify_crop, variant_quality
from value_scope.labels.localize import Candidate
from value_scope.labels.models import Preprocessing, Word
from value_scope.labels.names import fuzzy_name
from value_scope.labels.parse import cluster_lines, parse_number, parse_panel

TRUSTED = ("present", "zero", "less_than")
HEAD = "Supplement Facts\nServing Size 1 Tablet\nAmount Per Serving   % Daily Value\n"
ANCHOR = "Vitamin K 120 mcg 100%\n"  # a confident row that matches only the current DV regime


def panel_of(block: str, low: dict[str, float] | None = None):
    words = words_from_text(block)
    for w in words:
        if low and w.text in low:
            w.conf = low[w.text]
    return parse_panel(words, cluster_lines(words))[0]


def rows(panel) -> dict:
    return {r.name: r for r in panel.rows}


# ---------------------------------------------------------------- row completion across reads of one crop

def _run(block: str, index: int, low: dict[str, float] | None = None, quality: float | None = None, transform: str = "base") -> dict:
    words = words_from_text(block)
    for w in words:
        if low and w.text in low:
            w.conf = low[w.text]
    lines = cluster_lines(words)
    panel, sig = parse_panel(words, lines)
    texts = [ln.text for ln in lines]
    cls, ev = classify_crop(sig, panel, texts, words, 90.0, 0.0)
    ocr = P.OcrResult(engine="tesseract", psm=6, word_count=len(words), truncated=False, mean_conf=90.0, source=None, words=words, lines=lines)
    return dict(index=index, transform=transform, psm=6, extra=1.0, ocr=ocr, panel=panel, sig=sig, cls=cls, ev=ev, texts=texts,
                quality=variant_quality(ev) if quality is None else quality, rules=0.0)


def _finish(*runs: dict) -> dict:
    pre = Preprocessing(steps=["grayscale"], exif_transpose_applied=False, original_size=(100, 100), processed_size=(100, 100), scale=1.0)
    ent = dict(runs=list(runs), cand=Candidate(0, 0, 100, 100, 0.5, "ruled"), cpre=pre, prov={"rotation_deg": 0.0, "warp": "none"})
    P._finish_crop(ent)
    return ent


BASE = HEAD + "Vitamin C 90 mg 100%\n"


def test_a_row_trusted_by_another_read_completes_the_chosen_panel():
    chosen = _run(BASE + "Zinc 11 mg\nSelenium 55 mcg 100%", 0, low={"11": 40.0}, quality=9.0)  # Zinc low-confidence, no %DV
    other = _run(BASE + "Zinc 11 mg\nSelenium 55 mcg 100%", 1, quality=5.0)  # Zinc read confidently (no %DV needed)
    third = _run(BASE + "Zinc 11 mg 100%", 2, low={"11": 30.0}, quality=4.0)  # same digits at any confidence: corroborates
    ent = _finish(chosen, other, third)
    z = [r for r in ent["panel"].rows if r.name == "Zinc"]
    assert len(z) == 1 and z[0].status == "present" and z[0].amount == 11 and "merged_from_variant" in z[0].flags
    assert "rows_merged_from_variants" in ent["panel"].flags
    assert [r.index for r in ent["panel"].rows] == list(range(len(ent["panel"].rows)))


def test_completion_never_takes_a_disputed_value():
    # the chosen read says 0.9 (uncorroborated low confidence); TWO other reads agree on a dropped decimal point "9 mg"
    chosen = _run(BASE + "Copper 0.9 mg 100%", 0, low={"0.9": 40.0, "100%": 40.0}, quality=9.0)
    other = _run(BASE + "Copper 9 mg", 1, quality=5.0)
    third = _run(BASE + "Copper 9 mg", 2, low={"9": 30.0}, quality=4.0)
    ent = _finish(chosen, other, third)
    assert not [r for r in ent["panel"].rows if r.name == "Copper" and r.status in TRUSTED]
    assert "copper" in ent["disputed"]


def test_agreeing_low_confidence_reads_never_become_trusted():
    a = _run(BASE + "Total Sugars 3 g", 0, low={"3": 40.0}, quality=9.0)
    b = _run(BASE + "Total Sugars 3 g", 1, low={"3": 45.0}, quality=5.0)
    c = _run(BASE + "Total Sugars 3 g", 2, low={"3": 50.0}, quality=4.0)
    ent = _finish(a, b, c)
    assert all(r.status == "unparsed" for r in ent["panel"].rows if r.name == "Total Sugars")


def test_a_single_uncorroborated_read_is_not_merged():
    chosen = _run(BASE + "Zinc 11 mg 100%", 0, low={"11": 40.0}, quality=9.0)
    other = _run(BASE + "Zinc 15 mg", 1, quality=5.0)  # nobody else read "15 mg"
    ent = _finish(chosen, other)
    assert not [r for r in ent["panel"].rows if r.name == "Zinc" and r.status in TRUSTED]


def test_rows_of_a_side_by_side_read_are_never_merged():
    chosen = _run(BASE + "Biotin 30 mcg 100%", 0, low={"30": 40.0}, quality=9.0)
    side = _run(HEAD + "Vitamin C 90 mg 100%   | Zinc 11 mg 100%\nVitamin E 15 mg 100%   | Biotin 30 mcg 100%\n"
                "Thiamin 1.2 mg 100%   | Copper 0.9 mg 100%\n", 1, quality=5.0)
    assert side["panel"].segment_boundaries
    third = _run(BASE + "Zinc 11 mg\nCopper 0.9 mg", 2, low={"11": 30.0, "0.9": 30.0}, quality=4.0)
    ent = _finish(chosen, side, third)
    assert not [r for r in ent["panel"].rows if "merged_from_variant" in r.flags]


# ---------------------------------------------------------------- conservative name repair

@pytest.mark.parametrize("raw,fixed", [
    ("Zine", "Zinc"), ("lodine", "Iodine"), ("Molybeenum", "Molybdenum"), ("Sodum", "Sodium"), ("Thiamine", "Thiamin"),
    ("Riboflavn", "Riboflavin"), ("Proten", "Protein"),
])
def test_fuzzy_name_repairs_unambiguous_ocr_names(raw, fixed):
    assert fuzzy_name(raw) == fixed


@pytest.mark.parametrize("raw", [
    "Vitamin B1", "Vitamin B2", "Vitamin 8", "Insolube Fiber", "Adde Sugars", "Lon", "Fat", "Vaamin", "Organic Reishi Extract",
    "Calcium", "Polyunsaturated Fat",
])
def test_fuzzy_name_refuses_near_misses_and_known_names(raw):
    out = fuzzy_name(raw)
    assert out is None
    assert fuzzy_name("Vitamin B12") is None  # exact names are left alone


def test_repaired_name_is_trusted_only_with_a_confirming_dv():
    r = rows(panel_of(HEAD + "Zine 11 mg\n"))["Zinc"]
    assert r.status == "unparsed" and {"ocr_name_fuzzy", "ocr_name_fix_unconfirmed"} <= set(r.flags) and r.suggested_nutrient_id == "zinc"
    ok = rows(panel_of(HEAD + ANCHOR + "Zine 11 mg 100%\n"))["Zinc"]
    assert ok.status == "present" and "dv_corroborated" in ok.flags
    bad = rows(panel_of(HEAD + ANCHOR + "Zine 11 mg 50%\n"))["Zinc"]
    assert bad.status == "unparsed"


def test_repaired_names_never_vote_for_the_dv_regime():
    # "Biotin 30 mcg 100%" only matches the current regime; read as "Biotn" it must not decide the regime for Selenium
    p = panel_of(HEAD + "Biotn 30 mcg 100%\nSelenium 55 mcg 100%\n", low={"55": 40.0})
    assert rows(p)["Selenium"].status == "unparsed"


def test_repaired_names_are_not_classifier_evidence():
    words = words_from_text("Zine 11 mg\nlodine 150 mcg\nSodum 100 mg\nProten 5 g")
    panel, sig = parse_panel(words, cluster_lines(words))
    assert sig.nutrient_row_matches == 0


def test_source_form_is_kept_after_a_repair():
    r = [x for x in panel_of(HEAD + ANCHOR + "Zine (as zinc oxide) 11 mg 100%\n").rows if x.name.startswith("Zinc")][0]
    assert r.name == "Zinc (as zinc oxide)" and r.status == "present"


# ---------------------------------------------------------------- bracket normalisation

@pytest.mark.parametrize("raw,clean", [
    ("Iron (as ferric pyrophosphate}", "Iron (as ferric pyrophosphate)"),
    ("Vitamin D {as cholecalciferol)", "Vitamin D (as cholecalciferol)"),
    ("Vitamin C [as ascorbic acid]", "Vitamin C (as ascorbic acid)"),
])
def test_ocr_bracket_glyphs_are_normalised_in_names(raw, clean):
    r = [x for x in panel_of(HEAD + ANCHOR + f"{raw} 18 mg\n").rows if x.name != "Vitamin K"][0]
    assert r.name == clean and "ocr_bracket_normalised" in r.flags and raw in r.original_text


def test_unpaired_brackets_are_left_alone():
    r = [x for x in panel_of(HEAD + "Vitamin B12{asCyanocobalamin 18 mcg\n").rows][0]
    assert "ocr_bracket_normalised" not in r.flags


# ---------------------------------------------------------------- wrapped names

def _wrap_words(gap: int) -> list[Word]:
    h = 20
    out = [Word(text="Nutrition", left=10, top=0, width=90, height=24, conf=95.0), Word(text="Facts", left=110, top=0, width=50, height=24, conf=95.0),
           Word(text="Total", left=10, top=60, width=50, height=h, conf=95.0)]
    y = 60 + h + gap
    out += [Word(text="Carbohydrate", left=10, top=y, width=120, height=h, conf=95.0), Word(text="4g", left=140, top=y, width=20, height=h, conf=95.0)]
    return out


def test_wrapped_name_one_line_height_below_is_joined():
    words = _wrap_words(gap=20)  # gap == line height (M23 required gap < height)
    p, _ = parse_panel(words, cluster_lines(words))
    r = [x for x in p.rows if x.amount == 4][0]
    assert r.name == "Total Carbohydrate" and "wrapped_row" in r.flags


def test_far_lines_are_not_joined():
    words = _wrap_words(gap=40)
    p, _ = parse_panel(words, cluster_lines(words))
    r = [x for x in p.rows if x.amount == 4][0]
    assert r.name == "Carbohydrate"


# ---------------------------------------------------------------- unchanged guards (negatives)

def test_guards_still_hold():
    assert parse_number("042")[0] is None  # dropped decimal point
    r = rows(panel_of(HEAD + "Pantothenic Acid 1 8 mg 35%\n"))
    assert all(x.status == "unparsed" for x in r.values() if x.name == "Pantothenic Acid")  # split number
    d = rows(panel_of(HEAD + ANCHOR + "Vitamin D 20 mg 100%\n", low={"20": 40.0}))["Vitamin D"]  # mg/mcg swap
    assert d.status == "unparsed"
