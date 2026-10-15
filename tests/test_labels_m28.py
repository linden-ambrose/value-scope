"""M28: default 2 Paddle reads and product-path-only glued-token split (synthetic only)."""
from __future__ import annotations

import pytest

from test_labels_m27 import HEAD, by_id, draw, label_lines, needs_tess, run
from value_scope.labels import product as M
from value_scope.labels.hybrid import _paddle_read
from value_scope.labels.paddle_ocr import lines_to_words


def texts(text: str, split: bool) -> list[str]:
    return [w.text for w in lines_to_words([{"text": text, "score": 0.9, "box": [0, 0, 400, 20]}], 1.0, split_glued=split)]


@pytest.mark.parametrize("src,out", [
    ("VitaminE 15 mg", ["Vitamin", "E", "15", "mg"]),
    ("VitaminK(as MK-7) 90 mcg", ["Vitamin", "K(as", "MK-7)", "90", "mcg"]),
    ("VitaminB12 2.4 mcg", ["Vitamin", "B12", "2.4", "mcg"]),
    ("VitaminD3", ["Vitamin", "D3"]),
    ("VITAMINC 90 mg", ["VITAMIN", "C", "90", "mg"]),
    ("Molybdenum(as Sodium Molybdate)50mcg 111%", ["Molybdenum(as", "Sodium", "Molybdate)", "50mcg", "111%"]),
    ("Niacinamide)20mg", ["Niacinamide)", "20mg"]),
    ("Iodide)1,5 mg", ["Iodide)", "1,5", "mg"]),
])
def test_split_positive(src, out):
    assert texts(src, True) == out


@pytest.mark.parametrize("src", ["Vitamin D325mcg", "Omega3 100 mg", "CoQ10 100mg", "Folate665mcgDFE", "Calcium)160",
                                 "VitaminE5", "Vitaminology", "VitaminL", "xVitaminE", "Biotin D3 K2 B12"])
def test_split_negative_unchanged(src):
    assert texts(src, True) == src.split()


@pytest.mark.parametrize("src", ["VitaminE 15 mg", "Molybdate)50mcg", "VitaminD3", "Folate665mcg"])
def test_default_false_unchanged(src):
    assert texts(src, False) == src.split()
    assert [(w.left, w.width) for w in lines_to_words([{"text": src, "score": 0.9, "box": [0, 0, 400, 20]}], 1.0)] == \
           [(w.left, w.width) for w in lines_to_words([{"text": src, "score": 0.9, "box": [0, 0, 400, 20]}], 1.0, split_glued=False)]


def test_hybrid_paddle_read_default_identical():
    lines = [{"text": "Zinc 11 mg 100%", "score": 0.95, "box": [40, 20, 300, 44]},
             {"text": "VitaminE 15 mg 100%", "score": 0.95, "box": [40, 60, 400, 84]}]
    a = _paddle_read(lines, 1.0, "base", 0, 0.0, {})
    b = _paddle_read(lines, 1.0, "base", 0, 0.0, {}, split_glued=False)
    c = _paddle_read(lines, 1.0, "base", 0, 0.0, {}, split_glued=True)
    assert [w.text for w in a["ocr"].words] == [w.text for w in b["ocr"].words]
    assert "VitaminE" in [w.text for w in a["ocr"].words]
    assert "Vitamin" in [w.text for w in c["ocr"].words]


def test_default_paddle_reads_is_two():
    assert M.DEFAULT_PADDLE_READS == 2


ROWS = ["Zinc 11 mg 100%", "Vitamin C 90 mg 100%", "Molybdenum 50 mcg 111%"]


def _reader(glued: str, other: str | None = None):
    """Paddle-like reader: label lines with the Molybdenum row replaced by `glued`; the second call uses `other` if given."""
    calls: list[int] = []

    def read(im, timeout_s, startup_s):
        calls.append(1)
        txt = glued if (len(calls) == 1 or other is None) else other
        out = []
        for i, line in enumerate(label_lines(ROWS[:2] + [txt])):
            out.append({"text": line, "score": 0.97, "box": [40, 30 + i * 52, 40 + len(line) * 16, 70 + i * 52]})
        return out
    read.calls = calls
    return read


def _mo(p):
    return [r for r in p["rows"] if r["name"].startswith("Molybdenum")]


@needs_tess
def test_product_path_splits_glued_amount(tmp_path):
    draw(tmp_path / "lab.png", label_lines(ROWS))
    rd = _reader("Molybdenum(as Sodium Molybdate)50mcg 111%")
    p = by_id(run(tmp_path, [{"product_id": "a", "variant": {}, "images": ["lab.png"]}], reader=rd), "a")
    assert len(rd.calls) == 2 and p["resources"]["paddle_calls"] == 2
    mo = _mo(p)
    assert mo and mo[0]["amount"] == 50 and mo[0]["unit"] == "mcg" and mo[0]["verified"] is False


@needs_tess
def test_glued_text_with_conflicting_second_read_stays_untrusted(tmp_path):
    draw(tmp_path / "lab.png", label_lines(ROWS))
    rd = _reader("Molybdenum(as Sodium Molybdate)50mcg 111%", "Molybdenum(as Sodium Molybdate)80mcg 111%")
    p = by_id(run(tmp_path, [{"product_id": "a", "variant": {}, "images": ["lab.png"]}], reader=rd), "a")
    assert not any(r["trusted"] for r in _mo(p))
