"""M23 layout: split a two-column facts panel (typical of dense Supplement Facts) into a full-width top band and two column
regions, OCR them separately, and stack the column words into ONE virtual single-column panel for the unchanged parser.

Split detection needs BOTH pixel and text evidence (heuristic, uncalibrated):
- pixels: a vertical band in the middle 30-70 % of the crop that is ink-free (gutter) or fully inked (vertical rule) over a long
  run (>= MIN_RUN of the crop height), and both sides of it carry ink;
- text (the crop's first OCR read): >= MIN_SUPPORT lines that have a value token (amount or %) left of the split and an
  alphabetic word (a nutrient name) starting just right of it. A single-column panel whose names and amounts are separated by
  white space fails this test (right of the gap there are numbers, not names).
Stacking keeps a reversible mapping, so every word/line/row box in the output is in crop pixels again."""
from __future__ import annotations

import re
from dataclasses import dataclass

import cv2
import numpy as np
from PIL import Image

from .models import BBox, Line, Word

MIN_RUN = 0.45
MIN_SUPPORT = 3
BRIDGE = 0.012  # fraction of the crop height: longer interruptions (a text line, a thick bar) end a gutter/rule run
STACK_GAP = 200  # virtual px between the stacked columns (prevents wrapped-row joins across columns)


@dataclass(frozen=True)
class ColumnSplit:
    x: int  # split x in crop pixels
    y0: int  # columns start here; above is the full-width top band
    kind: str  # "gutter" or "rule"

    def regions(self, w: int, h: int) -> dict[str, tuple[int, int, int, int]]:
        """name -> (left, top, right, bottom) in crop pixels."""
        out = {"left": (0, self.y0, self.x, h), "right": (self.x, self.y0, w, h)}
        if self.y0 > 0:
            out = {"top": (0, 0, w, self.y0), **out}
        return out


def _value_like(t: str) -> bool:
    t = t.strip("*†‡,;:\"'“”")
    return any(c.isdigit() for c in t) and (t.endswith("%") or any(c.isalpha() for c in t[-3:]) or t.replace(".", "").isdigit())


# unit / qualifier tokens are never name evidence: a single-column panel with an aligned "mcg" or "DFE" column is not two columns
_UNIT_TOKENS = {"mg", "mcg", "ug", "\u00b5g", "\u03bcg", "g", "iu", "dfe", "rae", "ne", "kcal", "cal", "ml", "dv", "mog", "meg", "mcq",
                "meq", "moq", "mq", "rng", "rncg"}


def _alpha_word(t: str) -> bool:
    s = t.lstrip("(|[{")
    if s.lower().strip(".,:;*") in _UNIT_TOKENS or "%" in s:
        return False
    return len(s) >= 3 and s[:3].isalpha()


_SERV_RE = re.compile(r"serv(?:ing|\.)?\s*size|servings?\s+per|per\s+container", re.I)


def split_refused(left: list[Word], right: list[Word]) -> bool:
    """Two side-by-side PANELS (e.g. two products), not two columns of one panel: both sides carry a facts heading, or both a
    serving/servings header, or >= 2 nutrient names occur on both sides. Then the M20 side-by-side segmentation is kept."""
    from .classify import tolerant_heading
    from .names import lookup, nutrient_key
    from .parse import cluster_lines, heading_kind

    def side(ws: list[Word]) -> tuple[bool, bool, set[str]]:
        texts = [ln.text for ln in cluster_lines(ws)]
        head = any(heading_kind(t) for t in texts) or tolerant_heading(texts) is not None
        serv = any(_SERV_RE.search(t) for t in texts)
        names: set[str] = set()
        for t in texts:
            toks = []
            for tok in t.split():
                if any(c.isdigit() for c in tok):
                    break
                toks.append(tok)
            for k in range(min(3, len(toks)), 0, -1):
                nid, known = lookup(" ".join(toks[:k]))
                if known:
                    names.add(nutrient_key(" ".join(toks[:k]), nid))
                    break
        return head, serv, names

    lh, ls, ln = side(left)
    rh, rs, rn = side(right)
    return (lh and rh) or (ls and rs) or len(ln & rn) >= 2


_SEP_RE = re.compile(r"[|¦‖!Il\[\]{}()—_-]{1,3}")


