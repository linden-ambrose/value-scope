#!/usr/bin/env python3
"""
brightdata_amazon_cache.py

Persistent, page-aware cache for Bright Data's
"Amazon products - Collects products by specific keywords" scraper.

Designed to be imported and repeatedly called by another script.

Current Bright Data scraper:
    dataset_id = gd_lwdb4vjm1ehb499uxs

What this module does
---------------------
- Stores the FULL Bright Data snapshot for each query/marketplace scrape.
- Stores each Amazon result separately in SQLite.
- Returns one item at a time with a persistent cursor.
- Supports logical Amazon page switching.
- Reuses fresh cached data instead of scraping again.
- Can force-refresh.
- Keeps query/page cursors across Python processes.

Important page behavior
-----------------------
Bright Data's keyword scraper exposes `pages_to_search`, not a direct
"start at page N" parameter. To obtain page N, this module requests the first
N pages (unless already cached), then assigns records to Amazon pages.

It first tries to infer the page from Amazon URLs such as:
    .../ref=sr_2_17?...
which means search page 2, position 17.

If Bright Data/Amazon changes that URL format, records whose page cannot be
inferred are placed on page 1. The original complete snapshot is always kept.

Environment
-----------
Set your Bright Data API token:

    export BRIGHT_DATA_API_KEY="your_token_here"

Optional overrides:

    export BRIGHT_DATA_DATASET_ID="gd_lwdb4vjm1ehb499uxs"
    export AMAZON_MARKETPLACE_URL="https://www.amazon.com"

Install dependency:

    uv add httpx

Examples
--------
First result from page 1:

    python brightdata_amazon_cache.py "protein bars"

Next result from page 1:

    python brightdata_amazon_cache.py "protein bars"

First/next result from page 2:

    python brightdata_amazon_cache.py "protein bars" --page 2

Specific zero-based item:

    python brightdata_amazon_cache.py "protein bars" --page 2 --index 5

Reset page cursor:

    python brightdata_amazon_cache.py "protein bars" --page 2 --reset

Force a new Bright Data scrape:

    python brightdata_amazon_cache.py "protein bars" --page 2 --refresh
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
from dotenv import load_dotenv
load_dotenv()
import re
import sqlite3
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from urllib.parse import urlparse

import httpx


API_BASE = "https://api.brightdata.com/datasets/v3"
DEFAULT_DATASET_ID = "gd_lwdb4vjm1ehb499uxs"
DEFAULT_MARKETPLACE_URL = "https://www.amazon.com"

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DB = PROJECT_ROOT / ".cache" / "brightdata_amazon.sqlite3"

# Amazon commonly embeds result page/position in refs such as:
# /ref=sr_2_17?... or ?ref_=sr_2_17...
AMAZON_PAGE_PATTERNS = (
    re.compile(r"(?:ref|ref_)=sr_(\d+)_\d+", re.IGNORECASE),
    re.compile(r"/ref=sr_(\d+)_\d+", re.IGNORECASE),
)


@dataclass
class CachedItem:
    query: str
    page: int
    index: int
    data: dict[str, Any]


class BrightDataAmazonCache:
    """
    Persistent Amazon keyword-search cache backed by SQLite.

    Example from another script:

        from brightdata_amazon_cache import BrightDataAmazonCache

        with BrightDataAmazonCache() as cache:
            item = cache.get_next_item("protein bars", page=1)

            if item:
                print(item.data)

    Switching pages:

        item = cache.get_next_item("protein bars", page=2)
    """

    def __init__(
        self,
        db_path: str | Path = DEFAULT_DB,
        ttl_hours: float = 168.0,
        api_key: str | None = None,
        dataset_id: str | None = None,
        marketplace_url: str | None = None,
        poll_interval: float = 5.0,
        poll_timeout: float = 300.0,
    ) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)

        self.ttl = timedelta(hours=ttl_hours)

        self.api_key = (
            api_key
            or os.getenv("BRIGHT_DATA_API_KEY")
            or os.getenv("BRIGHTDATA_API_KEY")
        )

        self.dataset_id = (
            dataset_id
            or os.getenv("BRIGHT_DATA_DATASET_ID")
            or DEFAULT_DATASET_ID
        )

        self.marketplace_url = (
            marketplace_url
            or os.getenv("AMAZON_MARKETPLACE_URL")
            or DEFAULT_MARKETPLACE_URL
        ).rstrip("/")

        self.poll_interval = poll_interval
        self.poll_timeout = poll_timeout

        self.conn = sqlite3.connect(self.db_path)
        self.conn.row_factory = sqlite3.Row
        self._create_tables()

    def close(self) -> None:
        self.conn.close()

    def __enter__(self) -> "BrightDataAmazonCache":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()

    @staticmethod
    def _now_iso() -> str:
        return datetime.now(timezone.utc).isoformat()

    @staticmethod
    def _normalize_query(query: str) -> str:
        return " ".join(query.strip().lower().split())

    def _query_key(self, query: str) -> str:
        """
        Include marketplace in the cache identity so amazon.com and amazon.de
        do not collide.
        """
        raw = f"{self.marketplace_url}|{self._normalize_query(query)}"
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    def _headers(self) -> dict[str, str]:
        if not self.api_key:
            raise RuntimeError(
                "Bright Data API token is not configured. Set it with:\n"
                'export BRIGHT_DATA_API_KEY="your_token_here"'
            )

        return {
            "Authorization": f"Bearer {self.api_key}",
            "Content-Type": "application/json",
        }

    def _create_tables(self) -> None:
        self.conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS snapshots (
                query_key TEXT NOT NULL,
                query TEXT NOT NULL,
                marketplace_url TEXT NOT NULL,
                pages_to_search INTEGER NOT NULL,
                snapshot_id TEXT,
                fetched_at TEXT NOT NULL,
                raw_json TEXT NOT NULL,
                PRIMARY KEY (query_key, pages_to_search)
            );

            CREATE TABLE IF NOT EXISTS items (
                query_key TEXT NOT NULL,
                query TEXT NOT NULL,
                marketplace_url TEXT NOT NULL,
                page INTEGER NOT NULL,
                item_index INTEGER NOT NULL,
                asin TEXT,
                product_url TEXT,
                raw_json TEXT NOT NULL,
                fetched_at TEXT NOT NULL,
                PRIMARY KEY (query_key, page, item_index)
            );

            CREATE INDEX IF NOT EXISTS idx_items_query_page
                ON items(query_key, page);

            CREATE INDEX IF NOT EXISTS idx_items_asin
                ON items(asin);

            CREATE TABLE IF NOT EXISTS cursors (
                query_key TEXT NOT NULL,
                page INTEGER NOT NULL,
                next_index INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (query_key, page)
            );
            """
        )
        self.conn.commit()

    # ------------------------------------------------------------------
    # Bright Data API
    # ------------------------------------------------------------------

    def _trigger_snapshot(
        self,
        query: str,
        pages_to_search: int,
    ) -> str:
        url = f"{API_BASE}/trigger"

        params = {
            "dataset_id": self.dataset_id,
            "format": "json",
            "uncompressed_webhook": "true",
        }

        payload = [
            {
                "keyword": query,
                "url": self.marketplace_url,
                "pages_to_search": pages_to_search,
            }
        ]

        with httpx.Client(timeout=30.0) as client:
            response = client.post(
                url,
                params=params,
                headers=self._headers(),
                json=payload,
            )
            response.raise_for_status()
            body = response.json()

        snapshot_id = body.get("snapshot_id")

        if not snapshot_id:
            raise RuntimeError(
                "Bright Data did not return a snapshot_id. "
                f"Response: {body!r}"
            )

        return str(snapshot_id)

    def _wait_until_ready(self, snapshot_id: str) -> None:
        """
        Poll Bright Data's progress endpoint until the snapshot is ready.
        """
        deadline = time.monotonic() + self.poll_timeout
        url = f"{API_BASE}/progress/{snapshot_id}"

        with httpx.Client(timeout=30.0) as client:
            while True:
                response = client.get(
                    url,
                    headers=self._headers(),
                )
                response.raise_for_status()

                body = response.json()
                status = str(body.get("status", "")).lower()

                if status == "ready":
                    return

                if status in {
                    "failed",
                    "error",
                    "cancelled",
                    "canceled",
                }:
                    raise RuntimeError(
                        f"Bright Data snapshot {snapshot_id} "
                        f"ended with status {status!r}: {body!r}"
                    )

                if time.monotonic() >= deadline:
                    raise TimeoutError(
                        f"Timed out after {self.poll_timeout:.0f}s "
                        f"waiting for Bright Data snapshot {snapshot_id}. "
                        f"Last status: {status!r}"
                    )

                time.sleep(self.poll_interval)

    def _download_snapshot(
        self,
        snapshot_id: str,
    ) -> list[dict[str, Any]]:
        url = f"{API_BASE}/snapshot/{snapshot_id}"

        with httpx.Client(timeout=60.0) as client:
            response = client.get(
                url,
                params={"format": "json"},
                headers=self._headers(),
            )
            response.raise_for_status()
            body = response.json()

        if isinstance(body, list):
            return [
                record
                for record in body
                if isinstance(record, dict)
            ]

        # Be defensive in case Bright Data wraps records in a future response.
        if isinstance(body, dict):
            for key in ("data", "results", "records"):
                value = body.get(key)
                if isinstance(value, list):
                    return [
                        record
                        for record in value
                        if isinstance(record, dict)
                    ]

        raise RuntimeError(
            "Unexpected Bright Data snapshot response shape: "
            f"{type(body).__name__}"
        )

    def _scrape(
        self,
        query: str,
        pages_to_search: int,
    ) -> tuple[str, list[dict[str, Any]]]:
        snapshot_id = self._trigger_snapshot(
            query=query,
            pages_to_search=pages_to_search,
        )

        self._wait_until_ready(snapshot_id)

        records = self._download_snapshot(snapshot_id)

        return snapshot_id, records

    # ------------------------------------------------------------------
    # Page detection / storage
    # ------------------------------------------------------------------

    @staticmethod
    def _record_url(record: dict[str, Any]) -> str | None:
        for key in (
            "url",
            "product_url",
            "link",
            "product_link",
        ):
            value = record.get(key)
            if isinstance(value, str) and value:
                return value

        return None

    @staticmethod
    def _record_asin(record: dict[str, Any]) -> str | None:
        value = (
            record.get("asin")
            or record.get("ASIN")
        )

        if value is None:
            return None

        value = str(value).strip()

        return value or None

    @classmethod
    def _infer_page(
        cls,
        record: dict[str, Any],
    ) -> int | None:
        """
        Prefer explicit page-like fields if Bright Data supplies one.
        Otherwise parse Amazon's `ref=sr_<page>_<position>` URL marker.
        """

        for key in (
            "page",
            "page_number",
            "search_page",
            "page_num",
        ):
            value = record.get(key)

            try:
                page = int(value)
            except (TypeError, ValueError):
                continue

            if page >= 1:
                return page

        product_url = cls._record_url(record)

        if product_url:
            for pattern in AMAZON_PAGE_PATTERNS:
                match = pattern.search(product_url)
                if match:
                    return int(match.group(1))

            # Also inspect URL query/path after percent-decoding is handled
            # by Bright Data in most JSON responses. urlparse is mostly here
            # to ensure malformed URLs do not crash the caller.
            try:
                parsed = urlparse(product_url)
                combined = f"{parsed.path}?{parsed.query}"

                for pattern in AMAZON_PAGE_PATTERNS:
                    match = pattern.search(combined)
                    if match:
                        return int(match.group(1))
            except ValueError:
                pass

        return None

    def _save_snapshot(
        self,
        query: str,
        pages_to_search: int,
        snapshot_id: str,
        records: list[dict[str, Any]],
    ) -> None:
        """
        Persist complete raw snapshot and rebuild page-level item cache.

        A scrape for N pages supersedes cached item records for pages 1..N.
        """
        query_key = self._query_key(query)
        fetched_at = self._now_iso()

        # Build page buckets while retaining source order.
        page_buckets: dict[int, list[dict[str, Any]]] = {
            p: [] for p in range(1, pages_to_search + 1)
        }

        unknown_page_records: list[dict[str, Any]] = []

        for record in records:
            page = self._infer_page(record)

            if page is not None and 1 <= page <= pages_to_search:
                page_buckets[page].append(record)
            else:
                unknown_page_records.append(record)

        # If only one page was requested, page attribution is unambiguous.
        if pages_to_search == 1:
            page_buckets[1].extend(unknown_page_records)
            unknown_page_records = []

        # For multi-page responses where Amazon's URL no longer exposes the
        # page marker, do not silently invent exact page membership. Preserve
        # those records on logical page 1 so no raw product data is lost.
        if unknown_page_records:
            page_buckets[1].extend(unknown_page_records)

        with self.conn:
            self.conn.execute(
                """
                INSERT INTO snapshots (
                    query_key,
                    query,
                    marketplace_url,
                    pages_to_search,
                    snapshot_id,
                    fetched_at,
                    raw_json
                )
                VALUES (?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(query_key, pages_to_search) DO UPDATE SET
                    query = excluded.query,
                    marketplace_url = excluded.marketplace_url,
                    snapshot_id = excluded.snapshot_id,
                    fetched_at = excluded.fetched_at,
                    raw_json = excluded.raw_json
                """,
                (
                    query_key,
                    query,
                    self.marketplace_url,
                    pages_to_search,
                    snapshot_id,
                    fetched_at,
                    json.dumps(records, ensure_ascii=False),
                ),
            )

            # This scrape contains fresh data for all requested pages.
            for page in range(1, pages_to_search + 1):
                self.conn.execute(
                    """
                    DELETE FROM items
                    WHERE query_key = ? AND page = ?
                    """,
                    (query_key, page),
                )

                for index, record in enumerate(page_buckets[page]):
                    self.conn.execute(
                        """
                        INSERT INTO items (
                            query_key,
                            query,
                            marketplace_url,
                            page,
                            item_index,
                            asin,
                            product_url,
                            raw_json,
                            fetched_at
                        )
                        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (
                            query_key,
                            query,
                            self.marketplace_url,
                            page,
                            index,
                            self._record_asin(record),
                            self._record_url(record),
                            json.dumps(record, ensure_ascii=False),
                            fetched_at,
                        ),
                    )

                self.conn.execute(
                    """
                    INSERT OR IGNORE INTO cursors (
                        query_key,
                        page,
                        next_index
                    )
                    VALUES (?, ?, 0)
                    """,
                    (query_key, page),
                )

    # ------------------------------------------------------------------
    # Cache freshness
    # ------------------------------------------------------------------

    def _page_fetched_at(
        self,
        query: str,
        page: int,
    ) -> datetime | None:
        query_key = self._query_key(query)

        # Legacy/item-based timestamp (DBs created before empty pages were
        # tracked), plus the latest successful snapshot covering this page.
        # A snapshot for N pages covers pages 1..N, so it counts for page p
        # only when pages_to_search >= p. Snapshot rows are written in the
        # same transaction as items, so failed fetches never appear here, and
        # a successful fetch with zero products still records freshness.
        row = self.conn.execute(
            """
            SELECT MAX(fetched_at) AS fetched_at FROM (
                SELECT fetched_at FROM items
                WHERE query_key = ? AND page = ?
                UNION ALL
                SELECT fetched_at FROM snapshots
                WHERE query_key = ? AND pages_to_search >= ?
            )
            """,
            (query_key, page, query_key, page),
        ).fetchone()

        if row is None or row["fetched_at"] is None:
            return None

        fetched_at = datetime.fromisoformat(row["fetched_at"])

        if fetched_at.tzinfo is None:
            fetched_at = fetched_at.replace(tzinfo=timezone.utc)

        return fetched_at

    def _page_is_fresh(
        self,
        query: str,
        page: int,
    ) -> bool:
        fetched_at = self._page_fetched_at(query, page)

        if fetched_at is None:
            return False

        return (
            datetime.now(timezone.utc) - fetched_at
            <= self.ttl
        )

    def ensure_page(
        self,
        query: str,
        page: int = 1,
        *,
        force_refresh: bool = False,
    ) -> None:
        """
        Ensure requested page exists in the cache.

        Bright Data's keyword input uses `pages_to_search`, so requesting page 3
        means scraping pages 1 through 3 when a fresh page 3 is unavailable.
        """
        if page < 1:
            raise ValueError("page must be >= 1")

        if (
            not force_refresh
            and self._page_is_fresh(query, page)
        ):
            return

        snapshot_id, records = self._scrape(
            query=query,
            pages_to_search=page,
        )

        self._save_snapshot(
            query=query,
            pages_to_search=page,
            snapshot_id=snapshot_id,
            records=records,
        )

    # ------------------------------------------------------------------
    # Public item-by-item interface
    # ------------------------------------------------------------------

    def get_item(
        self,
        query: str,
        *,
        page: int = 1,
        index: int = 0,
        force_refresh: bool = False,
    ) -> CachedItem | None:
        if index < 0:
            raise ValueError("index must be >= 0")

        self.ensure_page(
            query=query,
            page=page,
            force_refresh=force_refresh,
        )

        query_key = self._query_key(query)

        row = self.conn.execute(
            """
            SELECT raw_json
            FROM items
            WHERE query_key = ?
              AND page = ?
              AND item_index = ?
            """,
            (query_key, page, index),
        ).fetchone()

        if row is None:
            return None

        return CachedItem(
            query=query,
            page=page,
            index=index,
            data=json.loads(row["raw_json"]),
        )

    def get_next_item(
        self,
        query: str,
        *,
        page: int = 1,
        force_refresh: bool = False,
    ) -> CachedItem | None:
        """
        Return exactly one item and advance the persistent cursor.

        Each query/page has an independent cursor.
        """
        self.ensure_page(
            query=query,
            page=page,
            force_refresh=force_refresh,
        )

        query_key = self._query_key(query)

        row = self.conn.execute(
            """
            SELECT next_index
            FROM cursors
            WHERE query_key = ? AND page = ?
            """,
            (query_key, page),
        ).fetchone()

        next_index = (
            0 if row is None
            else int(row["next_index"])
        )

        item = self.get_item(
            query=query,
            page=page,
            index=next_index,
            force_refresh=False,
        )

        if item is None:
            return None

        with self.conn:
            self.conn.execute(
                """
                INSERT INTO cursors (
                    query_key,
                    page,
                    next_index
                )
                VALUES (?, ?, ?)
                ON CONFLICT(query_key, page) DO UPDATE SET
                    next_index = excluded.next_index
                """,
                (
                    query_key,
                    page,
                    next_index + 1,
                ),
            )

        return item

    def reset_cursor(
        self,
        query: str,
        *,
        page: int = 1,
    ) -> None:
        query_key = self._query_key(query)

        with self.conn:
            self.conn.execute(
                """
                INSERT INTO cursors (
                    query_key,
                    page,
                    next_index
                )
                VALUES (?, ?, 0)
                ON CONFLICT(query_key, page) DO UPDATE SET
                    next_index = 0
                """,
                (query_key, page),
            )

    def item_count(
        self,
        query: str,
        *,
        page: int = 1,
    ) -> int:
        query_key = self._query_key(query)

        row = self.conn.execute(
            """
            SELECT COUNT(*) AS count
            FROM items
            WHERE query_key = ? AND page = ?
            """,
            (query_key, page),
        ).fetchone()

        return int(row["count"])

    def list_cached_pages(
        self,
        query: str,
    ) -> list[int]:
        query_key = self._query_key(query)

        rows = self.conn.execute(
            """
            SELECT DISTINCT page
            FROM items
            WHERE query_key = ?
            ORDER BY page
            """,
            (query_key,),
        ).fetchall()

        return [
            int(row["page"])
            for row in rows
        ]

    def get_cached_snapshot(
        self,
        query: str,
        *,
        pages_to_search: int,
    ) -> list[dict[str, Any]] | None:
        """
        Return the complete raw cached Bright Data snapshot without making
        an API call.
        """
        query_key = self._query_key(query)

        row = self.conn.execute(
            """
            SELECT raw_json
            FROM snapshots
            WHERE query_key = ?
              AND pages_to_search = ?
            """,
            (query_key, pages_to_search),
        ).fetchone()

        if row is None:
            return None

        value = json.loads(row["raw_json"])

        return (
            value
            if isinstance(value, list)
            else None
        )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Cache Bright Data Amazon keyword-search results "
            "and return one product at a time."
        )
    )

    parser.add_argument(
        "query",
        help='Amazon search query, e.g. "protein bars"',
    )

    parser.add_argument(
        "--page",
        type=int,
        default=1,
        help=(
            "Amazon results page to read. Bright Data fetches "
            "pages 1..N when page N is not cached."
        ),
    )

    parser.add_argument(
        "--index",
        type=int,
        default=None,
        help=(
            "Return this exact zero-based item index instead of "
            "using the persistent cursor."
        ),
    )

    parser.add_argument(
        "--refresh",
        action="store_true",
        help="Force a new Bright Data scrape.",
    )

    parser.add_argument(
        "--reset",
        action="store_true",
        help=(
            "Reset the persistent cursor for this query/page "
            "before reading."
        ),
    )

    parser.add_argument(
        "--db",
        default=DEFAULT_DB,
        help="SQLite cache path.",
    )

    parser.add_argument(
        "--ttl-hours",
        type=float,
        default=168.0,
        help="Cache lifetime in hours (default: 168 = 7 days).",
    )

    parser.add_argument(
        "--marketplace",
        default=None,
        help=(
            "Amazon marketplace base URL, e.g. "
            "https://www.amazon.com or https://www.amazon.de"
        ),
    )

    parser.add_argument(
        "--dataset-id",
        default=None,
        help=(
            "Bright Data keyword-scraper dataset ID. "
            "Defaults to the current Amazon keyword dataset."
        ),
    )

    parser.add_argument(
        "--poll-interval",
        type=float,
        default=5.0,
        help="Seconds between Bright Data progress checks.",
    )

    parser.add_argument(
        "--poll-timeout",
        type=float,
        default=300.0,
        help="Maximum seconds to wait for a snapshot.",
    )

    return parser


def main() -> int:
    args = build_parser().parse_args()

    try:
        with BrightDataAmazonCache(
            db_path=args.db,
            ttl_hours=args.ttl_hours,
            dataset_id=args.dataset_id,
            marketplace_url=args.marketplace,
            poll_interval=args.poll_interval,
            poll_timeout=args.poll_timeout,
        ) as cache:

            if args.reset:
                cache.reset_cursor(
                    args.query,
                    page=args.page,
                )

            if args.index is None:
                item = cache.get_next_item(
                    args.query,
                    page=args.page,
                    force_refresh=args.refresh,
                )
            else:
                item = cache.get_item(
                    args.query,
                    page=args.page,
                    index=args.index,
                    force_refresh=args.refresh,
                )

            if item is None:
                count = cache.item_count(
                    args.query,
                    page=args.page,
                )

                print(
                    f"No item available for query={args.query!r}, "
                    f"page={args.page}. "
                    f"Cached items on page: {count}"
                )
                return 1

            print(
                json.dumps(
                    {
                        "query": item.query,
                        "page": item.page,
                        "index": item.index,
                        "item": item.data,
                    },
                    indent=2,
                    ensure_ascii=False,
                )
            )

            return 0

    except httpx.HTTPStatusError as exc:
        body = exc.response.text

        print(
            f"Bright Data returned HTTP "
            f"{exc.response.status_code}: {body}",
            file=os.sys.stderr,
        )
        return 2

    except httpx.HTTPError as exc:
        print(
            f"Could not reach Bright Data: {exc}",
            file=os.sys.stderr,
        )
        return 3

    except Exception as exc:
        print(
            f"Error: {exc}",
            file=os.sys.stderr,
        )
        return 4


if __name__ == "__main__":
    raise SystemExit(main())
