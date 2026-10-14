"""Test helpers for the M20 label pipeline. All OCR input is SYNTHETIC (invented text laid out on a character grid)."""
from __future__ import annotations

import json
import re
from pathlib import Path

from PIL import Image

from value_scope.labels.classify import classify
from value_scope.labels.derive import apply_derivation
from value_scope.labels.models import Word
from value_scope.labels.parse import cluster_lines, parse_panel

FIXTURES = Path(__file__).parent / "fixtures" / "labels"
CHAR_W, LINE_H = 12, 40


def words_from_text(block: str, *, conf: float = 95.0, gap_lines: dict[int, int] | None = None) -> list[Word]:
    """Each source line becomes one OCR line; each whitespace-delimited token a word whose x follows its column in the string."""
    out: list[Word] = []
    for ln, line in enumerate(block.strip("\n").splitlines()):
        for m in re.finditer(r"\S+", line):
            out.append(Word(text=m.group(), left=40 + m.start() * CHAR_W, top=20 + ln * LINE_H, width=len(m.group()) * CHAR_W, height=24, conf=conf))
    return out


def analyse(block: str, *, conf: float = 95.0):
    """-> (classification, panel or None, all-parsed-panel) using the real parser on synthetic words."""
    words = words_from_text(block, conf=conf)
    lines = cluster_lines(words)
    panel, sig = parse_panel(words, lines)
    cls = classify(sig, len(words), round(sum(w.conf for w in words) / len(words), 1) if words else None)
    if cls.label == "likely_label":
        apply_derivation(panel)
    return cls, (panel if cls.label == "likely_label" else None), panel


def rows_by_name(panel, name: str):
    return [r for r in panel.rows if r.name == name]


def write_fixture(dir_: Path, key: str, block: str, *, conf: float = 95.0) -> None:
    doc = {"_synthetic": "SYNTHETIC OCR word boxes for tests; not from a real label image", "words": [w.model_dump() for w in words_from_text(block, conf=conf)]}
    (dir_ / f"{key}.json").write_text(json.dumps(doc, sort_keys=True), encoding="utf-8")


def make_png(path: Path, seed: int = 0, size: tuple[int, int] = (16, 16), fmt: str = "PNG") -> bytes:
    im = Image.new("L", size, 255)
    im.putpixel((seed % size[0], (seed // size[0]) % size[1]), 0)
    im.save(path, format=fmt)
    return path.read_bytes()


LABEL_SINGLE = """
Nutrition Facts
2 servings per container
Serving size       1 cup (240mL)
Amount per serving
Calories               90
                    % Daily Value*
Total Fat 3g                 4%
  Saturated Fat 1g           5%
  Trans Fat 0g
Cholesterol 10mg             3%
Sodium 480mg                21%
Total Carbohydrate 12g       4%
  Dietary Fiber 2g           7%
  Total Sugars 3g
    Includes 1g Added Sugars 2%
Protein 6g
Vitamin D 2mcg              10%
Calcium 40mg                 4%
Iron 0.7mg                   4%
Potassium 300mg              6%
"""

LABEL_DUAL = """
Nutrition Facts
about 8 servings per container
Serving size       2/3 cup (55g)
                          Per serving     Per container
Calories                      230             1840
Total Fat                     8g 10%          64g 80%
Sodium                      160mg 7%        1280mg 56%
Total Carbohydrate           37g 13%         296g 108%
Protein                       3g              24g
Vitamin D                  2mcg 10%         16mcg 80%
"""

# Two SYNTHETIC panels printed side by side (invented values): each visual line holds two rows; "|" is a printed rule.
LABEL_SIDE_BY_SIDE = """
Supplement Facts
Serving Size 1 scoop (45g)
Servings per Container About 20
Amount Per Serving      % DV  | Amount Per Serving       % DV
Calories        210           | Calcium         520 mg    40%
Total Fat       3 g      4%   | Iron            2.7 mg    15%
Protein         30 g    60%   | Sodium          230 mg    10%
Cholesterol     40 mg   13%   | Potassium       470 mg    10%
"""

# Supplement Facts panel (invented values), one column.
LABEL_SUPPLEMENT = """
Supplement Facts
Serving Size 1 Tablet
Amount Per Serving          % Daily Value
Vitamin C (as ascorbic acid)   90 mg   100%
Vitamin D (as cholecalciferol) 20 mcg  100%
Zinc (as zinc oxide)           11 mg   100%
Biotin                         30 mcg  100%
"""

# Web-rendered single column panel with %DV-only rows whose percent is printed LEFT of the name (invented values).
LABEL_DV_LEFT = """
Nutrition facts
3.0 servings per container
Serving size 1 Scoop (31.5g)
Amount per serving
Calories                 120
% Daily Value*
Total Fat 1g
Protein 24g
Sodium 90mg
0% | Vitamin A
4% Vitamin C
15 % Calcium
2% | Iron
"""
