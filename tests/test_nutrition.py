import json

import pytest

from nutrition_cache_enricher import (
    AmazonCacheItem,
    NutritionEnricher as N,
    NutritionMatch,
)


def make_item(data, asin=None, url=None):
    return AmazonCacheItem(
        item_key=N._item_key(asin, url, data),
        query="q",
        page=1,
        item_index=0,
        asin=asin,
        product_url=url,
        data=data,
    )


# ---- item key / dedupe ------------------------------------------------------

def test_item_key_prefers_asin_case_insensitive():
    assert N._item_key(" b0abc ", "http://x", {}) == "asin:B0ABC"
    assert N._item_key("B0ABC", None, {"a": 1}) == "asin:B0ABC"


def test_item_key_url_then_raw_are_stable():
    k1 = N._item_key(None, "http://x", {})
    assert k1 == N._item_key(None, "http://x", {"other": 1})
    assert k1.startswith("url:")
    r1 = N._item_key(None, None, {"a": 1, "b": 2})
    assert r1 == N._item_key(None, None, {"b": 2, "a": 1})
    assert r1.startswith("raw:")
    assert r1 != N._item_key(None, None, {"a": 1, "b": 3})


BLANKS = [None, "", "   ", "\t\n"]


@pytest.mark.parametrize("blank", BLANKS)
def test_item_key_blank_asin_falls_through(blank):
    assert N._item_key(blank, "http://x", {}).startswith("url:")
    assert N._item_key(blank, "  http://x ", {}) == N._item_key(blank, "http://x", {})
    assert N._item_key(blank, None, {"a": 1}).startswith("raw:")
    assert N._item_key(blank, "   ", {"a": 1}).startswith("raw:")
    assert N._item_key(blank, "http://x", {}) != N._item_key(blank, "http://y", {})
    assert N._item_key(blank, None, {"a": 1}) != N._item_key(blank, None, {"a": 2})
    assert N._item_key(blank, None, {"a": 1}) != "asin:"


@pytest.mark.parametrize("blank", BLANKS)
def test_item_key_unidentified_rows_are_position_unique(blank):
    k1 = N._item_key(blank, None, {}, query="q", page=1, item_index=0)
    k2 = N._item_key(blank, None, {}, query="q", page=1, item_index=1)
    k3 = N._item_key(blank, None, {}, query="q", page=2, item_index=0)
    assert k1 == "unidentified:q:1:0"
    assert len({k1, k2, k3}) == 3
    # stable
    assert k1 == N._item_key(blank, None, {}, query="q", page=1, item_index=0)


def test_item_key_valid_asin_unchanged_with_position():
    assert N._item_key(" b0abc ", None, {}, query="q", page=1, item_index=3) == "asin:B0ABC"


def test_iter_cache_items_keeps_distinct_blank_asin_products(amazon_cache, amazon_db_path):
    from nutrition_cache_enricher import NutritionEnricher

    amazon_cache._save_snapshot(
        "q1",
        1,
        "s",
        [
            {"asin": "  ", "url": "http://a", "title": "A"},
            {"asin": "\t", "url": "http://b", "title": "B"},
            {"asin": None, "title": "C"},
            {"title": "D"},
            {"asin": " x1 ", "title": "E"},
            {"asin": "X1", "title": "E dup"},
        ],
    )
    with NutritionEnricher(db_path=amazon_db_path, off_delay=0) as enr:
        items = list(enr.iter_cache_items())
    keys = [i.item_key for i in items]
    assert len(keys) == len(set(keys)) == 5
    assert "asin:" not in keys
    assert "asin:X1" in keys


def test_iter_cache_items_unidentified_rows_not_merged(amazon_cache, amazon_db_path):
    from nutrition_cache_enricher import NutritionEnricher

    amazon_cache._save_snapshot("q1", 1, "s", [{}, {}, {"asin": ""}])
    with NutritionEnricher(db_path=amazon_db_path, off_delay=0) as enr:
        keys = [i.item_key for i in enr.iter_cache_items()]
    assert keys[:2] == ["unidentified:q1:1:0", "unidentified:q1:1:1"]
    assert keys[2].startswith("raw:")  # has content, so content-hashed


