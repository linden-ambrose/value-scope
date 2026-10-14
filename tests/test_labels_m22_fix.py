"""M22 correction cycle: segment-wise servings gates (H-1), structural amount-row rule + negative lines (M-1), crop-variant
disagreement applied to overlapping chosen/extra panels (M-2), and the small fixes L-1..L-3. Synthetic data only."""
from __future__ import annotations

import json
from pathlib import Path

import pytest
from PIL import Image

from labels_support import LABEL_SIDE_BY_SIDE, analyse, words_from_text
from value_scope.labels import pipeline as P
from value_scope.labels.classify import classify_crop, tolerant_heading
from value_scope.labels.localize import Candidate
from value_scope.labels.models import Preprocessing
from value_scope.labels.ocr import OcrError, tesseract_path, variant_feasible
from value_scope.labels.parse import cluster_lines, parse_panel

needs_tess = pytest.mark.skipif(tesseract_path() is None, reason="tesseract binary not installed")
TRUSTED = ("present", "zero", "less_than")


def _run(block: str, index: int = 0, quality: float = 5.0) -> dict:
    words = words_from_text(block)
    lines = cluster_lines(words)
    panel, sig = parse_panel(words, lines)
    texts = [ln.text for ln in lines]
    cls, ev = classify_crop(sig, panel, texts, words, 95.0, 0.0)
    ocr = P.OcrResult(engine="tesseract", psm=6, word_count=len(words), truncated=False, mean_conf=95.0, source=None, words=words, lines=lines)
    return dict(index=index, transform="base", psm=6, extra=1.0, ocr=ocr, panel=panel, sig=sig, cls=cls, ev=ev, texts=texts, quality=quality, rules=0.0)


def _finish(*runs: dict) -> dict:
    pre = Preprocessing(steps=["grayscale"], exif_transpose_applied=False, original_size=(100, 100), processed_size=(100, 100), scale=1.0)
    ent = dict(runs=list(runs), cand=Candidate(0, 0, 100, 100, 0.5, "ruled"), cpre=pre, prov={"rotation_deg": 0.0, "warp": "none"}, box=(0, 0, 100, 100))
    P._finish_crop(ent)
    return ent


def _all_servings(panel):
    return [panel.servings_per_container] + [h.servings_per_container for h in panel.segment_headers]


# ---------------------------------------------------------------- H-1: servings gates reach every segment header

def test_directions_servings_line_is_gated_in_every_segment_header():
    block = LABEL_SIDE_BY_SIDE.replace("Servings per Container About 20", "Take 1 serving per day")
    ent = _finish(_run(block))
    panel = ent["panel"]
    assert panel is not None and panel.segment_headers
    for sv in _all_servings(panel):
        assert sv is None or (sv.value is None and "servings_line_gated" in sv.flags)
    assert panel.container_amounts == []


def test_servings_variant_disagreement_is_gated_in_every_segment_header():
    chosen = _run(LABEL_SIDE_BY_SIDE, 0, quality=9.0)
    other = _run(LABEL_SIDE_BY_SIDE.replace("About 20", "About 80"), 1, quality=5.0)
    ent = _finish(chosen, other)
    panel = ent["panel"]
    for sv in _all_servings(panel):
        assert sv is None or (sv.value is None and "servings_variant_disagreement" in sv.flags)
    assert panel.container_amounts == []


TWO_HEADERS = """
Supplement Facts
Serving Size 1 scoop (45g)     | Serving Size 2 scoops (90g)
Servings per Container 10      | Servings per Container 5
Amount Per Serving      % DV   | Amount Per Serving       % DV
Protein         30 g    60%    | Calcium         520 mg    40%
Total Fat       3 g      4%    | Iron            2.7 mg    15%
Sodium          230 mg  10%    | Potassium       470 mg    10%
"""


def test_agreeing_segment_counts_still_derive_per_segment():
    ent = _finish(_run(TWO_HEADERS, 0, 9.0), _run(TWO_HEADERS, 1, 5.0))
    panel = ent["panel"]
    got = {(c.segment_index, c.name): c.amount for c in panel.container_amounts if c.derived}
    assert got[(0, "Protein")] == 300.0 and got[(1, "Calcium")] == 2600.0
    assert not {"servings_variant_disagreement", "servings_line_gated"} & set(panel.flags)


