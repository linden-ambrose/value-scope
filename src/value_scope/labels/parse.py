"""Geometry-aware parser for US-style Nutrition Facts panels. Never guesses: ambiguity keeps the raw text and adds a flag.
OCR confusions (O/o->0, l/I/|->1, S->5) are corrected ONLY inside numeric tokens and always flagged ``ocr_numeric_fix``."""
from __future__ import annotations

import difflib
import re
from dataclasses import dataclass, field

from .dv import dv_consistent, dv_key, dv_matches, dv_mismatch, source_base
from .models import BBox, Column, IgnoredText, Line, Panel, Row, SegmentHeader, ServingSize, ServingsPerContainer, Word
from .names import fuzzy_name, lookup, nutrient_key, squash

LOW_CONF = 50.0  # uncalibrated: below this a token is flagged ``low_confidence_ocr``
# HEURISTIC, UNCALIBRATED (a handful of practice photos only): a number/unit/percent token below this OCR confidence is not
# trusted, so its row is ``unparsed`` (flag ``low_confidence_number``) and a header value is null. Chosen conservatively because a
# dropped decimal point or a misread digit is often reported with mid-range confidence.
NUMBER_CONF_MIN = 85.0
# Side-by-side panel detection: a boundary needs this many lines where a new name starts after a complete name+value.
MIN_BOUNDARY_SUPPORT = 3
SEPARATORS = {"|", "¦", "‖", "||"}

CONF_MAP = str.maketrans({"O": "0", "o": "0", "l": "1", "I": "1", "|": "1", "S": "5"})
_CLS = "0-9OolI|S"
_BODY = rf"[{_CLS}][{_CLS}.,]*"
UNIT_MAP = {"g": "g", "gm": "g", "mg": "mg", "mcg": "mcg", "ug": "mcg", "µg": "mcg", "μg": "mcg", "kcal": "kcal", "ml": "ml", "iu": "iu"}
AMT_RE = re.compile(rf"^(<)?({_BODY})([A-Za-zµμ]{{1,6}})?$")
PCT_RE = re.compile(rf"^({_BODY})%$")
SERVINGS_WORDS = r"(?:container|package|pkg|bottle|can|box|bag|pouch|jar|tub)"
# approximate markers; "~" has no word boundary, "approx." ends in a dot
ABOUT = r"(?:\b(?:approximately|approx\.?|about|around)(?=\s|\d|$)|~)"


# M24: a wrapped name ("Total" / "Carbohydrate 4g") may sit up to this many line heights below its first line (was < 1.0)
WRAP_GAP_FACTOR = 1.25


# ---------------------------------------------------------------- line clustering

def cluster_lines(words: list[Word]) -> list[Line]:
    order = sorted(range(len(words)), key=lambda i: (words[i].top + words[i].height / 2, words[i].left))
    groups: list[list[int]] = []
    ranges: list[tuple[int, int]] = []
    for i in order:
        w = words[i]
        top, bot = w.top, w.top + w.height
        if groups:
            lt, lb = ranges[-1]
            overlap = min(bot, lb) - max(top, lt)
            if overlap > 0 and overlap >= 0.5 * min(bot - top, lb - lt):
                groups[-1].append(i)
                ranges[-1] = (min(lt, top), max(lb, bot))
                continue
        groups.append([i])
        ranges.append((top, bot))
    lines: list[Line] = []
    for idx, g in enumerate(groups):
        g.sort(key=lambda i: words[i].left)
        ws = [words[i] for i in g]
        left, top = min(w.left for w in ws), min(w.top for w in ws)
        right, bottom = max(w.left + w.width for w in ws), max(w.top + w.height for w in ws)
        lines.append(Line(
            index=idx, text=" ".join(w.text for w in ws), bbox=BBox(left=left, top=top, width=right - left, height=bottom - top),
            word_indices=list(g), mean_conf=round(sum(w.conf for w in ws) / len(ws), 1),
        ))
    return lines


# ---------------------------------------------------------------- numbers

def parse_number(body: str) -> tuple[float | None, list[str]]:
    flags: list[str] = []
    fixed = body.translate(CONF_MAP)
    if fixed != body:
        flags.append("ocr_numeric_fix")
    # US labels only: "1,200" is a thousands separator; "1.200" (European thousands) and any decimal comma ("1,20") are
    # ambiguous between locales and never read. A leading 0 ("0.420") cannot be a thousands group, so it stays a decimal.
    if re.fullmatch(r"\d{1,3}(,\d{3})+(\.\d+)?", fixed):
        return float(fixed.replace(",", "")), flags
    if re.fullmatch(r"[1-9]\d{0,2}(\.\d{3})+", fixed) or "," in fixed:
        return None, flags + ["separator_ambiguous"]
    if re.fullmatch(r"0\d+", fixed):  # M23: "042" / "018" is a dropped decimal point ("0.42"), never 42
        return None, flags + ["decimal_point_missing"]
    if re.fullmatch(r"\d+(\.\d+)?", fixed):
        return float(fixed), flags
    return None, flags + ["number_unparseable"]


def _clean(tok: str) -> str:
    """Strip footnote markers and trailing punctuation OCR attaches to a token (``35%,`` ``60%:`` ``11%"``)."""
    return tok.strip().strip("\"'“”‘’").rstrip("*†‡,;:\"'“”’").strip()


def _norm_unit(u: str | None) -> str | None:
    return None if u is None else UNIT_MAP.get(u.lower().rstrip("."))


# M23: OCR spellings of a unit that are unambiguous by shape ("mcg" read as "mog"/"meg"/"mcq", "mg" as "mq"). A row whose unit
# needed this fix is trusted ONLY when its printed %DV independently confirms amount AND unit (``dv_corroborated``).
OCR_UNIT_FIX = {"mog": "mcg", "meg": "mcg", "mcq": "mcg", "meq": "mcg", "moq": "mcg", "mcg9": "mcg", "rncg": "mcg", "mq": "mg", "rng": "mg"}


def _fix_unit(u: str | None) -> str | None:
    return None if u is None else OCR_UNIT_FIX.get(u.lower().rstrip("."))


def _is_candidate(tok: str, nxt: str | None) -> bool:
    m = AMT_RE.match(tok)
    if m:
        body, unit = m.group(2), m.group(3)
        if any(c.isdigit() for c in body):
            return True
        return (_norm_unit(unit) or _fix_unit(unit)) is not None or (
            unit is None and nxt is not None and ((_norm_unit(_clean(nxt)) or _fix_unit(_clean(nxt))) is not None or _clean(nxt) == "%"))
    pm = PCT_RE.match(tok)
    return pm is not None


