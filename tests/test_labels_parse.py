"""M20 parser / classifier / derivation / gate tests on SYNTHETIC OCR word boxes (no real label images exist)."""
from __future__ import annotations

import pytest
from labels_support import LABEL_DUAL, LABEL_SINGLE, analyse, rows_by_name


def one(panel, name):
    rs = rows_by_name(panel, name)
    assert len(rs) == 1, [r.name for r in panel.rows]
    return rs[0]


# ------------------------------------------------------------------ classifier
class TestClassifier:
    def test_label_accepted_with_features(self):
        cls, panel, _ = analyse(LABEL_SINGLE)
        assert cls.label == "likely_label" and panel is not None
        f = cls.features
        assert f.has_heading and f.has_serving_size and f.has_servings_per_container and f.has_calories and f.has_daily_value_header
        assert f.nutrient_row_matches >= 10
        assert cls.thresholds_calibrated is False

    @pytest.mark.parametrize("block", [
        "ORGANIC GRANOLA\nHoney Almond Crunch\nNet Wt 12 oz (340g)\nNon-GMO  Gluten Free\n20g PROTEIN per bar",
        "Add to Cart\nIn Stock\nFREE delivery tomorrow\nProtein 20g 4.5 stars 1,203 ratings\n$24.99",
        "Mix 2 cups flour with 5g salt\nBake at 350 degrees for 20 minutes",
        "INGREDIENTS: Water, sugar, citric acid, natural flavors.\nDistributed by Example Foods Inc.",
    ])
    def test_non_label_rejected(self, block):
        cls, panel, _ = analyse(block)
        assert cls.label == "other" and panel is None

    def test_no_text_is_other(self):
        cls, panel, _ = analyse("")
        assert cls.label == "other" and cls.reasons == ["no_text"] and panel is None

    def test_unreadable_label_is_uncertain_and_extracts_nothing(self):
        block = "Nutrition Facts\nxq zzt vvw\nlkj wqp ::\n~~ // ,,"
        cls, panel, _ = analyse(block, conf=20.0)
        assert cls.label == "uncertain" and panel is None
        assert cls.features.has_heading and cls.features.nutrient_row_matches == 0

    def test_heading_ocr_typo_still_counts(self):
        cls, _, _ = analyse("Nutrltion Facts\nCalories 100\nTotal Fat 1g\nProtein 2g\nSodium 5mg")
        assert cls.features.has_heading


# ------------------------------------------------------------------ servings and serving size
class TestHeader:
    def test_about_servings_is_approximate(self):
        _, p, _ = analyse(LABEL_DUAL)
        assert p.servings_per_container.value == 8 and p.servings_per_container.approximate is True

    def test_exact_servings_not_approximate(self):
        _, p, _ = analyse(LABEL_SINGLE)
        assert p.servings_per_container.value == 2 and p.servings_per_container.approximate is False

    def test_servings_value_after_phrase(self):
        _, _, full = analyse("Nutrition Facts\nServings per container: about 4\nCalories 10")
        assert full.servings_per_container.value == 4 and full.servings_per_container.approximate

    def test_servings_not_numeric_kept_raw(self):
        _, _, full = analyse("Nutrition Facts\nServings per container varied\nCalories 10")
        s = full.servings_per_container
        assert s.value is None and "servings_not_numeric" in s.flags

    @pytest.mark.parametrize("text,household,g,ml", [
        ("2/3 cup (55g)", "2/3 cup", 55.0, None),
        ("1 can (355 mL)", "1 can", None, 355.0),
        ("1 cup (240mL)", "1 cup", None, 240.0),
        ("1 tbsp (15g)", "1 tbsp", 15.0, None),
        ("55g", None, 55.0, None),
        ("1 cup", "1 cup", None, None),
        ("8 fl oz (240 mL)", "8 fl oz", None, 240.0),
        ("1 bar (40 g)", "1 bar", 40.0, None),
    ])
    def test_serving_size(self, text, household, g, ml):
        _, _, full = analyse(f"Nutrition Facts\nServing size {text}\nCalories 10")
        s = full.serving_size
        assert (s.household_text, s.grams, s.ml) == (household, g, ml)

    def test_serving_size_two_different_grams_is_ambiguous_not_guessed(self):
        _, _, full = analyse("Nutrition Facts\nServing size 1 piece (28g) (30g)\nCalories 10")
        assert full.serving_size.grams is None and "serving_size_ambiguous" in full.serving_size.flags


