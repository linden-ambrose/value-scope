import pytest

from brightdata_amazon_cache import BrightDataAmazonCache as C


def test_record_asin_variants():
    assert C._record_asin({"asin": "B0001"}) == "B0001"
    assert C._record_asin({"ASIN": "B0002"}) == "B0002"
    assert C._record_asin({"asin": 123}) == "123"
    assert C._record_asin({}) is None
    assert C._record_asin({"asin": ""}) is None
    assert C._record_asin({"asin": None, "ASIN": "B0003"}) == "B0003"
    assert C._record_asin({"asin": "   "}) is None
    assert C._record_asin({"asin": "\t\n"}) is None
    assert C._record_asin({"asin": " B0004 "}) == "B0004"


def test_record_url_key_priority_and_validation():
    assert C._record_url({"url": "u1", "link": "u2"}) == "u1"
    assert C._record_url({"link": "u2"}) == "u2"
    assert C._record_url({"product_link": "u3"}) == "u3"
    assert C._record_url({"url": "", "product_url": "u4"}) == "u4"
    assert C._record_url({"url": 5}) is None
    assert C._record_url({}) is None


def test_infer_page_from_field_and_url():
    assert C._infer_page({"page": 3}) == 3
    assert C._infer_page({"page_number": "2"}) == 2
    assert C._infer_page({"page": 0, "url": "https://a/dp/X/ref=sr_4_2"}) == 4
    assert C._infer_page({"url": "https://a/dp/X?ref_=sr_5_9"}) == 5
    assert C._infer_page({"url": "https://a/dp/X"}) is None
    assert C._infer_page({}) is None


def test_query_key_normalizes_and_includes_marketplace(amazon_db_path, tmp_path):
    with C(db_path=amazon_db_path, api_key="d") as us:
        assert us._query_key("  Protein   BARS ") == us._query_key("protein bars")
        us_key = us._query_key("protein bars")
    with C(
        db_path=tmp_path / "de.sqlite3",
        api_key="d",
        marketplace_url="https://www.amazon.de/",
    ) as de:
        assert de.marketplace_url == "https://www.amazon.de"
        assert de._query_key("protein bars") != us_key


def test_missing_api_key_raises_without_network(amazon_db_path):
    with C(db_path=amazon_db_path) as cache:
        with pytest.raises(RuntimeError, match="token"):
            cache._headers()


def test_save_snapshot_buckets_pages_and_cursor(amazon_cache, monkeypatch):
    records = [
        {"asin": "A1", "url": "https://x/dp/A1/ref=sr_1_1"},
        {"asin": "A2", "url": "https://x/dp/A2/ref=sr_2_1"},
        {"asin": "A3", "url": "https://x/dp/A3"},  # unknown page -> page 1
    ]
    amazon_cache._save_snapshot("Q", 2, "snap", records)
    assert amazon_cache.item_count("Q", page=1) == 2
    assert amazon_cache.item_count("Q", page=2) == 1

    # Fresh cache: no scrape needed. Guard against any scrape attempt.
    monkeypatch.setattr(
        amazon_cache, "_scrape", lambda **kw: pytest.fail("unexpected scrape")
    )
    first = amazon_cache.get_next_item("Q", page=1)
    second = amazon_cache.get_next_item("Q", page=1)
    third = amazon_cache.get_next_item("Q", page=1)
    assert [first.data["asin"], second.data["asin"]] == ["A1", "A3"]
    assert third is None
    amazon_cache.reset_cursor("Q", page=1)
    assert amazon_cache.get_next_item("Q", page=1).data["asin"] == "A1"


def test_save_snapshot_replaces_previous_items(amazon_cache):
    amazon_cache._save_snapshot("Q", 1, "s1", [{"asin": "A1"}, {"asin": "A2"}])
    amazon_cache._save_snapshot("Q", 1, "s2", [{"asin": "A9"}])
    assert amazon_cache.item_count("Q", page=1) == 1


def test_cache_does_not_dedupe_asins_across_positions(amazon_cache):
    # Characterization: duplicates are kept in the items table; dedupe is the
    # enricher's job (see test_nutrition.py).
    amazon_cache._save_snapshot("Q", 1, "s", [{"asin": "A1"}, {"asin": "A1"}])
    assert amazon_cache.item_count("Q", page=1) == 2


def test_stale_page_triggers_scrape(amazon_cache, monkeypatch):
    calls = []

    def fake_scrape(query, pages_to_search):
        calls.append((query, pages_to_search))
        return "snap", [{"asin": "A1", "page": 1}, {"asin": "A2", "page": 2}]

    monkeypatch.setattr(amazon_cache, "_scrape", fake_scrape)
    amazon_cache.ensure_page("Q", page=2)
    assert calls == [("Q", 2)]
    amazon_cache.ensure_page("Q", page=2)  # now fresh
    assert calls == [("Q", 2)]
    amazon_cache.ensure_page("Q", page=2, force_refresh=True)
    assert len(calls) == 2
    with pytest.raises(ValueError):
        amazon_cache.ensure_page("Q", page=0)


def _counting_scrape(monkeypatch, cache, records_for=lambda n: []):
    calls = []

    def fake_scrape(query, pages_to_search):
        calls.append(pages_to_search)
        return "snap", records_for(pages_to_search)

    monkeypatch.setattr(cache, "_scrape", fake_scrape)
    return calls


def _backdate(cache, days):
    from datetime import datetime, timedelta, timezone

    ts = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
    cache.conn.execute("UPDATE snapshots SET fetched_at = ?", (ts,))
    cache.conn.execute("UPDATE items SET fetched_at = ?", (ts,))
    cache.conn.commit()


