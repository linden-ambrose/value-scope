"""M20 fix cycle 1: layout and numeric-trust tests on SYNTHETIC word boxes (invented values; layouts only mimic real patterns).
Side-by-side panels, shaky numbers, header variants, Supplement Facts heading, %DV printed left of the name."""
from __future__ import annotations

import pytest
from labels_support import LABEL_DV_LEFT, LABEL_SIDE_BY_SIDE, LABEL_SINGLE, LABEL_SUPPLEMENT, analyse, words_from_text

from value_scope.labels.classify import classify
from value_scope.labels.models import Word
from value_scope.labels.parse import NUMBER_CONF_MIN, cluster_lines, parse_panel

TRUSTED = ("present", "zero", "less_than")


def parse_words(words):
    panel, sig = parse_panel(words, cluster_lines(words))
    return panel, sig


def by_name(panel, name):
    rs = [r for r in panel.rows if r.name == name]
    assert len(rs) == 1, [(r.name, r.status) for r in panel.rows]
    return rs[0]


def set_conf(words, text, conf, nth=0):
    hits = [w for w in words if w.text == text]
    hits[nth].conf = conf


# ------------------------------------------------------------------ (a) side-by-side panels
LEFT = {"Calories": (210.0, "kcal"), "Total Fat": (3.0, "g"), "Protein": (30.0, "g"), "Cholesterol": (40.0, "mg")}
RIGHT = {"Calcium": (520.0, "mg"), "Iron": (2.7, "mg"), "Sodium": (230.0, "mg"), "Potassium": (470.0, "mg")}


class TestSideBySide:
    def test_each_row_keeps_its_own_amount(self):
        cls, p, _ = analyse(LABEL_SIDE_BY_SIDE)
        assert cls.label == "likely_label" and len(p.segment_boundaries) == 1 and "side_by_side_segments" in p.flags
        for names, seg in ((LEFT, 0), (RIGHT, 1)):
            for name, (amount, unit) in names.items():
                r = by_name(p, name)
                assert (r.segment_index, r.status, r.amount, r.unit) == (seg, "present", amount, unit), r
        assert by_name(p, "Calcium").dv_percent == 40.0 and by_name(p, "Calories").dv_percent is None
        assert sorted(r.name for r in p.rows) == sorted([*LEFT, *RIGHT])

    def test_no_cross_segment_attribution(self):
        _, p, _ = analyse(LABEL_SIDE_BY_SIDE)
        for r in p.rows:
            assert r.original_text.split()[0] == r.name.split()[0]
            other = RIGHT if r.name in LEFT else LEFT
            assert not any(n in r.original_text for n in other), r.original_text
        # a segment never contains words from the other side of the boundary
        b = p.segment_boundaries[0]
        for r in p.rows:
            assert (r.bbox.left + r.bbox.width <= b) if r.segment_index == 0 else (r.bbox.left >= b - 12)

    def test_detected_without_printed_rule(self):
        cls, p, _ = analyse(LABEL_SIDE_BY_SIDE.replace("|", " "))
        assert len(p.segment_boundaries) == 1
        assert (by_name(p, "Protein").amount, by_name(p, "Sodium").amount) == (30.0, 230.0)

    def test_per_segment_columns(self):
        _, p, _ = analyse(LABEL_SIDE_BY_SIDE)
        assert [c.basis for c in p.columns] == ["per_serving", "per_serving"]
        assert all(r.basis == "per_serving" and "column_ambiguous" not in r.flags for r in p.rows)

    def test_single_merged_line_is_ambiguous_never_present(self):
        _, p, _ = analyse(LABEL_SINGLE + "Zinc 3mg 27% Copper 0.2mg 22%\n")
        assert p.segment_boundaries == []
        zs = [r for r in p.rows if r.name == "Zinc"]
        assert zs and all(r.status == "unparsed" and r.amount is None and "segment_ambiguous" in r.flags for r in zs)
        assert not any(r.name == "Copper" and r.status in TRUSTED for r in p.rows)

    def test_word_straddling_the_boundary_makes_the_line_unparsed(self):
        words = words_from_text(LABEL_SIDE_BY_SIDE)
        prot = next(w for w in words if w.text == "Protein")
        words.append(Word(text="~~~~", left=prot.left + 100, top=prot.top, width=500, height=prot.height, conf=40.0))
        p, _ = parse_words(words)
        for name in ("Protein", "Sodium"):
            rs = [r for r in p.rows if r.name.startswith(name)]
            assert rs and all(r.status == "unparsed" and r.amount is None and "segment_straddle" in r.flags for r in rs)
        assert by_name(p, "Iron").status == "present"

    def test_overlapping_words_from_merged_lines_are_unparsed(self):
        words = words_from_text(LABEL_SINGLE)
        fat = next(w for w in words if w.text == "3g")
        words.append(Word(text="8g", left=fat.left + 2, top=fat.top + 2, width=fat.width, height=fat.height, conf=96.0))
        p, _ = parse_words(words)
        rs = [r for r in p.rows if r.name == "Total Fat"]
        assert rs and all(r.status == "unparsed" and "overlapping_words" in r.flags for r in rs)


