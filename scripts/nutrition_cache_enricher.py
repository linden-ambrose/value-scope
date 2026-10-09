#!/usr/bin/env python3
"""
nutrition_cache_enricher.py

Scans the existing Bright Data Amazon SQLite cache and enriches every cached
product with nutrition data.

Primary source:
    USDA FoodData Central (Branded foods)

Fallback:
    Open Food Facts

Important behavior
------------------
- Processes the FULL existing Bright Data cache by default.
- Does NOT re-fetch Bright Data.
- Does NOT overwrite products that already have a saved nutrition enrichment.
- Stores nutrition in a separate `nutrition_enrichment` table in the SAME
  SQLite database, so Bright Data refreshes do not destroy nutrition matches.
- De-duplicates the same ASIN across multiple queries/pages.
- Tries exact barcode/GTIN matching first when a barcode is available.
- Otherwise performs fuzzy title/brand matching.
- Checks the Bright Data record itself first for already-structured nutrition.
- Supports resumable runs: stop it and run it again later.
- Stores match source, score, source ID, raw source payload, and normalized
  nutrient fields.

Expected Bright Data cache schema
---------------------------------
This is compatible with brightdata_amazon_cache.py created earlier, whose
`items` table includes:
    query, page, item_index, asin, product_url, raw_json

Environment
-----------
USDA:
    export FOODDATA_API_KEY="your_usda_key"

If FOODDATA_API_KEY is not set, the script falls back to USDA's DEMO_KEY.
That is fine for a tiny test but not for a full cache.

Open Food Facts recommends identifying your application. Optional:
    export OFF_USER_AGENT="ValueScope/0.1 (your-email@example.com)"

Dependencies:
    uv add httpx

Typical usage
-------------
Enrich everything not already processed:

    python nutrition_cache_enricher.py

Only process at most 25 new products:

    python nutrition_cache_enricher.py --max-items 25

Retry products previously marked no_match/error:

    python nutrition_cache_enricher.py --retry-unmatched

Ignore Open Food Facts and use USDA only:

    python nutrition_cache_enricher.py --no-open-food-facts

Inspect current enrichment statistics:

    python nutrition_cache_enricher.py --stats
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
import sys
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from difflib import SequenceMatcher
from pathlib import Path
from typing import Any, Iterable

import httpx


PROJECT_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_DB = PROJECT_ROOT / ".cache" / "brightdata_amazon.sqlite3"

USDA_SEARCH_URL = "https://api.nal.usda.gov/fdc/v1/foods/search"
USDA_FOOD_URL = "https://api.nal.usda.gov/fdc/v1/food/{fdc_id}"

OFF_PRODUCT_URL = "https://world.openfoodfacts.org/api/v2/product/{barcode}.json"
OFF_SEARCH_URL = "https://world.openfoodfacts.org/cgi/search.pl"

DEFAULT_OFF_USER_AGENT = "ValueScope/0.1 (local-development)"

# USDA nutrient IDs used by FoodData Central.
USDA_NUTRIENT_IDS = {
    "calories": {1008, 2047, 2048},
    "protein_g": {1003},
    "fat_g": {1004},
    "carbs_g": {1005},
    "fiber_g": {1079},
    "sugar_g": {2000, 1063},
    "sodium_mg": {1093},
}

TITLE_KEYS = (
    "title",
    "name",
    "product_name",
    "product_title",
    "item_name",
)

BRAND_KEYS = (
    "brand",
    "brand_name",
    "brandName",
    "manufacturer",
)

BARCODE_KEYS = (
    "gtin",
    "gtin13",
    "gtin14",
    "gtin_upc",
    "gtinUpc",
    "upc",
    "upc_a",
    "upcA",
    "ean",
    "ean13",
    "barcode",
    "product_code",
)

NUTRITION_CONTAINER_KEYS = (
    "nutrition",
    "nutrition_facts",
    "nutritionFacts",
    "nutrients",
    "nutritional_information",
    "nutritionalInformation",
)

STOP_WORDS = {
    "amazon",
    "new",
    "pack",
    "count",
    "ct",
    "oz",
    "ounce",
    "ounces",
    "lb",
    "lbs",
    "pound",
    "pounds",
    "fl",
    "fluid",
    "size",
    "variety",
    "bundle",
}

_NUMBER_RE = re.compile(r"\d+(?:\.\d+)?")
_NON_ALNUM_RE = re.compile(r"[^a-z0-9]+")
_BARCODE_RE = re.compile(r"^\d{8,14}$")


@dataclass
class AmazonCacheItem:
    item_key: str
    query: str
    page: int
    item_index: int
    asin: str | None
    product_url: str | None
    data: dict[str, Any]


@dataclass
class NutritionMatch:
    status: str
    source: str | None = None
    source_id: str | None = None
    matched_name: str | None = None
    matched_brand: str | None = None
    match_score: float | None = None
    barcode: str | None = None
    serving_size: float | None = None
    serving_unit: str | None = None
    household_serving: str | None = None
    calories: float | None = None
    protein_g: float | None = None
    carbs_g: float | None = None
    fat_g: float | None = None
    fiber_g: float | None = None
    sugar_g: float | None = None
    sodium_mg: float | None = None
    ingredients: str | None = None
    raw_source: dict[str, Any] | None = None
    error_message: str | None = None


class NutritionEnricher:
    def __init__(
        self,
        db_path: str | Path = DEFAULT_DB,
        *,
        usda_api_key: str | None = None,
        use_open_food_facts: bool = True,
        min_match_score: float = 72.0,
        request_timeout: float = 30.0,
        off_delay: float = 6.2,
    ) -> None:
        self.db_path = Path(db_path)
        self.usda_api_key = (
            usda_api_key
            or os.getenv("FOODDATA_API_KEY")
            or "DEMO_KEY"
        )
        self.use_open_food_facts = use_open_food_facts
        self.min_match_score = min_match_score
        self.request_timeout = request_timeout
        self.off_delay = off_delay
        self.off_user_agent = os.getenv(
            "OFF_USER_AGENT",
            DEFAULT_OFF_USER_AGENT,
        )

        if not self.db_path.exists():
            raise FileNotFoundError(
                f"Bright Data cache not found: {self.db_path}"
            )

        self.conn = sqlite3.connect(self.db_path)
        self.conn.row_factory = sqlite3.Row

        self.http = httpx.Client(
            timeout=self.request_timeout,
            follow_redirects=True,
        )

        self._last_off_request = 0.0

        self._validate_cache()
        self._create_enrichment_table()

    def close(self) -> None:
        self.http.close()
        self.conn.close()

    def __enter__(self) -> "NutritionEnricher":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()

    @staticmethod
    def _now_iso() -> str:
        return datetime.now(timezone.utc).isoformat()

    def _validate_cache(self) -> None:
        row = self.conn.execute(
            """
            SELECT name
            FROM sqlite_master
            WHERE type = 'table' AND name = 'items'
            """
        ).fetchone()

        if row is None:
            raise RuntimeError(
                "The SQLite database does not contain the Bright Data "
                "`items` table."
            )

    def _create_enrichment_table(self) -> None:
        self.conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS nutrition_enrichment (
                item_key TEXT PRIMARY KEY,

                asin TEXT,
                product_url TEXT,
                amazon_title TEXT,
                amazon_brand TEXT,

                source TEXT,
                source_id TEXT,
                status TEXT NOT NULL,

                matched_name TEXT,
                matched_brand TEXT,
                match_score REAL,
                barcode TEXT,

                serving_size REAL,
                serving_unit TEXT,
                household_serving TEXT,

                calories REAL,
                protein_g REAL,
                carbs_g REAL,
                fat_g REAL,
                fiber_g REAL,
                sugar_g REAL,
                sodium_mg REAL,

                ingredients TEXT,

                source_payload_json TEXT,
                error_message TEXT,

                matched_at TEXT NOT NULL
            );

            CREATE INDEX IF NOT EXISTS idx_nutrition_asin
                ON nutrition_enrichment(asin);

            CREATE INDEX IF NOT EXISTS idx_nutrition_status
                ON nutrition_enrichment(status);

            CREATE INDEX IF NOT EXISTS idx_nutrition_barcode
                ON nutrition_enrichment(barcode);
            """
        )
        self.conn.commit()

    # ------------------------------------------------------------------
    # Bright Data cache reading
    # ------------------------------------------------------------------

    @staticmethod
    def _first_string(
        obj: dict[str, Any],
        keys: Iterable[str],
    ) -> str | None:
        for key in keys:
            value = obj.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
        return None

    @classmethod
    def _title(cls, data: dict[str, Any]) -> str | None:
        return cls._first_string(data, TITLE_KEYS)

    @classmethod
    def _brand(cls, data: dict[str, Any]) -> str | None:
        return cls._first_string(data, BRAND_KEYS)

    @staticmethod
    def _normalize_barcode(value: Any) -> str | None:
        if value is None:
            return None

        digits = re.sub(r"\D", "", str(value))

        if _BARCODE_RE.fullmatch(digits):
            return digits

        return None

    @classmethod
    def _find_barcode(cls, obj: Any, depth: int = 0) -> str | None:
        """
        Search likely barcode fields recursively without scanning arbitrarily
        deep API payloads.
        """
        if depth > 4:
            return None

        if isinstance(obj, dict):
            # Prefer known barcode keys.
            for key in BARCODE_KEYS:
                if key in obj:
                    barcode = cls._normalize_barcode(obj.get(key))
                    if barcode:
                        return barcode

            # Then recurse through likely metadata containers.
            for key, value in obj.items():
                lowered = str(key).lower()

                if any(
                    token in lowered
                    for token in (
                        "detail",
                        "spec",
                        "attribute",
                        "identifier",
                        "product",
                    )
                ):
                    barcode = cls._find_barcode(value, depth + 1)
                    if barcode:
                        return barcode

        elif isinstance(obj, list):
            for value in obj[:50]:
                barcode = cls._find_barcode(value, depth + 1)
                if barcode:
                    return barcode

        return None

    @staticmethod
    def _item_key(
        asin: str | None,
        product_url: str | None,
        data: dict[str, Any],
        *,
        query: str | None = None,
        page: int | None = None,
        item_index: int | None = None,
    ) -> str:
        """
        Stable identity for a cached product.

        Order: asin:<ASIN> -> url:<sha256> -> raw:<sha256 of data>. Blank or
        whitespace-only ASIN/URL are treated as missing. A product with no
        ASIN, no URL and empty data is unidentified: if query/page/item_index
        are supplied the key is unique per row
        (unidentified:<query>:<page>:<index>) so such rows never merge; if
        position is not supplied it falls back to the shared raw hash of the
        empty data (callers that iterate cache rows should pass position).
        """
        asin_clean = str(asin).strip().upper() if asin is not None else ""
        if asin_clean:
            return f"asin:{asin_clean}"

        url_clean = product_url.strip() if isinstance(product_url, str) else ""
        if url_clean:
            digest = hashlib.sha256(
                url_clean.encode("utf-8")
            ).hexdigest()
            return f"url:{digest}"

        if not data and item_index is not None:
            return f"unidentified:{query or ''}:{page}:{item_index}"

        canonical = json.dumps(
            data,
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        )
        digest = hashlib.sha256(
            canonical.encode("utf-8")
        ).hexdigest()
        return f"raw:{digest}"

    def iter_cache_items(self) -> Iterable[AmazonCacheItem]:
        """
        Yield each unique product once.

        Duplicate ASINs appearing in multiple search pages/queries collapse to
        one nutrition lookup.
        """
        rows = self.conn.execute(
            """
            SELECT
                query,
                page,
                item_index,
                asin,
                product_url,
                raw_json
            FROM items
            ORDER BY query, page, item_index
            """
        )

        seen: set[str] = set()

        for row in rows:
            try:
                data = json.loads(row["raw_json"])
            except (TypeError, json.JSONDecodeError):
                continue

            if not isinstance(data, dict):
                continue

            asin = row["asin"]
            product_url = row["product_url"]

            item_key = self._item_key(
                asin=asin,
                product_url=product_url,
                data=data,
                query=row["query"] or "",
                page=int(row["page"]),
                item_index=int(row["item_index"]),
            )

            if item_key in seen:
                continue

            seen.add(item_key)

            yield AmazonCacheItem(
                item_key=item_key,
                query=row["query"] or "",
                page=int(row["page"]),
                item_index=int(row["item_index"]),
                asin=asin,
                product_url=product_url,
                data=data,
            )

    def already_processed(
        self,
        item_key: str,
        *,
        retry_unmatched: bool,
    ) -> bool:
        row = self.conn.execute(
            """
            SELECT status
            FROM nutrition_enrichment
            WHERE item_key = ?
            """,
            (item_key,),
        ).fetchone()

        if row is None:
            return False

        status = str(row["status"])

        if status == "matched":
            return True

        # By default, no_match/error are also remembered so repeated runs do
        # not burn API requests. --retry-unmatched allows another attempt.
        return not retry_unmatched

    # ------------------------------------------------------------------
    # Normalization and matching
    # ------------------------------------------------------------------

    @staticmethod
    def _normalize_text(value: str | None) -> str:
        if not value:
            return ""

        text = value.lower()
        text = text.replace("&", " and ")
        text = _NON_ALNUM_RE.sub(" ", text)

        tokens = [
            token
            for token in text.split()
            if token not in STOP_WORDS
        ]

        return " ".join(tokens)

    @classmethod
    def _similarity(
        cls,
        left: str | None,
        right: str | None,
    ) -> float:
        a = cls._normalize_text(left)
        b = cls._normalize_text(right)

        if not a or not b:
            return 0.0

        direct = SequenceMatcher(None, a, b).ratio()

        a_tokens = " ".join(sorted(set(a.split())))
        b_tokens = " ".join(sorted(set(b.split())))
        token_sorted = SequenceMatcher(
            None,
            a_tokens,
            b_tokens,
        ).ratio()

        return max(direct, token_sorted) * 100.0

    @classmethod
    def _candidate_score(
        cls,
        amazon_title: str | None,
        amazon_brand: str | None,
        candidate_title: str | None,
        candidate_brand: str | None,
    ) -> float:
        title_score = cls._similarity(
            amazon_title,
            candidate_title,
        )

        if amazon_brand and candidate_brand:
            brand_score = cls._similarity(
                amazon_brand,
                candidate_brand,
            )
            return 0.82 * title_score + 0.18 * brand_score

        return title_score

    @classmethod
    def _search_text(
        cls,
        title: str | None,
        brand: str | None,
    ) -> str:
        """
        Build a less noisy food search query from an Amazon title.
        """
        title_norm = cls._normalize_text(title)

        # Long Amazon titles often contain marketing copy. USDA matching tends
        # to be better with the informative first portion.
        title_tokens = title_norm.split()[:14]

        parts = []

        brand_norm = cls._normalize_text(brand)
        if brand_norm:
            parts.append(brand_norm)

        parts.extend(title_tokens)

        # Preserve order while dropping duplicate tokens.
        unique: list[str] = []
        seen: set[str] = set()

        for token in parts:
            if token not in seen:
                unique.append(token)
                seen.add(token)

        return " ".join(unique)

    # ------------------------------------------------------------------
    # Existing Bright Data nutrition
    # ------------------------------------------------------------------

    @staticmethod
    def _float(value: Any) -> float | None:
        if value is None:
            return None

        if isinstance(value, (int, float)):
            return float(value)

        match = _NUMBER_RE.search(str(value))

        if not match:
            return None

        try:
            return float(match.group(0))
        except ValueError:
            return None

    @classmethod
    def _recursive_find_value(
        cls,
        obj: Any,
        possible_keys: set[str],
        depth: int = 0,
    ) -> Any:
        if depth > 5:
            return None

        if isinstance(obj, dict):
            normalized_key_map = {
                re.sub(r"[^a-z0-9]", "", str(k).lower()): v
                for k, v in obj.items()
            }

            for key in possible_keys:
                normalized = re.sub(
                    r"[^a-z0-9]",
                    "",
                    key.lower(),
                )
                if normalized in normalized_key_map:
                    return normalized_key_map[normalized]

            for value in obj.values():
                found = cls._recursive_find_value(
                    value,
                    possible_keys,
                    depth + 1,
                )
                if found is not None:
                    return found

        elif isinstance(obj, list):
            for value in obj[:100]:
                found = cls._recursive_find_value(
                    value,
                    possible_keys,
                    depth + 1,
                )
                if found is not None:
                    return found

        return None

    @classmethod
    def _extract_brightdata_nutrition(
        cls,
        data: dict[str, Any],
    ) -> NutritionMatch | None:
        containers = []

        for key in NUTRITION_CONTAINER_KEYS:
            value = data.get(key)
            if value is not None:
                containers.append(value)

        if not containers:
            return None

        root: Any = containers

        calories = cls._float(
            cls._recursive_find_value(
                root,
                {
                    "calories",
                    "calorie",
                    "energy_kcal",
                    "energy-kcal",
                },
            )
        )
        protein = cls._float(
            cls._recursive_find_value(
                root,
                {"protein", "protein_g", "protein-g"},
            )
        )
        carbs = cls._float(
            cls._recursive_find_value(
                root,
                {
                    "carbohydrates",
                    "carbs",
                    "carbohydrate",
                    "carbohydrates_g",
                },
            )
        )
        fat = cls._float(
            cls._recursive_find_value(
                root,
                {"fat", "total_fat", "fat_g"},
            )
        )

        # Require at least two useful values before treating the Amazon record
        # itself as a structured nutrition source.
        useful = sum(
            value is not None
            for value in (
                calories,
                protein,
                carbs,
                fat,
            )
        )

        if useful < 2:
            return None

        return NutritionMatch(
            status="matched",
            source="brightdata",
            source_id=None,
            matched_name=cls._title(data),
            matched_brand=cls._brand(data),
            match_score=100.0,
            barcode=cls._find_barcode(data),
            calories=calories,
            protein_g=protein,
            carbs_g=carbs,
            fat_g=fat,
            fiber_g=cls._float(
                cls._recursive_find_value(
                    root,
                    {"fiber", "fibre", "dietary_fiber"},
                )
            ),
            sugar_g=cls._float(
                cls._recursive_find_value(
                    root,
                    {"sugar", "sugars", "total_sugars"},
                )
            ),
            sodium_mg=cls._float(
                cls._recursive_find_value(
                    root,
                    {"sodium", "sodium_mg"},
                )
            ),
            raw_source={"nutrition": containers},
        )

    # ------------------------------------------------------------------
    # USDA FoodData Central
    # ------------------------------------------------------------------

    def _usda_search(
        self,
        query: str,
        page_size: int = 15,
    ) -> list[dict[str, Any]]:
        payload = {
            "query": query,
            "dataType": ["Branded"],
            "pageSize": page_size,
            "pageNumber": 1,
        }

        response = self.http.post(
            USDA_SEARCH_URL,
            params={"api_key": self.usda_api_key},
            json=payload,
        )
        response.raise_for_status()

        body = response.json()
        foods = body.get("foods", [])

        return [
            food
            for food in foods
            if isinstance(food, dict)
        ]

    def _usda_get_food(
        self,
        fdc_id: int | str,
    ) -> dict[str, Any]:
        response = self.http.get(
            USDA_FOOD_URL.format(fdc_id=fdc_id),
            params={"api_key": self.usda_api_key},
        )
        response.raise_for_status()

        body = response.json()

        if not isinstance(body, dict):
            raise RuntimeError(
                f"Unexpected USDA response for FDC {fdc_id}"
            )

        return body

    @classmethod
    def _usda_brand(
        cls,
        food: dict[str, Any],
    ) -> str | None:
        return (
            food.get("brandName")
            or food.get("brandOwner")
        )

    @classmethod
    def _usda_gtin(
        cls,
        food: dict[str, Any],
    ) -> str | None:
        return cls._normalize_barcode(
            food.get("gtinUpc")
        )

    def _find_usda_match(
        self,
        title: str | None,
        brand: str | None,
        barcode: str | None,
    ) -> tuple[dict[str, Any], float] | None:
        # Exact GTIN/UPC is the highest-confidence path.
        if barcode:
            candidates = self._usda_search(
                barcode,
                page_size=20,
            )

            exact = [
                candidate
                for candidate in candidates
                if self._usda_gtin(candidate) == barcode
            ]

            if exact:
                # Prefer newest FDC ID if duplicate branded records exist.
                exact.sort(
                    key=lambda x: int(x.get("fdcId", 0)),
                    reverse=True,
                )
                return exact[0], 100.0

        search_query = self._search_text(
            title,
            brand,
        )

        if not search_query:
            return None

        candidates = self._usda_search(
            search_query,
            page_size=20,
        )

        if not candidates:
            # Try title only; brand terms sometimes hurt USDA search recall.
            title_query = self._search_text(
                title,
                None,
            )
            if (
                title_query
                and title_query != search_query
            ):
                candidates = self._usda_search(
                    title_query,
                    page_size=20,
                )

        best: dict[str, Any] | None = None
        best_score = 0.0

        for candidate in candidates:
            score = self._candidate_score(
                amazon_title=title,
                amazon_brand=brand,
                candidate_title=candidate.get("description"),
                candidate_brand=self._usda_brand(candidate),
            )

            if score > best_score:
                best = candidate
                best_score = score

        if (
            best is None
            or best_score < self.min_match_score
        ):
            return None

        return best, best_score

    @classmethod
    def _usda_nutrient_values(
        cls,
        food: dict[str, Any],
    ) -> dict[str, float | None]:
        output = {
            key: None
            for key in USDA_NUTRIENT_IDS
        }

        for entry in food.get("foodNutrients", []):
            if not isinstance(entry, dict):
                continue

            nutrient = entry.get("nutrient")

            nutrient_id = None
            if isinstance(nutrient, dict):
                nutrient_id = nutrient.get("id")

            if nutrient_id is None:
                nutrient_id = entry.get("nutrientId")

            amount = entry.get("amount")
            if amount is None:
                amount = entry.get("value")

            amount_float = cls._float(amount)

            if amount_float is None:
                continue

            try:
                nutrient_id = int(nutrient_id)
            except (TypeError, ValueError):
                continue

            for field, ids in USDA_NUTRIENT_IDS.items():
                if nutrient_id in ids:
                    # Prefer the first applicable Energy record to avoid
                    # accidentally replacing kcal with another energy basis.
                    if output[field] is None:
                        output[field] = amount_float

        return output

    def match_usda(
        self,
        item: AmazonCacheItem,
    ) -> NutritionMatch | None:
        title = self._title(item.data)
        brand = self._brand(item.data)
        barcode = self._find_barcode(item.data)

        match = self._find_usda_match(
            title=title,
            brand=brand,
            barcode=barcode,
        )

        if match is None:
            return None

        candidate, score = match
        fdc_id = candidate.get("fdcId")

        if fdc_id is None:
            return None

        full = self._usda_get_food(fdc_id)
        nutrients = self._usda_nutrient_values(full)

        return NutritionMatch(
            status="matched",
            source="usda",
            source_id=str(fdc_id),
            matched_name=full.get("description"),
            matched_brand=self._usda_brand(full),
            match_score=score,
            barcode=self._usda_gtin(full) or barcode,
            serving_size=self._float(
                full.get("servingSize")
            ),
            serving_unit=full.get("servingSizeUnit"),
            household_serving=full.get(
                "householdServingFullText"
            ),
            calories=nutrients["calories"],
            protein_g=nutrients["protein_g"],
            carbs_g=nutrients["carbs_g"],
            fat_g=nutrients["fat_g"],
            fiber_g=nutrients["fiber_g"],
            sugar_g=nutrients["sugar_g"],
            sodium_mg=nutrients["sodium_mg"],
            ingredients=full.get("ingredients"),
            raw_source=full,
        )

    # ------------------------------------------------------------------
    # Open Food Facts fallback
    # ------------------------------------------------------------------

    def _off_wait(self) -> None:
        elapsed = time.monotonic() - self._last_off_request
        remaining = self.off_delay - elapsed

        if remaining > 0:
            time.sleep(remaining)

        self._last_off_request = time.monotonic()

    def _off_get(
        self,
        url: str,
        *,
        params: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        self._off_wait()

        response = self.http.get(
            url,
            params=params,
            headers={"User-Agent": self.off_user_agent},
        )
        response.raise_for_status()

        body = response.json()

        if not isinstance(body, dict):
            return {}

        return body

    def _off_by_barcode(
        self,
        barcode: str,
    ) -> dict[str, Any] | None:
        body = self._off_get(
            OFF_PRODUCT_URL.format(barcode=barcode),
            params={
                "fields": (
                    "code,product_name,brands,serving_size,"
                    "serving_quantity,ingredients_text,nutriments,"
                    "image_front_url,image_nutrition_url"
                )
            },
        )

        if int(body.get("status", 0)) != 1:
            return None

        product = body.get("product")

        return (
            product
            if isinstance(product, dict)
            else None
        )

    def _off_search(
        self,
        query: str,
    ) -> list[dict[str, Any]]:
        """
        Open Food Facts' current structured v2 search does not provide a
        full-text product-name query, so this fallback uses their documented
        legacy full-text search endpoint.
        """
        body = self._off_get(
            OFF_SEARCH_URL,
            params={
                "search_terms": query,
                "search_simple": 1,
                "action": "process",
                "json": 1,
                "page_size": 15,
                "fields": (
                    "code,product_name,brands,serving_size,"
                    "serving_quantity,ingredients_text,nutriments,"
                    "image_front_url,image_nutrition_url"
                ),
            },
        )

        products = body.get("products", [])

        return [
            product
            for product in products
            if isinstance(product, dict)
        ]

    @classmethod
    def _off_nutrition(
        cls,
        product: dict[str, Any],
    ) -> dict[str, float | None]:
        nutriments = product.get("nutriments", {})

        if not isinstance(nutriments, dict):
            nutriments = {}

        def first(*keys: str) -> float | None:
            for key in keys:
                if key in nutriments:
                    value = cls._float(nutriments.get(key))
                    if value is not None:
                        return value
            return None

        return {
            "calories": first(
                "energy-kcal_serving",
                "energy-kcal_100g",
                "energy-kcal",
            ),
            "protein_g": first(
                "proteins_serving",
                "proteins_100g",
                "proteins",
            ),
            "carbs_g": first(
                "carbohydrates_serving",
                "carbohydrates_100g",
                "carbohydrates",
            ),
            "fat_g": first(
                "fat_serving",
                "fat_100g",
                "fat",
            ),
            "fiber_g": first(
                "fiber_serving",
                "fiber_100g",
                "fiber",
            ),
            "sugar_g": first(
                "sugars_serving",
                "sugars_100g",
                "sugars",
            ),
            "sodium_mg": (
                None
                if first(
                    "sodium_serving",
                    "sodium_100g",
                    "sodium",
                ) is None
                else first(
                    "sodium_serving",
                    "sodium_100g",
                    "sodium",
                )
                * 1000.0
            ),
        }

    def match_open_food_facts(
        self,
        item: AmazonCacheItem,
    ) -> NutritionMatch | None:
        title = self._title(item.data)
        brand = self._brand(item.data)
        barcode = self._find_barcode(item.data)

        product = None
        score = 0.0

        if barcode:
            product = self._off_by_barcode(barcode)

            if product is not None:
                score = 100.0

        if product is None:
            search_query = self._search_text(
                title,
                brand,
            )

            if not search_query:
                return None

            candidates = self._off_search(search_query)

            best = None
            best_score = 0.0

            for candidate in candidates:
                candidate_score = self._candidate_score(
                    amazon_title=title,
                    amazon_brand=brand,
                    candidate_title=candidate.get(
                        "product_name"
                    ),
                    candidate_brand=candidate.get(
                        "brands"
                    ),
                )

                if candidate_score > best_score:
                    best = candidate
                    best_score = candidate_score

            if (
                best is None
                or best_score < self.min_match_score
            ):
                return None

            product = best
            score = best_score

        nutrients = self._off_nutrition(product)

        # Don't treat an Open Food Facts text match with zero nutrition values
        # as a useful enrichment.
        if not any(
            value is not None
            for value in nutrients.values()
        ):
            return None

        serving_size_text = product.get("serving_size")

        return NutritionMatch(
            status="matched",
            source="open_food_facts",
            source_id=str(
                product.get("code") or ""
            ) or None,
            matched_name=product.get("product_name"),
            matched_brand=product.get("brands"),
            match_score=score,
            barcode=self._normalize_barcode(
                product.get("code")
            ) or barcode,
            serving_size=self._float(
                product.get("serving_quantity")
            ),
            serving_unit=(
                None
                if not serving_size_text
                else str(serving_size_text)
            ),
            household_serving=(
                None
                if not serving_size_text
                else str(serving_size_text)
            ),
            calories=nutrients["calories"],
            protein_g=nutrients["protein_g"],
            carbs_g=nutrients["carbs_g"],
            fat_g=nutrients["fat_g"],
            fiber_g=nutrients["fiber_g"],
            sugar_g=nutrients["sugar_g"],
            sodium_mg=nutrients["sodium_mg"],
            ingredients=product.get("ingredients_text"),
            raw_source=product,
        )

    # ------------------------------------------------------------------
    # Database persistence
    # ------------------------------------------------------------------

    def save_result(
        self,
        item: AmazonCacheItem,
        match: NutritionMatch,
    ) -> None:
        title = self._title(item.data)
        brand = self._brand(item.data)

        with self.conn:
            self.conn.execute(
                """
                INSERT INTO nutrition_enrichment (
                    item_key,
                    asin,
                    product_url,
                    amazon_title,
                    amazon_brand,

                    source,
                    source_id,
                    status,

                    matched_name,
                    matched_brand,
                    match_score,
                    barcode,

                    serving_size,
                    serving_unit,
                    household_serving,

                    calories,
                    protein_g,
                    carbs_g,
                    fat_g,
                    fiber_g,
                    sugar_g,
                    sodium_mg,

                    ingredients,

                    source_payload_json,
                    error_message,
                    matched_at
                )
                VALUES (
                    ?, ?, ?, ?, ?,
                    ?, ?, ?,
                    ?, ?, ?, ?,
                    ?, ?, ?,
                    ?, ?, ?, ?, ?, ?, ?,
                    ?,
                    ?, ?, ?
                )
                ON CONFLICT(item_key) DO UPDATE SET
                    asin = excluded.asin,
                    product_url = excluded.product_url,
                    amazon_title = excluded.amazon_title,
                    amazon_brand = excluded.amazon_brand,
                    source = excluded.source,
                    source_id = excluded.source_id,
                    status = excluded.status,
                    matched_name = excluded.matched_name,
                    matched_brand = excluded.matched_brand,
                    match_score = excluded.match_score,
                    barcode = excluded.barcode,
                    serving_size = excluded.serving_size,
                    serving_unit = excluded.serving_unit,
                    household_serving = excluded.household_serving,
                    calories = excluded.calories,
                    protein_g = excluded.protein_g,
                    carbs_g = excluded.carbs_g,
                    fat_g = excluded.fat_g,
                    fiber_g = excluded.fiber_g,
                    sugar_g = excluded.sugar_g,
                    sodium_mg = excluded.sodium_mg,
                    ingredients = excluded.ingredients,
                    source_payload_json = excluded.source_payload_json,
                    error_message = excluded.error_message,
                    matched_at = excluded.matched_at
                """,
                (
                    item.item_key,
                    item.asin,
                    item.product_url,
                    title,
                    brand,

                    match.source,
                    match.source_id,
                    match.status,

                    match.matched_name,
                    match.matched_brand,
                    match.match_score,
                    match.barcode,

                    match.serving_size,
                    match.serving_unit,
                    match.household_serving,

                    match.calories,
                    match.protein_g,
                    match.carbs_g,
                    match.fat_g,
                    match.fiber_g,
                    match.sugar_g,
                    match.sodium_mg,

                    match.ingredients,

                    (
                        json.dumps(
                            match.raw_source,
                            ensure_ascii=False,
                        )
                        if match.raw_source is not None
                        else None
                    ),
                    match.error_message,
                    self._now_iso(),
                ),
            )

    def process_item(
        self,
        item: AmazonCacheItem,
    ) -> NutritionMatch:
        # 1. If Bright Data already contains structured nutrition, use it.
        embedded = self._extract_brightdata_nutrition(
            item.data
        )

        if embedded is not None:
            return embedded

        # 2. USDA primary source.
        usda = self.match_usda(item)

        if usda is not None:
            return usda

        # 3. Open Food Facts fallback.
        if self.use_open_food_facts:
            off = self.match_open_food_facts(item)

            if off is not None:
                return off

        return NutritionMatch(
            status="no_match",
            barcode=self._find_barcode(item.data),
        )

    def stats(self) -> dict[str, int]:
        cache_unique = 0
        seen: set[str] = set()

        for item in self.iter_cache_items():
            if item.item_key not in seen:
                seen.add(item.item_key)
                cache_unique += 1

        rows = self.conn.execute(
            """
            SELECT status, COUNT(*) AS count
            FROM nutrition_enrichment
            GROUP BY status
            """
        ).fetchall()

        result = {
            "unique_products_in_cache": cache_unique,
            "matched": 0,
            "no_match": 0,
            "error": 0,
            "processed_total": 0,
        }

        for row in rows:
            status = str(row["status"])
            count = int(row["count"])

            result[status] = count
            result["processed_total"] += count

        result["remaining_unprocessed"] = max(
            0,
            cache_unique - result["processed_total"],
        )

        return result


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Enrich every product in the existing Bright Data Amazon "
            "cache with USDA/Open Food Facts nutrition data."
        )
    )

    parser.add_argument(
        "--db",
        default=DEFAULT_DB,
        help=(
            "Bright Data SQLite cache. "
            f"Default: {DEFAULT_DB}"
        ),
    )

    parser.add_argument(
        "--max-items",
        type=int,
        default=None,
        help=(
            "Maximum number of new/retried products to process this run. "
            "Default: entire cache."
        ),
    )

    parser.add_argument(
        "--retry-unmatched",
        action="store_true",
        help=(
            "Retry entries previously stored as no_match or error. "
            "Matched products are always skipped."
        ),
    )

    parser.add_argument(
        "--no-open-food-facts",
        action="store_true",
        help="Use USDA only.",
    )

    parser.add_argument(
        "--min-match-score",
        type=float,
        default=72.0,
        help=(
            "Minimum fuzzy title/brand score from 0 to 100. "
            "Default: 72."
        ),
    )

    parser.add_argument(
        "--off-delay",
        type=float,
        default=6.2,
        help=(
            "Minimum seconds between Open Food Facts calls. "
            "Default: 6.2."
        ),
    )

    parser.add_argument(
        "--stats",
        action="store_true",
        help="Only print current cache/enrichment statistics.",
    )

    parser.add_argument(
        "--verbose",
        action="store_true",
        help="Print the source/match decision for every processed product.",
    )

    return parser