# ---------------------------------------------------------------- rows

@dataclass
class _Group:
    value: float | None = None
    amount_text: str | None = None
    unit_text: str | None = None
    unit: str | None = None
    comparator: str | None = None
    pct: float | None = None
    has_amount: bool = False
    qualifier: str | None = None
    conf: float = 100.0  # min OCR confidence of the amount and unit tokens
    pct_conf: float = 100.0
    flags: set[str] = field(default_factory=set)


@dataclass
class _Parsed:
    name: str
    groups: list[_Group]
    flags: set[str]


def parse_row_tokens(tokens: list[Word]) -> _Parsed | None:
    """Split tokens into <name> <amount groups>. Returns None when there is no usable name."""
    toks = _split_glued([(_clean(w.text), w.conf) for w in tokens if _clean(w.text)])
    if toks and toks[0][0].lower() == "includes" and any(t.lower() == "added" for t, _ in toks):
        ai = next(i for i, (t, _) in enumerate(toks) if t.lower() == "added")
        j = ai
        while j < len(toks) and re.fullmatch(r"[A-Za-z]+\.?", toks[j][0]):
            j += 1
        toks = toks[ai:j] + toks[1:ai] + toks[j:]
    toks, name_fixed = _fix_vitamin_designator(toks)
    n = len(toks)
    left = _left_percent_row(toks)
    if left is not None:
        return left
    name_end = n
    for i, (t, _) in enumerate(toks):
        nxt = toks[i + 1][0] if i + 1 < n else None
        if t == "<" or t.lower() == "less" and nxt is not None and nxt.lower() == "than" or _is_candidate(t, nxt):
            name_end = i
            break
    name = " ".join(t for t, _ in toks[:name_end]).strip(" :")
    bracket_fixed = False
    if re.search(r"[{\[][^)}\]]*[)}\]]|\([^)}\]]*[}\]]", name):  # M24: OCR bracket glyphs of a "(...)" pair
        fixed_name = re.sub(r"[{\[]", "(", re.sub(r"[}\]]", ")", name))
        bracket_fixed, name = fixed_name != name, fixed_name
    if not any(c.isalpha() for c in name):
        return None
    rest = toks[name_end:]
    groups: list[_Group] = []
    flags: set[str] = set()
    pending_lt = False
    i = 0
    m = len(rest)

    def attach_pct(body: str, conf: float) -> None:
        val, fl = parse_number(body)
        g = groups[-1] if groups and groups[-1].pct is None else None
        if g is None:
            g = _Group()
            groups.append(g)
        g.flags.update(fl)
        if val is None:
            g.flags.add("dv_unparseable")
        g.pct = val
        g.pct_conf = min(g.pct_conf, conf)
        if conf < LOW_CONF:
            g.flags.add("low_confidence_ocr")

    while i < m:
        t, conf = rest[i]
        low = t.lower()
        nxt = rest[i + 1][0] if i + 1 < m else None
        if t == "<":
            pending_lt = True
            i += 1
            continue
        if low == "less" and nxt is not None and nxt.lower() == "than":
            pending_lt = True
            i += 2
            continue
        pm = PCT_RE.match(t)
        if pm:
            attach_pct(pm.group(1), conf)
            i += 1
            continue
        am = AMT_RE.match(t)
        if am and _is_candidate(t, nxt):
            body, unit_tok = am.group(2), am.group(3)
            g = _Group(has_amount=True, comparator="<" if (am.group(1) or pending_lt) else None)
            pending_lt = False
            consumed = 1
            g.conf = conf
            if unit_tok is None and nxt is not None:
                if nxt == "%":
                    attach_pct(body, min(conf, rest[i + 1][1]))
                    i += 2
                    continue
                if (_norm_unit(nxt) or _fix_unit(nxt)) is not None:
                    unit_tok, consumed = nxt, 2
                    g.conf = min(conf, rest[i + 1][1])
            val, fl = parse_number(body)
            g.value, g.amount_text = val, body
            g.flags.update(fl)
            g.unit_text, g.unit = unit_tok, _norm_unit(unit_tok)
            if g.unit is None and _fix_unit(unit_tok) is not None:
                g.unit = _fix_unit(unit_tok)
                g.flags.add("ocr_unit_fix")
            if conf < LOW_CONF:
                g.flags.add("low_confidence_ocr")
            groups.append(g)
            i += consumed
            continue
        if low in ("dfe", "rae") and groups and groups[-1].qualifier is None:
            groups[-1].qualifier = t.upper()
        else:
            flags.add("trailing_text" if groups else "unrecognized_token")
        i += 1
    if name_fixed:
        flags.add("ocr_name_fix")
    if bracket_fixed:
        flags.add("ocr_bracket_normalised")
    # M23: "1 8 mg" is one number split by OCR (1.8) or two columns; a bare unitless number right before another amount is
    # never resolved by guessing (Calories legitimately print unitless numbers)
    if not squash(name).startswith("calories") and any(
            a.has_amount and a.unit_text is None and a.pct is None and b.has_amount for a, b in zip(groups, groups[1:])):
        flags.add("split_number_ambiguous")
    return _Parsed(name=name, groups=groups, flags=flags)


# M23: OCR glues a name word to its amount ("Fiber7g"); split only <3+ letters><number><mass unit> (never "B12", "Omega3")
_GLUED_RE = re.compile(r"^([A-Za-z]{3,})(\d[\d.,]*(?:g|mg|mcg))$")


def _split_glued(toks: list[tuple[str, float]]) -> list[tuple[str, float]]:
    out: list[tuple[str, float]] = []
    for t, c in toks:
        m = _GLUED_RE.match(t)
        out.extend([(m.group(1), c), (m.group(2), c)] if m else [(t, c)])
    return out


# M23: the token right after "Vitamin" when OCR read the letter as a digit ("Vitamin 86" = B6, "Vitamin 812" = B12, "Vitamin 03"
# = D3, "©" = C). Exact tokens only; B6 and B12 stay distinct; anything else (e.g. "Vitamin 8") is left as read. A fixed name
# is trusted only with a confident, regime-consistent printed %DV (else `ocr_name_fix_unconfirmed`); "€" is not mapped.
VITAMIN_DESIGNATOR_FIX = {"©": "C", "03": "D3", "02": "D2", "0": "D", "81": "B1", "82": "B2", "83": "B3", "85": "B5", "86": "B6", "87": "B7",
                          "89": "B9", "812": "B12"}


