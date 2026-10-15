"""M24 correction cycle: disputes come from the UN-gated reads before any gating or row completion; completion only fills
undisputed keys from likely-label reads; disputes reach the whole-image fallback and overlapping extra panels. Synthetic only."""
from __future__ import annotations

import json
from pathlib import Path

import pytest
from PIL import Image

from labels_support import words_from_text
from test_labels_m24 import BASE, TRUSTED, _finish, _run
from value_scope.labels import pipeline as P
from value_scope.labels.localize import Candidate
from value_scope.labels.names import fuzzy_name, lookup
from value_scope.labels.ocr import tesseract_path
from value_scope.labels.parse import cluster_lines, parse_panel

needs_tess = pytest.mark.skipif(tesseract_path() is None, reason="tesseract binary not installed")

REPROS = [  # (chosen line, chosen low-confidence tokens, line read by B and C, key)
    ("Copper 0.9 mg", {}, "Copper 9 mg", "copper"),
    ("Protein 0.5 g", {}, "Protein 5 g", "protein"),
    ("Zinc 11 mg", {"11": 40.0}, "Zinc 17 mg", "zinc"),
]


@pytest.mark.parametrize("chosen_line,low,other_line,key", REPROS)
def test_qa_repros_stay_unparsed_and_disputed(chosen_line, low, other_line, key):
    a = _run(BASE + chosen_line, 0, low=low, quality=9.0)
    b = _run(BASE + other_line, 1, quality=5.0)
    c = _run(BASE + other_line, 2, low={other_line.split()[1]: 30.0}, quality=4.0)
    ent = _finish(a, b, c)
    name = chosen_line.split()[0]
    assert key in ent["disputed"]
    assert not [r for r in ent["panel"].rows if r.name == name and r.status in TRUSTED]
    assert not [r for r in ent["panel"].rows if "merged_from_variant" in r.flags and r.name == name]


@pytest.mark.parametrize("chosen_line,low,other_line,key", REPROS)
def test_disputes_reach_a_whole_image_or_overlapping_extra_panel(chosen_line, low, other_line, key):
    a = _run(BASE + chosen_line, 0, low=low, quality=9.0)
    b = _run(BASE + other_line, 1, quality=5.0)
    c = _run(BASE + other_line, 2, low={other_line.split()[1]: 30.0}, quality=4.0)
    ent = _finish(a, b, c)
    crop = dict(box=(0, 0, 100, 100), disputed=ent["disputed"])
    for text in (other_line, chosen_line):  # a confident whole-image / extra-panel read of either value
        words = words_from_text(BASE + text)
        panel, _ = parse_panel(words, cluster_lines(words))
        P._apply_crop_disputes(panel, (0, 0, 400, 400), [crop])  # whole image overlaps the crop
        assert not [r for r in panel.rows if r.name == text.split()[0] and r.status in TRUSTED]
        extra, _ = parse_panel(words, cluster_lines(words))
        P._apply_crop_disputes(extra, (10, 10, 80, 80), [crop])  # overlapping extra panel
        assert not [r for r in extra.rows if r.name == text.split()[0] and r.status in TRUSTED]


def test_undisputed_missing_row_is_completed_with_provenance():
    chosen = _run(BASE + "Selenium 55 mcg 100%", 0, quality=9.0)  # Zinc not read at all here
    other = _run(BASE + "Zinc 11 mg\nSelenium 55 mcg 100%", 1, quality=5.0)
    third = _run(BASE + "Zinc 11 mg", 2, low={"11": 30.0}, quality=4.0)
    ent = _finish(chosen, other, third)
    z = [r for r in ent["panel"].rows if r.name == "Zinc"]
    assert len(z) == 1 and z[0].status == "present" and z[0].amount == 11
    assert {"merged_from_variant", "merged_from_variant:base:psm6"} <= set(z[0].flags)
    assert "zinc" not in ent["disputed"]


def test_agreeing_low_confidence_reads_are_still_not_lifted():
    a = _run(BASE + "Zinc 11 mg", 0, low={"11": 40.0}, quality=9.0)
    b = _run(BASE + "Zinc 11 mg", 1, low={"11": 45.0}, quality=5.0)
    c = _run(BASE + "Zinc 11 mg", 2, low={"11": 50.0}, quality=4.0)
    ent = _finish(a, b, c)
    assert all(r.status == "unparsed" for r in ent["panel"].rows if r.name == "Zinc")


def test_completion_only_from_likely_label_reads():
    chosen = _run(BASE + "Selenium 55 mcg 100%", 0, quality=9.0)
    weak = _run("Zinc 11 mg", 1, quality=5.0)  # no heading/header: not a likely label
    third = _run(BASE + "Zinc 11 mg\nSelenium 55 mcg 100%", 2, low={"11": 30.0}, quality=4.0)  # likely, but Zinc untrusted here
    assert weak["cls"].label != "likely_label"
    ent = _finish(chosen, weak, third)
    assert not [r for r in ent["panel"].rows if r.name == "Zinc"]


def test_one_read_with_two_values_for_the_same_basis_is_a_dispute():
    a = _run(BASE + "Selenium 55 mcg 100%", 0, quality=9.0)
    b = _run(BASE + "Zinc 11 mg\nZinc 17 mg", 1, quality=5.0)
    ent = _finish(a, b)
    assert "zinc" in ent["disputed"] and not [r for r in ent["panel"].rows if r.name == "Zinc" and r.status in TRUSTED]


def test_chloride_is_known_and_never_repaired_to_choline():
    assert lookup("Chloride")[1] and lookup("Fluoride")[1] and lookup("Boron")[1]
    assert fuzzy_name("Choride") in (None, "Chloride")


# ---------------------------------------------------------------- end to end: whole-image fallback keeps the gate

PANEL = "Nutrition Facts\nServing Size 1 scoop (30g)\nServings Per Container 10\nAmount Per Serving\nCalories 120\nProtein 20 g\nSodium 100 mg\nCopper {cu} mg\n"


class _Loc:
    name = "fake"

    def candidates(self, image, max_candidates=6):
        return [Candidate(100, 100, 600, 300, 0.5, "ruled")]


@needs_tess
def test_whole_image_fallback_is_gated_by_pre_merge_disputes(tmp_path, monkeypatch):
    def fake(im, scale, *, engine, fixture_dir, sha256, path, timeout_s, psm):
        square = abs(im.size[0] - im.size[1]) < 0.2 * im.size[0]
        text = PANEL.format(cu="9" if square or psm != 6 else "0.9")  # whole image + two crop variants agree on "9"
        return words_from_text(text), None, psm

    monkeypatch.setattr(P, "_ocr_words", fake)
    monkeypatch.setattr(P, "get_localizer", lambda name: _Loc())
    Image.new("RGB", (1000, 1000), "white").save(tmp_path / "a.png")
    (tmp_path / "m.json").write_text(json.dumps([{"path": "a.png", "product_id": "p1"}]))
    img = P.run(tmp_path / "m.json", engine="tesseract", localize="opencv").images[0]
    assert img.panel is not None
    cu = [r for r in img.panel.rows if r.name == "Copper"]
    assert cu and all(r.status not in TRUSTED for r in cu)
    assert {r.name for r in img.panel.rows if r.status in TRUSTED} >= {"Protein", "Sodium"}
