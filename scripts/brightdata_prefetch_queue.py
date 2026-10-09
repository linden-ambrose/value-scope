#!/usr/bin/env python3
"""
brightdata_prefetch_queue.py

Persistent FILO/LIFO request queue for Bright Data Amazon searches.

Behavior
--------
- Accepts one search query at a time.
- Pushes each query to the top of a persistent queue.
- Keeps previous queries in the queue.
- De-duplicates repeated queries by moving them back to the top.
- Holds at most 200 unique queries.
- Pre-caches the first 5 Amazon search-result pages for the new query.
- Reuses the cache logic in brightdata_amazon_cache.py.
- Queue survives program restarts because it is stored in SQLite.

Put this file beside:
    brightdata_amazon_cache.py

Example
-------
    python brightdata_prefetch_queue.py "protein bars"
    python brightdata_prefetch_queue.py "greek yogurt"
    python brightdata_prefetch_queue.py "creatine"

Inspect queue:
    python brightdata_prefetch_queue.py --list

Show top 20:
    python brightdata_prefetch_queue.py --list --limit 20

Force-refresh first 5 pages for a query:
    python brightdata_prefetch_queue.py "protein bars" --refresh

Re-cache all currently stored queue entries that are stale/missing:
    python brightdata_prefetch_queue.py --prefetch-all
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import sys
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from pathlib import Path
from dotenv import load_dotenv
load_dotenv()

from brightdata_amazon_cache import BrightDataAmazonCache


PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_QUEUE_DB = PROJECT_ROOT / ".cache" / "brightdata_request_queue.sqlite3"
DEFAULT_INFO_DB = PROJECT_ROOT / ".cache" / "brightdata_amazon.sqlite3"
DEFAULT_PAGES = 5
MAX_QUEUE_ITEMS = 200


@dataclass
class QueueEntry:
    query: str
    last_requested_at: str
    request_count: int


class RequestQueue:
    """
    Persistent FILO/LIFO queue.

    Most recently requested query is at the top.
    Re-requesting a query moves it back to the top rather than creating
    a duplicate entry.
    """

    def __init__(
        self,
        db_path: str | Path = DEFAULT_QUEUE_DB,
        max_items: int = MAX_QUEUE_ITEMS,
    ) -> None:
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.max_items = max_items

        self.conn = sqlite3.connect(self.db_path)
        self.conn.row_factory = sqlite3.Row

        self._create_tables()

    def close(self) -> None:
        self.conn.close()

    def __enter__(self) -> "RequestQueue":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()

    @staticmethod
    def _normalize_query(query: str) -> str:
        return " ".join(query.strip().split())

    @staticmethod
    def _now_iso() -> str:
        return datetime.now(timezone.utc).isoformat()

    def _create_tables(self) -> None:
        self.conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS request_queue (
                query_key TEXT PRIMARY KEY,
                query TEXT NOT NULL,
                last_requested_at TEXT NOT NULL,
                request_count INTEGER NOT NULL DEFAULT 1,
                sequence INTEGER NOT NULL UNIQUE
            );

            CREATE TABLE IF NOT EXISTS queue_meta (
                key TEXT PRIMARY KEY,
                value INTEGER NOT NULL
            );

            INSERT OR IGNORE INTO queue_meta (key, value)
            VALUES ('next_sequence', 1);
            """
        )
        self.conn.commit()

    @staticmethod
    def _query_key(query: str) -> str:
        # Case-insensitive queue identity while preserving original display text.
        return " ".join(query.strip().lower().split())

    def _next_sequence(self) -> int:
        row = self.conn.execute(
            """
            SELECT value
            FROM queue_meta
            WHERE key = 'next_sequence'
            """
        ).fetchone()

        sequence = int(row["value"])

        self.conn.execute(
            """
            UPDATE queue_meta
            SET value = ?
            WHERE key = 'next_sequence'
            """,
            (sequence + 1,),
        )

        return sequence

    def push(self, query: str) -> QueueEntry:
        """
        Push a query onto the FILO stack.

        If already present, update its timestamp/count and move it to the top.
        """
        query = self._normalize_query(query)

        if not query:
            raise ValueError("query cannot be empty")

        query_key = self._query_key(query)
        now = self._now_iso()

        with self.conn:
            existing = self.conn.execute(
                """
                SELECT request_count
                FROM request_queue
                WHERE query_key = ?
                """,
                (query_key,),
            ).fetchone()

            sequence = self._next_sequence()

            if existing is None:
                request_count = 1

                self.conn.execute(
                    """
                    INSERT INTO request_queue (
                        query_key,
                        query,
                        last_requested_at,
                        request_count,
                        sequence
                    )
                    VALUES (?, ?, ?, ?, ?)
                    """,
                    (
                        query_key,
                        query,
                        now,
                        request_count,
                        sequence,
                    ),
                )

            else:
                request_count = int(existing["request_count"]) + 1

                self.conn.execute(
                    """
                    UPDATE request_queue
                    SET query = ?,
                        last_requested_at = ?,
                        request_count = ?,
                        sequence = ?
                    WHERE query_key = ?
                    """,
                    (
                        query,
                        now,
                        request_count,
                        sequence,
                        query_key,
                    ),
                )

            self._trim_locked()

        return QueueEntry(
            query=query,
            last_requested_at=now,
            request_count=request_count,
        )

    def _trim_locked(self) -> None:
        """
        Keep only the newest max_items entries.

        Must be called inside a transaction.
        """
        self.conn.execute(
            """
            DELETE FROM request_queue
            WHERE query_key IN (
                SELECT query_key
                FROM request_queue
                ORDER BY sequence DESC
                LIMIT -1 OFFSET ?
            )
            """,
            (self.max_items,),
        )

    def entries(
        self,
        limit: int | None = None,
    ) -> list[QueueEntry]:
        sql = """
            SELECT query, last_requested_at, request_count
            FROM request_queue
            ORDER BY sequence DESC
        """

        params: tuple[int, ...] = ()

        if limit is not None:
            sql += " LIMIT ?"
            params = (limit,)

        rows = self.conn.execute(sql, params).fetchall()

        return [
            QueueEntry(
                query=row["query"],
                last_requested_at=row["last_requested_at"],
                request_count=int(row["request_count"]),
            )
            for row in rows
        ]

    def count(self) -> int:
        row = self.conn.execute(
            "SELECT COUNT(*) AS count FROM request_queue"
        ).fetchone()

        return int(row["count"])

    def peek(self) -> QueueEntry | None:
        rows = self.entries(limit=1)
        return rows[0] if rows else None

    def pop(self) -> QueueEntry | None:
        """
        Remove and return the newest queue item.

        This is provided because FILO behaves like a stack, although normal
        request handling only needs push().
        """
        row = self.conn.execute(
            """
            SELECT query_key, query, last_requested_at, request_count
            FROM request_queue
            ORDER BY sequence DESC
            LIMIT 1
            """
        ).fetchone()

        if row is None:
            return None

        with self.conn:
            self.conn.execute(
                """
                DELETE FROM request_queue
                WHERE query_key = ?
                """,
                (row["query_key"],),
            )

        return QueueEntry(
            query=row["query"],
            last_requested_at=row["last_requested_at"],
            request_count=int(row["request_count"]),
        )