# ------------------------------------------------------------------ rows, units, %DV, zero vs missing
class TestRows:
    def test_dual_column_rows_are_separate_columns_no_double_counting(self):
        _, p, _ = analyse(LABEL_DUAL)
        assert [c.basis for c in p.columns] == ["per_serving", "per_container"]
        prot = rows_by_name(p, "Protein")
        assert [(r.basis, r.amount) for r in prot] == [("per_serving", 3.0), ("per_container", 24.0)]
        # one container amount per nutrient, taken from the explicit column; never explicit + derived
        names = [c.name for c in p.container_amounts]
        assert len(names) == len(set(names)) == 6
        assert all(c.derived is False and c.derived_from is None for c in p.container_amounts)
        assert next(c for c in p.container_amounts if c.name == "Protein").amount == 24.0

    def test_dv_percent_is_separate_and_never_a_mass(self):
        _, p, _ = analyse(LABEL_SINGLE)
        fat = one(p, "Total Fat")
        assert (fat.amount, fat.unit, fat.dv_percent) == (3.0, "g", 4.0)
        assert one(p, "Protein").dv_percent is None

    def test_dv_only_row_has_no_amount_and_no_container_amount(self):
        block = LABEL_SINGLE + "Vitamin C                  20%\n"
        _, p, _ = analyse(block)
        vc = one(p, "Vitamin C")
        assert vc.status == "dv_only" and vc.amount is None and vc.unit is None and vc.dv_percent == 20.0
        assert "Vitamin C" not in [c.name for c in p.container_amounts]

    def test_percent_with_space_token(self):
        _, p, _ = analyse(LABEL_SINGLE + "Vitamin C 20 %\n")
        assert one(p, "Vitamin C").dv_percent == 20.0

    @pytest.mark.parametrize("line,name,amount,unit", [
        ("Vitamin D 2mcg 10%", "Vitamin D", 2.0, "mcg"),
        ("Vitamin D 2 mcg 10%", "Vitamin D", 2.0, "mcg"),
        ("Vitamin B12 2.4µg 100%", "Vitamin B12", 2.4, "mcg"),
        ("Vitamin B12 2.4μg 100%", "Vitamin B12", 2.4, "mcg"),
        ("Vitamin B12 2.4ug", "Vitamin B12", 2.4, "mcg"),
        ("Calcium 260mg 20%", "Calcium", 260.0, "mg"),
        ("Magnesium 30 mg 7%", "Magnesium", 30.0, "mg"),
        ("Sodium 1,200mg 52%", "Sodium", 1200.0, "mg"),
    ])
    def test_mg_vs_mcg_never_swapped(self, line, name, amount, unit):
        # cycle 2: a second, different row for the same nutrient is now a fail-closed conflict, so drop the base row first
        base = "\n".join(ln for ln in LABEL_SINGLE.splitlines() if not ln.strip().startswith(name))
        _, p, _ = analyse(base + "\n" + line + "\n")
        r = [x for x in p.rows if x.name == name][-1]
        assert (r.amount, r.unit) == (amount, unit)

    def test_zero_is_a_value_absent_is_missing(self):
        _, p, _ = analyse(LABEL_SINGLE)
        tf = one(p, "Trans Fat")
        assert tf.status == "zero" and tf.amount == 0.0 and tf.unit == "g"
        assert rows_by_name(p, "Caffeine") == []  # never printed => no row, not zero

    def test_missing_protein_row_is_absent_not_zero(self):
        block = LABEL_SINGLE.replace("Protein 6g\n", "")
        _, p, _ = analyse(block)
        assert rows_by_name(p, "Protein") == []
        assert all(c.name != "Protein" for c in p.container_amounts)

    def test_less_than_is_kept_not_guessed(self):
        _, p, _ = analyse(LABEL_SINGLE + "Zinc <1mg\nCopper Less than 1mg\n")
        z = one(p, "Zinc")
        assert z.status == "less_than" and z.comparator == "<" and z.amount is None and z.amount_text == "1" and z.unit == "mg"
        assert "Zinc" not in [c.name for c in p.container_amounts]

    def test_unknown_unit_keeps_row_without_amount(self):
        _, p, _ = analyse(LABEL_SINGLE + "Choline 5oz\n")
        r = one(p, "Choline")
        assert r.status == "unparsed" and r.amount is None and "unit_unrecognized" in r.flags

    def test_wrapped_row_is_joined(self):
        block = LABEL_SINGLE.replace("Total Carbohydrate 12g       4%", "Total\nCarbohydrate 12g         4%")
        _, p, _ = analyse(block)
        r = one(p, "Total Carbohydrate")
        assert r.amount == 12.0 and "wrapped_row" in r.flags

    def test_calories_alone_then_value_next_line(self):
        _, _, full = analyse("Nutrition Facts\nServing size 1 cup\nCalories\n230\nProtein 3g\nSodium 1mg\nTotal Fat 1g")
        r = [x for x in full.rows if x.name == "Calories"][0]
        assert r.amount == 230.0 and r.unit == "kcal"


