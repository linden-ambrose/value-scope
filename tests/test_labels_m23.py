"""M23: complete row extraction for dense Nutrition/Supplement Facts panels. Synthetic data only (Pillow / word boxes).

Covers: two-column layout split + per-column OCR + stacking, OCR unit spellings of mcg, dropped decimal points, split numbers,
%DV corroboration of low-confidence amounts (tight, precision aware), vitamin designator fixes (B6 vs B12 distinct), glued
name+amount tokens, "(as ...)" source forms, same-baseline name-box overlap, unmapped retention, negatives."""
from __future__ import annotations

import difflib
import io
import json
from pathlib import Path

import pytest
from PIL import Image, ImageDraw, ImageFont

from labels_support import words_from_text
from value_scope.labels import pipeline as P
from value_scope.labels.dv import dv_consistent, source_base
from value_scope.labels.layout import ColumnSplit, find_column_split, stack
from value_scope.labels.models import BBox, Word
from value_scope.labels.ocr import tesseract_path, variant_plan
from value_scope.labels.parse import cluster_lines, parse_number, parse_panel

needs_tess = pytest.mark.skipif(tesseract_path() is None, reason="tesseract binary not installed")
TRUSTED = ("present", "zero", "less_than")
HEAD = "Supplement Facts\nServing Size 1 Tablet\nAmount Per Serving   % Daily Value\n"
ANCHOR = "Vitamin K 120 mcg 100%\n"  # a confident row that matches ONLY the current (2016) DV regime


def rows_of(block: str, conf: float = 95.0, low: dict[str, float] | None = None):
    words = words_from_text(block, conf=conf)
    for w in words:
        if low and w.text in low:
            w.conf = low[w.text]
    panel, _ = parse_panel(words, cluster_lines(words))
    return {r.name: r for r in panel.rows}


# ---------------------------------------------------------------- numbers and units

def test_ocr_mcg_spellings_need_dv_confirmation():
    rows = rows_of(HEAD + ANCHOR + "Vitamin D 20 mog 100%\nBiotin 30 meg\nSelenium 55 mcq 100%\nIodine 150 µg 100%")
    assert rows["Vitamin D"].status == "present" and rows["Vitamin D"].unit == "mcg" and {"ocr_unit_fix", "dv_corroborated"} <= set(rows["Vitamin D"].flags)
    assert rows["Biotin"].status == "unparsed" and "ocr_unit_fix_unconfirmed" in rows["Biotin"].flags  # no %DV: not trusted
    assert rows["Selenium"].status == "present" and rows["Selenium"].amount == 55
    assert rows["Iodine"].status == "present" and rows["Iodine"].unit == "mcg" and "ocr_unit_fix" not in rows["Iodine"].flags


@pytest.mark.parametrize("body", ["042", "018", "06", "O42"])
def test_dropped_decimal_point_is_never_a_number(body):
    v, flags = parse_number(body)
    assert v is None and "decimal_point_missing" in flags
    assert parse_number("0.42")[0] == 0.42 and parse_number("0")[0] == 0.0


def test_dropped_decimal_point_row_is_unparsed_with_raw_text():
    r = rows_of(HEAD + "Copper 018 mg 20%")["Copper"]
    assert r.status == "unparsed" and r.amount is None and r.amount_text == "018"


def test_split_number_is_ambiguous_but_calories_keep_columns():
    rows = rows_of(HEAD + "Pantothenic Acid 1 8 mg 35%")
    assert all(r.status == "unparsed" for r in [rows["Pantothenic Acid"]])
    words = words_from_text(HEAD + "Pantothenic Acid 1 8 mg 35%")
    panel, _ = parse_panel(words, cluster_lines(words))
    assert not [r for r in panel.rows if r.status in TRUSTED]  # never 8 mg


# ---------------------------------------------------------------- %DV corroboration

@pytest.mark.parametrize("line,status", [
    ("Magnesium 100 mg 24%", "present"),  # 100/420 = 23.8 % (current regime; pre-2016 400 would be 25 %)
    ("Magnesium 30 mg 7%", "unparsed"),  # 7.1 % (current) and 7.5 % (pre-2016) both match: ambiguous, rejected
    ("Magnesium 30 mg 9%", "unparsed"),  # %DV does not confirm
    ("Vitamin D 25 mcg 125%", "present"),
    ("Vitamin D 26 mcg 125%", "unparsed"),  # one misread digit: 130 % expected
    ("Riboflavin 1.7 mg 131%", "present"),
    ("Copper 0.9 mg 100%", "present"),
    ("Zinc 1.1 mg 100%", "unparsed"),  # dropped digit: 10 %
    ("Vitamin B12 24 mcg 100%", "unparsed"),  # dropped decimal: 1000 %
])
def test_low_confidence_amount_needs_tight_dv_corroboration(line, status):
    amount = line.split()[-3]
    r = [x for n, x in rows_of(HEAD + ANCHOR + line, low={amount: 55.0}).items() if n != "Vitamin K"][0]
    assert r.status == status
    assert ("dv_corroborated" in r.flags) == (status == "present")
    if status == "unparsed":
        assert r.amount is None