def main() -> int:
    args = build_parser().parse_args()

    if not 0 <= args.min_match_score <= 100:
        print(
            "--min-match-score must be between 0 and 100",
            file=sys.stderr,
        )
        return 2

    if args.max_items is not None and args.max_items < 1:
        print(
            "--max-items must be >= 1",
            file=sys.stderr,
        )
        return 2

    try:
        with NutritionEnricher(
            db_path=args.db,
            use_open_food_facts=(
                not args.no_open_food_facts
            ),
            min_match_score=args.min_match_score,
            off_delay=args.off_delay,
        ) as enricher:

            if args.stats:
                print(
                    json.dumps(
                        enricher.stats(),
                        indent=2,
                    )
                )
                return 0

            if enricher.usda_api_key == "DEMO_KEY":
                print(
                    "WARNING: FOODDATA_API_KEY is not set; using USDA "
                    "DEMO_KEY. This is suitable only for a small test run.",
                    file=sys.stderr,
                )

            processed = 0
            matched = 0
            no_match = 0
            errors = 0
            skipped = 0

            for item in enricher.iter_cache_items():
                if enricher.already_processed(
                    item.item_key,
                    retry_unmatched=args.retry_unmatched,
                ):
                    skipped += 1
                    continue

                if (
                    args.max_items is not None
                    and processed >= args.max_items
                ):
                    break

                title = enricher._title(item.data) or "(untitled)"

                try:
                    result = enricher.process_item(item)

                except Exception as exc:
                    result = NutritionMatch(
                        status="error",
                        barcode=enricher._find_barcode(item.data),
                        error_message=(
                            f"{type(exc).__name__}: {exc}"
                        ),
                    )

                enricher.save_result(item, result)
                processed += 1

                if result.status == "matched":
                    matched += 1
                elif result.status == "no_match":
                    no_match += 1
                else:
                    errors += 1

                if args.verbose:
                    score_text = (
                        ""
                        if result.match_score is None
                        else f" score={result.match_score:.1f}"
                    )

                    print(
                        f"[{processed}] {result.status:<8} "
                        f"source={result.source or '-':<16}"
                        f"{score_text} | {title}"
                    )

            summary = {
                "processed_this_run": processed,
                "matched_this_run": matched,
                "no_match_this_run": no_match,
                "errors_this_run": errors,
                "skipped_already_processed": skipped,
                "database": str(args.db),
                "overall": enricher.stats(),
            }

            print(
                json.dumps(
                    summary,
                    indent=2,
                )
            )

            return 0

    except Exception as exc:
        print(
            f"Fatal error: {type(exc).__name__}: {exc}",
            file=sys.stderr,
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
