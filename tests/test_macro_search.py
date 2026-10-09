import pytest

import macro_search_test as m


def test_normalize_macro_aliases_and_errors():
    assert m.normalize_macro(" Protein ") == "protein"
    assert m.normalize_macro("Carbohydrates") == "carbs"
    assert m.normalize_macro("kcal") == "calories"
    assert m.normalize_macro("fibre") == "fiber"
    with pytest.raises(ValueError, match="Unknown macro"):
        m.normalize_macro("magic")


def test_nutrient_amount_shapes():
    food = {
        "foodNutrients": [
            {"nutrientId": 1003, "value": 25.5},
            {"nutrient": {"id": 1004}, "amount": "7"},
            {"nutrientId": 1005, "value": None},
            {"nutrientId": 1079, "value": "n/a"},
        ]
    }
    assert m.nutrient_amount(food, 1003) == 25.5
    assert m.nutrient_amount(food, 1004) == 7.0
    assert m.nutrient_amount(food, 1005) is None
    assert m.nutrient_amount(food, 1079) is None
    assert m.nutrient_amount(food, 9999) is None
    assert m.nutrient_amount({}, 1003) is None


def test_dedupe_products_by_gtin_keeps_newest():
    foods = [
        {"fdcId": 1, "gtinUpc": "111", "publishedDate": "2020-01-01"},
        {"fdcId": 2, "gtinUpc": "111", "publishedDate": "2022-01-01"},
        {"fdcId": 3, "gtinUpc": "111", "publicationDate": "2021-01-01"},
        {"fdcId": 4},
        {"fdcId": 4},
    ]
    out = m.dedupe_products(foods)
    assert sorted(f["fdcId"] for f in out) == [2, 4]


def test_rank_foods_sorts_skips_missing_and_limits():
    def food(fdc, protein):
        nutrients = [] if protein is None else [{"nutrientId": 1003, "value": protein}]
        return {"fdcId": fdc, "foodNutrients": nutrients}

    foods = [food(1, 10), food(2, 30), food(3, None), food(4, 20), food(2, 30)]
    ranked = m.rank_foods(foods, "protein", 2)
    assert [(a, f["fdcId"]) for a, f in ranked] == [(30.0, 2), (20.0, 4)]
