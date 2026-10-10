"""
Shared pytest setup.

Safety rules enforced here:
  * `.env` is never loaded (dotenv.load_dotenv is a no-op before scripts import).
  * Provider credential env vars are scrubbed for every test.
  * Any real network access fails loudly.
  * Tests only use tmp_path databases, never the real `.cache/`.
"""
from __future__ import annotations

import os
import socket
from pathlib import Path

import dotenv
import pytest

# Must happen before any script module is imported (they call load_dotenv()
# at import time and do `from dotenv import load_dotenv`).
dotenv.load_dotenv = lambda *args, **kwargs: False

SCRUBBED_ENV_VARS = (
    "BRIGHT_DATA_API_KEY",
    "BRIGHTDATA_API_KEY",
    "BRIGHT_DATA_DATASET_ID",
    "AMAZON_MARKETPLACE_URL",
    "FOODDATA_API_KEY",
    "OFF_USER_AGENT",
    "FASTINO_API_KEY",
)

for _name in SCRUBBED_ENV_VARS:
    os.environ.pop(_name, None)

REPO_ROOT = Path(__file__).resolve().parent.parent


class NetworkBlockedError(RuntimeError):
    pass


def _blocked(*args, **kwargs):
    raise NetworkBlockedError("Real network access is blocked in tests.")


@pytest.fixture(autouse=True)
def _isolate_env_and_network(monkeypatch):
    for name in SCRUBBED_ENV_VARS:
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setattr(socket.socket, "connect", _blocked)
    monkeypatch.setattr(socket.socket, "connect_ex", _blocked)
    monkeypatch.setattr(socket, "create_connection", _blocked)
    monkeypatch.setattr(socket, "getaddrinfo", _blocked)


@pytest.fixture
def amazon_db_path(tmp_path) -> Path:
    return tmp_path / "cache" / "amazon.sqlite3"


@pytest.fixture
def queue_db_path(tmp_path) -> Path:
    return tmp_path / "cache" / "queue.sqlite3"


@pytest.fixture
def amazon_cache(amazon_db_path):
    from brightdata_amazon_cache import BrightDataAmazonCache

    with BrightDataAmazonCache(
        db_path=amazon_db_path, api_key="dummy-not-a-real-key"
    ) as cache:
        yield cache


@pytest.fixture
def sample_products() -> list[dict]:
    return [
        {
            "asin": "B000000001",
            "title": "Acme Whey Protein Powder Vanilla 2 lb",
            "brand": "Acme",
            "final_price": "$29.99",
            "url": "https://www.amazon.com/dp/B000000001/ref=sr_1_1?x=1",
            "image": "https://img.example.com/1.jpg",
        },
        {
            "asin": "B000000002",
            "title": "Bolt Protein Bars 12 Count",
            "brand": "Bolt",
            "final_price": 24.0,
            "url": "https://www.amazon.com/dp/B000000002/ref=sr_1_2?x=1",
        },
        {
            "asin": "B000000003",
            "title": "No Price Item",
            "url": "https://www.amazon.com/dp/B000000003/ref=sr_1_3?x=1",
        },
    ]


@pytest.fixture
def enricher(amazon_cache, amazon_db_path, sample_products):
    """NutritionEnricher over a tmp DB seeded with sample products (no HTTP)."""
    from nutrition_cache_enricher import NutritionEnricher

    amazon_cache._save_snapshot(
        query="protein",
        pages_to_search=1,
        snapshot_id="snap-test",
        records=sample_products,
    )
    with NutritionEnricher(
        db_path=amazon_db_path,
        usda_api_key="dummy-not-a-real-key",
        off_delay=0.0,
    ) as enr:
        yield enr