def test_empty_page_is_not_rescraped(amazon_cache, monkeypatch):
    calls = _counting_scrape(
        monkeypatch, amazon_cache, lambda n: [{"asin": "A1", "page": 1}]
    )
    amazon_cache.ensure_page("Q", page=3)
    amazon_cache.ensure_page("Q", page=3)
    assert calls == [3]
    # Page 3 has no items but is fresh; page 1 data is intact.
    assert amazon_cache.item_count("Q", page=3) == 0
    assert amazon_cache.item_count("Q", page=1) == 1


def test_empty_successful_fetch_is_fresh(amazon_cache, monkeypatch):
    calls = _counting_scrape(monkeypatch, amazon_cache)
    amazon_cache.ensure_page("Q", page=1)
    assert calls == [1]
    amazon_cache.ensure_page("Q", page=1)
    assert amazon_cache.get_item("Q", page=1, index=0) is None
    assert amazon_cache.get_next_item("Q", page=1) is None
    assert amazon_cache.get_next_item("Q", page=1) is None
    assert amazon_cache.item_count("Q", page=1) == 0
    assert calls == [1]


def test_empty_page_ttl_expiry_rescrapes_once(amazon_cache, monkeypatch):
    calls = _counting_scrape(monkeypatch, amazon_cache)
    amazon_cache.ensure_page("Q", page=1)
    _backdate(amazon_cache, days=365)
    amazon_cache.ensure_page("Q", page=1)
    assert calls == [1, 1]
    amazon_cache.ensure_page("Q", page=1)
    assert calls == [1, 1]


def test_nonempty_page_ttl_expiry_rescrapes(amazon_cache, monkeypatch):
    calls = _counting_scrape(monkeypatch, amazon_cache, lambda n: [{"asin": "A"}])
    amazon_cache.ensure_page("Q", page=1)
    _backdate(amazon_cache, days=365)
    amazon_cache.ensure_page("Q", page=1)
    assert calls == [1, 1]


def test_failed_fetch_records_nothing_and_retries(amazon_cache, monkeypatch):
    calls = []

    def boom(query, pages_to_search):
        calls.append(pages_to_search)
        raise RuntimeError("bright data failed")

    monkeypatch.setattr(amazon_cache, "_scrape", boom)
    for _ in range(2):
        with pytest.raises(RuntimeError):
            amazon_cache.ensure_page("Q", page=2)
    assert calls == [2, 2]
    assert not amazon_cache._page_is_fresh("Q", 2)
    assert amazon_cache.conn.execute("SELECT COUNT(*) FROM snapshots").fetchone()[0] == 0

    calls2 = _counting_scrape(monkeypatch, amazon_cache)
    amazon_cache.ensure_page("Q", page=2)
    amazon_cache.ensure_page("Q", page=2)
    assert calls2 == [2]


def test_failed_save_snapshot_rolls_back_and_stays_stale(amazon_cache, monkeypatch):
    monkeypatch.setattr(amazon_cache, "_scrape", lambda **kw: ("s", [{"asin": "A"}]))

    def bad_record_asin(record):
        raise RuntimeError("save failed mid-transaction")

    monkeypatch.setattr(amazon_cache, "_record_asin", bad_record_asin)
    with pytest.raises(RuntimeError):
        amazon_cache.ensure_page("Q", page=1)
    assert not amazon_cache._page_is_fresh("Q", 1)
    assert amazon_cache.conn.execute("SELECT COUNT(*) FROM snapshots").fetchone()[0] == 0


def test_never_fetched_page_is_not_fresh(amazon_cache):
    assert amazon_cache._page_fetched_at("Q", 1) is None
    assert not amazon_cache._page_is_fresh("Q", 1)


def test_force_refresh_rescrapes_fresh_empty_page(amazon_cache, monkeypatch):
    calls = _counting_scrape(monkeypatch, amazon_cache)
    amazon_cache.ensure_page("Q", page=1)
    amazon_cache.ensure_page("Q", page=1, force_refresh=True)
    assert calls == [1, 1]


def test_legacy_db_items_without_snapshot_row(amazon_cache, monkeypatch):
    amazon_cache._save_snapshot("Q", 1, "s", [{"asin": "A1"}])
    amazon_cache.conn.execute("DELETE FROM snapshots")
    amazon_cache.conn.commit()
    calls = _counting_scrape(monkeypatch, amazon_cache)
    amazon_cache.ensure_page("Q", page=1)  # fresh via items only
    assert calls == []
    _backdate(amazon_cache, days=365)
    amazon_cache.ensure_page("Q", page=1)  # stale as before
    assert calls == [1]


def test_pages1_snapshot_does_not_affect_page3(amazon_cache, monkeypatch):
    amazon_cache._save_snapshot("Q", 3, "s3", [{"asin": "A1", "page": 1}])
    _backdate(amazon_cache, days=365)  # page 3 now stale
    assert not amazon_cache._page_is_fresh("Q", 3)
    amazon_cache._save_snapshot("Q", 1, "s1", [{"asin": "A2"}])
    assert amazon_cache._page_is_fresh("Q", 1)
    assert not amazon_cache._page_is_fresh("Q", 3)

    # Conversely a fresh 3-page snapshot keeps page 3 fresh after a stale 1-page one.
    amazon_cache._save_snapshot("Q", 3, "s3b", [{"asin": "A1", "page": 1}])
    assert amazon_cache._page_is_fresh("Q", 3)
    calls = _counting_scrape(monkeypatch, amazon_cache)
    amazon_cache.ensure_page("Q", page=3)
    assert calls == []
