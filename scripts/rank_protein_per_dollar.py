#!/usr/bin/env python3
from __future__ import annotations

import argparse
import json
import math
import re
import sqlite3
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any

try:
    from dotenv import load_dotenv
    load_dotenv()
except ImportError:
    pass

from brightdata_amazon_cache import BrightDataAmazonCache
from nutrition_cache_enricher import AmazonCacheItem, NutritionEnricher, NutritionMatch

PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DB = PROJECT_ROOT / ".cache" / "brightdata_amazon.sqlite3"
PAGES = 3


@dataclass
class RankedProduct:
    asin: str | None
    title: str
    price: float
    protein_g: float
    protein_per_dollar: float
    source: str | None
    match_score: float | None
    product_url: str | None
    image_url: str | None
    page: int


def parse_number(value: Any) -> float | None:
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        value = float(value)
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        for key in ("value", "amount", "price", "current_price", "final_price"):
            if key in value:
                result = parse_number(value[key])
                if result is not None:
                    return result
        return None

    match = re.search(r"\d+(?:\.\d+)?", str(value).replace(",", ""))
    return float(match.group(0)) if match else None


def extract_price(data: dict[str, Any]) -> float | None:
    keys = (
        "final_price",
        "current_price",
        "price",
        "buybox_price",
        "buy_box_price",
        "discounted_price",
        "sale_price",
    )

    for key in keys:
        if key in data:
            value = parse_number(data[key])
            if value is not None and value > 0:
                return value

    for container_key in ("pricing", "price_data", "buybox", "buy_box", "offer", "offers"):
        container = data.get(container_key)

        if isinstance(container, dict):
            for key in keys:
                if key in container:
                    value = parse_number(container[key])
                    if value is not None and value > 0:
                        return value

        if isinstance(container, list):
            for row in container:
                if not isinstance(row, dict):
                    continue
                for key in keys:
                    if key in row:
                        value = parse_number(row[key])
                        if value is not None and value > 0:
                            return value

    return None


def extract_image(data: dict[str, Any]) -> str | None:
    for key in (
        "image",
        "image_url",
        "main_image",
        "thumbnail",
        "thumbnail_url",
        "product_image",
        "product_image_url",
    ):
        value = data.get(key)
        if isinstance(value, str) and value.startswith(("http://", "https://")):
            return value
        if isinstance(value, dict):
            for nested in ("url", "src", "large", "medium", "small"):
                url = value.get(nested)
                if isinstance(url, str) and url.startswith(("http://", "https://")):
                    return url

    images = data.get("images")
    if isinstance(images, list):
        for value in images:
            if isinstance(value, str) and value.startswith(("http://", "https://")):
                return value
            if isinstance(value, dict):
                for nested in ("url", "src", "large", "medium", "small"):
                    url = value.get(nested)
                    if isinstance(url, str) and url.startswith(("http://", "https://")):
                        return url

    return None


def product_title(data: dict[str, Any]) -> str:
    for key in ("title", "name", "product_name", "product_title", "item_name"):
        value = data.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return "(untitled)"


def load_query_items(db_path: Path, query: str) -> list[AmazonCacheItem]:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row

    rows = conn.execute(
        """
        SELECT query, page, item_index, asin, product_url, raw_json
        FROM items
        WHERE lower(trim(query)) = lower(trim(?))
          AND page BETWEEN 1 AND ?
        ORDER BY page, item_index
        """,
        (query, PAGES),
    ).fetchall()
    conn.close()

    output = []
    seen = set()

    for row in rows:
        try:
            data = json.loads(row["raw_json"])
        except Exception:
            continue

        item_key = NutritionEnricher._item_key(
            asin=row["asin"],
            product_url=row["product_url"],
            data=data,
            query=row["query"],
            page=int(row["page"]),
            item_index=int(row["item_index"]),
        )

        if item_key in seen:
            continue
        seen.add(item_key)

        output.append(
            AmazonCacheItem(
                item_key=item_key,
                query=row["query"],
                page=int(row["page"]),
                item_index=int(row["item_index"]),
                asin=row["asin"],
                product_url=row["product_url"],
                data=data,
            )
        )

    return output