def test_iter_cache_items_dedupes_asins(amazon_cache, amazon_db_path):
    from nutrition_cache_enricher import NutritionEnricher

    amazon_cache._save_snapshot(
        "q1", 1, "s", [{"asin": "A1", "title": "x"}, {"asin": "a1"}, {"title": "no asin"}]
    )
    amazon_cache._save_snapshot("q2", 1, "s", [{"asin": "A1"}, {"asin": "A2"}])
    with NutritionEnricher(db_path=amazon_db_path, off_delay=0) as enr:
        keys = [i.item_key for i in enr.iter_cache_items()]
        assert sorted(keys) == sorted(set(keys))
        assert {"asin:A1", "asin:A2"} <= set(keys)
        assert len(keys) == 3
        assert enr.stats()["unique_products_in_cache"] == 3


def test_constructor_requires_existing_db(tmp_path):
    with pytest.raises(FileNotFoundError):
        N(db_path=tmp_path / "missing.sqlite3")


# ---- text normalization / scoring ------------------------------------------

def test_normalize_text():
    assert N._normalize_text(None) == ""
    assert N._normalize_text("") == ""
    assert N._normalize_text("Mac & Cheese, 12-Pack (New!)") == "mac and cheese 12"
    assert N._normalize_text("Whey 2 lb Bundle") == "whey 2"


def test_similarity():
    assert N._similarity("Whey Protein", "whey protein") == 100.0
    assert N._similarity("protein whey", "whey protein") == 100.0  # token-sorted
    assert N._similarity(None, "x") == 0.0
    assert N._similarity("x", "") == 0.0
    assert N._similarity("pack count", "oz") == 0.0  # only stop words
    assert 0 < N._similarity("whey protein", "soy milk") < 60


def test_candidate_score_weights_brand_only_when_both_present():
    full = N._candidate_score("Whey Protein", "Acme", "Whey Protein", "Other Co")
    title_only = N._candidate_score("Whey Protein", None, "Whey Protein", "Other Co")
    assert title_only == 100.0
    assert full == pytest.approx(0.82 * 100 + 0.18 * N._similarity("Acme", "Other Co"))
    assert full < title_only
    assert N._candidate_score("Whey", "Acme", "Whey", "Acme") == pytest.approx(100.0)
    assert N._candidate_score(None, None, "Whey", None) == 0.0


def test_search_text_dedupes_tokens_and_caps_length():
    assert N._search_text("Acme Whey Protein", "Acme") == "acme whey protein"
    long_title = " ".join(f"w{i}" for i in range(30))
    assert len(N._search_text(long_title, None).split()) == 14
    assert N._search_text(None, None) == ""


# ---- barcode / numbers ------------------------------------------------------

@pytest.mark.parametrize(
    "value,expected",
    [
        (None, None),
        ("012345678905", "012345678905"),
        (12345678905, "12345678905"),
        ("0-12345-67890-5", "012345678905"),
        ("1234567", None),  # too short
        ("123456789012345", None),  # too long
        ("abc", None),
        ("", None),
    ],
)
def test_normalize_barcode(value, expected):
    assert N._normalize_barcode(value) == expected


def test_find_barcode_nested_and_depth():
    assert N._find_barcode({"upc": "012345678905"}) == "012345678905"
    nested = {"product_details": [{"x": 1}, {"ean": "4006381333931"}]}
    assert N._find_barcode(nested) == "4006381333931"
    assert N._find_barcode({"title": "no code", "upc": "bad"}) is None
    deep = {"product": {"product": {"product": {"product": {"product": {"upc": "012345678905"}}}}}}
    assert N._find_barcode(deep) is None


@pytest.mark.parametrize(
    "value,expected",
    [
        (None, None),
        (3, 3.0),
        (2.5, 2.5),
        ("25 g", 25.0),
        ("1.5g", 1.5),
        ("n/a", None),
        ("", None),
        ({}, None),
    ],
)
def test_float(value, expected):
    assert N._float(value) == expected


@pytest.mark.xfail(
    reason="_float's regex has no sign handling: '-5' parses as 5.0 "
    "(reported, not fixed).",
    strict=True,
)
def test_float_negative():
    assert N._float("-5") == -5.0