# ------------------------------------------------------------------ aliases
class TestAliases:
    @pytest.mark.parametrize("line,name,sid", [
        ("Total Carbohydrate 37g 13%", "Total Carbohydrate", "carbohydrate"),
        ("Total Carb. 37g 13%", "Total Carb.", "carbohydrate"),
        ("Carbs 37g", "Carbs", "carbohydrate"),
        ("Vitamin D 2mcg 10%", "Vitamin D", "vitamin_d"),
        ("Dietary Fiber 2g 7%", "Dietary Fiber", "fiber"),
        ("Total Sugars 3g", "Total Sugars", "sugar"),
        ("Includes 5g Added Sugars 10%", "Added Sugars", "added_sugar"),
        ("Folate 100mcg DFE", "Folate DFE", "folate"),
        ("Vitamin A 150mcg RAE 15%", "Vitamin A RAE", "vitamin_a"),
        ("Calories 240", "Calories", "energy"),
    ])
    def test_name_and_suggestion(self, line, name, sid):
        _, p, _ = analyse(LABEL_SINGLE + line + "\n")
        r = [x for x in p.rows if x.name == name][-1]
        assert r.suggested_nutrient_id == sid

    def test_bare_vitamin_a_and_folate_not_suggested(self):
        _, p, _ = analyse(LABEL_SINGLE + "Vitamin A 150mcg\nFolate 100mcg\n")
        assert one(p, "Vitamin A").suggested_nutrient_id is None
        assert one(p, "Folate").suggested_nutrient_id is None
        assert "unrecognized_nutrient_name" not in one(p, "Vitamin A").flags  # known label row, just not mappable

    def test_unknown_name_is_kept_unmapped(self):
        _, p, _ = analyse(LABEL_SINGLE + "Omega-3 150mg\n")
        r = one(p, "Omega-3")
        assert r.suggested_nutrient_id is None and "unrecognized_nutrient_name" in r.flags and r.amount == 150.0

    def test_added_sugars_amount_is_the_includes_value(self):
        _, p, _ = analyse(LABEL_SINGLE)
        r = one(p, "Added Sugars")
        assert (r.amount, r.dv_percent) == (1.0, 2.0)
        assert "Includes" in r.original_text


# ------------------------------------------------------------------ OCR noise
class TestOcrNoise:
    def test_confusions_fixed_only_in_numbers_and_flagged(self):
        base = LABEL_SINGLE.replace("Potassium 300mg              6%\n", "")
        _, p, _ = analyse(base + "Magnesium l0Omg 2S%\nPotassium Og\n")
        mg = [r for r in p.rows if r.name == "Magnesium"][0]
        assert (mg.amount, mg.unit, mg.dv_percent) == (100.0, "mg", 25.0)
        assert "ocr_numeric_fix" in mg.flags
        k = [r for r in p.rows if r.name == "Potassium"][-1]
        assert k.amount == 0.0 and k.status == "zero" and "ocr_numeric_fix" in k.flags

    def test_names_are_never_altered(self):
        _, p, _ = analyse(LABEL_SINGLE)
        names = [r.name for r in p.rows]
        assert "Total Fat" in names and "Cholesterol" in names and "Saturated Fat" in names
        assert all("ocr_numeric_fix" not in r.flags for r in p.rows)

    def test_servings_count_fix(self):
        _, _, full = analyse("Nutrition Facts\nl2 servings per container\nCalories 10")
        s = full.servings_per_container
        assert s.value == 12 and "ocr_numeric_fix" in s.flags

    def test_unfixable_number_is_unparsed_not_guessed(self):
        _, p, _ = analyse(LABEL_SINGLE + "Zinc 1.2.3mg\n")
        z = one(p, "Zinc")
        assert z.status == "unparsed" and z.amount is None and "number_unparseable" in z.flags

    def test_low_confidence_number_flagged(self):
        from labels_support import words_from_text
        from value_scope.labels.parse import cluster_lines, parse_panel
        words = words_from_text(LABEL_SINGLE.replace("480mg                21%", "480mg"))  # M23: no corroborating %DV
        for w in words:
            if w.text == "480mg":
                w.conf = 30.0
        panel, _ = parse_panel(words, cluster_lines(words))
        r = [x for x in panel.rows if x.name == "Sodium"][0]
        # M20 fix cycle 1: a low-confidence number is flagged AND never trusted as present (was: kept as 480 present)
        assert {"low_confidence_ocr", "low_confidence_number"} <= set(r.flags)
        assert r.status == "unparsed" and r.amount is None and r.amount_text == "480"