def test_corroboration_never_crosses_a_vitamin_letter():
    assert not dv_consistent("Vitamin Be", "15", 15.0, "mg", 100.0, "current")  # fuzzy key "vitamin e" is not enough
    assert dv_consistent("Vitamin E", "15", 15.0, "mg", 100.0, "current")
    assert dv_consistent("Vitamin D3 (as cholecalciferol)", "20", 20.0, "mcg", 100.0, "current")


def test_low_confidence_without_dv_stays_unparsed():
    r = rows_of(HEAD + "Total Sugars 3 g", low={"3": 55.0})["Total Sugars"]
    assert r.status == "unparsed" and "low_confidence_number" in r.flags


# ---------------------------------------------------------------- names

def test_vitamin_designator_fixes_keep_b6_and_b12_distinct():
    rows = rows_of(HEAD + ANCHOR + "Vitamin 86 1.7 mg 100%\nVitamin 812 2.4 mcg 100%\nVitamin 03 20 mcg 100%\nVitamin 8 2 mg")
    assert rows["Vitamin B6"].amount == 1.7 and rows["Vitamin B6"].unit == "mg" and "ocr_name_fix" in rows["Vitamin B6"].flags
    assert rows["Vitamin B12"].amount == 2.4 and rows["Vitamin B12"].suggested_nutrient_id == "vitamin_b12"
    assert rows["Vitamin D3"].suggested_nutrient_id == "vitamin_d"
    assert "Vitamin" in rows and rows["Vitamin"].status == "unparsed"  # "Vitamin 8": left as read, never guessed


def test_total_added_sugars_and_fiber_kinds_stay_distinct():
    rows = rows_of(HEAD + "Total Sugars 3 g\nIncludes 1 g Added Sugars 2%\nDietary Fiber 5 g 18%\nSoluble Fiber 3 g\nInsoluble Fiber 2 g")
    ids = {n: r.suggested_nutrient_id for n, r in rows.items()}
    assert ids["Total Sugars"] == "sugar" and ids["Added Sugars"] == "added_sugar" and ids["Dietary Fiber"] == "fiber"
    assert ids["Soluble Fiber"] == "soluble_fiber" and ids["Insoluble Fiber"] == "insoluble_fiber"  # M29: distinct ids, never "fiber"
    assert rows["Soluble Fiber"].amount == 3 and rows["Insoluble Fiber"].amount == 2


def test_glued_name_and_amount_is_split_but_designators_are_not():
    rows = rows_of(HEAD + "Dietary Fiber7g 25%\nOmega3 1 g")
    assert rows["Dietary Fiber"].amount == 7 and rows["Dietary Fiber"].unit == "g"
    assert "Omega3" in rows


@pytest.mark.parametrize("name", ["Zinc (as zinc oxide)", "Zinc las Zinc Oxide)", "Zinc {as zinc oxide}", "Zinc [as Zinc Oxide)"])
def test_source_forms_name_the_nutrient(name):
    assert source_base(name) == "Zinc"
    r = rows_of(HEAD + f"{name} 11 mg 100%")["Zinc " + name.split(" ", 1)[1].replace("{", "(").replace("[", "(").replace("}", ")").replace("]", ")")]
    assert r.suggested_nutrient_id == "zinc" and "name_source_form" in r.flags and r.status == "present"


def test_unknown_ingredients_are_retained_unmapped():
    rows = rows_of(HEAD + "Organic Reishi Extract 500 mg †\nProprietary Blend 1.2 g †")
    assert rows["Organic Reishi Extract"].status == "present" and rows["Organic Reishi Extract"].suggested_nutrient_id is None
    assert "unrecognized_nutrient_name" in rows["Proprietary Blend"].flags and rows["Proprietary Blend"].amount == 1.2


def test_same_baseline_name_box_overlap_is_not_a_merged_line():
    words = words_from_text(HEAD + "Pantothenic Acid 10 mg 200%")
    pa = next(w for w in words if w.text == "Pantothenic")
    words[words.index(pa)] = pa.model_copy(update={"width": pa.width + 40})  # Tesseract box spills over "Acid"
    panel, _ = parse_panel(words, cluster_lines(words))
    r = [x for x in panel.rows if x.name == "Pantothenic Acid"][0]
    assert r.status == "present" and "overlapping_words" not in r.flags