# ------------------------------------------------------------------ (b) numeric trust
class TestNumericTrust:
    def test_low_confidence_whole_number_where_a_decimal_is_plausible(self):
        words = words_from_text(LABEL_SINGLE + "Saturated Fat 15g 8%\n")
        set_conf(words, "15g", 40.0)
        p, _ = parse_words(words)
        r = [x for x in p.rows if x.name == "Saturated Fat"][-1]
        assert r.status == "unparsed" and r.amount is None and r.amount_text == "15" and "low_confidence_number" in r.flags

    @pytest.mark.parametrize("conf,status", [(NUMBER_CONF_MIN - 1, "unparsed"), (NUMBER_CONF_MIN, "present")])
    def test_threshold_boundary(self, conf, status):
        # M23: without a corroborating printed %DV (a %DV that confirms the amount lifts the gate, see test_labels_m23.py)
        words = words_from_text(LABEL_SINGLE.replace("Sodium 480mg                21%", "Sodium 480mg"))
        set_conf(words, "480mg", conf)
        p, _ = parse_words(words)
        assert by_name(p, "Sodium").status == status

    def test_low_confidence_separate_unit_token(self):
        words = words_from_text(LABEL_SINGLE + "Magnesium 30 mg 9%\n")  # M23: a %DV that does not confirm the amount
        set_conf(words, "mg", 30.0)
        p, _ = parse_words(words)
        assert by_name(p, "Magnesium").status == "unparsed"

    def test_low_confidence_zero_is_not_zero(self):
        words = words_from_text(LABEL_SINGLE)
        set_conf(words, "0g", 50.0)
        p, _ = parse_words(words)
        r = by_name(p, "Trans Fat")
        assert r.status == "unparsed" and r.amount is None

    def test_high_confidence_tenfold_error_caught_by_dv(self):
        _, p, _ = analyse(LABEL_SINGLE + "Vitamin E 45mg 30%\nRiboflavin 0.4mg 31%\n")
        e = by_name(p, "Vitamin E")
        assert e.status == "unparsed" and e.amount is None and "dv_amount_mismatch" in e.flags
        rb = by_name(p, "Riboflavin")
        assert rb.status == "present" and rb.amount == 0.4  # consistent with its %DV: untouched

    def test_dv_check_tolerates_ocr_typo_in_name(self):
        _, p, _ = analyse(LABEL_SINGLE + "Viamin E 45mg 30%\n")
        assert by_name(p, "Viamin E").status == "unparsed"

    def test_mass_cannot_exceed_serving_mass(self):
        block = LABEL_SINGLE.replace("Serving size       1 cup (240mL)", "Serving size       1 bar (30g)")
        _, p, _ = analyse(block + "Fiber 45g\n")
        r = by_name(p, "Fiber")
        assert r.status == "unparsed" and "implausible" in r.flags

    def test_energy_cannot_exceed_serving_mass_density(self):
        block = LABEL_SINGLE.replace("Serving size       1 cup (240mL)", "Serving size       1 bar (30g)").replace("Calories               90", "Calories              900")
        _, p, _ = analyse(block)
        r = by_name(p, "Calories")
        assert r.status == "unparsed" and "implausible" in r.flags

    def test_shaky_numbers_never_present_and_never_derived(self):
        words = words_from_text(LABEL_SINGLE)
        for t in ("3g", "1g", "480mg", "12g", "6g"):
            set_conf(words, t, 60.0)
        p, _ = parse_words(words)
        from value_scope.labels.derive import apply_derivation
        apply_derivation(p)
        shaky = {"Total Fat", "Saturated Fat", "Sodium", "Total Carbohydrate", "Protein"}
        # M23: a shaky number is trusted only when its own confident printed %DV confirms it in the panel's DV regime. This
        # label's confident rows vote for both regimes (undetermined), so only single-DV nutrients can be corroborated:
        # Saturated Fat 1 g = 5 % of 20 g. Total Fat/Carbohydrate match both regimes, Sodium only one (regime unknown),
        # Protein has no %DV -> all stay unparsed and never derived.
        corroborated = {r.name for r in p.rows if r.name in shaky and r.status != "unparsed"}
        assert corroborated == {"Saturated Fat"}
        assert all("dv_corroborated" in r.flags for r in p.rows if r.name in corroborated)
        assert all(r.amount is None for r in p.rows if r.name in shaky - corroborated)
        assert not (shaky - corroborated) & {c.name for c in p.container_amounts}

    def test_low_confidence_dv_only_is_unparsed(self):
        words = words_from_text(LABEL_SINGLE + "Vitamin C 20%\n")
        set_conf(words, "20%", 40.0)
        p, _ = parse_words(words)
        r = by_name(p, "Vitamin C")
        assert r.status == "unparsed" and r.dv_percent is None


