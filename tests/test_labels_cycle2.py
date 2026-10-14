"""M20 fix cycle 2 (QA findings) on SYNTHETIC word boxes / tiny generated PNGs: servings ranges, per-segment headers, DV footnote,
fail-closed duplicates, locale separators, approximate markers, household words, run caps, output paths, DV-name matching."""
from __future__ import annotations

import json

import pytest
from labels_support import LABEL_SIDE_BY_SIDE, LABEL_SINGLE, analyse, make_png, write_fixture

from value_scope.labels.__main__ import main
from value_scope.labels.dv import dv_key
from value_scope.labels.pipeline import run, to_json

TRUSTED = ("present", "zero", "less_than")


def without(block: str, *names: str) -> str:
    return "\n".join(ln for ln in block.splitlines() if not ln.strip().startswith(names))


# ------------------------------------------------------------------ H1 servings ranges
class TestServingsRange:
    @pytest.mark.parametrize("line", [
        "2-3 servings per container", "2 to 3 servings per container", "2–3 servings per container", "about 2 - 3 servings per container",
        "Servings per container 2-3",
    ])
    def test_range_is_null_and_flagged(self, line):
        block = LABEL_SINGLE.replace("2 servings per container", line)
        _, p, _ = analyse(block)
        s = p.servings_per_container
        assert s.value is None and "servings_range" in s.flags
        assert p.container_amounts == [] and "per_container_not_derivable" in p.flags


# ------------------------------------------------------------------ H2 per-segment headers
TWO_HEADERS = """
Nutrition Facts
2 servings per container            | 3 servings per container
Serving size 1 bar (40g)            | Serving size 1 bar (50g)
Calories         150                | Calories         190
Protein          10g                | Protein          12g
Sodium           100mg    4%        | Sodium           120mg    5%
Total Fat        5g       6%        | Total Fat        7g       9%
"""


class TestSegmentHeaders:
    def test_header_only_in_segment_0_derives_only_segment_0(self):
        _, p, _ = analyse(LABEL_SIDE_BY_SIDE)
        assert [h.segment_index for h in p.segment_headers] == [0, 1]
        assert p.segment_headers[0].servings_per_container.value == 20.0 and p.segment_headers[0].flags == []
        assert p.segment_headers[1].servings_per_container is None and p.segment_headers[1].flags == ["no_own_header"]
        assert "segment_header_missing" in p.flags
        assert {c.segment_index for c in p.container_amounts} == {0}
        assert {c.name for c in p.container_amounts} == {"Calories", "Total Fat", "Protein", "Cholesterol"}
        right = [r for r in p.rows if r.segment_index == 1]
        assert right and all("basis_inferred_from_serving_size" not in r.flags for r in right)

    def test_each_segment_uses_its_own_header(self):
        _, p, _ = analyse(TWO_HEADERS)
        assert len(p.segment_boundaries) == 1
        h0, h1 = p.segment_headers
        assert (h0.servings_per_container.value, h0.serving_size.grams) == (2.0, 40.0)
        assert (h1.servings_per_container.value, h1.serving_size.grams) == (3.0, 50.0)
        assert (p.servings_per_container.value, p.serving_size.grams) == (2.0, 40.0)  # top level = segment 0
        prot = sorted((r.segment_index, r.amount) for r in p.rows if r.name == "Protein")
        assert prot == [(0, 10.0), (1, 12.0)] and "duplicate_row_conflict" not in p.flags

    def test_container_amounts_never_duplicated_across_segments(self):
        _, p, _ = analyse(TWO_HEADERS)
        assert p.container_amounts == [] and "container_amount_cross_segment_conflict" in p.flags

    def test_segment_without_header_is_not_derived_when_names_differ(self):
        block = TWO_HEADERS.replace("| 3 servings per container", "").replace("| Serving size 1 bar (50g)", "")
        block = block.replace("| Calories         190", "| Iron             2mg     11%")
        _, p, _ = analyse(block)
        assert p.segment_headers[1].flags == ["no_own_header"]
        assert all(c.segment_index == 0 for c in p.container_amounts)
        assert "Iron" not in {c.name for c in p.container_amounts}


# ------------------------------------------------------------------ H3 DV footnote and duplicates
FOOTNOTE = """
* The % Daily Value (DV) tells you how much a nutrient in a serving contributes to a daily diet.
Calories:              2,000     2,500
Total Fat   Less than  65g       80g
Sodium      Less than  2,400mg   2,400mg
Dietary Fiber          25g       30g
"""


