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
    # M29 additive registry ids (distinct identities, no cross-aliases)
    "vitamin_e": ["Vitamin E"],
    "vitamin_k": ["Vitamin K"],
    "thiamin": ["Thiamin", "Thiamine", "Vitamin B1"],
    "riboflavin": ["Riboflavin", "Vitamin B2"],
    "niacin": ["Niacin", "Vitamin B3"],
    "vitamin_b6": ["Vitamin B6", "Vitamin B-6"],
    "biotin": ["Biotin"],
    "pantothenic_acid": ["Pantothenic Acid"],
    "iodine": ["Iodine"],
    "selenium": ["Selenium"],
    "copper": ["Copper"],
    "manganese": ["Manganese"],
    "chromium": ["Chromium"],
    "molybdenum": ["Molybdenum"],
    "choline": ["Choline"],
    "chloride": ["Chloride"],
    "polyunsaturated_fat": ["Polyunsaturated Fat"],
    "monounsaturated_fat": ["Monounsaturated Fat"],
    "soluble_fiber": ["Soluble Fiber"],
    "insoluble_fiber": ["Insoluble Fiber"],
    "sugar_alcohol": ["Sugar Alcohol", "Sugar Alcohols"],
    "epa": ["EPA", "Eicosapentaenoic Acid"],
    "dha": ["DHA", "Docosahexaenoic Acid"],
}
ALIAS_INDEX: dict[str, str] = {squash(a): nid for nid, names in _ALIASES.items() for a in names}

# Real label rows with no registry nutrient (or ambiguous bare names): recognised as nutrient rows, never mapped.
KNOWN_UNMAPPED_NAMES = ("Calories from Fat", "Vitamin A", "Folate", "Fluoride", "Boron")
KNOWN_UNMAPPED = {squash(n) for n in KNOWN_UNMAPPED_NAMES}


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


# ---------------------------------------------------------------- M24: conservative OCR name repair
FUZZY_MAX_EDITS = 2
FUZZY_MIN_LEN = 4
FUZZY_MARGIN = 2  # the best candidate must beat the runner-up by this many edits
_KIND = {"added", "soluble", "insoluble", "total", "saturated", "trans", "monounsaturated", "polyunsaturated", "alcohol", "from"}
CANONICAL_NAMES: tuple[str, ...] = tuple(dict.fromkeys([a for names in _ALIASES.values() for a in names] + list(KNOWN_UNMAPPED_NAMES)))


def _edits(a: str, b: str) -> int:
    prev = list(range(len(b) + 1))
    for i, ca in enumerate(a, 1):
        cur = [i]
        for j, cb in enumerate(b, 1):
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (ca != cb)))
        prev = cur
    return prev[-1]


def fuzzy_name(name: str) -> str | None:
    """Canonical nutrient name for an OCR-mangled one ("Zine" -> "Zinc", "lodine" -> "Iodine"), or None. Conservative: at most
    FUZZY_MAX_EDITS letter edits, the runner-up at least FUZZY_MARGIN edits further away, digit tokens identical ("B1" never
    becomes "B12"), kind words (added, soluble, insoluble, saturated, trans, ...) identical on both sides, and only names of
    >= FUZZY_MIN_LEN letters. A repaired name is a hint only: the row is trusted only with a confirming %DV (see parse)."""
    key = squash(name)
    if len(key.replace(" ", "")) < FUZZY_MIN_LEN or key in ALIAS_INDEX or key in KNOWN_UNMAPPED:
        return None
    toks = key.split()
    digits = [t for t in toks if any(c.isdigit() for c in t)]
    scored = []
    for cand in CANONICAL_NAMES:
        ck = squash(cand)
        ct = ck.split()
        if [t for t in ct if any(c.isdigit() for c in t)] != digits:
            continue
        if set(ct) & _KIND != set(toks) & _KIND:
            continue
        scored.append((_edits(key, ck), cand))
    scored.sort()
    if not scored or scored[0][0] > FUZZY_MAX_EDITS or scored[0][0] == 0:
        return None
    best_d, best = scored[0]
    # several aliases of one nutrient may tie ("Sugar"/"Sugars"): only a DIFFERENT nutrient close by makes it ambiguous
    for d, cand in scored[1:]:
        if d - best_d >= FUZZY_MARGIN:
            break
        if nutrient_key(cand) != nutrient_key(best):
            return None
    return best