# ---- USDA -------------------------------------------------------------------

USDA_FOOD = {
    "fdcId": 111,
    "description": "ACME WHEY PROTEIN",
    "brandOwner": "Acme Inc",
    "gtinUpc": "012345678905",
    "servingSize": 30,
    "servingSizeUnit": "g",
    "householdServingFullText": "1 scoop",
    "ingredients": "whey",
    "foodNutrients": [
        {"nutrient": {"id": 1003}, "amount": 80.0},
        {"nutrient": {"id": 1008}, "amount": 400},
        {"nutrient": {"id": 2047}, "amount": 999},  # later energy ignored
        {"nutrientId": 1004, "value": "5.5"},
        {"nutrient": {"id": 1093}, "amount": 120},
        {"nutrient": {"id": 1063}, "amount": 3},
        {"nutrient": {"id": 1005}, "amount": None},  # missing stays None
        {"nutrient": {"id": "abc"}, "amount": 1},
        "junk",
    ],
}


def test_usda_nutrient_values():
    out = N._usda_nutrient_values(USDA_FOOD)
    assert out["protein_g"] == 80.0
    assert out["calories"] == 400.0
    assert out["fat_g"] == 5.5
    assert out["sodium_mg"] == 120.0
    assert out["sugar_g"] == 3.0
    assert out["carbs_g"] is None
    assert out["fiber_g"] is None
    assert N._usda_nutrient_values({})["protein_g"] is None


def test_match_usda_by_barcode_with_mocked_http(enricher, monkeypatch):
    searches = []

    def fake_search(query, page_size=15):
        searches.append(query)
        return [{"fdcId": 5, "gtinUpc": "999999999999"}, {"fdcId": 111, "gtinUpc": "012345678905"}]

    monkeypatch.setattr(enricher, "_usda_search", fake_search)
    monkeypatch.setattr(enricher, "_usda_get_food", lambda fdc: USDA_FOOD)

    m = enricher.match_usda(make_item({"title": "x", "upc": "012345678905"}, asin="A1"))
    assert searches == ["012345678905"]
    assert (m.status, m.source, m.source_id, m.match_score) == ("matched", "usda", "111", 100.0)
    assert m.protein_g == 80.0
    assert m.serving_size == 30.0 and m.serving_unit == "g"
    assert m.barcode == "012345678905"


def test_match_usda_by_title_threshold(enricher, monkeypatch):
    cand = {"fdcId": 7, "description": "Acme Whey Protein Vanilla", "brandOwner": "Acme"}
    monkeypatch.setattr(enricher, "_usda_search", lambda q, page_size=15: [cand])
    monkeypatch.setattr(enricher, "_usda_get_food", lambda fdc: {**USDA_FOOD, "fdcId": fdc})

    good = make_item({"title": "Acme Whey Protein Vanilla", "brand": "Acme"}, asin="A1")
    m = enricher.match_usda(good)
    assert m.source_id == "7"
    assert m.match_score >= enricher.min_match_score

    bad = make_item({"title": "Completely Different Kale Chips", "brand": "Zed"}, asin="A2")
    assert enricher.match_usda(bad) is None  # low-confidence never returned


def test_match_usda_no_candidates(enricher, monkeypatch):
    monkeypatch.setattr(enricher, "_usda_search", lambda q, page_size=15: [])
    monkeypatch.setattr(
        enricher, "_usda_get_food", lambda fdc: pytest.fail("no lookup expected")
    )
    assert enricher.match_usda(make_item({"title": "Acme Whey"}, asin="A")) is None
    assert enricher.match_usda(make_item({}, asin="B")) is None


# ---- Open Food Facts --------------------------------------------------------

def test_off_nutrition_prefers_serving_over_100g():
    # Characterization: per-field fallback serving -> 100g -> bare key. The
    # basis is NOT recorded, so serving/100g values can mix in one result.
    product = {
        "nutriments": {
            "proteins_serving": "20",
            "proteins_100g": 60,
            "carbohydrates_100g": 10,
            "sodium_100g": 0.5,
            "energy-kcal": 380,
        }
    }
    out = N._off_nutrition(product)
    assert out["protein_g"] == 20.0
    assert out["carbs_g"] == 10.0
    assert out["sodium_mg"] == 500.0  # g -> mg
    assert out["calories"] == 380.0
    assert out["fat_g"] is None
    assert out["fiber_g"] is None


