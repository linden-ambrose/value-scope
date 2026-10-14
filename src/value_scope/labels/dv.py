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


# M23: a Supplement Facts SOURCE form names the ingredient source, not a different nutrient: "(as ...)", "(from ...)", also as OCR
# reads the parenthesis ("las", "fas", "{as", "[as", "(a s", "(2s"). Kind qualifiers ("(added)", "(soluble)", "(net)", ...) are
# NOT source forms and are never stripped: "Sugars (added)" is not "Sugars".
_SOURCE_RE = re.compile(r"\s*[({\[]\s*(?:as|from|a\s+s|2s|ss)\b|\s(?:[lf|]as|les)\s+(?=[A-Za-z])", re.I)
KIND_WORDS = {"added", "soluble", "insoluble", "net", "alcohol", "alcohols", "saturated", "trans", "total", "mono", "poly",
              "monounsaturated", "polyunsaturated", "unsaturated", "free", "natural", "naturally"}
_PAREN_RE = re.compile(r"[({\[]([^)}\]]*)[)}\]]?")


def source_base(name: str) -> str:
    """Name before a source form: "Zinc (as zinc oxide)" / "Zinc las Zinc Oxide)" -> "Zinc"; anything else unchanged."""
    return _SOURCE_RE.split(name, maxsplit=1)[0].strip()


def _dv_base(name: str) -> str:
    """Name for the %DV table: source form cut off; other parentheses dropped (units such as "(mcg DFE)") unless they hold a kind
    qualifier, whose words are kept so "Fiber (soluble)" never keys as total fiber."""
    def repl(m: re.Match) -> str:
        inner = m.group(1)
        return f" {inner} " if set(re.findall(r"[a-z]+", inner.lower())) & KIND_WORDS else " "
    return _PAREN_RE.sub(repl, source_base(name))


def dv_key(name: str) -> str | None:
    """Exact key, else a unique best fuzzy match (OCR typos such as 'Viamin E'); None when unknown or ambiguous."""
    base = _dv_base(name)
    key = squash(base)
    key = re.sub(r"\b(rae|dfe|includes)\b", " ", key)
    key = re.sub(r"\bb (\d+)\b", r"b\1", key)
    key = " ".join(key.split())
    key = _ALIAS.get(key, key)
    if key in DV:
        return key
    # fuzzy only for letter typos: tokens containing digits must match exactly ("vitamin b1" never becomes "vitamin b12")
    digits = [t for t in key.split() if any(c.isdigit() for c in t)]
    kinds = set(key.split()) & KIND_WORDS  # "carbohydrate net" never fuzzily becomes "carbohydrate"
    pool = [k for k in DV if [t for t in k.split() if any(c.isdigit() for c in t)] == digits and kinds <= set(k.split())]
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


DV_SLACK = 0.5  # percentage points: integer rounding of the printed %DV
INT_REL_CAP = 0.05  # an integer amount below 100 is trusted to +-5 % at most (not +-0.5: "1 mg" is not "0.5..1.5 mg")
REGIMES = ("current", "pre2016")  # DV[key][0] is the current (2016 rule) DV; the remaining entries are pre-2016 values


def _regime_dvs(key: str) -> dict[str, list[tuple[float, str]]]:
    vals = DV[key]
    return {"current": vals[:1], "pre2016": vals[1:] or vals[:1]}


def single_dv(key: str) -> bool:
    """All regimes agree on this nutrient's DV (iron 18 mg, folate 400 mcg ...)."""
    return len({v * TO_MG[u] for v, u in DV[key]}) == 1


def dv_matches(name: str, amount_text: str, amount: float | None, unit: str, pct: float) -> set[str]:
    """Regimes whose DV makes the printed %DV equal amount / DV, allowing only the rounding of the printed amount (half a unit
    of its last digit; for integers below 100 at most INT_REL_CAP of the amount) and DV_SLACK points of the printed %DV."""
    key = dv_key(name)
    if key is None or amount is None or amount <= 0 or unit not in TO_MG or pct < MIN_PCT_FOR_CHECK:
        return set()
    if key.startswith("vitamin "):  # the letter designator must be read exactly ("Vitamin Be" is not Vitamin E)
        toks = squash(source_base(name)).split()
        if key.split()[1] not in toks and not (key == "vitamin d" and "d3" in toks):
            return set()
    body = amount_text.replace(",", "")
    decimals = len(body.split(".", 1)[1]) if "." in body else 0
    half = 0.5 * 10 ** (-decimals)
    if decimals == 0 and amount < 100:
        half = min(half, INT_REL_CAP * amount)
    out: set[str] = set()
    for regime, vals in _regime_dvs(key).items():
        for val, u in vals:
            ref = val * TO_MG[u]
            lo, hi = (amount - half) * TO_MG[unit] / ref * 100.0, (amount + half) * TO_MG[unit] / ref * 100.0
            if lo - DV_SLACK <= pct <= hi + DV_SLACK:
                out.add(regime)
    return out


def dv_consistent(name: str, amount_text: str, amount: float | None, unit: str, pct: float, regime: str | None = None) -> bool:
    """M23 corroboration: two independent printed numbers (amount, %DV) agree this tightly. With a known panel ``regime`` only
    that regime's DV counts, and a match in BOTH regimes of a nutrient whose DVs differ is ambiguous (rejected). With no known
    regime, only nutrients whose DV is the same in every regime can be corroborated."""
    m = dv_matches(name, amount_text, amount, unit, pct)
    if not m:
        return False
    key = dv_key(name)
    assert key is not None
    if single_dv(key):
        return True
    if len(m) > 1:
        return False
    return regime is not None and regime in m