class TestFootnote:
    def test_footnote_block_is_ignored_text_not_rows(self):
        _, p, _ = analyse(LABEL_SINGLE + FOOTNOTE)
        assert "dv_footnote_ignored" in p.flags and "duplicate_row_conflict" not in p.flags
        assert len(p.ignored_text) == 5 and {i.reason for i in p.ignored_text} == {"dv_footnote"}
        assert [r.amount for r in p.rows if r.name == "Total Fat"] == [3.0]
        assert [r.amount for r in p.rows if r.name == "Sodium"] == [480.0]
        assert [r.amount for r in p.rows if r.name == "Calories"] == [90.0]

    @pytest.mark.parametrize("line,name", [
        ("Sodium Less than 2,400mg 2,400mg", "Sodium"),
        ("Dietary Fiber 25g 30g", "Dietary Fiber"),
        ("Cholesterol Less than 300mg 300mg", "Cholesterol"),
        ("Total Fat Less than 65g", "Total Fat"),
    ])
    def test_reference_rows_without_block_heading(self, line, name):
        _, p, _ = analyse(LABEL_SINGLE + line + "\n")
        assert [i.reason for i in p.ignored_text] == ["dv_reference_row"]
        rs = [r for r in p.rows if r.name == name]
        assert len(rs) == 1 and rs[0].status == "present"  # the real row is untouched, no conflict

    def test_percent_daily_values_dv_phrase_starts_the_block(self):
        _, p, _ = analyse(LABEL_SINGLE + "*Percent Daily Values (DV) are based on a 2,000 calorie diet.\nSodium Less than 2,400mg 2,400mg\n")
        assert {i.reason for i in p.ignored_text} == {"dv_footnote"} and len(p.ignored_text) == 2

    def test_real_less_than_row_is_kept(self):
        _, p, _ = analyse(LABEL_SINGLE + "Zinc Less than 1mg\n")
        assert p.ignored_text == [] and [r.status for r in p.rows if r.name == "Zinc"] == ["less_than"]

    def test_duplicate_conflict_is_fail_closed(self):
        _, p, _ = analyse(LABEL_SINGLE + "Sodium 840mg 37%\n")
        rs = [r for r in p.rows if r.name == "Sodium"]
        assert len(rs) == 2 and all(r.status == "unparsed" and r.amount is None and "duplicate_row_conflict" in r.flags for r in rs)
        assert "Sodium" not in {c.name for c in p.container_amounts}


# ------------------------------------------------------------------ M1 separators (US only)
class TestSeparators:
    @pytest.mark.parametrize("line,name", [("Sodium 1.200mg", "Sodium"), ("Iron 1,20mg", "Iron"), ("Calcium 2.600mg", "Calcium")])
    def test_ambiguous_separators_unparsed(self, line, name):
        _, p, _ = analyse(without(LABEL_SINGLE, name) + "\n" + line + "\n")
        r = next(x for x in p.rows if x.name == name)
        assert r.status == "unparsed" and r.amount is None and "separator_ambiguous" in r.flags

    @pytest.mark.parametrize("line,name,amount", [("Sodium 1,200mg 52%", "Sodium", 1200.0), ("Thiamin 0.420mg", "Thiamin", 0.42)])
    def test_unambiguous_numbers_kept(self, line, name, amount):
        _, p, _ = analyse(without(LABEL_SINGLE, name) + "\n" + line + "\n")
        r = next(x for x in p.rows if x.name == name)
        assert (r.status, r.amount) == ("present", amount)

    def test_decimal_comma_servings_unparsed(self):
        _, _, full = analyse("Nutrition Facts\n1,5 servings per container\nCalories 10")
        s = full.servings_per_container
        assert s.value is None and "separator_ambiguous" in s.flags


# ------------------------------------------------------------------ L1 approximate markers, L3 household words
class TestHeaderWording:
    @pytest.mark.parametrize("line", [
        "~8 servings per container", "~ 8 servings per container", "approx. 8 servings per container", "approx 8 servings per container",
        "around 8 servings per container", "About 8 servings per container", "Servings per container ~8",
    ])
    def test_approximate_markers(self, line):
        _, _, full = analyse(f"Nutrition Facts\n{line}\nCalories 10")
        assert (full.servings_per_container.value, full.servings_per_container.approximate) == (8.0, True)

    @pytest.mark.parametrize("text,household,g", [("1 log (40g)", "1 log", 40.0), ("2 lollipops (30g)", "2 lollipops", 30.0), ("~1 cup (30g)", "1 cup", 30.0)])
    def test_household_words_kept(self, text, household, g):
        _, _, full = analyse(f"Nutrition Facts\nServing size {text}\nCalories 10")
        s = full.serving_size
        assert (s.household_text, s.grams) == (household, g) and "serving_size_ambiguous" not in s.flags