def test_marketing_and_ingredient_lines_never_become_trusted_crop_rows():
    block = HEAD + "Vitamin C 90 mg 100%\nOther ingredients: rice flour 200 mg\nContains: whey protein 25 g\nDo not exceed 3000 mg per day"
    words = words_from_text(block)
    lines = cluster_lines(words)
    panel, sig = parse_panel(words, lines)
    run = dict(panel=panel, texts=[ln.text for ln in lines])
    P._gate_crop_panel(run, [])
    trusted = {r.name for r in panel.rows if r.status in TRUSTED}
    assert trusted == {"Vitamin C"}


# ---------------------------------------------------------------- layout: split, stack, remap

LEFT = [("Vitamin A", "900 mcg", "100%"), ("Vitamin C", "90 mg", "100%"), ("Vitamin D", "20 mcg", "100%"),
        ("Vitamin E", "15 mg", "100%"), ("Thiamin", "1.2 mg", "100%"), ("Vitamin B6", "1.7 mg", "100%")]
RIGHT = [("Vitamin B12", "2.4 mcg", "100%"), ("Biotin", "30 mcg", "100%"), ("Zinc (as zinc oxide)", "11 mg", "100%"),
         ("Selenium", "55 mcg", "100%"), ("Copper", "0.9 mg", "100%"), ("Iodine", "150 mcg", "100%")]
PRINTED = {source_base(n): (float(a.split()[0]), a.split()[1]) for n, a, _ in LEFT + RIGHT}


def font(size: int):
    return ImageFont.load_default(size=size)


def two_column_panel(w: int = 980, rule: bool = True) -> Image.Image:
    row_h, top = 40, 150
    h = top + 40 + row_h * len(LEFT) + 30
    im = Image.new("RGB", (w, h), "white")
    d = ImageDraw.Draw(im)
    d.rectangle([0, 0, w - 1, h - 1], outline="black", width=3)
    d.text((14, 8), "Supplement Facts", fill="black", font=font(52))
    d.text((14, 76), "Serving Size 1 Tablet", fill="black", font=font(24))
    d.rectangle([8, 112, w - 8, 120], fill="black")
    half = w // 2
    for x0 in (0, half):
        d.text((x0 + 14, 126), "Amount Per Serving", fill="black", font=font(18))
        d.text((x0 + half - 150, 126), "% Daily Value", fill="black", font=font(18))
    if rule:
        d.line([half, 122, half, h - 10], fill="black", width=3)
    for col, x0 in ((LEFT, 0), (RIGHT, half)):
        for i, (name, amt, dv) in enumerate(col):
            y = top + 10 + i * row_h
            d.line([x0 + 8, y - 4, x0 + half - 8, y - 4], fill="black", width=1)
            d.text((x0 + 14, y), f"{name} {amt}", fill="black", font=font(22))
            d.text((x0 + half - 80, y), dv, fill="black", font=font(22))
    return im


def single_column_panel(w: int = 700) -> Image.Image:
    rows = LEFT + RIGHT
    h = 170 + 40 * len(rows)
    im = Image.new("RGB", (w, h), "white")
    d = ImageDraw.Draw(im)
    d.rectangle([0, 0, w - 1, h - 1], outline="black", width=3)
    d.text((14, 8), "Supplement Facts", fill="black", font=font(52))
    d.text((14, 76), "Serving Size 1 Tablet", fill="black", font=font(24))
    for i, (name, amt, dv) in enumerate(rows):
        d.text((14, 140 + 40 * i), name, fill="black", font=font(22))
        d.text((w - 260, 140 + 40 * i), amt, fill="black", font=font(22))
        d.text((w - 90, 140 + 40 * i), dv, fill="black", font=font(22))
    return im


def _words_for(panel_words: list[tuple[str, int, int]]) -> list[Word]:
    return [Word(text=t, left=x, top=y, width=max(8, 11 * len(t)), height=20, conf=90.0) for t, x, y in panel_words]