def prefetch_query(
    query: str,
    *,
    info_db: str | Path = DEFAULT_INFO_DB,
    pages: int = DEFAULT_PAGES,
    ttl_hours: float = 168.0,
    refresh: bool = False,
    marketplace: str | None = None,
) -> dict:
    """
    Ensure the first N result pages for a query are in the information cache.

    BrightDataAmazonCache.ensure_page(query, page=N) requests pages 1..N
    when the requested final page is not already fresh.
    """
    with BrightDataAmazonCache(
        db_path=info_db,
        ttl_hours=ttl_hours,
        marketplace_url=marketplace,
    ) as cache:
        cache.ensure_page(
            query=query,
            page=pages,
            force_refresh=refresh,
        )

        page_counts = {
            page: cache.item_count(query, page=page)
            for page in range(1, pages + 1)
        }

        return {
            "query": query,
            "pages_cached": pages,
            "page_counts": page_counts,
            "cached_pages": cache.list_cached_pages(query),
        }


def prefetch_all(
    queue: RequestQueue,
    *,
    info_db: str | Path,
    pages: int,
    ttl_hours: float,
    refresh: bool,
    marketplace: str | None,
) -> list[dict]:
    """
    Walk the queue newest-to-oldest and ensure each query has pages 1..N cached.

    Because the information cache honors TTL, this does not create a Bright
    Data request for entries whose requested final page is still fresh unless
    refresh=True.
    """
    results: list[dict] = []

    for entry in queue.entries():
        try:
            result = prefetch_query(
                entry.query,
                info_db=info_db,
                pages=pages,
                ttl_hours=ttl_hours,
                refresh=refresh,
                marketplace=marketplace,
            )

            results.append(
                {
                    "ok": True,
                    **result,
                }
            )

        except Exception as exc:
            results.append(
                {
                    "ok": False,
                    "query": entry.query,
                    "error": str(exc),
                }
            )

    return results


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Maintain a persistent 200-item FILO Amazon search queue and "
            "cache the first five Bright Data result pages for each request."
        )
    )

    parser.add_argument(
        "query",
        nargs="?",
        help='New Amazon search query, e.g. "protein bars"',
    )

    parser.add_argument(
        "--pages",
        type=int,
        default=DEFAULT_PAGES,
        help="Number of initial pages to cache (default: 5).",
    )

    parser.add_argument(
        "--refresh",
        action="store_true",
        help="Force a fresh Bright Data scrape even if cache is fresh.",
    )

    parser.add_argument(
        "--list",
        action="store_true",
        help="Print the stored queue newest-first.",
    )

    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="Limit the number of queue entries shown by --list.",
    )

    parser.add_argument(
        "--prefetch-all",
        action="store_true",
        help=(
            "Ensure all stored queue queries have their first N pages cached."
        ),
    )

    parser.add_argument(
        "--pop",
        action="store_true",
        help="Remove and print the newest item in the FILO queue.",
    )

    parser.add_argument(
        "--queue-db",
        default=DEFAULT_QUEUE_DB,
        help="Path to persistent request-queue SQLite database.",
    )

    parser.add_argument(
        "--info-db",
        default=DEFAULT_INFO_DB,
        help="Path to Bright Data information-cache SQLite database.",
    )

    parser.add_argument(
        "--ttl-hours",
        type=float,
        default=168.0,
        help="Information-cache lifetime in hours (default: 168).",
    )

    parser.add_argument(
        "--marketplace",
        default=None,
        help=(
            "Amazon marketplace base URL, e.g. https://www.amazon.com "
            "or https://www.amazon.de"
        ),
    )

    return parser


