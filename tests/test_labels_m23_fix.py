"""M23 correction cycle: narrow source forms (H1), name fixes need a confident %DV (M1), confident %DV token (M2), one DV
regime per panel + capped windows (M3), unit tokens are no name evidence and column reads must beat whole-crop reads (M4),
side-by-side panels are never stacked (M5). Synthetic data only."""
from __future__ import annotations

import io
import json
from pathlib import Path

import pytest
from PIL import Image, ImageDraw, ImageFont

from labels_support import words_from_text
from value_scope.labels import pipeline as P
from value_scope.labels.dv import dv_consistent, dv_key, source_base
from value_scope.labels.layout import find_column_split, split_refused
from value_scope.labels.localize import Candidate
from value_scope.labels.models import Word
from value_scope.labels.ocr import tesseract_path
from value_scope.labels.parse import cluster_lines, parse_panel

needs_tess = pytest.mark.skipif(tesseract_path() is None, reason="tesseract binary not installed")
TRUSTED = ("present", "zero", "less_than")
HEAD = "Supplement Facts\nServing Size 1 Tablet\nAmount Per Serving   % Daily Value\n"
ANCHOR = "Vitamin K 120 mcg 100%\n"  # confident; matches only the current DV regime


def panel_of(block: str, low: dict[str, float] | None = None):
    words = words_from_text(block)
    for w in words:
        if low and w.text in low:
            w.conf = low[w.text]
    panel, _ = parse_panel(words, cluster_lines(words))
    return panel


def by_name(panel, name):
    return [r for r in panel.rows if r.name == name][0]


# ---------------------------------------------------------------- H1: kind qualifiers are not source forms

@pytest.mark.parametrize("line,name", [
    ("Sugars (added) 5g", "Sugars (added)"), ("Dietary Fiber (soluble) 3g", "Dietary Fiber (soluble)"),
    ("Fiber (insoluble) 2g", "Fiber (insoluble)"), ("Carbohydrate (net) 10g", "Carbohydrate (net)"),
    ("Sugars (sugar alcohol) 10g", "Sugars (sugar alcohol)"),
])
def test_kind_qualifiers_never_become_the_total(line, name):
    p = panel_of("Nutrition Facts\nServing size 1 bar (40g)\nAmount per serving\nTotal Carbohydrate 24g\nDietary Fiber 5g\nTotal Sugars 8g\n" + line)
    r = by_name(p, name)
    assert r.suggested_nutrient_id is None and "name_source_form" not in r.flags and r.original_text.startswith(name.split()[0])
    assert source_base(name) == name
    for total in ("Total Sugars", "Dietary Fiber", "Total Carbohydrate"):
        t = by_name(p, total)
        assert t.status == "present" and "duplicate_row_conflict" not in t.flags
    assert "duplicate_row_conflict" not in p.flags
    assert dv_key(name) not in ("fiber", "carbohydrate")


@pytest.mark.parametrize("line,name,nid", [
    ("Zinc (as zinc oxide) 11 mg 100%", "Zinc (as zinc oxide)", "zinc"),
    ("Calcium (from calcium carbonate) 200 mg 15%", "Calcium (from calcium carbonate)", "calcium"),
    ("Iron (as ferric pyrophosphate) 18 mg 100%", "Iron (as ferric pyrophosphate)", "iron"),
    ("Zinc las Zinc Oxide) 11 mg 100%", "Zinc las Zinc Oxide)", "zinc"),
])
def test_genuine_source_forms_still_name_the_nutrient(line, name, nid):
    r = by_name(panel_of(HEAD + line), name)
    assert r.suggested_nutrient_id == nid and "name_source_form" in r.flags and r.status == "present"


# ---------------------------------------------------------------- M1: name fixes

def test_euro_sign_is_not_vitamin_e():
    p = panel_of(HEAD + ANCHOR + "Vitamin € 90mg 100%\n")
    assert not [r for r in p.rows if r.name == "Vitamin E"]
    r = by_name(p, "Vitamin €")
    assert r.suggested_nutrient_id is None and "unrecognized_nutrient_name" in r.flags
    p2 = panel_of(HEAD + "Vitamin € 90mg\n")
    assert not [r for r in p2.rows if r.name == "Vitamin E"]


def test_copyright_sign_is_vitamin_c_only_with_a_confirming_dv():
    ok = by_name(panel_of(HEAD + ANCHOR + "Vitamin © 90mg 100%\n"), "Vitamin C")
    assert ok.status == "present" and {"ocr_name_fix", "dv_corroborated"} <= set(ok.flags)
    for block in (HEAD + "Vitamin © 90mg\n", HEAD + ANCHOR + "Vitamin © 90mg 50%\n", HEAD + "Vitamin © 90mg 100%\n"):
        r = by_name(panel_of(block), "Vitamin C")
        assert r.status == "unparsed" and r.amount is None and "ocr_name_fix_unconfirmed" in r.flags


