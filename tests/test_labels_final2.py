"""M20 last bounded correction on SYNTHETIC word boxes: a servings statement never becomes a column header (HIGH-2), letter-digit
name separators (L1), servings flags on derived amounts (L2), trailing approximate marker (L3). Asserts final analyse() output."""
from __future__ import annotations

import pytest
from labels_support import LABEL_DUAL, LABEL_SINGLE, analyse

from value_scope.labels.names import nutrient_key, squash
from value_scope.labels.parse import is_servings_line

SERVINGS_LINE = "2 servings per container"


def with_servings(line: str, block: str = LABEL_SINGLE) -> str:
    assert SERVINGS_LINE in block
    return block.replace(SERVINGS_LINE, line)


def no_explicit_container(p) -> bool:
    return (all(c.derived for c in p.container_amounts) and all(c.basis != "per_container" for c in p.columns)
            and not any(r.basis == "per_container" for r in p.rows))


# ------------------------------------------------------------------ HIGH-2
QA_LINES = [
    ("4servings per container", 4.0, False, []),
    ("3 1/2servings per container", None, False, ["servings_ambiguous"]),
    ("about 4servings per container", 4.0, True, []),
    ("Servings: 4 per container", 4.0, False, []),
    ("Serv. per container 4", 4.0, False, []),
    ("4 serv. per container", 4.0, False, []),
    ("4 portions per container", 4.0, False, []),
    ("1 serving per container", 1.0, False, []),
    ("Serving per container 1", 1.0, False, []),
    ("servingsper container 4", 4.0, False, []),
    ("Per container: 4 servings", 4.0, False, []),
    ("4 svgs per container", 4.0, False, []),
    ("Servings per container", None, False, ["servings_unparsed"]),
]


class TestServingsNeverAColumnHeader:
    @pytest.mark.parametrize("line,value,approx,flags", QA_LINES)
    def test_servings_line_is_servings_not_columns(self, line, value, approx, flags):
        assert is_servings_line(line)
        cls, p, _ = analyse(with_servings(line))
        assert cls.label == "likely_label"
        s = p.servings_per_container
        assert (s.value, s.approximate, s.flags, s.raw_text) == (value, approx, flags, line)
        assert no_explicit_container(p)
        prot = next(r for r in p.rows if r.name == "Protein")
        assert (prot.basis, prot.amount) == ("per_serving", 6.0)
        derived = [c for c in p.container_amounts if c.name == "Protein"]
        if value is None:
            assert p.container_amounts == []
        else:
            assert [(c.amount, c.derived, c.approximate) for c in derived] == [(6.0 * value, True, approx)]

    @pytest.mark.parametrize("line", ["Per serving    Per container", "Amount per serving", "Amount per container", "Per Serving % Daily Value",
                                      "Serving size 1 cup (240mL)", "Calories per serving 90"])
    def test_column_labels_are_not_servings_lines(self, line):
        assert not is_servings_line(line)

    def test_genuine_dual_column_unchanged(self):
        _, p, _ = analyse(LABEL_DUAL)
        assert [c.basis for c in p.columns] == ["per_serving", "per_container"] and "column_header_conflict" not in p.flags
        assert next(c for c in p.container_amounts if c.name == "Protein").amount == 24.0
        assert all(not c.derived for c in p.container_amounts)

    def test_single_explicit_per_container_column_with_valid_servings_line(self):
        block = """
Nutrition Facts
4 servings per container
Serving size 1 bar (40g)
                    Amount per container
Calories                 800
Total Fat                20g
Protein                  40g
Sodium                   400mg
"""
        _, p, _ = analyse(block)
        assert p.servings_per_container.value == 4.0 and [c.basis for c in p.columns] == ["per_container"]
        assert {(c.name, c.amount, c.derived) for c in p.container_amounts} >= {("Protein", 40.0, False), ("Sodium", 400.0, False)}

    def test_conflicting_single_column_headers_fail_closed(self):
        block = """
Nutrition Facts
Serving size 1 bar (40g)
per container
Amount per serving
Calories                 200
Total Fat                5g
Protein                  10g
Sodium                   100mg
"""
        _, p, _ = analyse(block)
        assert "column_header_conflict" in p.flags and p.columns == []
        assert all(r.basis == "unknown" and "column_header_conflict" in r.flags for r in p.rows if r.amount is not None)
        assert p.container_amounts == []

    @pytest.mark.parametrize("line,value,approx", [
        ("4 servings per container", 4.0, False), ("Servings per container 4", 4.0, False), ("Servings per Container About 11", 11.0, True),
        ("about 11 servings per container", 11.0, True),
    ])
    def test_simple_counts_still_derive(self, line, value, approx):
        _, p, _ = analyse(with_servings(line))
        assert (p.servings_per_container.value, p.servings_per_container.approximate) == (value, approx)
        prot = next(c for c in p.container_amounts if c.name == "Protein")
        assert (prot.amount, prot.derived, prot.approximate) == (6.0 * value, True, approx)


# ------------------------------------------------------------------ L1 letter-digit separators
class TestLetterDigitNames:
    def test_squash(self):
        assert squash("Vitamin B-6") == squash("Vitamin B6") == squash("Vitamin B 6") == "vitamin b6"
        assert squash("Vitamin B 12") == squash("Vitamin B12") == "vitamin b12"
        assert nutrient_key("Vitamin B6") != nutrient_key("Vitamin B12")

    def test_b6_spellings_identical_are_duplicates(self):
        _, p, _ = analyse(LABEL_SINGLE + "Vitamin B-6 1.7mg 100%\nVitamin B6 1.7mg 100%\nVitamin B12 2.4mcg 100%\n")
        b6 = [r for r in p.rows if r.name in ("Vitamin B-6", "Vitamin B6")]
        assert len(b6) == 2 and all(r.status == "present" and "duplicate_nutrient_row" in r.flags for r in b6)
        assert not {"Vitamin B-6", "Vitamin B6"} & {c.name for c in p.container_amounts}
        b12 = next(r for r in p.rows if r.name == "Vitamin B12")
        assert "duplicate_nutrient_row" not in b12.flags and "Vitamin B12" in {c.name for c in p.container_amounts}

    def test_b6_spellings_differing_are_unparsed(self):
        _, p, _ = analyse(LABEL_SINGLE + "Vitamin B-6 1.7mg 100%\nVitamin B6 2mg 118%\n")
        b6 = [r for r in p.rows if r.name in ("Vitamin B-6", "Vitamin B6")]
        assert len(b6) == 2 and all(r.status == "unparsed" and r.amount is None and "duplicate_row_conflict" in r.flags for r in b6)


# ------------------------------------------------------------------ L2 / L3
def test_servings_ocr_fix_propagates_to_every_derived_amount():
    _, p, _ = analyse(with_servings("l2 servings per container"))
    assert p.servings_per_container.value == 12.0 and "ocr_numeric_fix" in p.servings_per_container.flags
    assert p.container_amounts and all("ocr_numeric_fix" in c.flags and c.derived for c in p.container_amounts)


@pytest.mark.parametrize("line", ["8 servings per container about", "about 8 servings per container", "Servings per container about 8",
                                  "about 8 servings per container about"])
def test_approximate_marker_either_position(line):
    _, p, _ = analyse(with_servings(line))
    s = p.servings_per_container
    assert (s.value, s.approximate, s.flags) == (8.0, True, [])
    assert all(c.approximate and "servings_approximate" in c.flags for c in p.container_amounts)