# ------------------------------------------------------------------ (c) header variants
class TestHeaderVariants:
    @pytest.mark.parametrize("line,value,approx", [
        ("1.0 servings per container", 1.0, False),
        ("Servings per Container About 20", 20.0, True),
        ("SERVINGS PER CONTAINER: 3", 3.0, False),
        ("approximately 6 servings per container", 6.0, True),
        ("About 14 Servings Per Container", 14.0, True),
    ])
    def test_servings(self, line, value, approx):
        _, _, full = analyse(f"Nutrition Facts\n{line}\nCalories 10")
        s = full.servings_per_container
        assert (s.value, s.approximate) == (value, approx) and s.raw_text == line

    @pytest.mark.parametrize("line,household,g", [
        ("Serving Size 1 scoop (45g)", "1 scoop", 45.0),
        ("Serving size 1 Scoop (31.5g)", "1 Scoop", 31.5),
        ("SERVING SIZE 2 Tablets", "2 Tablets", None),
        ("serving size 3 pieces (28 g)", "3 pieces", 28.0),
    ])
    def test_serving_size(self, line, household, g):
        _, _, full = analyse(f"Nutrition Facts\n{line}\nCalories 10")
        s = full.serving_size
        assert (s.household_text, s.grams) == (household, g)

    def test_both_orders_in_one_panel(self):
        _, p, _ = analyse(LABEL_SIDE_BY_SIDE)
        assert (p.servings_per_container.value, p.servings_per_container.approximate) == (20.0, True)
        assert (p.serving_size.household_text, p.serving_size.grams) == ("1 scoop", 45.0)

    def test_low_confidence_header_numbers_are_null(self):
        words = words_from_text("Nutrition Facts\nServing size 1 scoop (45g)\nServings per container 20\nCalories 10")
        set_conf(words, "(45g)", 10.0)
        set_conf(words, "20", 30.0)
        p, _ = parse_words(words)
        assert p.serving_size.grams is None and "low_confidence_number" in p.serving_size.flags
        assert p.serving_size.household_text == "1 scoop"
        assert p.servings_per_container.value is None and "low_confidence_number" in p.servings_per_container.flags


# ------------------------------------------------------------------ (d) Supplement Facts heading
class TestSupplementFacts:
    def test_supplement_facts_is_a_label_heading(self):
        cls, p, _ = analyse(LABEL_SUPPLEMENT)
        assert cls.label == "likely_label" and cls.features.has_heading and cls.features.heading == "supplement_facts"
        assert by_name(p, "Zinc (as zinc oxide)").amount == 11.0 and by_name(p, "Biotin").unit == "mcg"
        assert p.servings_per_container is None and p.serving_size.household_text == "1 Tablet"

    def test_nutrition_facts_heading_recorded(self):
        cls, _, _ = analyse(LABEL_SINGLE)
        assert cls.features.heading == "nutrition_facts"

    def test_weak_supplement_evidence_stays_uncertain(self):
        cls, p, _ = analyse("Supplement Facts\nxq zzt vvw\nlkj wqp ::", conf=30.0)
        assert cls.label == "uncertain" and p is None and cls.features.heading == "supplement_facts"

    def test_fuzzy_supplement_heading(self):
        words = words_from_text("Supplernent Facts\nCalories 10")
        _, sig = parse_words(words)
        assert sig.heading == "supplement_facts"
        assert classify(sig, len(words), 95.0).features.heading == "supplement_facts"


# ------------------------------------------------------------------ (e) %DV printed left of the name
class TestDvLeft:
    @pytest.mark.parametrize("name,pct", [("Vitamin A", 0.0), ("Vitamin C", 4.0), ("Calcium", 15.0), ("Iron", 2.0)])
    def test_dv_left_rows_are_dv_only(self, name, pct):
        cls, p, _ = analyse(LABEL_DV_LEFT)
        assert cls.label == "likely_label"
        r = by_name(p, name)
        assert (r.status, r.amount, r.unit, r.dv_percent) == ("dv_only", None, None, pct)
        assert "dv_left_of_name" in r.flags

    def test_dv_left_never_becomes_mass_or_container_amount(self):
        _, p, _ = analyse(LABEL_DV_LEFT)
        assert not {"Vitamin A", "Vitamin C", "Calcium", "Iron"} & {c.name for c in p.container_amounts}
        assert (p.servings_per_container.value, p.serving_size.grams) == (3.0, 31.5)
        assert by_name(p, "Protein").amount == 24.0

    def test_dv_left_followed_by_amount_is_ambiguous(self):
        _, p, _ = analyse(LABEL_SINGLE + "10% Vitamin C 6mg\n")
        r = next(x for x in p.rows if x.name.startswith("Vitamin C"))
        assert r.status == "unparsed" and "dv_position_ambiguous" in r.flags