def test_one_disagreeing_segment_derives_nothing_while_the_other_still_derives():
    other = _run(TWO_HEADERS.replace("Servings per Container 5", "Servings per Container 8"), 1, 5.0)
    ent = _finish(_run(TWO_HEADERS, 0, 9.0), other)
    panel = ent["panel"]
    segs = {c.segment_index for c in panel.container_amounts if c.derived}
    assert segs == {0}
    h1 = [h for h in panel.segment_headers if h.segment_index == 1][0].servings_per_container
    assert h1.value is None and "servings_variant_disagreement" in h1.flags


# ---------------------------------------------------------------- M-1: structural amount rows, negative lines never trusted

@pytest.mark.parametrize("block", [
    "Supplement Facts\nServing Size 1 Capsule\nDo not exceed 3000 mg per day",
    "Supplement Facts\nServing Size 1 Capsule\nContains: whey protein 25 g",
    "Supplement Facts\nServing Size 1 Capsule\nContains whey protein 25 g",
    "Supplement Facts\nServing Size 1 Capsule\nAllergen: may contain milk 10 mg",
    "Supplement Facts\nServing Size 1 Capsule\nWarning: consult a doctor above 500 mg",
])
def test_negative_amount_lines_do_not_make_a_label_and_are_never_trusted(block):
    ent = _finish(_run(block))
    assert ent["cls"].label != "likely_label"
    r = _run(block)
    P._gate_crop_panel(r, [])
    assert not [x for x in r["panel"].rows if x.status in TRUSTED]


def test_negative_line_gate_does_not_change_the_whole_image_parser():
    # M20 whole-image path (``--localize none``) is untouched: the parser still reads such a row as before
    _, _, panel = analyse("Supplement Facts\nServing Size 1 Capsule\nContains: whey protein 25 g")
    assert any(r.status in TRUSTED for r in panel.rows)


@pytest.mark.parametrize("block,expected", [
    ("Supplement Facts\nServing Size 2 Capsules\nAmount Per Serving %DV\nOrganic Lion's Mane Extract 600 mg †",
     {"Organic Lion's Mane Extract": 600.0}),
    ("Supplement Facts\nServing Size 1 Softgel\nCalories 10\nTotal Fat 1 g 1%*\nDHA 500 mg †\nEPA 250 mg †",
     {"Calories": 10.0, "Total Fat": 1.0, "DHA": 500.0, "EPA": 250.0}),
])
def test_positive_controls_stay_likely_with_their_rows(block, expected):
    ent = _finish(_run(block, 0, 9.0), _run(block, 1, 5.0))
    assert ent["cls"].label == "likely_label"
    assert {r.name: r.amount for r in ent["panel"].rows if r.status in TRUSTED} == expected


def test_unknown_name_without_table_structure_is_not_an_amount_row():
    cls, ev = classify_crop(*_sig("Supplement Facts\nServing Size 1 Capsule\nMushroom blend 500 mg per day"))
    assert ev["amount_rows"] == 0 and cls.label != "likely_label"
    cls, ev = classify_crop(*_sig("Supplement Facts\nServing Size 1 Capsule\nMushroom blend          500 mg"))  # own column
    assert ev["amount_rows"] == 1 and cls.label == "likely_label"


def _sig(block: str):
    words = words_from_text(block)
    lines = cluster_lines(words)
    panel, sig = parse_panel(words, lines)
    return sig, panel, [ln.text for ln in lines], words, 95.0, 0.0


# ---------------------------------------------------------------- M-2: crop disagreement reaches the overlapping chosen panel

PANEL = """Nutrition Facts
Serving Size 1 scoop (30g)
Servings Per Container 10
Amount Per Serving
Calories 120
Protein 20 g
Sodium 100 mg
Zinc {zinc} mg
"""


def _fake_words(table):
    def fake(im, scale, *, engine, fixture_dir, sha256, path, timeout_s, psm):
        key = "wide" if im.size[0] > im.size[1] * 1.2 else ("tall" if im.size[1] > im.size[0] * 1.2 else "square")
        block = table(key, psm)
        return (words_from_text(block) if block else []), None, psm
    return fake


