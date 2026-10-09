import json

import pytest

import rank_protein_per_dollar as r
from nutrition_cache_enricher import AmazonCacheItem, NutritionMatch


@pytest.mark.parametrize(
    "value,expected",
    [
        (None, None),
        (True, None),
        (5, 5.0),
        (float("nan"), None),
        (float("inf"), None),
        ("$1,299.99", 1299.99),
        ("USD 12", 12.0),
        ("free", None),
        ("", None),
        ({"amount": "4.50"}, 4.5),
        ({"currency": "USD", "value": 3}, 3.0),
        ({"nothing": 1}, None),
    ],
)
def test_parse_number(value, expected):
    assert r.parse_number(value) == expected


def test_extract_price_priority_and_nesting():
    assert r.extract_price({"final_price": "$9.99", "price": 20}) == 9.99
    assert r.extract_price({"final_price": 0, "price": "$5"}) == 5.0  # zero skipped
    assert r.extract_price({"price": "n/a"}) is None
    assert r.extract_price({"pricing": {"current_price": "$7.25"}}) == 7.25
    assert r.extract_price({"offers": [{"x": 1}, "junk", {"price": 3}]}) == 3.0
    assert r.extract_price({"price": 0}) is None
    assert r.extract_price({"price": -4}) is None
    assert r.extract_price({}) is None


def test_extract_image_and_title():
    assert r.extract_image({"image": "https://i/1.jpg"}) == "https://i/1.jpg"
    assert r.extract_image({"image": "ftp://bad"}) is None
    assert r.extract_image({"main_image": {"src": "http://i/2.jpg"}}) == "http://i/2.jpg"
    assert r.extract_image({"images": ["nope", {"url": "https://i/3.jpg"}]}) == "https://i/3.jpg"
    assert r.extract_image({}) is None
    assert r.product_title({"title": "  Foo  "}) == "Foo"
    assert r.product_title({"title": " ", "name": "Bar"}) == "Bar"
    assert r.product_title({}) == "(untitled)"


@pytest.mark.xfail(
    reason="parse_number strips ',' unconditionally: European decimal comma "
    "'12,50' is read as 1250.0 (reported, not fixed).",
    strict=True,
)
def test_parse_number_european_decimal_comma():
    assert r.parse_number("12,50") == 12.5


def _item(asin, data, page=1, idx=0, url=None):
    from nutrition_cache_enricher import NutritionEnricher

    return AmazonCacheItem(
        item_key=NutritionEnricher._item_key(asin, url, data),
        query="protein",
        page=page,
        item_index=idx,
        asin=asin,
        product_url=url,
        data=data,
    )


def test_load_query_items_dedupes_asins(amazon_cache, amazon_db_path):
    amazon_cache._save_snapshot(
        "Protein",
        1,
        "s",
        [
            {"asin": "b0001", "title": "A"},
            {"asin": "B0001", "title": "A dup"},
            {"asin": "B0002", "title": "B"},
        ],
    )
    items = r.load_query_items(amazon_db_path, " protein ")
    assert [i.item_key for i in items] == ["asin:B0001", "asin:B0002"]
    assert r.load_query_items(amazon_db_path, "other") == []


def test_load_query_items_keeps_distinct_blank_asin_products(amazon_cache, amazon_db_path):
    amazon_cache._save_snapshot(
        "Protein",
        1,
        "s",
        [
            {"asin": "  ", "url": "http://a", "title": "A"},
            {"asin": "", "url": "http://b", "title": "B"},
            {"title": "C"},
            {},
            {},
        ],
    )
    items = r.load_query_items(amazon_db_path, "protein")
    keys = [i.item_key for i in items]
    assert len(keys) == len(set(keys)) == 5
    assert "asin:" not in keys


def test_rank_items_end_to_end(enricher, amazon_db_path, sample_products):
    items = [
        _item(p["asin"], p, idx=i, url=p.get("url"))
        for i, p in enumerate(sample_products)
    ]
    # B...1: $29.99 / 24g ; B...2: $24 / 20g ; B...3: no price
    enricher.save_result(
        items[0],
        NutritionMatch(status="matched", source="usda", match_score=90.0, protein_g=24.0),
    )
    enricher.save_result(
        items[1],
        NutritionMatch(status="matched", source="off", protein_g=30.0),
    )
    enricher.save_result(items[2], NutritionMatch(status="matched", protein_g=50.0))

    ranked = r.rank_items(amazon_db_path, items)
    assert [p.asin for p in ranked] == ["B000000002", "B000000001"]
    assert ranked[0].protein_per_dollar == pytest.approx(30.0 / 24.0)
    assert ranked[1].protein_per_dollar == pytest.approx(24.0 / 29.99)
    assert ranked[0].match_score is None
    assert ranked[1].match_score == 90.0
    assert ranked[1].image_url == "https://img.example.com/1.jpg"


def test_rank_items_excludes_unverified_and_invalid(enricher, amazon_db_path):
    def make(asin, price):
        return _item(asin, {"asin": asin, "title": asin, "price": price})

    cases = {
        "NOMATCH": (make("NOMATCH", 10), NutritionMatch(status="no_match")),
        "ERR": (make("ERR", 10), NutritionMatch(status="error", error_message="x")),
        "NOPROT": (make("NOPROT", 10), NutritionMatch(status="matched", protein_g=None)),
        "ZEROPROT": (make("ZEROPROT", 10), NutritionMatch(status="matched", protein_g=0.0)),
        "ZEROPRICE": (make("ZEROPRICE", 0), NutritionMatch(status="matched", protein_g=20.0)),
        "NOROW": (make("NOROW", 10), None),
        "GOOD": (make("GOOD", 10), NutritionMatch(status="matched", protein_g=20.0)),
    }
    for item, result in cases.values():
        if result is not None:
            enricher.save_result(item, result)

    ranked = r.rank_items(amazon_db_path, [c[0] for c in cases.values()])
    assert [p.asin for p in ranked] == ["GOOD"]
    assert ranked[0].protein_per_dollar == 2.0


def test_rank_items_ties_and_empty(enricher, amazon_db_path):
    assert r.rank_items(amazon_db_path, []) == []
