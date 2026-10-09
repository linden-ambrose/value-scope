from pathlib import Path

import pytest

import brightdata_amazon_cache
import brightdata_prefetch_queue
import nutrition_cache_enricher
import rank_protein_per_dollar
from conftest import REPO_ROOT

EXPECTED_DB = REPO_ROOT / ".cache" / "brightdata_amazon.sqlite3"
EXPECTED_QUEUE = REPO_ROOT / ".cache" / "brightdata_request_queue.sqlite3"


@pytest.mark.parametrize(
    "module",
    [
        brightdata_amazon_cache,
        nutrition_cache_enricher,
        rank_protein_per_dollar,
    ],
)
def test_default_db_points_at_repo_cache(module):
    assert Path(module.DEFAULT_DB) == EXPECTED_DB
    assert Path(module.DEFAULT_DB).is_absolute()
    assert module.PROJECT_ROOT == REPO_ROOT


def test_prefetch_defaults_point_at_repo_cache():
    assert Path(brightdata_prefetch_queue.DEFAULT_QUEUE_DB) == EXPECTED_QUEUE
    assert Path(brightdata_prefetch_queue.DEFAULT_INFO_DB) == EXPECTED_DB


def test_defaults_independent_of_cwd(monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    # Constants are resolved at import time from __file__, not from the cwd.
    assert Path(brightdata_amazon_cache.DEFAULT_DB) == EXPECTED_DB
    assert Path(brightdata_prefetch_queue.DEFAULT_QUEUE_DB) == EXPECTED_QUEUE
    assert Path(brightdata_prefetch_queue.DEFAULT_INFO_DB) == EXPECTED_DB
    assert Path(nutrition_cache_enricher.DEFAULT_DB) == EXPECTED_DB
    assert Path(rank_protein_per_dollar.DEFAULT_DB) == EXPECTED_DB


def test_cli_parser_defaults_match(monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    assert Path(brightdata_amazon_cache.build_parser().parse_args(["q"]).db) == EXPECTED_DB
    assert Path(nutrition_cache_enricher.build_parser().parse_args([]).db) == EXPECTED_DB
    args = brightdata_prefetch_queue.build_parser().parse_args([])
    assert Path(args.queue_db) == EXPECTED_QUEUE
    assert Path(args.info_db) == EXPECTED_DB


def test_default_constructor_args_use_repo_cache():
    import inspect

    sig = inspect.signature(brightdata_amazon_cache.BrightDataAmazonCache.__init__)
    assert Path(sig.parameters["db_path"].default) == EXPECTED_DB
    sig = inspect.signature(brightdata_prefetch_queue.RequestQueue.__init__)
    assert Path(sig.parameters["db_path"].default) == EXPECTED_QUEUE


def test_explicit_relative_path_stays_cwd_relative(monkeypatch, tmp_path):
    monkeypatch.chdir(tmp_path)
    cache = brightdata_amazon_cache.BrightDataAmazonCache(
        db_path="rel/x.sqlite3", api_key="dummy"
    )
    try:
        assert (tmp_path / "rel" / "x.sqlite3").exists()
    finally:
        cache.close()