def _manifest(tmp_path: Path, size=(1000, 1000)) -> Path:
    Image.new("RGB", size, "white").save(tmp_path / "a.png")
    (tmp_path / "m.json").write_text(json.dumps([{"path": "a.png", "product_id": "p1"}]))
    return tmp_path / "m.json"


class _Loc:
    def __init__(self, cands):
        self.cands = cands
        self.name = "fake"

    def candidates(self, image, max_candidates=6):
        return list(self.cands)


@needs_tess
def test_whole_image_read_is_gated_by_overlapping_crop_disagreement(tmp_path, monkeypatch):
    # whole image (square) and crop variant psm 6 read "11 mg"; the other crop variants read "0.11 mg"
    monkeypatch.setattr(P, "_ocr_words", _fake_words(lambda key, psm: PANEL.format(zinc="11" if key == "square" or psm == 6 else "0.11")))
    monkeypatch.setattr(P, "get_localizer", lambda name: _Loc([Candidate(100, 100, 600, 300, 0.5, "ruled")]))
    img = P.run(_manifest(tmp_path), engine="tesseract", localize="opencv").images[0]
    assert img.crop is None  # the ungated whole-image read wins selection
    rows = {r.name: r for r in img.panel.rows}
    assert rows["Zinc"].status == "unparsed" and "ocr_variant_disagreement_crop" in rows["Zinc"].flags
    assert rows["Protein"].status == "present" and rows["Protein"].amount == 20  # agreeing values stay trusted
    assert not any(c.name == "Zinc" for c in img.panel.container_amounts)


@needs_tess
def test_non_overlapping_crop_disagreement_does_not_gate_the_chosen_panel(tmp_path, monkeypatch):
    def table(key, psm):
        if key == "square":
            return None  # the whole image reads nothing
        if key == "wide":  # chosen crop: all variants agree
            return PANEL.format(zinc="11")
        return PANEL.format(zinc="11" if psm == 6 else "0.11")  # the tall crop elsewhere disagrees

    monkeypatch.setattr(P, "_ocr_words", _fake_words(table))
    monkeypatch.setattr(P, "get_localizer", lambda name: _Loc([Candidate(20, 20, 450, 250, 0.6, "ruled"), Candidate(650, 500, 250, 450, 0.5, "ruled")]))
    img = P.run(_manifest(tmp_path), engine="tesseract", localize="opencv").images[0]
    assert img.crop is not None and img.crop.box.left == 20
    rows = {r.name: r for r in img.panel.rows}
    assert rows["Zinc"].status == "present" and rows["Zinc"].amount == 11
    for e in img.extra_panels or []:  # the disagreeing crop never trusts Zinc
        assert all(r.status not in TRUSTED for r in e.panel.rows if r.name == "Zinc")


# ---------------------------------------------------------------- lows

def test_l1_oversized_upscale_is_not_feasible():
    assert variant_feasible(Image.new("L", (100, 100)), "upscale_2x")
    assert not variant_feasible(Image.new("L", (3000, 2000)), "upscale_2x")
    assert variant_feasible(Image.new("L", (3000, 2000)), "otsu")


@needs_tess
def test_l2_failed_variant_calls_are_counted(tmp_path, monkeypatch):
    def fake(im, scale, *, engine, fixture_dir, sha256, path, timeout_s, psm):
        if psm == 11:
            raise OcrError("ocr_failed", "boom")
        return words_from_text(PANEL.format(zinc="11")), None, psm

    monkeypatch.setattr(P, "_ocr_words", fake)
    monkeypatch.setattr(P, "get_localizer", lambda name: _Loc([Candidate(100, 100, 600, 300, 0.5, "ruled")]))
    img = P.run(_manifest(tmp_path), engine="tesseract", localize="opencv").images[0]
    assert sum(c.ocr_calls for c in img.candidates) == img.ocr_calls == 5  # whole + 4 attempts (one failed)


@pytest.mark.parametrize("text,kind", [
    ("See Supplement Facts", None), ("Other Supplement Facts", None), ("see nutrition facts panel", None),
    ("Nutrition Fats", "nutrition_facts"),  # accepted on purpose: 1 edit on a short line that starts with the heading
    ("| Supplement Facts", "supplement_facts"), ("Supplement Facts Serving Size 1", "supplement_facts"),
])
def test_l3_crop_heading_rule(text, kind):
    assert tolerant_heading([text]) == kind
