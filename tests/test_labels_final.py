"""M20 final correction cycle on SYNTHETIC word boxes: (A) servings-per-container counts that are not one plain number,
(B) several rows for one canonical nutrient in one segment and basis. Asserts the final structured output (analyse() and CLI)."""
from __future__ import annotations

import json

import pytest
from labels_support import LABEL_DUAL, LABEL_SINGLE, analyse, make_png, write_fixture

from value_scope.labels.__main__ import main

SERVINGS_LINE = "2 servings per container"


def with_servings(line: str) -> str:
    assert SERVINGS_LINE in LABEL_SINGLE
    return LABEL_SINGLE.replace(SERVINGS_LINE, line)


# ------------------------------------------------------------------ A. servings per container
AMBIGUOUS = [
    ("Servings Per Container about 3 1/2", True),
    ("about 2 1/2 servings per container", True),
    ("Servings per container 3 1/2", False),
    ("1/2 servings per container", False),
    ("Servings per container 1/2", False),
    ("2/3 servings per container", False),
    ("2 3 servings per container", False),
    ("Servings per container 2 3", False),
    ("Servings per container 2 or 3", False),
    ("Servings per container 3 1 / 2", False),
    ("3 1 / 2 servings per container", False),
    ("Servings per container 3½", False),
    ("about 3½ servings per container", True),
    ("½ servings per container", False),
    ("Servings per container ¾", False),
]
RANGES = [
    ("2~3 servings per container", False),
    ("2-3 servings", False),
    ("2-3 servings per container", False),
    ("2 - 3 servings per container", False),
    ("2–3 servings per container", False),
    ("2 to 3 servings per container", False),
    ("Servings per container 2-3", False),
    ("about 2-3 servings per container", True),
]


class TestServingsNotOnePlainNumber:
    @pytest.mark.parametrize("line,approx", AMBIGUOUS)
    def test_ambiguous_count_is_null_and_never_derived(self, line, approx):
        cls, p, _ = analyse(with_servings(line))
        assert cls.label == "likely_label"
        s = p.servings_per_container
        assert (s.value, s.approximate, s.flags, s.raw_text) == (None, approx, ["servings_ambiguous"], line)
        assert p.container_amounts == [] and "per_container_not_derivable" in p.flags

    @pytest.mark.parametrize("line,approx", RANGES)
    def test_range_is_null_and_never_derived(self, line, approx):
        _, p, _ = analyse(with_servings(line))
        s = p.servings_per_container
        assert (s.value, s.approximate, s.flags, s.raw_text) == (None, approx, ["servings_range"], line)
        assert p.container_amounts == []

    @pytest.mark.parametrize("line,value,approx", [
        ("4 servings per container", 4.0, False), ("Servings per Container About 11", 11.0, True), ("1.0 servings per container", 1.0, False),
        ("120 servings per container", 120.0, False), ("Servings per container 120", 120.0, False), ("about 11 servings per container", 11.0, True),
        ("~8 servings per container", 8.0, True),
    ])
    def test_plain_counts_unchanged(self, line, value, approx):
        _, p, _ = analyse(with_servings(line))
        s = p.servings_per_container
        assert (s.value, s.approximate, s.flags) == (value, approx, [])
        prot = next(c for c in p.container_amounts if c.name == "Protein")
        assert (prot.amount, prot.approximate, prot.derived) == (6.0 * value, approx, True)  # approximate never becomes exact

    def test_cli_fixture_output(self, tmp_path):
        (tmp_path / "in").mkdir()
        (tmp_path / "fx").mkdir()
        make_png(tmp_path / "in" / "a.png", 1)
        write_fixture(tmp_path / "fx", "a.png", with_servings("Servings Per Container about 3 1/2"))
        out = tmp_path / "o.json"
        assert main(["--input", str(tmp_path / "in"), "--output", str(out), "--engine", "fixture", "--fixture-dir", str(tmp_path / "fx")]) == 0
        panel = json.loads(out.read_text())["images"][0]["panel"]
        assert panel["servings_per_container"] == {
            "raw_text": "Servings Per Container about 3 1/2", "value": None, "approximate": True, "flags": ["servings_ambiguous"]}
        assert panel["container_amounts"] == []


# ------------------------------------------------------------------ B. several rows for one nutrient
def stacked_twice(block: str) -> str:
    lines = block.strip("\n").splitlines()
    return "\n".join(lines + [ln for ln in lines if not ln.startswith("Nutrition Facts")]) + "\n"


class TestDuplicateNutrientRows:
    def test_two_identical_stacked_panels_keep_rows_but_withhold_container_amounts(self):
        _, p, _ = analyse(stacked_twice(LABEL_SINGLE))
        assert "duplicate_nutrient_rows" in p.flags and "duplicate_row_conflict" not in p.flags
        prot = [r for r in p.rows if r.name == "Protein"]
        assert len(prot) == 2 and all(r.status == "present" and r.amount == 6.0 and "duplicate_nutrient_row" in r.flags for r in prot)
        assert p.container_amounts == []

    def test_alias_equal_names_with_identical_values(self):
        _, p, _ = analyse(LABEL_SINGLE + "Sugars 3g\n")
        sug = [r for r in p.rows if r.suggested_nutrient_id == "sugar"]
        assert sorted(r.name for r in sug) == ["Sugars", "Total Sugars"]
        assert all(r.status == "present" and "duplicate_nutrient_row" in r.flags for r in sug)
        assert "duplicate_nutrient_rows" in p.flags
        names = {c.name for c in p.container_amounts}
        assert not names & {"Sugars", "Total Sugars"} and "Protein" in names  # only the duplicated nutrient is withheld

    def test_alias_equal_names_with_different_values_conflict(self):
        _, p, _ = analyse(LABEL_SINGLE + "Sugars 4g\n")
        sug = [r for r in p.rows if r.suggested_nutrient_id == "sugar"]
        assert len(sug) == 2 and all(r.status == "unparsed" and r.amount is None and "duplicate_row_conflict" in r.flags for r in sug)

    def test_explicit_per_container_column_with_repeated_nutrient(self):
        _, p, _ = analyse(LABEL_DUAL + "Protein                       3g              24g\n")
        prot = [r for r in p.rows if r.name == "Protein"]
        assert len(prot) == 4 and all("duplicate_nutrient_row" in r.flags for r in prot)
        assert [c for c in p.container_amounts if c.name == "Protein"] == []
        assert len([c for c in p.container_amounts if c.name == "Sodium"]) == 1

    def test_true_dual_column_and_unique_rows_unchanged(self):
        _, p, _ = analyse(LABEL_DUAL)
        assert "duplicate_nutrient_rows" not in p.flags
        assert [(c.name, c.amount, c.derived) for c in p.container_amounts if c.name == "Protein"] == [("Protein", 24.0, False)]
        _, q, _ = analyse(LABEL_SINGLE)
        assert "duplicate_nutrient_rows" not in q.flags and not any("duplicate_nutrient_row" in r.flags for r in q.rows)
        assert len(q.container_amounts) == len({c.name for c in q.container_amounts}) > 0