def _fix_vitamin_designator(toks: list[tuple[str, float]]) -> tuple[list[tuple[str, float]], bool]:
    out, fixed = list(toks), False
    for i in range(len(out) - 1):
        if out[i][0].lower() == "vitamin" and out[i + 1][0] in VITAMIN_DESIGNATOR_FIX and i + 2 < len(out):
            out[i + 1] = (VITAMIN_DESIGNATOR_FIX[out[i + 1][0]], out[i + 1][1])
            fixed = True
    return out, fixed


def _left_percent_row(toks: list[tuple[str, float]]) -> _Parsed | None:
    """``0% Vitamin A`` / ``20 % Calcium``: the percent precedes the name and nothing else follows => one dv_only group."""
    if not toks:
        return None
    pm = PCT_RE.match(toks[0][0])
    if pm and any(c.isdigit() for c in pm.group(1)):
        body, conf, k = pm.group(1), toks[0][1], 1
    elif len(toks) > 1 and toks[1][0] == "%" and re.fullmatch(_BODY, toks[0][0]) and any(c.isdigit() for c in toks[0][0]):
        body, conf, k = toks[0][0], min(toks[0][1], toks[1][1]), 2
    else:
        return None
    name_toks = toks[k:]
    name = " ".join(t for t, _ in name_toks).strip(" :")
    if not any(c.isalpha() for c in name):
        return None
    flags = {"dv_left_of_name"}
    if any(_is_candidate(t, name_toks[j + 1][0] if j + 1 < len(name_toks) else None) and any(c.isdigit() for c in t) for j, (t, _) in enumerate(name_toks)):
        flags.add("dv_position_ambiguous")
    val, fl = parse_number(body)
    g = _Group(pct=val, pct_conf=conf, flags=set(fl) | ({"dv_unparseable"} if val is None else set()) | ({"low_confidence_ocr"} if conf < LOW_CONF else set()))
    return _Parsed(name=name, groups=[g], flags=flags)


# ---------------------------------------------------------------- side-by-side segmentation

def _alpha_start(tok: str) -> bool:
    return re.match(r"^[^\w(\[{]*[A-Za-z]{2,}", tok) is not None


def _value_tok(tok: str) -> bool:
    t = _clean(tok)
    m = AMT_RE.match(t.lstrip("<"))
    if m and any(c.isdigit() for c in m.group(2)):
        return True
    pm = PCT_RE.match(t)
    return pm is not None and any(c.isdigit() for c in pm.group(1))


def restart_indices(ws: list[Word]) -> list[int]:
    """Indices of words (x order) where a NEW nutrient name starts after a complete ``name value`` in the same line and is itself
    followed by a value: two rows merged on one visual line."""
    out: list[int] = []
    seen_name = seen_value = False
    depth = 0
    includes = bool(ws) and _clean(ws[0].text).lower().startswith("includ")
    for k, w in enumerate(ws):
        t = _clean(w.text)
        low = t.lower().strip(".,:;")
        if t[:1] in "([{":
            depth += 1
        if depth:
            if any(c in t for c in ")]}"):
                depth -= 1
            continue
        if _value_tok(t):
            if seen_name:
                seen_value = True
            continue
        if not _alpha_start(t) or _norm_unit(low) is not None or _fix_unit(low) is not None or low in ("dfe", "rae", "less", "than", "dv", "daily", "value"):
            continue
        if seen_name and seen_value:
            if includes and low == "added":
                includes = seen_value = False
                continue
            if any(_value_tok(x.text) for x in ws[k + 1:]):
                out.append(k)
                seen_value = False
            continue
        seen_name = True
    return out


@dataclass
class _Unit:
    line_index: int
    seg: int
    words: list[Word]
    flags: set[str] = field(default_factory=set)