def main() -> int:
    args = build_parser().parse_args()

    if args.pages < 1:
        print("--pages must be >= 1", file=sys.stderr)
        return 2

    if args.pages > 5:
        print(
            "This queue manager is intended to cache the first 5 pages. "
            "Use --pages 1 through 5.",
            file=sys.stderr,
        )
        return 2

    try:
        with RequestQueue(
            db_path=args.queue_db,
            max_items=MAX_QUEUE_ITEMS,
        ) as queue:

            # Push first so the request is remembered even if Bright Data fails.
            pushed = None

            if args.query:
                pushed = queue.push(args.query)

                cache_status = prefetch_query(
                    pushed.query,
                    info_db=args.info_db,
                    pages=args.pages,
                    ttl_hours=args.ttl_hours,
                    refresh=args.refresh,
                    marketplace=args.marketplace,
                )

                print(
                    json.dumps(
                        {
                            "queue": {
                                "pushed": asdict(pushed),
                                "size": queue.count(),
                                "max_size": MAX_QUEUE_ITEMS,
                                "ordering": "FILO",
                            },
                            "cache": cache_status,
                        },
                        indent=2,
                    )
                )

            if args.prefetch_all:
                results = prefetch_all(
                    queue,
                    info_db=args.info_db,
                    pages=args.pages,
                    ttl_hours=args.ttl_hours,
                    refresh=args.refresh,
                    marketplace=args.marketplace,
                )

                print(
                    json.dumps(
                        {
                            "queue_size": queue.count(),
                            "prefetch_results": results,
                        },
                        indent=2,
                    )
                )

            if args.pop:
                popped = queue.pop()

                print(
                    json.dumps(
                        None if popped is None else asdict(popped),
                        indent=2,
                    )
                )

            if args.list:
                items = queue.entries(limit=args.limit)

                print(
                    json.dumps(
                        {
                            "size": queue.count(),
                            "max_size": MAX_QUEUE_ITEMS,
                            "ordering": "FILO",
                            "items": [
                                asdict(item)
                                for item in items
                            ],
                        },
                        indent=2,
                    )
                )

            if (
                not args.query
                and not args.prefetch_all
                and not args.pop
                and not args.list
            ):
                build_parser().print_help()
                return 2

            return 0

    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