# ------------------------------------------------------------------ derivation
class TestDerivation:
    def test_servings_times_per_serving_is_derived(self):
        _, p, _ = analyse(LABEL_SINGLE)
        prot = next(c for c in p.container_amounts if c.name == "Protein")
        assert prot.amount == 12.0 and prot.unit == "g" and prot.derived is True and prot.approximate is False
        assert prot.derived_from.servings_per_container == 2.0 and prot.derived_from.per_serving_amount == 6.0
        zero = next(c for c in p.container_amounts if c.name == "Trans Fat")
        assert zero.amount == 0.0 and zero.derived

    def test_about_servings_marks_approximate(self):
        block = LABEL_SINGLE.replace("2 servings per container", "About 2 servings per container")
        _, p, _ = analyse(block)
        assert all(c.approximate and "servings_approximate" in c.flags for c in p.container_amounts)

    def test_no_servings_no_derivation(self):
        _, p, _ = analyse(LABEL_SINGLE.replace("2 servings per container\n", ""))
        assert p.container_amounts == [] and "per_container_not_derivable" in p.flags

    def test_conflicting_servings_are_ambiguous_totals(self):
        block = LABEL_SINGLE + "Servings per container 3\n"
        _, p, _ = analyse(block)
        assert p.servings_per_container.value is None and "servings_conflict" in p.flags
        assert p.container_amounts == []

    def test_dual_column_without_header_not_derived_or_double_counted(self):
        block = LABEL_DUAL.replace("                          Per serving     Per container\n", "")
        _, p, _ = analyse(block)
        assert "dual_column_unlabeled" in p.flags
        assert p.container_amounts == []
        assert all(r.basis == "unknown" for r in p.rows)

    def test_duplicate_rows_with_different_values_are_flagged_and_not_derived(self):
        _, p, _ = analyse(LABEL_SINGLE + "Protein 9g\n")
        assert "duplicate_row_conflict" in p.flags
        assert all(c.name != "Protein" for c in p.container_amounts)
        prot = [r for r in p.rows if r.name == "Protein"]
        assert len(prot) == 2 and all(r.status == "unparsed" and r.amount is None for r in prot)  # cycle 2: fail closed

    def test_explicit_column_wins_and_disagreement_is_flagged(self):
        block = LABEL_DUAL.replace("Protein                       3g              24g", "Protein                       3g              40g")
        _, p, _ = analyse(block)
        prots = [c for c in p.container_amounts if c.name == "Protein"]
        assert len(prots) == 1 and prots[0].amount == 40.0 and "explicit_derived_disagree" in prots[0].flags

    def test_dv_never_converted_to_mass(self):
        _, p, _ = analyse(LABEL_SINGLE + "Vitamin C 50%\n")
        assert all(c.name != "Vitamin C" for c in p.container_amounts)


# ------------------------------------------------------------------ gate
def test_every_value_is_label_extraction_and_unverified():
    _, p, _ = analyse(LABEL_SINGLE)
    assert all(r.source == "label_extraction" and r.verified is False for r in p.rows)
    assert all(c.source == "label_extraction" and c.verified is False for c in p.container_amounts)
    with pytest.raises(Exception):
        type(p.rows[0])(**{**p.rows[0].model_dump(), "verified": True})