def test_off_nutrition_missing_and_malformed():
    assert all(v is None for v in N._off_nutrition({}).values())
    assert all(v is None for v in N._off_nutrition({"nutriments": "x"}).values())
    assert N._off_nutrition({"nutriments": {"proteins_serving": "n/a", "proteins_100g": 7}})[
        "protein_g"
    ] == 7.0


# ---- Bright Data embedded nutrition ----------------------------------------

def test_extract_brightdata_nutrition_matched():
    data = {
        "title": "Bar",
        "brand": "Bolt",
        "upc": "012345678905",
        "nutrition_facts": {"Calories": "200 kcal", "Protein": "20 g", "Total Fat": "8g", "sodium": "150mg"},
    }
    m = N._extract_brightdata_nutrition(data)
    assert m.status == "matched" and m.source == "brightdata"
    assert m.calories == 200.0 and m.protein_g == 20.0 and m.fat_g == 8.0
    assert m.sodium_mg == 150.0
    assert m.carbs_g is None
    assert m.barcode == "012345678905"
    assert m.matched_name == "Bar"


def test_extract_brightdata_nutrition_nested_list():
    data = {"nutrients": [{"name": "x"}, {"protein": "10 g", "carbs": 5}]}
    m = N._extract_brightdata_nutrition(data)
    assert m.protein_g == 10.0 and m.carbs_g == 5.0


def test_extract_brightdata_nutrition_insufficient_or_absent():
    assert N._extract_brightdata_nutrition({"title": "x"}) is None
    assert N._extract_brightdata_nutrition({"nutrition": {"protein": "10 g"}}) is None
    assert N._extract_brightdata_nutrition({"nutrition": {"junk": 1}}) is None


# ---- process_item / save_result / already_processed ------------------------

def test_process_item_uses_embedded_before_providers(enricher, monkeypatch):
    for name in ("match_usda", "match_open_food_facts"):
        monkeypatch.setattr(enricher, name, lambda item: pytest.fail("provider called"))
    item = make_item({"nutrition": {"calories": 100, "protein": 10}}, asin="A")
    assert enricher.process_item(item).source == "brightdata"


def test_process_item_fallback_order_and_no_match(enricher, monkeypatch):
    calls = []
    off_result = NutritionMatch(status="matched", source="open_food_facts", protein_g=5.0)
    monkeypatch.setattr(enricher, "match_usda", lambda item: calls.append("usda"))
    monkeypatch.setattr(
        enricher, "match_open_food_facts", lambda item: calls.append("off") or off_result
    )
    item = make_item({"title": "x"}, asin="A")
    assert enricher.process_item(item) is off_result
    assert calls == ["usda", "off"]

    enricher.use_open_food_facts = False
    calls.clear()
    res = enricher.process_item(item)
    assert res.status == "no_match" and res.protein_g is None
    assert calls == ["usda"]


def test_save_result_and_already_processed(enricher, amazon_db_path):
    item = make_item({"title": "T", "brand": "B"}, asin="A1")
    assert not enricher.already_processed(item.item_key, retry_unmatched=False)

    enricher.save_result(item, NutritionMatch(status="no_match"))
    assert enricher.already_processed(item.item_key, retry_unmatched=False)
    assert not enricher.already_processed(item.item_key, retry_unmatched=True)

    enricher.save_result(
        item,
        NutritionMatch(status="matched", source="usda", protein_g=12.0, match_score=88.0),
    )  # upsert, not duplicate
    row = enricher.conn.execute(
        "SELECT COUNT(*) c, MAX(status) s, MAX(protein_g) p FROM nutrition_enrichment"
    ).fetchone()
    assert (row["c"], row["s"], row["p"]) == (1, "matched", 12.0)
    assert enricher.already_processed(item.item_key, retry_unmatched=True)