def text_support(words: list[Word], lines: list[Line], x: int, slack: int) -> int:
    n = 0
    for ln in lines:
        ws = sorted((words[i] for i in ln.word_indices if not _SEP_RE.fullmatch(words[i].text)), key=lambda w: w.left)
        left = [w for w in ws if w.left + w.width <= x + slack // 2]
        right = [w for w in ws if w.left >= x - slack // 2]
        if left and right and any(_value_like(w.text) for w in left[-2:]) and right[0].left - x <= slack and _alpha_word(right[0].text):
            n += 1
    return n


def _longest_run(mask: np.ndarray, bridge: int) -> tuple[int, int]:
    """(length, start) of the longest True run, where False gaps of <= ``bridge`` rows (a horizontal rule or a stray mark
    crossing the gutter) do not break the run."""
    best = (0, 0)
    start = None
    gap = 0
    for y, v in enumerate(mask):
        if v:
            if start is None:
                start = y
            gap = 0
            end = y + 1
            if end - start > best[0]:
                best = (end - start, start)
        elif start is not None:
            gap += 1
            if gap > bridge:
                start, gap = None, 0
    return best


def find_column_split(im: Image.Image, words: list[Word], lines: list[Line]) -> ColumnSplit | None:
    """``im``: the crop (RGB/L, crop pixels); ``words``/``lines``: the crop's first OCR read in the same pixels."""
    g = np.asarray(im.convert("L"))
    h, w = g.shape
    if w < 120 or h < 120:
        return None
    ink = cv2.adaptiveThreshold(g, 1, cv2.ADAPTIVE_THRESH_MEAN_C, cv2.THRESH_BINARY_INV, 25, 15)
    band = max(2, w // 200)
    bridge = max(3, int(BRIDGE * h))
    runs: list[tuple[int, int, int, str]] = []  # (run length, x, y0, kind)
    for x in range(int(0.3 * w), int(0.7 * w)):
        col = ink[:, max(0, x - band):x + band + 1].mean(axis=1)
        for kind, mask in (("gutter", col < 0.02), ("rule", col > 0.6)):
            blen, bstart = _longest_run(mask, bridge)
            if blen >= MIN_RUN * h:
                runs.append((blen, x, bstart, kind))
    if not runs:
        return None
    top = max(r[0] for r in runs)
    plateau = sorted((r for r in runs if r[0] >= top - max(2, 0.02 * h)), key=lambda r: r[1])  # the longest clear/ruled bands
    groups: list[list[tuple[int, int, int, str]]] = []
    for r in plateau:  # contiguous x ranges; each is one candidate split at its middle
        if groups and r[1] - groups[-1][-1][1] <= 1:
            groups[-1].append(r)
        else:
            groups.append([r])
    slack = max(8, int(0.08 * w))
    scored = []
    for grp in groups:
        _, x, y0, kind = grp[len(grp) // 2]
        if ink[y0:, :x].mean() < 0.02 or ink[y0:, x:].mean() < 0.02:
            continue
        scored.append((text_support(words, lines, x, slack), len(grp), -x, x, y0, kind))
    if not scored:
        return None
    sup, _, _, x, y0, kind = max(scored)
    if sup < MIN_SUPPORT:
        return None
    if split_refused([w for w in words if w.left + w.width <= x], [w for w in words if w.left >= x]):
        return None
    return ColumnSplit(x=int(x), y0=int(y0), kind=kind)


@dataclass
class Stacked:
    """Words in virtual single-column coordinates + the mapping back to crop pixels."""
    words: list[Word]
    split: ColumnSplit
    right_shift: int  # virtual y offset of the right column

    def to_crop(self, b: BBox) -> BBox:
        if b.top >= self.right_shift:
            return BBox(left=b.left + self.split.x, top=b.top - self.right_shift, width=b.width, height=b.height)
        return b


def stack(parts: dict[str, list[Word]], split: ColumnSplit, h: int) -> Stacked:
    """``parts``: region name -> words in CROP pixels. Top and left keep their coordinates; the right column is moved below the
    left one (x relative to the split, y shifted by ``h + STACK_GAP``)."""
    shift = h + STACK_GAP
    out: list[Word] = list(parts.get("top", [])) + list(parts.get("left", []))
    for wd in parts.get("right", []):
        out.append(wd.model_copy(update={"left": max(0, wd.left - split.x), "top": wd.top + shift}))
    return Stacked(words=out, split=split, right_shift=shift)