# ------------------------------------------------------------------ L2 caps
@pytest.fixture
def labelled(tmp_path):
    (tmp_path / "in").mkdir()
    (tmp_path / "fx").mkdir()
    for i, name in enumerate(("a.png", "b.png")):
        make_png(tmp_path / "in" / name, i)
        write_fixture(tmp_path / "fx", name, LABEL_SINGLE)
    return tmp_path


class TestCaps:
    def test_total_time_cap_turns_remaining_images_into_errors(self, labelled):
        r = run(labelled / "in", engine="fixture", fixture_dir=labelled / "fx", max_total_s=1e-9)
        assert [i.error.code for i in r.images] == ["total_time_exceeded", "total_time_exceeded"]
        assert r.parameters["max_total_s"] == 1e-9

    def test_output_cap_refuses_to_write(self, labelled, capsys):
        out = labelled / "o.json"
        rc = main(["--input", str(labelled / "in"), "--output", str(out), "--engine", "fixture", "--fixture-dir", str(labelled / "fx"),
                   "--max-output-bytes", "100"])
        assert rc == 2 and not out.exists() and "max-output-bytes" in capsys.readouterr().err

    def test_max_bytes_flag(self, labelled):
        out = labelled / "o.json"
        rc = main(["--input", str(labelled / "in"), "--output", str(out), "--engine", "fixture", "--fixture-dir", str(labelled / "fx"),
                   "--max-bytes", "10"])
        assert rc == 0 and {i["error"]["code"] for i in json.loads(out.read_text())["images"]} == {"file_too_large"}

    @pytest.mark.parametrize("flag", ["--max-total-s", "--max-output-bytes", "--max-bytes"])
    def test_bad_cap_values_exit_2(self, labelled, flag):
        with pytest.raises(SystemExit) as exc:
            main(["--input", str(labelled / "in"), "--output", "o.json", "--engine", "fixture", "--fixture-dir", str(labelled / "fx"), flag, "0"])
        assert exc.value.code == 2


# ------------------------------------------------------------------ L4 output paths and fixture lookup
class TestPaths:
    def test_absolute_manifest_paths_never_emitted(self, tmp_path):
        (tmp_path / "m").mkdir()
        (tmp_path / "outside").mkdir()
        (tmp_path / "fx").mkdir()
        make_png(tmp_path / "m" / "in.png", 1)
        make_png(tmp_path / "outside" / "far.png", 2)
        write_fixture(tmp_path / "fx", "in.png", LABEL_SINGLE)
        write_fixture(tmp_path / "fx", "far.png", LABEL_SINGLE)
        man = tmp_path / "m" / "manifest.json"
        man.write_text(json.dumps([{"path": str(tmp_path / "m" / "in.png")}, {"path": str(tmp_path / "outside" / "far.png")}]))
        r = run(man, engine="fixture", fixture_dir=tmp_path / "fx")
        assert sorted(i.path for i in r.images) == ["far.png", "in.png"]
        assert all(i.status == "ok" and i.sha256 for i in r.images)
        assert str(tmp_path) not in to_json(r)

    def test_fixture_lookup_by_relative_path_before_basename(self, tmp_path):
        (tmp_path / "in" / "x").mkdir(parents=True)
        (tmp_path / "in" / "y").mkdir()
        (tmp_path / "fx" / "x").mkdir(parents=True)
        make_png(tmp_path / "in" / "x" / "p.png", 1)
        make_png(tmp_path / "in" / "y" / "p.png", 2)
        write_fixture(tmp_path / "fx" / "x", "p.png", LABEL_SINGLE)
        write_fixture(tmp_path / "fx", "p.png", "ORGANIC GRANOLA\nNet Wt 12 oz")
        r = run(tmp_path / "in", engine="fixture", fixture_dir=tmp_path / "fx")
        got = {i.path: (i.ocr.source, i.classification.label) for i in r.images}
        assert got == {"x/p.png": ("x/p.png.json", "likely_label"), "y/p.png": ("p.png.json", "other")}


# ------------------------------------------------------------------ Info: DV name matching
@pytest.mark.parametrize("name,key", [
    ("Vitamin B1", "thiamin"), ("Vitamin B12", "vitamin b12"), ("Vitamin B-12", "vitamin b12"), ("Vitamin B11", None),
    ("Vitamin B6", "vitamin b6"), ("Viamin E", "vitamin e"), ("Vitamin B 1", "thiamin"),
])
def test_dv_key_digits_must_match_exactly(name, key):
    assert dv_key(name) == key
