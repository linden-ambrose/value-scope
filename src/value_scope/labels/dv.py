"""Reference Daily Values used ONLY to downgrade a row whose printed %DV contradicts its printed amount (``dv_amount_mismatch``).
Never used to compute, correct or fill a value. Both the current US values (2016 rule) and the pre-2016 values are accepted, so
an older label is not flagged. HEURISTIC: the tolerance factor is uncalibrated."""
from __future__ import annotations

import difflib
import re

from .names import squash

# name key -> accepted DVs (amount, unit); unit in g / mg / mcg
DV: dict[str, list[tuple[float, str]]] = {
    "fat": [(78, "g"), (65, "g")],
    "saturated fat": [(20, "g")],
    "cholesterol": [(300, "mg")],
    "sodium": [(2300, "mg"), (2400, "mg")],
    "carbohydrate": [(275, "g"), (300, "g")],
    "fiber": [(28, "g"), (25, "g")],
    "added sugars": [(50, "g")],
    "protein": [(50, "g")],
    "vitamin d": [(20, "mcg"), (10, "mcg")],
    "calcium": [(1300, "mg"), (1000, "mg")],
    "iron": [(18, "mg")],
    "potassium": [(4700, "mg"), (3500, "mg")],
    "vitamin a": [(900, "mcg"), (1500, "mcg")],
    "vitamin c": [(90, "mg"), (60, "mg")],
    "vitamin e": [(15, "mg"), (20, "mg"), (30, "mg")],
    "vitamin k": [(120, "mcg"), (80, "mcg")],
    "thiamin": [(1.2, "mg"), (1.5, "mg")],
    "riboflavin": [(1.3, "mg"), (1.7, "mg")],
    "niacin": [(16, "mg"), (20, "mg")],
    "vitamin b6": [(1.7, "mg"), (2, "mg")],
    "folate": [(400, "mcg")],
    "vitamin b12": [(2.4, "mcg"), (6, "mcg")],
    "biotin": [(30, "mcg"), (300, "mcg")],
    "pantothenic acid": [(5, "mg"), (10, "mg")],
    "phosphorus": [(1250, "mg"), (1000, "mg")],
    "iodine": [(150, "mcg")],
    "magnesium": [(420, "mg"), (400, "mg")],
    "zinc": [(11, "mg"), (15, "mg")],
    "selenium": [(55, "mcg"), (70, "mcg")],
    "copper": [(0.9, "mg"), (2, "mg")],
    "manganese": [(2.3, "mg"), (2, "mg")],
    "chromium": [(35, "mcg"), (120, "mcg")],
    "molybdenum": [(45, "mcg"), (75, "mcg")],
    "chloride": [(2300, "mg"), (3400, "mg")],
    "choline": [(550, "mg")],
}
_ALIAS = {
    "sat fat": "saturated fat", "carb": "carbohydrate", "carbs": "carbohydrate", "carbohydrates": "carbohydrate",
    "dietary fiber": "fiber", "dietary fibre": "fiber", "fibre": "fiber", "added sugar": "added sugars", "vitamin d3": "vitamin d",
    "pantothenic": "pantothenic acid", "vitamin b1": "thiamin", "vitamin b2": "riboflavin", "vitamin b3": "niacin",
    "vitamin b5": "pantothenic acid", "vitamin b9": "folate",
}
TO_MG = {"g": 1000.0, "mg": 1.0, "mcg": 0.001}
MISMATCH_FACTOR = 3.0  # heuristic, uncalibrated: implied DV must be within [DV/3, DV*3] of an accepted DV
MIN_PCT_FOR_CHECK = 2.0  # rounding dominates below this
FUZZY_CUTOFF = 0.85


def dv_key(name: str) -> str | None:
    """Exact key, else a unique best fuzzy match (OCR typos such as 'Viamin E'); None when unknown or ambiguous."""
    base = re.split(r"[({\[]", name, maxsplit=1)[0]
    key = squash(base)
    key = re.sub(r"\b(rae|dfe|includes)\b", " ", key)
    key = re.sub(r"\bb (\d+)\b", r"b\1", key)
    key = " ".join(key.split())
    key = _ALIAS.get(key, key)
    if key in DV:
        return key
    # fuzzy only for letter typos: tokens containing digits must match exactly ("vitamin b1" never becomes "vitamin b12")
    digits = [t for t in key.split() if any(c.isdigit() for c in t)]
    pool = [k for k in DV if [t for t in k.split() if any(c.isdigit() for c in t)] == digits]
    scored = sorted(((difflib.SequenceMatcher(None, key, k).ratio(), k) for k in pool), reverse=True)
    if not scored or scored[0][0] < FUZZY_CUTOFF:
        return None
    if len(scored) > 1 and scored[1][0] >= scored[0][0] - 0.02:
        return None
    return scored[0][1]


def dv_mismatch(name: str, amount: float, unit: str, pct: float) -> bool:
    """True when the printed %DV and amount disagree with every accepted DV by more than MISMATCH_FACTOR."""
    key = dv_key(name)
    if key is None or unit not in TO_MG or pct < MIN_PCT_FOR_CHECK or amount <= 0:
        return False
    implied_mg = amount * TO_MG[unit] / (pct / 100.0)
    for val, u in DV[key]:
        ratio = implied_mg / (val * TO_MG[u])
        if 1.0 / MISMATCH_FACTOR <= ratio <= MISMATCH_FACTOR:
            return False
    return True
