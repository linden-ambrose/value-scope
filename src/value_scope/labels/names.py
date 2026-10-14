"""Nutrient-name hints for the extraction output. Hint only: canonical mapping happens in TypeScript ``resolveNutrient``.
Mirrors the registry on purpose where it matters: bare "Vitamin A" and "Folate" are NOT suggested (RAE / DFE required)."""
from __future__ import annotations

import re


def squash(text: str) -> str:
    words = re.sub(r"[^a-z0-9]+", " ", text.lower().replace("µ", "u").replace("μ", "u")).split()
    # a separator between a letter and a digit is dropped: "Vitamin B-6" == "Vitamin B6", "B 12" == "B12"
    return re.sub(r"(?<=[a-z]) (?=\d)", "", " ".join(w for w in words if w != "total"))


_ALIASES: dict[str, list[str]] = {
    "energy": ["Calories", "Energy"],
    "fat": ["Fat", "Total Fat"],
    "saturated_fat": ["Saturated Fat", "Sat Fat"],
    "trans_fat": ["Trans Fat"],
    "carbohydrate": ["Carbohydrate", "Carbohydrates", "Total Carbohydrate", "Total Carb", "Carb", "Carbs"],
    "sugar": ["Sugar", "Sugars", "Total Sugars"],
    "added_sugar": ["Added Sugars", "Added Sugar"],
    "fiber": ["Fiber", "Dietary Fiber", "Dietary Fibre", "Fibre"],
    "protein": ["Protein"],
    "cholesterol": ["Cholesterol"],
    "sodium": ["Sodium"],
    "potassium": ["Potassium"],
    "calcium": ["Calcium"],
    "iron": ["Iron"],
    "magnesium": ["Magnesium"],
    "zinc": ["Zinc"],
    "phosphorus": ["Phosphorus"],
    "vitamin_c": ["Vitamin C"],
    "vitamin_d": ["Vitamin D", "Vitamin D3"],
    "vitamin_b12": ["Vitamin B12", "Vitamin B-12"],
    "vitamin_a": ["Vitamin A RAE", "Vitamin A, RAE"],
    "folate": ["Folate DFE", "Folate, DFE"],
    "caffeine": ["Caffeine"],
}
ALIAS_INDEX: dict[str, str] = {squash(a): nid for nid, names in _ALIASES.items() for a in names}

# Real label rows with no registry nutrient (or ambiguous bare names): recognised as nutrient rows, never mapped.
KNOWN_UNMAPPED = {
    squash(n)
    for n in (
        "Polyunsaturated Fat", "Monounsaturated Fat", "Calories from Fat", "Vitamin A", "Folate", "Vitamin E", "Vitamin K",
        "Thiamin", "Riboflavin", "Niacin", "Vitamin B6", "Biotin", "Pantothenic Acid", "Iodine", "Selenium", "Copper", "Manganese",
        "Chromium", "Molybdenum", "Choline", "Sugar Alcohol", "Soluble Fiber", "Insoluble Fiber",
    )
}


def lookup(name: str) -> tuple[str | None, bool]:
    """(suggested registry id or None, is a recognised nutrient-row name)."""
    key = squash(name)
    nid = ALIAS_INDEX.get(key)
    if nid is not None:
        return nid, True
    return None, key in KNOWN_UNMAPPED


def nutrient_key(name: str, suggested: str | None = None) -> str:
    """Canonical key for duplicate detection: the registry hint when there is one, else the squashed name."""
    return suggested or ALIAS_INDEX.get(squash(name)) or squash(name)