def test_split_needs_text_evidence_of_a_second_name_column():
    im = two_column_panel()
    ws = []
    for col, x0 in ((LEFT, 0), (RIGHT, 490)):
        for i, (name, amt, dv) in enumerate(col):
            y = 160 + i * 40
            ws += [(name.split()[0], x0 + 14, y), (amt.replace(" ", ""), x0 + 300, y), (dv, x0 + 410, y)]
    words = _words_for(ws)
    lines = cluster_lines(words)
    sp = find_column_split(im, words, lines)
    assert sp is not None and 440 <= sp.x <= 540 and sp.y0 <= 160
    # same pixels, but the first read shows numbers (not names) right of the gap: no split
    numbers_only = _words_for([(n.split()[0], 14, 160 + 40 * i) for i, (n, _, _) in enumerate(LEFT)]
                              + [(a.replace(" ", ""), 520, 160 + 40 * i) for i, (_, a, _) in enumerate(LEFT)])
    assert find_column_split(im, numbers_only, cluster_lines(numbers_only)) is None


def test_single_column_panel_is_not_split():
    im = single_column_panel()
    ws = [(n.split()[0], 14, 140 + 40 * i) for i, (n, _, _) in enumerate(LEFT + RIGHT)]
    ws += [(a.replace(" ", ""), 440, 140 + 40 * i) for i, (_, a, _) in enumerate(LEFT + RIGHT)]
    words = _words_for(ws)
    assert find_column_split(im, words, cluster_lines(words)) is None


def test_stack_maps_right_column_boxes_back_to_crop_pixels():
    sp = ColumnSplit(x=500, y0=100, kind="rule")
    right = Word(text="Biotin", left=520, top=180, width=60, height=20, conf=90.0)
    st = stack({"top": [], "left": [Word(text="Thiamin", left=14, top=180, width=60, height=20, conf=90.0)], "right": [right]}, sp, 400)
    v = st.words[1]
    assert v.left == 20 and v.top > 400  # stacked below the left column, x relative to the split
    back = st.to_crop(BBox(left=v.left, top=v.top, width=v.width, height=v.height))
    assert (back.left, back.top) == (520, 180)
    assert st.to_crop(BBox(left=14, top=180, width=60, height=20)) == BBox(left=14, top=180, width=60, height=20)


def test_column_plan_is_bounded():
    assert variant_plan(6, False, columns=True)[:4] == [("base", 6), ("columns", 6), ("columns", 4), ("columns_x4", 6)]
    assert ("columns", 6) not in variant_plan(6, False)


def _manifest(tmp_path: Path, im: Image.Image) -> Path:
    b = io.BytesIO()
    im.save(b, format="PNG")
    (tmp_path / "a.png").write_bytes(b.getvalue())
    (tmp_path / "m.json").write_text(json.dumps([{"path": "a.png", "product_id": "p1"}]))
    return tmp_path / "m.json"


@needs_tess
def test_two_column_supplement_panel_end_to_end(tmp_path):
    bg = Image.new("RGB", (1300, 800), (120, 140, 90))
    bg.paste(two_column_panel(), (150, 180))
    img = P.run(_manifest(tmp_path, bg), engine="tesseract", localize="opencv").images[0]
    assert img.classification.label == "likely_label" and img.crop is not None
    assert img.crop.variant in ("columns", "columns_x4") and any(t.startswith("column_split:") for t in img.crop.transforms)
    assert img.ocr_calls <= P.DEFAULT_MAX_OCR_CALLS
    got = {}
    for r in img.panel.rows:
        if r.status in TRUSTED:
            key = (difflib.get_close_matches(source_base(r.name), list(PRINTED), n=1, cutoff=0.8) or [r.name])[0]  # OCR: "lodine"
            assert key in PRINTED and (r.amount, r.unit) == PRINTED[key], (r.name, r.amount, r.unit)  # never a wrong value
            got[key] = r
    left_names = {source_base(n) for n, _, _ in LEFT}
    assert len(set(got) & left_names) >= 3 and len(set(got) - left_names) >= 3  # both columns recovered
    for r in got.values():  # boxes are back in crop pixels: right-column rows sit right of the split
        if source_base(r.name) not in left_names:
            assert r.bbox.left >= img.crop.box.width * 0.4
    assert all(r.source == "label_extraction" and r.verified is False for r in img.panel.rows)


def test_whole_image_parse_keeps_side_by_side_segmentation():
    # the M20 whole-image path still segments side-by-side panels; only stacked column reads switch it off
    words = words_from_text(HEAD + "Vitamin C 90 mg 100%   | Biotin 30 mcg 100%\nVitamin E 15 mg 100%   | Zinc 11 mg 100%\n"
                            "Thiamin 1.2 mg 100%   | Copper 0.9 mg 100%\n")
    p1, _ = parse_panel(words, cluster_lines(words))
    p2, _ = parse_panel(words, cluster_lines(words), side_by_side=False)
    assert p1.segment_boundaries and not p2.segment_boundaries