def test_digit_designator_fix_needs_a_confirming_dv_too():
    assert by_name(panel_of(HEAD + "Vitamin 812 2.4 mcg\n"), "Vitamin B12").status == "unparsed"
    assert by_name(panel_of(HEAD + ANCHOR + "Vitamin 812 2.4 mcg 100%\n"), "Vitamin B12").status == "present"
    assert by_name(panel_of(HEAD + "Vitamin 812 2.4 mcg 100%\n"), "Vitamin B12").status == "unparsed"  # regime unknown


# ---------------------------------------------------------------- M2: the %DV token must be confident itself

def test_low_confidence_dv_token_never_corroborates():
    r = by_name(panel_of(HEAD + ANCHOR + "Niacin 16 mg 100%\n", low={"16": 30.0, "100%": 30.0}), "Niacin")
    assert r.status == "unparsed" and r.amount is None and "dv_corroborated" not in r.flags
    r = by_name(panel_of(HEAD + ANCHOR + "Niacin 16 mg 100%\n", low={"16": 30.0}), "Niacin")
    assert r.status == "present" and "dv_corroborated" in r.flags  # positive control: confident %DV


# ---------------------------------------------------------------- M3: one DV regime per panel, capped windows

LOW = 40.0


@pytest.mark.parametrize("line,anchor,status", [
    ("Biotin 30 mcg 100%", "", "unparsed"),  # current 30 vs pre-2016 300: regime unknown
    ("Biotin 30 mcg 100%", ANCHOR, "present"),
    ("Biotin 300 mcg 100%", ANCHOR, "unparsed"),  # pre-2016 value on a current-regime panel
    ("Vitamin D 10 mcg 100%", ANCHOR, "unparsed"),
    ("Vitamin D 10 mcg 100%", "", "unparsed"),
    ("Vitamin E 20 mg 100%", ANCHOR, "unparsed"),
    ("Vitamin E 20 mg 100%", "", "unparsed"),
    ("Copper 1 mg 100%", ANCHOR, "unparsed"),  # "1 mg" is not 0.9 mg
    ("Copper 1 mg 30%", ANCHOR, "unparsed"),
    ("Copper 1 mg 50%", "", "unparsed"),
    ("Vitamin B12 2 mcg 100%", ANCHOR, "unparsed"),
    ("Iron 18 mg 100%", "", "present"),  # single DV in every regime
    ("Magnesium 100 mg 24%", ANCHOR, "present"),  # 23.8 % of 420 (current)
    ("Magnesium 100 mg 24%", "", "unparsed"),
])
def test_dv_regime_and_capped_windows(line, anchor, status):
    amount = line.split()[-3]
    p = panel_of(HEAD + anchor + line + "\n", low={amount: LOW})
    r = [x for x in p.rows if x.name != "Vitamin K"][0]
    assert r.status == status, (line, anchor, r.flags)


def test_conflicting_regime_votes_leave_the_regime_unknown():
    block = HEAD + ANCHOR + "Vitamin D 10 mcg 100%\n" + "Selenium 55 mcg 100%\n"  # D 10 mcg votes pre-2016, K votes current
    p = panel_of(block, low={"55": LOW})
    assert by_name(p, "Selenium").status == "unparsed"


def test_regime_specific_dv_consistency():
    assert dv_consistent("Biotin", "30", 30.0, "mcg", 100.0, "current")
    assert not dv_consistent("Biotin", "30", 30.0, "mcg", 100.0, None)
    # "1 mg" copper: neither 100 % (0.9 mg current) nor 30 %; 50 % of the pre-2016 2 mg is the only consistent reading
    assert not dv_consistent("Copper", "1", 1.0, "mg", 100.0, "current") and not dv_consistent("Copper", "1", 1.0, "mg", 30.0, "pre2016")
    assert dv_consistent("Copper", "1", 1.0, "mg", 50.0, "pre2016")
    assert dv_consistent("Iron", "18", 18.0, "mg", 100.0, None)


# ---------------------------------------------------------------- M4 / M5: column split false triggers

def font(size: int):
    return ImageFont.load_default(size=size)


UNIT_ROWS = [("Vitamin A", "900", "100%"), ("Vitamin C", "90", "100%"), ("Vitamin D", "20", "100%"), ("Vitamin K", "120", "100%"),
             ("Biotin", "30", "100%"), ("Folate", "400", "100%"), ("Selenium", "55", "100%"), ("Iodine", "150", "100%")]


def unit_column_panel(w: int = 760) -> Image.Image:
    h = 160 + 40 * len(UNIT_ROWS)
    im = Image.new("RGB", (w, h), "white")
    d = ImageDraw.Draw(im)
    d.rectangle([0, 0, w - 1, h - 1], outline="black", width=3)
    d.text((14, 8), "Supplement Facts", fill="black", font=font(52))
    d.text((14, 76), "Serving Size 1 Tablet", fill="black", font=font(24))
    for i, (name, amt, dv) in enumerate(UNIT_ROWS):
        y = 130 + 40 * i
        d.text((14, y), name, fill="black", font=font(22))
        d.text((300 - font(22).getlength(amt), y), amt, fill="black", font=font(22))  # right-aligned amounts
        d.text((400, y), "mcg", fill="black", font=font(22))  # separate, left-aligned unit column
        d.text((w - 90, y), dv, fill="black", font=font(22))
    return im