def enrich_missing_nutrition(
    db_path: Path,
    items: list[AmazonCacheItem],
    *,
    retry_unmatched: bool,
    verbose: bool,
) -> None:
    with NutritionEnricher(db_path=db_path) as enricher:
        for i, item in enumerate(items, start=1):
            if enricher.already_processed(
                item.item_key,
                retry_unmatched=retry_unmatched,
            ):
                if verbose:
                    print(f"[{i}/{len(items)}] cached  | {product_title(item.data)}")
                continue

            try:
                result = enricher.process_item(item)
            except Exception as exc:
                result = NutritionMatch(
                    status="error",
                    barcode=enricher._find_barcode(item.data),
                    error_message=f"{type(exc).__name__}: {exc}",
                )

            enricher.save_result(item, result)

            if verbose:
                score = (
                    ""
                    if result.match_score is None
                    else f" score={result.match_score:.1f}"
                )
                print(
                    f"[{i}/{len(items)}] {result.status:<8} "
                    f"{result.source or '-'}{score} | {product_title(item.data)}"
                )


def rank_items(db_path: Path, items: list[AmazonCacheItem]) -> list[RankedProduct]:
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row

    ranked = []

    for item in items:
        price = extract_price(item.data)
        if price is None or price <= 0:
            continue

        nutrition = conn.execute(
            """
            SELECT protein_g, source, match_score, status
            FROM nutrition_enrichment
            WHERE item_key = ?
            """,
            (item.item_key,),
        ).fetchone()

        if nutrition is None or nutrition["status"] != "matched":
            continue

        protein = nutrition["protein_g"]
        if protein is None:
            continue

        protein = float(protein)
        if protein <= 0:
            continue

        ranked.append(
            RankedProduct(
                asin=item.asin,
                title=product_title(item.data),
                price=float(price),
                protein_g=protein,
                protein_per_dollar=protein / float(price),
                source=nutrition["source"],
                match_score=(
                    None if nutrition["match_score"] is None
                    else float(nutrition["match_score"])
                ),
                product_url=item.product_url,
                image_url=extract_image(item.data),
                page=item.page,
            )
        )

    conn.close()
    ranked.sort(key=lambda x: x.protein_per_dollar, reverse=True)
    return ranked


def main() -> int:
    parser = argparse.ArgumentParser(
        description=(
            "Cache the first 3 Amazon result pages, enrich nutrition, "
            "and rank products by protein per dollar."
        )
    )
    parser.add_argument("query", help='Search query, e.g. "protein powder"')
    parser.add_argument("--limit", type=int, default=20)
    parser.add_argument("--db", default=DEFAULT_DB)
    parser.add_argument("--refresh-amazon", action="store_true")
    parser.add_argument("--retry-unmatched", action="store_true")
    parser.add_argument("--verbose", action="store_true")
    args = parser.parse_args()

    db_path = Path(args.db)

    try:
        print(f'Caching Amazon pages 1-{PAGES} for "{args.query}"...')

        with BrightDataAmazonCache(db_path=db_path) as cache:
            cache.ensure_page(
                query=args.query,
                page=PAGES,
                force_refresh=args.refresh_amazon,
            )

            for page in range(1, PAGES + 1):
                print(
                    f"  page {page}: "
                    f"{cache.item_count(args.query, page=page)} cached items"
                )

        items = load_query_items(db_path, args.query)

        if not items:
            print("No cached products found for this query.", file=sys.stderr)
            return 1

        print(f"Unique products across first 3 pages: {len(items)}")
        print("Populating missing nutrition data...")

        enrich_missing_nutrition(
            db_path,
            items,
            retry_unmatched=args.retry_unmatched,
            verbose=args.verbose,
        )

        ranked = rank_items(db_path, items)

        print()
        print(f'Protein-per-dollar ranking for "{args.query}"')
        print(
            "NOTE: score = cached protein_g / Amazon price. "
            "The nutrition value may be per serving or standardized source basis, "
            "not necessarily total protein in the entire package."
        )
        print()

        if not ranked:
            print("No products had both a usable price and matched protein data.")
            return 0

        print(
            f"{'#':>3}  {'Protein/$':>10}  {'Protein':>9}  "
            f"{'Price':>8}  {'Match':>7}  Product"
        )
        print("-" * 110)

        for rank, product in enumerate(ranked[: args.limit], start=1):
            match = (
                "-"
                if product.match_score is None
                else f"{product.match_score:.0f}%"
            )

            print(
                f"{rank:>3}  "
                f"{product.protein_per_dollar:>10.3f}  "
                f"{product.protein_g:>7.1f} g  "
                f"${product.price:>7.2f}  "
                f"{match:>7}  "
                f"{product.title}"
            )

            print(
                f"     ASIN={product.asin or '-'} "
                f"| page={product.page} "
                f"| nutrition={product.source or '-'}"
            )

            if product.product_url:
                print(f"     URL: {product.product_url}")

            if product.image_url:
                print(f"     Image: {product.image_url}")

            print()

        return 0

    except KeyboardInterrupt:
        print("\nInterrupted.", file=sys.stderr)
        return 130
    except Exception as exc:
        print(f"Error: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