def _median(xs: list[float]) -> float:
    ys = sorted(xs)
    return ys[len(ys) // 2] if ys else 0.0


def find_boundaries(line_words: list[list[Word]]) -> list[int]:
    """x positions of side-by-side panel/column boundaries: clusters of name-restart x positions (and repeated ``Amount`` column
    headers) supported by at least MIN_BOUNDARY_SUPPORT distinct lines."""
    heights = [w.height for ws in line_words for w in ws]
    tol = max(4.0, 0.8 * _median([float(h) for h in heights]))
    cands: list[tuple[int, int]] = []
    for li, raw in enumerate(line_words):
        ws = [w for w in raw if _clean(w.text) not in SEPARATORS]
        for k in restart_indices(ws):
            cands.append((ws[k].left, li))
        amounts = [w for w in ws if _clean(w.text).lower() == "amount"]
        for w in amounts[1:]:
            cands.append((w.left, li))
    cands.sort()
    out: list[int] = []
    i = 0
    while i < len(cands):
        j = i
        while j + 1 < len(cands) and cands[j + 1][0] - cands[i][0] <= tol:
            j += 1
        if len({li for _, li in cands[i:j + 1]}) >= MIN_BOUNDARY_SUPPORT:
            out.append(cands[i][0])
        i = j + 1
    return out


def _overlapping(ws: list[Word]) -> bool:
    """Two words sharing most of their x extent on one line => two printed lines were merged by line clustering.
    M23 exception: two digit-free (name) words at the same height (centres <= 0.25 of the smaller height apart) are a Tesseract
    box-width artefact of small, blurred text ("Pantothenic" / "Acid"), not a merged line; a value word is never exempt."""
    for a, b in zip(ws, ws[1:]):
        ov = min(a.left + a.width, b.left + b.width) - max(a.left, b.left)
        dy = abs((a.top + a.height / 2) - (b.top + b.height / 2))
        same_line_names = dy <= 0.25 * min(a.height, b.height) and not any(c.isdigit() for c in a.text + b.text)
        if ov > 0.5 * min(a.width, b.width) and not same_line_names:
            return True
    return False


def segment_line(line_index: int, raw: list[Word], boundaries: list[int], tol: float) -> list[_Unit]:
    ws = [w for w in raw if _clean(w.text) not in SEPARATORS]
    units = [_Unit(line_index=line_index, seg=s, words=[]) for s in range(len(boundaries) + 1)]
    straddle: set[int] = set()
    for w in ws:
        seg = sum(1 for b in boundaries if w.left >= b - tol / 2)
        for bi, b in enumerate(boundaries):
            if w.left < b - tol / 2 and w.left + w.width > b + tol / 2:
                straddle.update({bi, bi + 1})
        units[seg].words.append(w)
    out = [u for u in units if u.words]
    for u in out:
        if u.seg in straddle:
            u.flags.add("segment_straddle")
        if _overlapping(u.words):
            u.flags.add("overlapping_words")
        if restart_indices(u.words):
            u.flags.add("segment_ambiguous")
    return out


# ---------------------------------------------------------------- header recognisers

HEADINGS = {"nutrition_facts": "nutrition facts", "supplement_facts": "supplement facts"}


def heading_kind(text: str) -> str | None:
    """``nutrition_facts`` / ``supplement_facts`` (substring, or a fuzzy match on a short line), else None."""
    low = text.lower()
    for kind, h in HEADINGS.items():
        if h in low:
            return kind
    if len(low.split()) <= 4:
        for kind, h in HEADINGS.items():
            if difflib.SequenceMatcher(None, low.strip(), h).ratio() >= 0.8:
                return kind
    return None


def is_heading(text: str) -> bool:
    return heading_kind(text) is not None


def _span_conf(ws: list[Word] | None, start: int, end: int) -> float:
    """Min OCR confidence of the words covering text[start:end] where text = ' '.join(w.text)."""
    if not ws:
        return 100.0
    pos, confs = 0, []
    for w in ws:
        a, b = pos, pos + len(w.text)
        if a < end and b > start:
            confs.append(w.conf)
        pos = b + 1
    return min(confs) if confs else 100.0


_SERVING_SIZE_RE = re.compile(r"serv(?:ing|\.)?\s*size", re.I)
# A serving-COUNT word: servings, serving, serv., svg(s), portion(s); OCR may glue it to a number ("4servings") or to "per"
# ("servingsper"). Preceded by "per" it is a column label ("Per serving"), not a count; followed by "size" it is the serving size.
_SERV_WORD_RE = re.compile(r"(?<![A-Za-z])(?<!per)(?<!per )(?:servings?|serv\.?|svgs?|portions?)(?![a-oq-z])(?!\s*size)", re.I)
_CONTAINER_WORD_RE = re.compile(rf"per|{SERVINGS_WORDS}", re.I)


def is_servings_line(text: str) -> bool:
    """A servings-per-container statement in any order/spacing ("4servings per container", "Servings: 4 per container",
    "Per container: 4 servings", "Serv. per container 4", "4 portions per container"). Never a column header."""
    t = re.sub(r"\bper\s+", "per ", text.replace("\u00a0", " "), flags=re.I)
    for m in _SERV_WORD_RE.finditer(t):
        if re.search(r"\bper\s*$", t[: m.start()], re.I):
            continue
        if _CONTAINER_WORD_RE.search(t[: m.start()]) or _CONTAINER_WORD_RE.search(t[m.end():]):
            return True
    return False


_PER_HEADER_RE = re.compile(r"\bper\s+(?:serving|container|package|pkg|100\s*(?:g|ml)|\d)", re.I)
_DV_RE = re.compile(r"daily\s*value|%\s*dv\b", re.I)


FRACTION_CHARS = "\u00bd\u2153\u2154\u00bc\u00be\u2155\u2156\u2157\u2158\u2159\u215a\u215b\u215c\u215d\u215e\u2044"
_RANGE_SEPS = {"-", "\u2013", "\u2014", "~", "to"}
_COUNT_SEPS = _RANGE_SEPS | {"/", "or", "&", "and", "+"}
_ABOUT_TOKEN = re.compile(r"^(?:approximately|approx\.?|about|around|~)$", re.I)
# a bare "2-3 servings" / "about 8 servings" line (no "per container") is a servings line only when it is the whole text
_BARE_SERVINGS_RE = re.compile(rf"^\s*(?:{ABOUT}\s*)?[0-9{FRACTION_CHARS}][0-9{FRACTION_CHARS}./,~\-\u2013\u2014\s]*(?:\s(?:to|or)\s[0-9{FRACTION_CHARS}./\s]+)?\s*servings\.?\s*$", re.I)


def _count_token(tok: str) -> bool:
    """Part of a servings count: contains a digit or fraction character, is a count separator, or an approximate marker."""
    low = tok.lower()
    return any(c.isdigit() or c in FRACTION_CHARS for c in tok) or low in _COUNT_SEPS or _ABOUT_TOKEN.match(tok) is not None


def _count_region(text: str, start: int, end: int, backwards: bool) -> list[tuple[str, int, int]]:
    toks = [(m.group(), m.start() + start, m.end() + start) for m in re.finditer(r"\S+", text[start:end])]
    if backwards:
        toks = toks[::-1]
    region: list[tuple[str, int, int]] = []
    for t in toks:
        if not _count_token(t[0]):
            break
        region.append(t)
    return region[::-1] if backwards else region


def _servings_value(text: str, ws: list[Word] | None = None) -> tuple[float | None, bool, list[str]]:
    """Count of a servings line (see ``is_servings_line``), case-insensitive, either order. The value is kept as printed (``1.0``
    stays 1.0). Only ONE plain number is a count: a fraction (``3 1/2``, ``1/2``, ``3½``), an alternative (``2 or 3``) or several
    numbers (``2 3``, or numbers on both sides of the phrase) => null + ``servings_ambiguous``; a range (``2-3``, ``2 to 3``,
    ``2~3``) => null + ``servings_range``; no count => null + ``servings_unparsed``. An approximate marker on either side is kept.
    A low-confidence number => null + ``low_confidence_number``."""
    raw = text.replace("\u00a0", " ")
    # un-glue OCR joins ("4servings", "1/2servings", "servingsper"); word offsets then no longer map, so confidence falls back
    # to the lowest-confidence digit word of the line
    t = re.sub(r"(?<=[\d" + FRACTION_CHARS + r"])(?=[A-Za-z])", " ", raw)
    t = re.sub(r"(servings?|serv\.?|svgs?|portions?)(?=per\b|per[A-Z]|per\s|container)", r"\1 ", t, flags=re.I)
    glued = t != raw
    m = next((x for x in _SERV_WORD_RE.finditer(t) if not re.search(r"\bper\s*$", t[: x.start()], re.I)), None)
    if m is None:
        return None, False, ["servings_unparsed"]
    tail = re.match(rf"\s*(?:per|/)\s*{SERVINGS_WORDS}\b\s*:?|\s*:", t[m.end():], re.I)
    end = m.end() + (tail.end() if tail else 0)
    before = _count_region(t, 0, m.start(), backwards=True)
    after = _count_region(t, end, len(t), backwards=False)
    # "Servings: 4 per container" / "Per container: 4 servings": the count may sit between the word and a later/earlier phrase
    approx_any = any(_ABOUT_TOKEN.match(tok) or tok.startswith("~") for tok, _, _ in before + after)
    has_num = lambda reg: any(any(c.isdigit() or c in FRACTION_CHARS for c in tok) for tok, _, _ in reg)  # noqa: E731
    if has_num(before) and has_num(after):
        region, both = before + after, True
    else:
        region, both = (before if has_num(before) else after), False
    if not has_num(region):
        word = re.match(rf"\s*(?:({ABOUT})\s*)?([A-Za-z]+)\b", t[end:], re.I)
        if word and word.group(2).lower() not in ("per",) and not re.fullmatch(SERVINGS_WORDS, word.group(2), re.I):
            return None, approx_any, ["servings_not_numeric", "servings_unparsed"]
        return None, approx_any, ["servings_unparsed"]
    if glued and ws:
        digit_confs = [w.conf for w in ws if any(c.isdigit() or c in FRACTION_CHARS for c in w.text)]
        ws = [Word(text=t, left=0, top=0, width=1, height=1, conf=min(digit_confs) if digit_confs else 100.0)]
    approx = approx_any
    core: list[tuple[str, int, int]] = []
    for k, (tok, a, b) in enumerate(region):
        if _ABOUT_TOKEN.match(tok) and not core:
            approx = True
            continue
        if tok.startswith("~") and not core and len(tok) > 1:
            approx = True
            tok, a = tok[1:], a + 1
        core.append((tok, a, b))
    if both or len(core) != 1 or "/" in core[0][0] or any(c in FRACTION_CHARS for c in core[0][0]):
        joined = " ".join(tok for tok, _, _ in core)
        is_range = re.search(rf"\d\s*(?:-|\u2013|\u2014|~|\bto\b)\s*\d", joined) is not None and not re.search(rf"[/{FRACTION_CHARS}]|\bor\b", joined)
        return None, approx, ["servings_range" if is_range else "servings_ambiguous"]
    tok, a, b = core[0]
    if re.search(r"\d\s*(?:-|\u2013|\u2014|~)\s*\d", tok):
        return None, approx, ["servings_range"]
    if not re.fullmatch(_BODY, tok):
        return None, approx, ["servings_ambiguous"]
    val, fl = parse_number(tok)
    if val is not None and _span_conf(ws, a, b) < NUMBER_CONF_MIN:
        val, fl = None, fl + ["low_confidence_number"]
    return val, approx, fl


_METRIC_RE = re.compile(rf"(?<![\w.])(?=[{_CLS}.,]*\d)({_BODY})\s*(g|ml)\b", re.I)


def _parse_serving_size(text: str, ws: list[Word] | None = None) -> ServingSize:
    """``Serving size 1 Scoop (36.3g)``: household text + metric g/ml (case-insensitive). Low-confidence metric => null + flag."""
    m = _SERVING_SIZE_RE.search(text)
    off = m.end() if m else 0
    rest = text[off:].strip(" :") if m else text
    off = text.index(rest, off) if rest else off
    flags: list[str] = []
    vals: dict[str, set[float]] = {"g": set(), "ml": set()}
    for mm in _METRIC_RE.finditer(rest):
        if not any(c.isdigit() for c in mm.group(1)):
            continue
        val, fl = parse_number(mm.group(1))
        flags += fl
        if val is not None and _span_conf(ws, off + mm.start(), off + mm.end()) < NUMBER_CONF_MIN:
            flags.append("low_confidence_number")
            continue
        if val is not None:
            vals[mm.group(2).lower()].add(val)
    out: dict[str, float | None] = {}
    for unit, s in vals.items():
        if len(s) > 1:
            flags.append("serving_size_ambiguous")
            out[unit] = None
        else:
            out[unit] = next(iter(s)) if s else None
    household = _METRIC_RE.sub("", rest)
    household = re.sub(r"\(\s*[/,;]?\s*\)", "", household)
    household = re.sub(r"\s+", " ", household).strip(" ()/,;:-")
    approx = re.search(ABOUT, rest, re.I) is not None
    if approx:
        household = re.sub(rf"^{ABOUT}\s*", "", household, flags=re.I).strip() or ""
    if not household:
        household = ""
    if not household and out["g"] is None and out["ml"] is None:
        flags.append("serving_size_unparsed")
    return ServingSize(
        raw_text=rest, household_text=household or None, grams=out["g"], ml=out["ml"], approximate=approx, flags=sorted(set(flags)),
    )


def basis_of_header(text: str) -> str:
    low = text.lower()
    if re.search(r"container|package|pkg", low):
        return "per_container"
    if re.search(r"100\s*g\b", low):
        return "per_100g"
    if re.search(r"100\s*ml\b", low):
        return "per_100ml"
    if "serving" in low:
        return "per_serving"
    return "unknown"


def _header_columns(words: list[Word]) -> list[Column]:
    cols: list[Column] = []
    idx = [i for i, w in enumerate(words) if w.text.lower().strip(".:") == "per"]
    for k, start in enumerate(idx):
        end = idx[k + 1] if k + 1 < len(idx) else len(words)
        seg: list[Word] = []
        for w in words[start:end]:
            lw = w.text.lower()
            if seg and (lw.startswith("%") or lw.startswith("daily")):
                break
            seg.append(w)
        text = " ".join(w.text for w in seg)
        xs = [w.left + w.width / 2 for w in seg]
        cols.append(Column(basis=basis_of_header(text), header_text=text, x_center=round(sum(xs) / len(xs))))  # type: ignore[arg-type]
    return cols


# ---------------------------------------------------------------- panel

@dataclass
class Signals:
    has_heading: bool = False
    heading: str | None = None
    has_serving_size: bool = False
    has_servings_per_container: bool = False
    has_calories: bool = False
    has_dv_header: bool = False
    nutrient_row_matches: int = 0


def _union(ws: list[Word]) -> BBox:
    left, top = min(w.left for w in ws), min(w.top for w in ws)
    return BBox(left=left, top=top, width=max(w.left + w.width for w in ws) - left, height=max(w.top + w.height for w in ws) - top)


def _tol(line_words: list[list[Word]]) -> float:
    return max(4.0, 0.8 * _median([float(w.height) for ws in line_words for w in ws]))


SEGMENT_FLAGS = {"segment_straddle", "overlapping_words", "segment_ambiguous", "dv_position_ambiguous", "split_number_ambiguous"}
_TO_G = {"g": 1.0, "mg": 1e-3, "mcg": 1e-6}
MAX_G_PER_SERVING = 1000.0  # heuristic bound when the serving mass is not printed
MAX_KCAL_PER_SERVING = 5000.0
KCAL_PER_G_MAX = 9.0 * 1.2  # fat energy density plus rounding slack


def _implausible(name: str, amount: float, unit: str, basis: str, size: ServingSize | None, servings: ServingsPerContainer | None) -> bool:
    """Simple per-basis bounds (heuristic): one nutrient cannot outweigh its basis; energy cannot exceed ~9 kcal/g."""
    grams = size.grams if size is not None else None
    if basis == "per_100g":
        cap_g, cap_kcal = 100.0, 100.0 * KCAL_PER_G_MAX
    elif basis == "per_container":
        n = servings.value if servings is not None else None
        cap_g = grams * n if grams is not None and n is not None else None
        cap_kcal = cap_g * KCAL_PER_G_MAX if cap_g is not None else None
    elif basis == "per_100ml":
        cap_g, cap_kcal = None, None
    else:
        cap_g = grams if grams is not None else MAX_G_PER_SERVING
        cap_kcal = grams * KCAL_PER_G_MAX if grams is not None else MAX_KCAL_PER_SERVING
    if unit in _TO_G:
        return cap_g is not None and amount * _TO_G[unit] > cap_g
    if unit == "kcal":
        return cap_kcal is not None and amount > cap_kcal
    return False


# Daily Value reference footnote (US): its amounts are reference intakes, not the product's nutrients.
_FOOTNOTE_RE = re.compile(
    r"your\s+daily\s+values?\s+(?:may|are)|calories:?\s*2[,.]?000\s+2[,.]?500|percent\s+da\w*\s+values?\s+(?:\(\w+\)\s+)?(?:are|is)\s+based"
    r"|%\s*daily\s+values?\s+(?:\(\w+\)\s+)?(?:are|is)\s+based|daily\s+value\s*\(?dv\)?\s+tells\s+you",
    re.I,
)
# classic 2,000 / 2,500 calorie reference table amounts (g or mg as printed), keyed like dv.DV
_REFERENCE_TABLE: dict[str, tuple[str, set[float]]] = {
    "fat": ("g", {65.0, 80.0}), "saturated fat": ("g", {20.0, 25.0}), "cholesterol": ("mg", {300.0}),
    "sodium": ("mg", {2400.0, 2300.0}), "carbohydrate": ("g", {300.0, 375.0}), "fiber": ("g", {25.0, 30.0}),
    "potassium": ("mg", {3500.0, 4700.0}),
}


def _is_reference_row(p: _Parsed) -> bool:
    """``Sodium Less than 2,400mg 2,400mg`` / ``Dietary Fiber 25g 30g`` / ``Total Fat Less than 65g``: every amount is a reference
    intake of the footnote table, there is no %DV, and the row has a ``less than`` or two amounts."""
    key = dv_key(p.name)
    amts = [g for g in p.groups if g.has_amount]
    if key not in _REFERENCE_TABLE or not amts or any(g.pct is not None for g in p.groups):
        return False
    unit, ref = _REFERENCE_TABLE[key]
    if not all(g.unit == unit and g.value in ref for g in amts):
        return False
    return any(g.comparator for g in amts) or len(amts) >= 2


def _resolve_header(sv_hits: list[tuple[float | None, bool, list[str], str]], sz_hits: list[ServingSize], flags: set[str]) -> tuple[ServingsPerContainer | None, ServingSize | None]:
    servings: ServingsPerContainer | None = None
    if sv_hits:
        vals = {h[0] for h in sv_hits}
        if len(vals) > 1:
            flags.add("servings_conflict")
            servings = ServingsPerContainer(raw_text=" | ".join(h[3] for h in sv_hits), value=None, approximate=False, flags=["servings_conflict"])
        else:
            v, approx, fl, text = sv_hits[0]
            servings = ServingsPerContainer(raw_text=text, value=v, approximate=approx, flags=sorted(set(fl)))
    size: ServingSize | None = None
    if sz_hits:
        size = sz_hits[0]
        if len(sz_hits) > 1 and any((h.grams, h.ml, h.household_text) != (size.grams, size.ml, size.household_text) for h in sz_hits):
            flags.add("serving_size_conflict")
            size = ServingSize(raw_text=" | ".join(h.raw_text for h in sz_hits), household_text=None, grams=None, ml=None, approximate=False, flags=["serving_size_conflict"])
    return servings, size


def parse_panel(words: list[Word], lines: list[Line], *, side_by_side: bool = True) -> tuple[Panel, Signals]:
    """``side_by_side=False`` (M23): the words are already ONE column (a two-column panel OCRed per column and stacked, see
    layout.py), so no side-by-side segment boundaries are searched."""
    sig = Signals()
    servings_hits: dict[int, list[tuple[float | None, bool, list[str], str]]] = {}
    size_hits: dict[int, list[ServingSize]] = {}
    header_by_seg: dict[int, list[list[Column]]] = {}
    line_words: list[list[Word]] = [[words[i] for i in ln.word_indices] for ln in lines]
    boundaries = find_boundaries(line_words) if side_by_side else []
    tol = _tol(line_words)

    # ---- segment every line at the panel boundaries, then recognise header kinds per segment
    units: list[_Unit] = []
    kinds: list[str] = []
    for ln, ws in zip(lines, line_words):
        hk = heading_kind(ln.text)
        if hk is not None:
            sig.has_heading = True
            sig.heading = sig.heading or hk
            units.append(_Unit(line_index=ln.index, seg=0, words=ws))
            kinds.append("heading")
            continue
        for u in segment_line(ln.index, ws, boundaries, tol):
            text = " ".join(w.text for w in u.words)
            kind = "other"
            if _SERVING_SIZE_RE.search(text):
                sig.has_serving_size, kind = True, "serving_size"
                size_hits.setdefault(u.seg, []).append(_parse_serving_size(text, u.words))
            elif is_servings_line(text) or _BARE_SERVINGS_RE.match(text):
                # checked BEFORE column headers: a servings statement never becomes a "per container" column
                sig.has_servings_per_container, kind = True, "servings"
                sv = _servings_value(text, u.words)
                servings_hits.setdefault(u.seg, []).append((sv[0], sv[1], sv[2], text))
            elif _PER_HEADER_RE.search(text) and not lookup(text.split()[0])[1]:
                kind = "columns"
                header_by_seg.setdefault(u.seg, []).append(_header_columns(u.words))
                sig.has_dv_header = sig.has_dv_header or _DV_RE.search(text) is not None
            elif _DV_RE.search(text):
                sig.has_dv_header, kind = True, "dv"
            units.append(u)
            kinds.append(kind)
    at = {(u.line_index, u.seg): k for k, u in enumerate(units)}

    # ---- Daily Value reference footnote: from its first line down, per segment, nothing is a nutrient row
    ignored: list[IgnoredText] = []
    foot_start: dict[int, int] = {}
    for k, u in enumerate(units):
        if kinds[k] != "heading" and _FOOTNOTE_RE.search(" ".join(w.text for w in u.words)):
            foot_start[u.seg] = min(foot_start.get(u.seg, u.line_index), u.line_index)
    for k, u in enumerate(units):
        if kinds[k] in ("other", "dv") and u.seg in foot_start and u.line_index >= foot_start[u.seg]:
            kinds[k] = "footnote"
            ignored.append(IgnoredText(line_index=u.line_index, segment_index=u.seg, text=" ".join(w.text for w in u.words), reason="dv_footnote"))

    # ---- rows (wrapped rows joined within the same segment only)
    parsed_rows: list[tuple[_Unit, list[Word], _Parsed, bool]] = []
    for k, u in enumerate(units):
        if kinds[k] != "other":
            continue
        ws = u.words
        uflags = set(u.flags)
        p = parse_row_tokens(ws)
        wrapped = False
        nk = at.get((u.line_index + 1, u.seg))
        if nk is not None and kinds[nk] == "other" and len(ws) <= 4 and (p is None or not p.groups):
            nu = units[nk]
            gap = _union(nu.words).top - (_union(ws).top + _union(ws).height)
            if gap <= WRAP_GAP_FACTOR * _union(ws).height:
                nxt_alone = parse_row_tokens(nu.words)
                joined = parse_row_tokens(ws + nu.words)
                a_known = p is not None and lookup(p.name)[1]
                if joined is not None and joined.groups and (
                    (not a_known and (nxt_alone is None or lookup(joined.name)[1])) or (a_known and nxt_alone is None)
                ):
                    p, ws, wrapped = joined, ws + nu.words, True
                    uflags |= nu.flags
                    kinds[nk] = "consumed"
        if p is not None and p.groups and _is_reference_row(p):
            ignored.append(IgnoredText(line_index=u.line_index, segment_index=u.seg, text=" ".join(w.text for w in ws), reason="dv_reference_row"))
            continue
        if p is not None and (p.groups or lookup(p.name)[1]):
            parsed_rows.append((_Unit(line_index=u.line_index, seg=u.seg, words=ws, flags=uflags), ws, p, wrapped))

    # ---- header
    # One column-header line per segment. If several header lines disagree (a basis that the chosen, widest header does not
    # contain, e.g. a stray "per container" line plus "Amount per serving"), fail closed: no columns, rows `unknown` +
    # `column_header_conflict`, so nothing becomes an explicit per-container amount.
    columns_by_seg: dict[int, list[Column]] = {}
    header_conflict: set[int] = set()
    for seg, cands in header_by_seg.items():
        usable = [c for c in cands if c]
        if not usable:
            continue
        chosen = max(usable, key=len)
        if {c.basis for cs in usable for c in cs} - {c.basis for c in chosen}:
            header_conflict.add(seg)
        else:
            columns_by_seg[seg] = chosen
    columns = sorted((c for cs in columns_by_seg.values() for c in cs), key=lambda c: c.x_center)
    flags: set[str] = set()
    if header_conflict:
        flags.add("column_header_conflict")
    if boundaries:
        flags.add("side_by_side_segments")

    segs = range(len(boundaries) + 1)
    headers = {g: _resolve_header(servings_hits.get(g, []), size_hits.get(g, []), flags) for g in segs}
    servings, size = headers[0]
    segment_headers: list[SegmentHeader] = []
    if boundaries:
        for g in segs:
            sv, sz = headers[g]
            segment_headers.append(SegmentHeader(segment_index=g, servings_per_container=sv, serving_size=sz, flags=[] if (sv or sz) else ["no_own_header"]))
            if not (sv or sz) and any(r[0].seg == g for r in parsed_rows):
                flags.add("segment_header_missing")
    if ignored:
        flags.add("dv_footnote_ignored")

    # ---- M23: the panel's DV regime (current 2016 rule vs pre-2016), voted only by CONFIDENT amount + %DV pairs that match exactly
    # one regime; conflicting votes or no vote leave it undetermined (then only single-DV nutrients can be corroborated)
    votes: set[str] = set()
    for _u, _ws, p, _w in parsed_rows:
        if "ocr_name_fix" in p.flags:  # an OCR-fixed name never votes (its identity is what is being checked)
            continue
        if not (lookup(p.name)[1] or lookup(source_base(p.name))[1]):  # M24: only exactly read nutrient names vote
            continue
        for g in p.groups:
            if (g.has_amount and g.value is not None and g.amount_text is not None and g.pct is not None and not g.comparator
                    and "ocr_unit_fix" not in g.flags and g.conf >= NUMBER_CONF_MIN and g.pct_conf >= NUMBER_CONF_MIN):
                m = dv_matches(p.name, g.amount_text, g.value, _norm_unit(g.unit_text) or "", g.pct)
                if len(m) == 1:
                    votes |= m
    regime = next(iter(votes)) if len(votes) == 1 else None

    # ---- emit rows
    rows: list[Row] = []
    evidence: set[str] = set()
    for u, ws, p, wrapped in parsed_rows:
        line_idx, seg = u.line_index, u.seg
        cols = columns_by_seg.get(seg, [])
        servings, size = headers.get(seg, (None, None))  # a row only ever uses its own segment's header
        text = " ".join(w.text for w in ws)
        suggested, known = lookup(p.name + (f" {p.groups[0].qualifier}" if p.groups and p.groups[0].qualifier else ""))
        name = p.name + (f" {p.groups[0].qualifier}" if p.groups and p.groups[0].qualifier else "")
        base_flags = set(p.flags) | u.flags | ({"wrapped_row"} if wrapped else set())
        if not known:  # M23: a Supplement Facts source form "Zinc (as zinc oxide)" names the nutrient before the parenthesis
            src = source_base(p.name)
            if src != p.name.strip():
                suggested, known = lookup(src + (f" {p.groups[0].qualifier}" if p.groups and p.groups[0].qualifier else ""))
                if known:
                    base_flags.add("name_source_form")
        if not known:  # M24: an OCR-mangled but unambiguous nutrient name (hint only; the row then needs a confirming %DV)
            src = source_base(p.name)
            fixed = fuzzy_name(src)
            if fixed is not None:
                name = fixed + name[len(src):] if name.startswith(src) else fixed
                suggested, known = lookup(fixed)
                base_flags |= {"ocr_name_fuzzy"} | ({"name_source_form"} if src != p.name.strip() else set())
        if not known:
            base_flags.add("unrecognized_nutrient_name")
        # classifier evidence only (no mapping): a recognised name, ignoring a Supplement Facts source form "(as ...)"
        base_name = re.split(r"[({\[]", p.name, maxsplit=1)[0]
        if p.groups and "ocr_name_fuzzy" not in base_flags and (known or lookup(base_name)[1]):  # a repaired name is no evidence
            evidence.add(squash(base_name if not known else name))
        untrusted_segment = bool(base_flags & SEGMENT_FLAGS)
        groups = p.groups
        implied_kcal = squash(name).startswith("calories")
        if seg in header_conflict and groups:
            bases = ["unknown"] * len(groups)
            base_flags.add("column_header_conflict")
        elif len(groups) > 2:
            bases = ["unknown"] * len(groups)
            base_flags.add("too_many_columns")
        elif len(groups) == 2:
            if len(cols) == 2:
                bases = [c.basis for c in cols]
            else:
                bases = ["unknown", "unknown"]
                base_flags.add("dual_column_unlabeled")
                flags.add("dual_column_unlabeled")
        elif len(groups) == 1:
            if len(cols) == 1:
                bases = [cols[0].basis]
            elif len(cols) >= 2:
                bases = ["unknown"]
                base_flags.add("column_ambiguous")
            elif size is not None:
                bases = ["per_serving"]
                base_flags.add("basis_inferred_from_serving_size")
            else:
                bases = ["unknown"]
        else:
            bases = []
            base_flags.add("no_amount_found")
        if not groups:
            rows.append(Row(
                index=len(rows), line_index=line_idx, segment_index=seg, original_text=text, name=name, suggested_nutrient_id=suggested,
                status="unparsed", amount=None, amount_text=None, comparator=None, unit=None, dv_percent=None, basis="unknown",
                bbox=_union(ws), flags=sorted(base_flags),
            ))
            continue
        for g, basis in zip(groups, bases):
            f = set(base_flags) | g.flags
            unit = g.unit
            status = "present"
            amount = g.value
            dv = g.pct
            if dv is not None and g.pct_conf < NUMBER_CONF_MIN:
                f.add("dv_low_confidence")
            if not g.has_amount:
                status = "dv_only"
                amount = None
                if g.pct is None or g.pct_conf < NUMBER_CONF_MIN:
                    status, dv = "unparsed", None
                    f.add("low_confidence_number" if g.pct is not None else "dv_unparseable")
            else:
                if unit is None and g.unit_text is None and implied_kcal:
                    unit = "kcal"
                if unit is None:
                    status, amount = "unparsed", None
                    f.add("unit_unrecognized" if g.unit_text else "unit_missing")
                elif g.value is None:
                    status = "unparsed"
                else:
                    if g.conf < NUMBER_CONF_MIN:
                        f.add("low_confidence_number")
                    if not g.comparator and _implausible(name, g.value, unit, basis, size, servings):
                        f.add("implausible")
                    if not g.comparator and g.pct is not None and dv_mismatch(name, g.value, unit, g.pct):
                        f.add("dv_amount_mismatch")
                    # M23: a low-confidence amount, a unit fix or a name fix is trusted only when the row's own CONFIDENT printed %DV
                    # independently confirms it in the panel's DV regime (dv.dv_consistent); otherwise it stays unparsed.
                    needs = f & {"low_confidence_number", "ocr_unit_fix", "ocr_name_fix", "ocr_name_fuzzy"}
                    if needs and not f & {"implausible", "dv_amount_mismatch"}:
                        ok = (not g.comparator and g.pct is not None and g.amount_text is not None and g.pct_conf >= NUMBER_CONF_MIN
                              and "dv_low_confidence" not in f and dv_consistent(name, g.amount_text, g.value, unit, g.pct, regime))
                        if ok:
                            f.add("dv_corroborated")
                            if "low_confidence_number" in f:
                                f.discard("low_confidence_number")
                                f.add("low_confidence_number_dv_corroborated")
                        else:
                            if "ocr_unit_fix" in f:
                                f.add("ocr_unit_fix_unconfirmed")
                            if f & {"ocr_name_fix", "ocr_name_fuzzy"}:
                                f.add("ocr_name_fix_unconfirmed")
                    if f & {"low_confidence_number", "implausible", "dv_amount_mismatch", "ocr_unit_fix_unconfirmed", "ocr_name_fix_unconfirmed"}:
                        status, amount = "unparsed", None
                    elif g.comparator:
                        status, amount = "less_than", None
                    elif g.value == 0:
                        status = "zero"
            if untrusted_segment and status != "unparsed":
                status, amount = "unparsed", None
            if "dv_low_confidence" in f:
                dv = None
            rows.append(Row(
                index=len(rows), line_index=line_idx, segment_index=seg, original_text=text, name=name, suggested_nutrient_id=suggested,
                status=status, amount=amount, amount_text=g.amount_text, comparator="<" if g.comparator else None, unit=unit,  # type: ignore[arg-type]
                dv_percent=dv, basis=basis, bbox=_union(ws), flags=sorted(f),  # type: ignore[arg-type]
            ))

    # Several rows for ONE canonical nutrient (registry hint, else the squashed name: "Total Sugars" = "Sugars") in one segment and
    # basis. Different values => all `unparsed` (`duplicate_row_conflict`). Identical values => rows kept as extracted but flagged
    # `duplicate_nutrient_row` (panel `duplicate_nutrient_rows`) and NO container amount is derived for that nutrient (fail closed).
    seen: dict[tuple[int, str, str], list[Row]] = {}
    for r in rows:
        if r.status in ("present", "zero", "less_than"):
            seen.setdefault((r.segment_index, nutrient_key(r.name, r.suggested_nutrient_id), r.basis), []).append(r)
    for rs in seen.values():
        if len(rs) < 2:
            continue
        if len({(r.amount, r.unit, r.status, r.amount_text) for r in rs}) > 1:
            flags.add("duplicate_row_conflict")
            for r in rs:
                r.flags = sorted(set(r.flags) | {"duplicate_row_conflict"})
                r.status, r.amount = "unparsed", None
        else:
            flags.add("duplicate_nutrient_rows")
            for r in rs:
                r.flags = sorted(set(r.flags) | {"duplicate_nutrient_row"})

    sig.nutrient_row_matches = len(evidence)
    sig.has_calories = any(squash(r.name).startswith("calories") for r in rows)
    servings, size = headers[0]
    panel = Panel(
        servings_per_container=servings, serving_size=size, columns=columns, segment_boundaries=boundaries, segment_headers=segment_headers,
        rows=rows, ignored_text=ignored, container_amounts=[], flags=sorted(flags),
    )
    return panel, sig