def test_unit_column_is_not_name_evidence():
    im = unit_column_panel()
    ws = []
    for i, (name, amt, dv) in enumerate(UNIT_ROWS):
        y = 130 + 40 * i
        ws += [Word(text=name.split()[0], left=14, top=y, width=80, height=20, conf=90.0),
               Word(text=amt, left=300 - 11 * len(amt), top=y, width=11 * len(amt), height=20, conf=90.0),
               Word(text="mcg", left=400, top=y, width=36, height=20, conf=90.0),
               Word(text=dv, left=670, top=y, width=50, height=20, conf=90.0)]
    assert find_column_split(im, ws, cluster_lines(ws)) is None


def _w(text: str, x: int, y: int) -> Word:
    return Word(text=text, left=x, top=y, width=max(10, 11 * len(text)), height=20, conf=90.0)


def test_two_panels_side_by_side_are_refused():
    left = [_w("Nutrition", 10, 10), _w("Facts", 130, 10), _w("Serving", 10, 40), _w("size", 100, 40), _w("1", 150, 40), _w("cup", 170, 40),
            _w("Protein", 10, 80), _w("10g", 200, 80), _w("Sodium", 10, 110), _w("100mg", 200, 110)]
    right = [_w(w.text, w.left + 500, w.top) for w in left]
    assert split_refused(left, right)
    names_only = [w for w in right if w.top >= 80]  # no heading/serving on the right, but 2 nutrients repeat
    assert split_refused([w for w in left if w.top >= 80], names_only)
    one_panel_right = [_w("Biotin", 510, 80), _w("30mcg", 600, 80), _w("Zinc", 510, 110), _w("11mg", 600, 110)]
    assert not split_refused(left, one_panel_right)


def nf_panel(protein: str, sodium: str, servings: str) -> Image.Image:
    im = Image.new("RGB", (460, 420), "white")
    d = ImageDraw.Draw(im)
    d.rectangle([0, 0, 459, 419], outline="black", width=3)
    d.text((12, 8), "Nutrition Facts", fill="black", font=font(40))
    d.text((12, 62), f"{servings} servings per container", fill="black", font=font(20))
    d.text((12, 90), "Serving size 1 cup (240g)", fill="black", font=font(20))
    d.text((12, 130), "Amount per serving", fill="black", font=font(18))
    for i, (n, a) in enumerate((("Calories", "120"), ("Total Fat", "3g"), ("Sodium", sodium), ("Protein", protein))):
        d.text((12, 165 + 40 * i), f"{n} {a}", fill="black", font=font(22))
    return im


def _manifest(tmp_path: Path, im: Image.Image) -> Path:
    b = io.BytesIO()
    im.save(b, format="PNG")
    (tmp_path / "a.png").write_bytes(b.getvalue())
    (tmp_path / "m.json").write_text(json.dumps([{"path": "a.png", "product_id": "p1"}]))
    return tmp_path / "m.json"


class _Loc:
    name = "fake"

    def __init__(self, c):
        self.c = c

    def candidates(self, image, max_candidates=6):
        return [self.c]


@needs_tess
def test_two_products_side_by_side_are_not_stacked(tmp_path, monkeypatch):
    bg = Image.new("RGB", (1100, 560), (90, 120, 150))
    bg.paste(nf_panel("10g", "200mg", "4"), (40, 60))
    bg.paste(nf_panel("25g", "650mg", "2"), (560, 60))
    monkeypatch.setattr(P, "get_localizer", lambda name: _Loc(Candidate(20, 40, 1020, 470, 0.6, "contour")))
    img = P.run(_manifest(tmp_path, bg), engine="tesseract", localize="opencv").images[0]
    assert all(c.variant not in ("columns", "columns_x4") for c in img.candidates)
    if img.panel is not None:
        seg0 = {(r.name, r.amount) for r in img.panel.rows if r.segment_index == 0 and r.status in TRUSTED}
        assert ("Protein", 25.0) not in seg0 and ("Sodium", 650.0) not in seg0  # product B never inside product A's segment


@needs_tess
def test_single_column_unit_panel_end_to_end_keeps_values(tmp_path):
    bg = Image.new("RGB", (1100, 700), (90, 120, 150))
    bg.paste(unit_column_panel(), (150, 60))
    img = P.run(_manifest(tmp_path, bg), engine="tesseract", localize="opencv").images[0]
    assert all(c.variant not in ("columns", "columns_x4") for c in img.candidates if c.chosen)
    printed = {n: float(a) for n, a, _ in UNIT_ROWS}
    for r in img.panel.rows if img.panel else []:
        if r.status in TRUSTED and r.name in printed:
            assert r.amount == printed[r.name] and r.unit == "mcg"
