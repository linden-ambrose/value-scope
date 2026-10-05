#!/usr/bin/env python3

import argparse
import os
import sys
from typing import Any

import httpx

API_URL = "https://api.nal.usda.gov/fdc/v1/foods/search"

MACROS = {
    "calories": {"id": 1008, "label": "Calories", "unit": "kcal"},
    "protein": {"id": 1003, "label": "Protein", "unit": "g"},
    "fat": {"id": 1004, "label": "Total fat", "unit": "g"},
    "carbs": {"id": 1005, "label": "Carbohydrate", "unit": "g"},
    "fiber": {"id": 1079, "label": "Fiber", "unit": "g"},
    "sugar": {"id": 2000, "label": "Total sugars", "unit": "g"},
    "sodium": {"id": 1093, "label": "Sodium", "unit": "mg"},
}

ALIASES = {
    "calorie": "calories",
    "calories": "calories",
    "kcal": "calories",

    "protein": "protein",

    "fat": "fat",
    "fats": "fat",

    "carb": "carbs",
    "carbs": "carbs",
    "carbohydrate": "carbs",
    "carbohydrates": "carbs",

    "fiber": "fiber",
    "fibre": "fiber",

    "sugar": "sugar",
    "sugars": "sugar",

    "sodium": "sodium",
}


def normalize_macro(raw: str) -> str:
    key = raw.strip().lower()

    if key in MACROS:
        return key

    macro = ALIASES.get(key)

    if macro is None:
        valid = ", ".join(MACROS)
        raise ValueError(
            f"Unknown macro '{raw}'. Choose one of: {valid}"
        )

    return macro

def nutrient_amount(
    food: dict[str, Any],
    nutrient_id: int,
) -> float | None:

    for nutrient in food.get("foodNutrients", []):

        current_id = nutrient.get("nutrientId")

        if (
            current_id is None
            and isinstance(nutrient.get("nutrient"), dict)
        ):
            current_id = nutrient["nutrient"].get("id")

        if current_id == nutrient_id:

            value = nutrient.get(
                "value",
                nutrient.get("amount"),
            )

            try:
                return float(value)
            except (TypeError, ValueError):
                return None

    return None


def search_foods(
    query: str,
    page_size: int,
    api_key: str,
) -> list[dict[str, Any]]:

    payload = {
        "query": query,
        "dataType": ["Branded"],
        "pageSize": page_size,
        "pageNumber": 1,
    }

    with httpx.Client(timeout=20.0) as client:

        response = client.post(
            API_URL,
            params={"api_key": api_key},
            json=payload,
        )

        response.raise_for_status()

    return response.json().get("foods", [])


def dedupe_products(
    foods: list[dict[str, Any]],
) -> list[dict[str, Any]]:

    by_key = {}

    for food in foods:

        gtin = food.get("gtinUpc")

        key = (
            str(gtin)
            if gtin
            else f"fdc:{food.get('fdcId')}"
        )

        existing = by_key.get(key)

        if existing is None:
            by_key[key] = food
            continue

        new_date = (
            food.get("publishedDate")
            or food.get("publicationDate")
            or ""
        )

        old_date = (
            existing.get("publishedDate")
            or existing.get("publicationDate")
            or ""
        )

        if new_date > old_date:
            by_key[key] = food

    return list(by_key.values())


def rank_foods(
    foods: list[dict[str, Any]],
    macro: str,
    limit: int,
):

    nutrient_id = MACROS[macro]["id"]

    ranked = []

    for food in dedupe_products(foods):

        amount = nutrient_amount(
            food,
            nutrient_id,
        )

        if amount is not None:
            ranked.append((amount, food))

    ranked.sort(
        key=lambda item: item[0],
        reverse=True,
    )

    return ranked[:limit]


def print_results(
    query: str,
    macro: str,
    results,
):

    info = MACROS[macro]

    print()
    print(f"Search: {query}")
    print(
        f"Ranked by: "
        f"{info['label']} ({info['unit']})"
    )
    print()

    if not results:
        print("No matching results found.")
        return

    for rank, (amount, food) in enumerate(
        results,
        start=1,
    ):

        name = food.get(
            "description",
            "Unknown product",
        )

        brand = (
            food.get("brandName")
            or food.get("brandOwner")
            or "Unknown brand"
        )

        gtin = food.get("gtinUpc") or "N/A"

        fdc_id = food.get("fdcId", "N/A")

        print(
            f"{rank:>2}. "
            f"{amount:>8.2f} "
            f"{info['unit']:<4} | "
            f"{name} | "
            f"{brand} | "
            f"UPC: {gtin} | "
            f"FDC: {fdc_id}"
        )


def parse_args():

    parser = argparse.ArgumentParser(
        description=(
            "Search USDA FoodData Central "
            "and rank foods by nutrient."
        )
    )

    parser.add_argument(
        "query",
        help='Search topic, e.g. "protein bar"',
    )

    parser.add_argument(
        "macro",
        help=(
            "calories, protein, fat, carbs, "
            "fiber, sugar, or sodium"
        ),
    )

    parser.add_argument(
        "--limit",
        type=int,
        default=10,
        help="Number of results to print",
    )

    parser.add_argument(
        "--fetch",
        type=int,
        default=50,
        help="Number of USDA candidates to fetch",
    )

    return parser.parse_args()


def main() -> int:

    args = parse_args()

    try:
        macro = normalize_macro(args.macro)

    except ValueError as exc:
        print(exc, file=sys.stderr)
        return 2

    api_key = os.getenv(
        "FOODDATA_API_KEY",
        "DEMO_KEY",
    )

    try:

        foods = search_foods(
            args.query,
            args.fetch,
            api_key,
        )

    except httpx.HTTPStatusError as exc:

        print(
            f"USDA API returned "
            f"HTTP {exc.response.status_code}",
            file=sys.stderr,
        )

        return 1

    except httpx.HTTPError as exc:

        print(
            f"Could not reach USDA API: {exc}",
            file=sys.stderr,
        )

        return 1

    results = rank_foods(
        foods,
        macro,
        args.limit,
    )

    print_results(
        args.query,
        macro,
        results,
    )

    return 0


if __name__ == "__main__":
    raise SystemExit(main())