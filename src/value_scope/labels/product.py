"""M27 label-first product pipeline (local, offline, experimental; a separate entry point: the Tesseract default and the M26
hybrid are unchanged).

  uv run python -m value_scope.labels.product --input products.json --output out.json [--crops-dir <git-ignored dir>]

Manifest: {"products": [{"product_id": str, "variant": {flavor?, net_weight?, servings_per_container?, count?}, "images": [path, ...]}]}
(paths relative to the manifest folder or absolute; the output names images by index + basename only).

Per product: every image gets the cheap Tesseract + OpenCV candidate scan (M21-M24 pipeline, bounded calls) -> label candidates
ranked by bounded panel evidence (heading, serving header, %DV/amount header, ruled table, supported numeric rows capped, crop
completeness, digit confidence; NOT the raw row count) -> crop of the best panel (localizer crop; extended to a heading/serving
line found just outside it on an axis-aligned crop) -> PaddleOCR (M25 adapter) on that crop as the PRIMARY extractor (1-2 reads,
bounded) -> existing parser + M22-M24 gates; Tesseract reads of the crop/overlapping regions and of the other label images may
only ADD disputes (M26 rules: any disagreement -> untrusted; agreement never verifies) -> eligibility state + reason codes:

- ``no_label``: no image reaches likely-label evidence.
- ``extraction_unavailable``: PaddleOCR assets absent or every read failed.
- ``label_unusable``: ``unreadable``, ``no_supported_quantity`` (no trusted row with unit and known basis), ``panel_ambiguity``
  (side-by-side panels with their own headers, or an extra panel that reads a shared nutrient differently).
- ``label_usable``: otherwise. Flavor and net-weight differences from the listing are NEVER blocking (user policy, 2026-10-15:
  ValueScope evaluates the seller's label image, it does not guarantee the image matches the listing's flavor); they are kept
  as non-blocking diagnostics (``variant_discrepancy:flavor`` / ``variant_discrepancy:net_weight`` flags, ``variant_check``
  evidence). A servings-count difference (declared vs printed, or between label images) sets ``servings_conflict``
  (per-serving values stay usable; per-container blocked).
Per-container amounts and nutrient-per-price are never produced as usable here (``per_container: blocked``). Every value stays
``label_extraction``, unverified, ``not_linked``."""
from __future__ import annotations

import argparse
import io
import json
import re
import resource
import sys
import time
from pathlib import Path
from typing import Any

from PIL import Image

from . import pipeline as P
from .dv import dv_consistent
from .classify import CROP_THRESHOLDS, NEGATIVE_LINE_RE, classify_crop, crop_evidence, negative_line_indices, tolerant_heading
from .hybrid import (
    _bases, _identity_clash, _key, _own_header_segments, _paddle_read, _readings, _reparse, _rv, _servings_values, validate_lines,
)
from .inputs import DEFAULT_MAX_BYTES, DEFAULT_MAX_PIXELS, Entry, InputError, load_entry
from .models import Panel
from .ocr import DEFAULT_PSM, MAX_VARIANT_PIXELS, SMALL_TEXT_PX, OcrError, render_variant, variant_feasible
from .paddle_ocr import STARTUP_TIMEOUT_S, availability, close_session, get_session, provenance as paddle_provenance
from .parse import cluster_lines, parse_number, parse_panel
from .preprocess import preprocess

SCHEMA = "m27.label_product.v1"
MAX_PRODUCTS = 100
MAX_IMAGES_PER_PRODUCT = 12
MAX_EXTRACT_CANDIDATES = 2  # label images read by PaddleOCR per product (best first; the next only when the first is unusable)
DEFAULT_PADDLE_READS = 2
DEFAULT_PADDLE_TIMEOUT_S = 60.0
DEFAULT_MAX_PRODUCT_PADDLE_S = 150.0
VARIANT_KEYS = {"flavor", "net_weight", "servings_per_container", "count"}
STATES = ("no_label", "label_unusable", "extraction_unavailable", "label_usable")
_TRUSTED = ("present", "zero", "less_than")
_RANK = {"likely_label": 2, "uncertain": 1, "other": 0}
FLAVOR_TERMS = (
    "chocolate", "vanilla", "strawberry", "banana", "cookies", "caramel", "mocha", "coffee", "cinnamon", "peanut", "mint", "orange",
    "lemon", "lime", "grapefruit", "berry", "blueberry", "raspberry", "cherry", "grape", "peach", "mango", "pineapple", "watermelon",
    "fudge", "unflavored", "coconut", "apple", "tropical", "punch", "pistachio", "birthday", "salted", "horchata", "matcha",
)
_FLAVOR_STOP = {"and", "with", "the", "flavor", "flavour", "flavored", "flavoured", "natural", "artificial", "naturally"}
_SERVING_LINE_RE = re.compile(r"serving\s*size|servings?\s+per", re.I)


class ManifestError(InputError):
    pass


# ---------------------------------------------------------------- manifest

def load_manifest(path: Path, *, max_products: int = MAX_PRODUCTS, max_images: int = MAX_IMAGES_PER_PRODUCT) -> list[dict]:
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise ManifestError(f"cannot read manifest {path.name}: {exc.__class__.__name__}") from exc
    items = doc.get("products") if isinstance(doc, dict) else None
    if not isinstance(items, list):
        raise ManifestError('manifest must be an object with a "products" list')
    if len(items) > max_products:
        raise ManifestError(f"too many products: {len(items)} > {max_products}")
    out: list[dict] = []
    seen_ids: set[str] = set()
    for i, it in enumerate(items):
        if not isinstance(it, dict) or set(it) - {"product_id", "variant", "images"}:
            raise ManifestError(f"product {i}: an object with product_id, variant, images only")
        pid = it.get("product_id")
        if not isinstance(pid, str) or not pid.strip() or len(pid) > 200 or pid in seen_ids:
            raise ManifestError(f"product {i}: product_id must be a unique non-empty string of at most 200 characters")
        seen_ids.add(pid)
        var = it.get("variant") or {}
        if not isinstance(var, dict) or set(var) - VARIANT_KEYS:
            raise ManifestError(f"product {pid}: variant keys must be among {sorted(VARIANT_KEYS)}")
        for k, v in var.items():
            ok = (isinstance(v, str) and 0 < len(v) <= 200) or (isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0)
            if not ok:
                raise ManifestError(f"product {pid}: variant.{k} must be a short string or a positive number")
        imgs = it.get("images")
        if not isinstance(imgs, list) or any(not isinstance(x, str) or not x for x in imgs):
            raise ManifestError(f"product {pid}: images must be a list of path strings")
        out.append(dict(product_id=pid, variant=dict(var), images=list(imgs), truncated=max(0, len(imgs) - max_images),
                        paths=[(Path(x) if Path(x).is_absolute() else path.parent / x) for x in imgs[:max_images]]))
    return out


# ---------------------------------------------------------------- per-image scan and ranking

def _whole_ev(ent: dict) -> dict:
    ocr = ent["ocr"]
    panel = _reparse(ocr)
    _, sig = parse_panel(ocr.words, ocr.lines)
    return crop_evidence(sig, panel, [ln.text for ln in ocr.lines], ocr.words, 0.0)


def panel_score(cls, ev: dict) -> float:
    """Bounded label-panel evidence (0..~25). Raw row counts are capped (more garbage rows must not win)."""
    complete = bool(ev.get("heading")) and bool(ev.get("serving_size") or ev.get("servings_per_container"))
    return round(10.0 * _RANK[cls.label] + 3.0 * bool(ev.get("heading")) + 2.0 * bool(ev.get("serving_parsed"))
                 + 1.0 * bool(ev.get("amount_header") or ev.get("daily_value")) + 2.0 * min(int(ev.get("amount_rows") or 0), 4) / 4
                 + 1.0 * (int(ev.get("rules") or 0) >= CROP_THRESHOLDS["crop_min_rules"]) + 2.0 * float(ev.get("numeric_conf") or 0.0)
                 + 1.0 * complete, 3)


def _reject_reason(cls, texts: list[str]) -> str:
    if cls.label == "uncertain":
        return "label_evidence_insufficient"
    neg = negative_line_indices(texts)
    if texts and len(neg) >= max(2, len(texts) // 5):
        return "ingredient_warning_or_directions_text"
    return "not_label"


def scan_image(e: Entry, *, timeout_s: float, max_ocr_calls: int) -> dict:
    cap: dict = {}
    res = P._analyse(e, engine="tesseract", fixture_dir=None, timeout_s=timeout_s, psm=DEFAULT_PSM, localizer_name="opencv",
                     max_ocr_calls=max_ocr_calls, capture=cap)
    best = cap["best"]
    ev = best.get("ev") if best is not cap["entries"][0] else None
    ev = ev if ev is not None else _whole_ev(best)
    cls = best["cls"]
    whole_texts = [ln.text for ln in cap["entries"][0]["ocr"].lines]
    return dict(res=res, cap=cap, best=best, cls=cls, ev=ev, score=panel_score(cls, ev), whole_texts=whole_texts,
                reject=None if cls.label == "likely_label" else _reject_reason(cls, whole_texts))


# ---------------------------------------------------------------- crop (header retained)

def _line_box(ln) -> tuple[int, int, int, int]:
    return (ln.bbox.left, ln.bbox.top, ln.bbox.width, ln.bbox.height)


def heading_lines(lines) -> list:
    """Lines that read as a Nutrition/Supplement Facts heading (one per OCR line)."""
    return [ln for ln in lines if tolerant_heading([ln.text]) is not None]


def multiple_panels(scan: dict) -> bool:
    """One-panel-per-image contract (user clarification): two distinct facts headings in the whole-image read or in the chosen
    crop's read, or a second non-overlapping likely-label panel with its own heading -> the image is unsupported (never merged)."""
    cap, best = scan["cap"], scan["best"]
    if len(heading_lines(cap["entries"][0]["ocr"].lines)) >= 2 or len(heading_lines(best["ocr"].lines)) >= 2:
        return True
    return any((x.get("ev") or {}).get("heading") for x in cap["extra"])


def choose_crop(scan: dict) -> dict:
    """The chosen panel's crop. ONE panel per image: an axis-aligned crop (no warp/deskew) whose own read lacks the facts heading or
    the serving header may be extended UPWARD ONLY to a heading / serving-size / servings-per-container line of the whole-image read
    that lies just above it (bottom within 35% of the crop height above the crop top, horizontal overlap >= 50% of the line). The
    added strip is refused when it holds a second facts heading (the crop already has one) or any nutrient row (amount + unit).
    Returns the image to OCR, its scale and the frame shift to the original crop frame."""
    cap, best = scan["cap"], scan["best"]
    whole = cap["entries"][0]
    if best is whole:
        W, H = cap["pre"].original_size
        return dict(kind="whole_image", im=cap["im"], scale=cap["pre"].scale, box=(0, 0, W, H), shift=(0, 0), transforms=["whole_image"],
                    extended=None, entry=best, refused=None)
    c = best["cand"]
    texts = [ln.text for ln in best["ocr"].lines]
    has_head = tolerant_heading(texts) is not None
    has_serv = any(_SERVING_LINE_RE.search(t) for t in texts)
    axis = best["prov"]["warp"] == "none" and not best["prov"]["rotation_deg"]
    out = dict(kind="crop", im=best["cim"], scale=best["cpre"].scale, box=c.box, shift=(0, 0), transforms=list(best["crop"].transforms or []),
               extended=None, entry=best, refused=None)
    if not axis or (has_head and has_serv) or cap.get("original") is None:
        return out
    x, y, w, h = c.box
    add = []
    for ln in whole["ocr"].lines:
        is_head = tolerant_heading([ln.text]) is not None
        want = (not has_head and is_head) or (not has_serv and _SERVING_LINE_RE.search(ln.text))
        if not want:
            continue
        lx, ly, lw, lh = _line_box(ln)
        ov = min(lx + lw, x + w) - max(lx, x)
        gap = y - (ly + lh)
        above = ly < y and -0.25 * lh <= gap <= 0.35 * h
        if ov >= 0.5 * max(1, lw) and above:
            add.append(ln)
    if not add:
        return out
    W, H = cap["original"].size
    y0 = max(0, min(ln.bbox.top for ln in add) - 8)
    x0 = max(0, min([x] + [ln.bbox.left for ln in add]) - 8)
    x1 = min(W, max([x + w] + [ln.bbox.left + ln.bbox.width for ln in add]) + 8)
    # the added strip (above the crop) must not contain a second panel's heading or any nutrient row
    strip = [ln for ln in whole["ocr"].lines if y0 <= ln.bbox.top + ln.bbox.height / 2 < y
             and min(ln.bbox.left + ln.bbox.width, x1) - max(ln.bbox.left, x0) > 0]
    heads = heading_lines(strip)
    strip_words = [whole["ocr"].words[i] for ln in strip for i in ln.word_indices]
    rows = False
    if strip_words:
        sp, _ = parse_panel(strip_words, cluster_lines(strip_words))
        rows = any(r.amount_text is not None and r.unit is not None for r in sp.rows)
    if (has_head and heads) or len(heads) > 1:
        out["refused"] = "second_heading_in_strip"
        return out
    if rows:
        out["refused"] = "nutrient_rows_in_strip"
        return out
    y1 = y + h
    crop = cap["original"].crop((x0, y0, x1, y1))
    buf = io.BytesIO()
    crop.save(buf, format="PNG")
    cim, cpre = preprocess(buf.getvalue())
    out.update(im=cim, scale=cpre.scale, box=(x0, y0, x1 - x0, y1 - y0), shift=(x - x0, y - y0),
               transforms=["crop", "extend_up_to_header"] + cpre.steps, extended=dict(lines_added=len(add)))
    return out


# ---------------------------------------------------------------- PaddleOCR primary extraction

def _shift_words(lines: list[dict], dx: float, dy: float, scale: float) -> list[dict]:
    """Paddle line boxes in the (extended) crop's OCR pixels -> shifted so that /scale lands in the ORIGINAL crop frame."""
    if not dx and not dy:
        return lines
    return [dict(ln, box=[ln["box"][0] - dx * scale, ln["box"][1] - dy * scale, ln["box"][2] - dx * scale, ln["box"][3] - dy * scale])
            for ln in lines]


def paddle_reads(crop: dict, *, n_reads: int, timeout_s: float, budget_s: float, reader=None) -> tuple[list[dict], str | None, int, dict]:
    img, scale = crop["im"], crop["scale"]
    hts = sorted(w.height * (crop["entry"]["cpre"].scale if crop["kind"] == "crop" else scale) for w in crop["entry"]["ocr"].words)
    small = bool(hts) and hts[len(hts) // 2] < SMALL_TEXT_PX
    plan = ["base", "upscale_2x" if small and variant_feasible(img, "upscale_2x") else "otsu"][:max(1, n_reads)]
    rules = crop["entry"]["cand"].features.get("rules", 0.0) if crop["kind"] == "crop" else 0.0
    reads: list[dict] = []
    calls = 0
    versions: dict[str, str] = {}
    started = time.monotonic()
    for j, transform in enumerate(plan):
        left = budget_s - (time.monotonic() - started)
        if left <= 0:
            crop["reads_stopped"] = "time_cap"  # M30: surfaced (wall-clock budget cut the read plan)
            if not reads:
                return [], "paddle_time_cap", calls, versions
            break
        vim, extra = render_variant(img, transform)
        if vim.size[0] * vim.size[1] > MAX_VARIANT_PIXELS:
            crop["reads_stopped"] = "pixel_cap"  # M30: surfaced (deterministic size limit)
            if not reads:
                return [], "paddle_pixel_cap", calls, versions
            break
        calls += 1
        try:
            if reader is not None:
                raw = reader(vim, min(timeout_s, left), min(STARTUP_TIMEOUT_S, left))
            else:
                s = get_session()
                raw = s.read_lines(vim, min(timeout_s, left), startup_timeout_s=min(STARTUP_TIMEOUT_S, left))
                versions = dict(s.versions)
            lines = validate_lines(raw)
        except OcrError as exc:
            return [], f"paddle_{exc.code}", calls, versions
        except (ValueError, KeyError, TypeError):
            return [], "paddle_invalid_output", calls, versions
        lines = _shift_words(lines, crop["shift"][0], crop["shift"][1], scale * extra)
        reads.append(_paddle_read(lines, scale * extra, transform, j, rules, versions, split_glued=True))
    return reads, None, calls, versions


# M27 correction experiment (NOT accepted: no dev gain; internal parameter only, OFF by default, not exposed in the CLI): a single PaddleOCR read row may stay trusted without a second agreeing read only when its line
# score is high, its unit explicit, its name a registry nutrient (no repair/fix flags), its %DV (if printed) is regime-consistent
# with the amount (dv.dv_consistent, regime unknown: only single-DV nutrients corroborate),
# and NO read anywhere (Paddle, Tesseract variants/overlapping crops/whole image, other label images) reads that nutrient differently.
SINGLE_READ_MIN_CONF = 95.0
SINGLE_READ_ALLOWED_FLAGS = frozenset({"dv_corroborated", "basis_inferred_from_serving_size"})


def _untrust(r, flag: str, flags: set[str]) -> None:
    r.status, r.amount = "unparsed", None
    r.flags = sorted(set(r.flags) | {flag})
    flags.add(flag)


def primary_combine(reads: list[dict], t_frame: list[Panel], t_overlap: list[Panel], t_disputed: dict[str, set],
                    other_images: list[Panel], *, single_read_trust: bool = False) -> tuple[Panel | None, Any, dict]:
    """PaddleOCR is primary; Tesseract only adds disputes/corroboration (M26 rules). Returns (gated panel or None when Paddle does
    not read a label, Paddle classification, summary)."""
    raw = [dict(r, panel=r["panel"].model_copy(deep=True)) for r in reads]
    pch = max(reads, key=lambda r: (r["quality"], -r["index"]))
    P._gate_crop_panel(pch, [raw[i] for i, r in enumerate(reads) if r is not pch] + [dict(panel=p.model_copy(deep=True)) for p in t_frame])
    cls, _ = classify_crop(pch["sig"], pch["panel"], pch["texts"], pch["ocr"].words, pch["ocr"].mean_conf, pch["rules"])
    panel: Panel = pch["panel"]
    summary: dict[str, Any] = {"chosen_read": pch["transform"], "conflicts": []}
    if cls.label != "likely_label":
        return None, cls, summary
    p_panels = [r["panel"] for r in raw]
    p_vals, t_vals = _readings(p_panels), _readings(t_overlap)
    t_bases = _bases(t_overlap)
    trusted_other: dict[str, set] = {}
    for p in other_images:
        for r in p.rows:
            if r.status in _TRUSTED and _rv(r) is not None:
                trusted_other.setdefault(_key(r), set()).add(_rv(r))
    frame_rows = [x for p in t_frame for x in p.rows]
    flags = set(panel.flags)
    if single_read_trust:
        o_vals = _readings(other_images)
        raw_rows = raw[reads.index(pch)]["panel"].rows
        for i, r in enumerate(panel.rows):
            q = raw_rows[i] if i < len(raw_rows) else None
            if q is None or r.flags != sorted(set(q.flags) | {"ocr_variant_uncorroborated"}) or "ocr_variant_uncorroborated" in q.flags:
                continue  # only rows whose ONLY gate finding is "no second read of this crop agrees"
            k, qv = _key(q), _rv(q)
            confs = [pch["ocr"].words[j].conf for j in pch["ocr"].lines[q.line_index].word_indices] if 0 <= q.line_index < len(pch["ocr"].lines) else []
            ok = (q.status in _TRUSTED and q.unit is not None and qv is not None and q.suggested_nutrient_id is not None
                  and set(q.flags) <= SINGLE_READ_ALLOWED_FLAGS and confs and min(confs) >= SINGLE_READ_MIN_CONF
                  and (q.dv_percent is None or dv_consistent(q.name, q.amount_text or "", q.amount, q.unit, q.dv_percent))
                  and p_vals.get(k, set()) <= {qv} and t_vals.get(k, set()) <= {qv} and o_vals.get(k, set()) <= {qv} and k not in t_disputed)
            if ok:
                panel.rows[i] = q.model_copy(update={"flags": sorted(set(q.flags) | {"single_read_trusted"})})
                flags.add("single_read_trusted")
    for r in panel.rows:
        if r.status not in _TRUSTED:
            continue
        k, mine = _key(r), _rv(r) or (r.comparator, r.amount, r.unit)
        why, flag = None, None
        if len(p_vals.get(k, set())) > 1:
            why, flag = "paddle_reads_disagree", "ocr_variant_disagreement"
        elif t_vals.get(k, set()) - {mine} or (k in t_disputed and t_disputed[k] - {mine}):
            why, flag = "tesseract_reads_differently", "hybrid_engine_disagreement"
        elif r.basis != "unknown" and t_bases.get(k, set()) - {r.basis}:
            why, flag = "basis_disagreement", "hybrid_engine_disagreement"
        elif any(_identity_clash(r, x) for x in frame_rows):
            why, flag = "identity_disagreement", "hybrid_engine_disagreement"
        elif trusted_other.get(k, set()) - {mine}:
            why, flag = "other_label_image_reads_differently", "cross_image_conflict"
        if why:
            _untrust(r, flag, flags)
            summary["conflicts"].append({"key": k, "kind": why})
    # servings: any other count read by Tesseract (any read of the crop/overlap) or by the other Paddle read -> null
    spc = panel.servings_per_container
    if spc is not None and spc.value is not None:
        others = (_servings_values(t_overlap) | _servings_values(p_panels)) - {spc.value}
        if others:
            panel.servings_per_container = spc.model_copy(update={"value": None, "approximate": False,
                                                                  "flags": sorted(set(spc.flags) | {"hybrid_servings_disagreement"})})
            flags.add("hybrid_servings_disagreement")
    panel.flags = sorted(flags)
    panel.container_amounts = []  # M27: per-container values are never produced as usable
    return panel, cls, summary


# ---------------------------------------------------------------- variant check

_QTY = re.compile(r"(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:[.,]\d+)?)\s*(lbs?|pounds?|oz|ounces?|kg|kilograms?|g|grams?)\b", re.I)
_NET_LINE_RE = re.compile(r"\bnet\s*\.?\s*(?:w(?:t|eight)|contents?|qty|quantity)\b", re.I)
_CROSS_SELL_RE = re.compile(r"also\s+try|available\s+in|other\s+flavou?rs?|try\s+(?:our|all|the)|also\s+available|more\s+flavou?rs|new\s+flavou?rs?", re.I)
_FLAVOR_PHRASE_RE = re.compile(
    r"\b(?:natural(?:ly)?|artificial(?:ly)?)\b(?:\s*(?:and|&|/)\s*(?:natural|artificial)(?:ly)?)?(?:\s+[a-z]+){0,3}?\s+flavou?r(?:s|ed|ings?)?\b"
    r"|\b[a-z]+\s+flavou?red\b|\bflavou?red\s+with\b.*|\bwith\s+other\s+natural\s+flavou?rs?\b", re.I)
_UNIT_G = {"g": 1.0, "gram": 1.0, "grams": 1.0, "kg": 1000.0, "kilogram": 1000.0, "kilograms": 1000.0, "oz": 28.349523125, "ounce": 28.349523125,
           "ounces": 28.349523125, "lb": 453.59237, "lbs": 453.59237, "pound": 453.59237, "pounds": 453.59237}
_DIGIT_AS_LETTER = str.maketrans({"0": "o", "1": "l", "3": "e", "5": "s", "8": "b"})
MAX_FLAVOR_LINE_WORDS = 6


def quantities_g(text: str) -> list[float]:
    """Every mass quantity in ``text`` in grams. "1,360 g" is a US thousands separator (comma + exactly 3 digits); "1,5 kg" a decimal comma."""
    out = []
    for m in _QTY.finditer(text or ""):
        num = m.group(1)
        num = num.replace(",", "") if re.fullmatch(r"\d{1,3}(?:,\d{3})+(?:\.\d+)?", num) else num.replace(",", ".")
        try:
            v = float(num)
        except ValueError:
            continue
        u = m.group(2).lower()
        if u in _UNIT_G and v > 0:
            out.append(v * _UNIT_G[u])
    return out


def declared_net_grams(text) -> list[float]:
    return quantities_g(text) if isinstance(text, str) else []


def _norm_words(text: str) -> list[str]:
    toks = re.findall(r"[a-z0-9]+", text.lower())
    return [t.translate(_DIGIT_AS_LETTER) if re.search(r"[a-z]", t) else t for t in toks]


def _excluded(lines) -> set[int]:
    """Indices of ingredient/directions/warning blocks (the matching line AND its continuation lines until a vertical break or a
    heading) and of cross-sell lines."""
    order = sorted(range(len(lines)), key=lambda i: (lines[i].bbox.top, lines[i].bbox.left))
    neg = negative_line_indices([ln.text for ln in lines]) | {i for i, ln in enumerate(lines) if NEGATIVE_LINE_RE.search(ln.text)}
    out = {i for i, ln in enumerate(lines) if _CROSS_SELL_RE.search(ln.text)}
    for i in neg:
        out.add(i)
        prev = lines[i]
        for j in order[order.index(i) + 1:]:
            ln = lines[j]
            gap = ln.bbox.top - (prev.bbox.top + prev.bbox.height)
            hov = min(ln.bbox.left + ln.bbox.width, prev.bbox.left + prev.bbox.width) - max(ln.bbox.left, prev.bbox.left)
            if gap > 0.8 * max(ln.bbox.height, prev.bbox.height) or tolerant_heading([ln.text]) is not None:
                break
            if hov <= 0:
                continue  # another column at the same height: not this block
            out.add(j)
            prev = ln
    return out


def _flavor_lines(lines, *, region=None, image_h=None) -> list[str]:
    """Short title-like lines (<= MAX_FLAVOR_LINE_WORDS words) outside ingredient/directions/warning blocks and cross-sell lines;
    for the whole image only those in the top 30% (title/header region) or near the chosen panel (``region`` grown by 15%)."""
    ex = _excluded(lines)
    out = []
    for i, ln in enumerate(lines):
        if i in ex or len(ln.text.split()) > MAX_FLAVOR_LINE_WORDS:
            continue
        if region is not None:
            x, y, w, h = region
            cx, cy = ln.bbox.left + ln.bbox.width / 2, ln.bbox.top + ln.bbox.height / 2
            near = x - 0.15 * w <= cx <= x + 1.15 * w and y - 0.15 * h <= cy <= y + 1.15 * h
            top = image_h is not None and cy <= 0.3 * image_h
            if not (near or top):
                continue
        out.append(_FLAVOR_PHRASE_RE.sub(" ", ln.text))
    return out


def _close(a: str, b: str) -> bool:
    if a == b:
        return True
    if min(len(a), len(b)) < 4 or abs(len(a) - len(b)) > 1:
        return False
    from .names import _edits
    return _edits(a, b) <= 1


def variant_check(variant: dict, whole_lines, panel_lines, *, panel_box=None, image_h=None) -> dict:
    """Non-blocking diagnostic (never an eligibility reason). Reports only CLEAR contradictions. Flavor: a closed-list flavor term (exact, after 0->o-style digit/letter repair) on a
    short title-like line of the chosen label image, with NONE of the declared flavor's words (<= 1 edit tolerated) anywhere on
    those lines. Net weight: a printed net weight line whose quantities all differ (> 5%) from every declared quantity. Unparseable
    declared/printed weights -> ``net_weight_unchecked`` (never counted as checked)."""
    texts = _flavor_lines(whole_lines, region=panel_box, image_h=image_h) + _flavor_lines(panel_lines)
    words = {w for t in texts for w in _norm_words(t)}
    out: dict[str, Any] = {"mismatch": [], "unchecked": [], "evidence": {}}
    checked = []
    fl = variant.get("flavor")
    if isinstance(fl, str):
        declared = {w for w in _norm_words(fl) if len(w) >= 3 and w not in _FLAVOR_STOP}
        hit = sorted(d for d in declared if any(_close(d, w) for w in words))
        found = sorted(t for t in FLAVOR_TERMS if t in words and not any(_close(t, d) for d in declared))
        out["evidence"]["flavor"] = {"other_terms": found, "declared_words_found": hit}
        checked.append("flavor")
        if found and not hit:
            out["mismatch"].append("flavor")
    nw = variant.get("net_weight")
    if nw is not None:
        dg = declared_net_grams(nw)
        net_lines = [ln.text for ln in list(whole_lines) + list(panel_lines) if _NET_LINE_RE.search(ln.text)]
        printed = [g for t in net_lines for g in quantities_g(t[_NET_LINE_RE.search(t).start():])]
        out["evidence"]["net_weight"] = {"declared_g": [round(g, 1) for g in dg], "printed_g": [round(g, 1) for g in printed]}
        if not dg or not printed:
            out["unchecked"].append("net_weight_unchecked")
        else:
            checked.append("net_weight")
            if not any(abs(p - d) <= 0.05 * d for p in printed for d in dg):
                out["mismatch"].append("net_weight")
    out["association"] = "declared_attributes_checked" if checked else "manifest_only"
    out["checked"] = checked
    return out


# ---------------------------------------------------------------- one product

def _row_out(r, *, image_index: int, crop_box, variant: str, versions: dict) -> dict:
    return {"name": r.name, "suggested_nutrient_id": r.suggested_nutrient_id, "mapped": r.suggested_nutrient_id is not None,
            "status": r.status, "trusted": r.status in _TRUSTED, "amount": r.amount, "amount_text": r.amount_text, "comparator": r.comparator,
            "unit": r.unit, "dv_percent": r.dv_percent, "basis": r.basis, "segment_index": r.segment_index, "flags": r.flags,
            "source": "label_extraction", "verified": False,
            "provenance": {"engine": "paddle", "versions": versions, "image_index": image_index, "crop_box": list(crop_box),
                           "variant": variant, "coordinate_frame": "crop_pixels", "source_text": r.original_text}}


def run_product(prod: dict, *, timeout_s: float = P.DEFAULT_TIMEOUT_S, paddle_reads_n: int = DEFAULT_PADDLE_READS,
                paddle_timeout_s: float = DEFAULT_PADDLE_TIMEOUT_S, max_paddle_s: float = DEFAULT_MAX_PRODUCT_PADDLE_S,
                max_ocr_calls: int = P.DEFAULT_MAX_OCR_CALLS, max_pixels: int = DEFAULT_MAX_PIXELS, max_bytes: int = DEFAULT_MAX_BYTES,
                paddle_available: str | None = None, reader=None, crops_dir: Path | None = None, single_read_trust: bool = False) -> dict:
    t0 = time.monotonic()
    pid = prod["product_id"]
    images: list[dict] = []
    scans: dict[int, dict] = {}
    tess_calls = 0
    excluded: dict[int, str] = {}  # image index -> why it can never make the product usable
    flags_product: set[str] = set()
    for i, path in enumerate(prod["paths"]):
        info: dict[str, Any] = {"index": i, "name": path.name, "status": "ok", "error": None}
        images.append(info)
        e = Entry(path=path.name, abs_path=path, product_id=pid)
        load_entry(e, max_pixels=max_pixels, max_bytes=max_bytes)
        if e.error is not None:
            info.update(status="error", error={"code": e.error[0], "message": e.error[1]})
            continue
        try:
            sc = scan_image(e, timeout_s=timeout_s, max_ocr_calls=max_ocr_calls)
        except OcrError as exc:
            info.update(status="error", error={"code": exc.code, "message": exc.message})
            continue
        scans[i] = sc
        tess_calls += sc["res"]["ocr_calls"] or 0
        info.update(classification=sc["cls"].label, score=sc["score"], rejected=sc["reject"],
                    evidence={k: sc["ev"].get(k) for k in ("heading", "serving_size", "servings_per_container", "serving_parsed", "amount_header",
                                                           "daily_value", "amount_rows", "rules", "numeric_conf")},
                    chosen_region="whole_image" if sc["best"] is sc["cap"]["entries"][0] else "crop", tesseract_calls=sc["res"]["ocr_calls"],
                    read_health=dict(sc["cap"].get("health") or {}))  # M30: crop-read failures / crop wall-clock cap (surfaced only)
        if sc["cls"].label == "likely_label" and multiple_panels(sc):
            excluded.setdefault(i, "multiple_panels_unsupported")
        if i in excluded:
            info["excluded"] = excluded[i]
    labels = [i for i, s in scans.items() if s["cls"].label == "likely_label"]
    ranked = sorted((i for i in labels if i not in excluded), key=lambda i: (-scans[i]["score"], i))
    out: dict[str, Any] = {"flags": sorted(flags_product), "product_id": pid, "variant_declared": prod["variant"], "images": images, "images_truncated": prod["truncated"],
                           "ranked_candidates": [{"image_index": i, "score": scans[i]["score"]} for i in ranked], "chosen": None,
                           "ocr": None, "rows": [], "servings": None, "serving_size": None, "conflicts": [], "attempts": [],
                           "per_container": "blocked", "nutrient_per_price": "blocked_no_offer_linkage",
                           "verification": {"source": "label_extraction", "verified": False, "offer_link": "not_linked"}}
    paddle_calls = 0
    rss = 0

    def finish(state: str, reasons: list[str]) -> dict:
        out.update(state=state, reasons=sorted(set(reasons)))
        # the PaddleOCR worker lives for the whole run: its VmHWM is the peak SO FAR in the run (cumulative), not per product
        out["resources"] = {"wall_s": round(time.monotonic() - t0, 3), "paddle_calls": paddle_calls, "tesseract_calls": tess_calls,
                            "peak_rss_kb_paddle_run_cumulative": rss or None}
        return out

    if not prod["paths"]:
        return finish("no_label", ["no_images"])
    if not ranked:
        if labels:  # label evidence exists, but only on images that can never make the product usable
            return finish("label_unusable", sorted({excluded[i] for i in labels}) + (["panel_ambiguity"] if any(
                excluded[i] == "multiple_panels_unsupported" for i in labels) else []))
        return finish("no_label", ["no_label_evidence"] + (["all_images_failed"] if not scans else []))
    if paddle_available is not None:
        out["flags"].append("paddle_unavailable")
        return finish("extraction_unavailable", ["paddle_unavailable"])
    details: list[tuple[dict, dict]] = []  # (attempt, output detail)
    budget_end = time.monotonic() + max_paddle_s
    for i in ranked[:MAX_EXTRACT_CANDIDATES]:
        sc = scans[i]
        crop = choose_crop(sc)
        att: dict[str, Any] = {"image_index": i, "crop_kind": crop["kind"], "crop_box": list(crop["box"]), "transforms": crop["transforms"],
                               "extended": crop["extended"], "state": None, "reasons": []}
        out["attempts"].append(att)
        reads, fail, calls, versions = paddle_reads(crop, n_reads=paddle_reads_n, timeout_s=paddle_timeout_s,
                                                    budget_s=max(0.0, budget_end - time.monotonic()), reader=reader)
        paddle_calls += calls
        att["reads_completed"] = len(reads)  # M30: surfaced so a caller can tell a complete extraction from a budget-truncated one
        att["reads_stopped"] = crop.get("reads_stopped")
        if reader is None:
            rss = max(rss, get_session().peak_rss_kb)
        if fail is not None:
            att.update(state="extraction_unavailable", reasons=[fail])
            continue
        ent = crop["entry"]
        cap = sc["cap"]
        whole = cap["entries"][0]
        t_frame = [_reparse(whole["ocr"])] if ent is whole else [r["panel"] for r in ent.get("raw_runs", [])]
        t_overlap = list(t_frame)
        for o in cap["entries"]:
            if o is ent or not P._overlaps(o["box"], ent["box"]):
                continue
            t_overlap += [_reparse(o["ocr"])] if o is whole else [r["panel"] for r in o.get("raw_runs", [])]
        others = [scans[j]["best"]["panel"] for j in ranked if j != i and scans[j]["best"]["panel"] is not None]
        panel, pcls, summ = primary_combine(reads, t_frame, t_overlap, ent.get("disputed") or {}, others, single_read_trust=single_read_trust)
        vc = variant_check(prod["variant"], whole["ocr"].lines, [ln for r in reads for ln in r["ocr"].lines], panel_box=crop["box"],
                           image_h=cap["pre"].original_size[1])
        att.update(paddle_classification=pcls.label, chosen_read=summ["chosen_read"], variant_check=vc, conflicts=summ["conflicts"])
        reasons: list[str] = []
        flags: list[str] = []
        conflicts: list[dict] = []
        # flavor / net-weight differences are diagnostics only, never eligibility reasons (nutrient-only rankings do not need
        # them; package-dependent and price metrics stay blocked for OCR data regardless)
        flags += [f"variant_discrepancy:{m}" for m in vc["mismatch"]] + vc["unchecked"]
        if any(len(heading_lines(r["ocr"].lines)) >= 2 for r in reads):  # one panel per image: PaddleOCR sees a second heading
            reasons += ["multiple_panels_unsupported", "panel_ambiguity"]
        if panel is not None and crop["extended"]:
            _corroborate_extended(panel, t_overlap, flags)
        if panel is None:
            reasons.append("unreadable")
        else:
            supported = [r for r in panel.rows if r.status in _TRUSTED and r.unit is not None and r.basis != "unknown"]
            if not supported:
                reasons.append("no_supported_quantity")
            if _own_header_segments(panel) > 1:
                reasons += ["multiple_panels_unsupported", "panel_ambiguity"]
            # an extra Tesseract panel in the same image that reads a shared nutrient differently -> unresolved ambiguity
            mine = _readings([panel])
            for x in cap["extra"]:
                if x["panel"] is not None and any(k in mine and v - mine[k] for k, v in _readings([x["panel"]]).items()):
                    reasons.append("panel_ambiguity")
            if cap["extra"]:
                flags.append("extra_panels_present")
            # servings: declared vs printed, and between label images -> servings_conflict (per-container stays blocked)
            spc = panel.servings_per_container
            if spc is not None and spc.value is not None:
                dec = prod["variant"].get("servings_per_container")
                dv, _ = parse_number(str(dec)) if dec is not None else (None, [])
                if dv is not None and dv != spc.value:
                    flags.append("servings_conflict")
                    conflicts.append({"field": "servings_per_container", "kind": "declared_vs_printed"})
                if _servings_values(others) - {spc.value}:
                    flags.append("servings_conflict")
                    conflicts.append({"field": "servings_per_container", "kind": "between_label_images"})
            elif spc is not None and "hybrid_servings_disagreement" in spc.flags:
                flags.append("servings_uncertain")
            for c in summ["conflicts"]:
                if c["kind"] == "other_label_image_reads_differently":
                    conflicts.append({"field": c["key"], "kind": "between_label_images"})
        att.update(state="label_unusable" if reasons else "label_usable", reasons=sorted(set(reasons)))
        if crops_dir is not None:
            crops_dir.mkdir(parents=True, exist_ok=True)
            safe = re.sub(r"[^A-Za-z0-9_.-]", "_", pid)[:80]
            crop["im"].save(crops_dir / f"{safe}__img{i}.png")
        details.append((att, dict(
            chosen={"image_index": i, "image_name": images[i]["name"], "crop_kind": crop["kind"], "crop_box": list(crop["box"]),
                    "transforms": crop["transforms"], "extended": crop["extended"], "association": vc["association"]},
            ocr={"engine": "paddle", "provenance": paddle_provenance(versions), "reads": [r["transform"] for r in reads], "chosen_read": summ["chosen_read"]},
            rows=[_row_out(r, image_index=i, crop_box=crop["box"], variant=summ["chosen_read"], versions=versions)
                  for r in (panel.rows if panel is not None else [])],
            servings=(panel.servings_per_container.model_dump() if panel is not None and panel.servings_per_container else None),
            serving_size=(panel.serving_size.model_dump() if panel is not None and panel.serving_size else None),
            conflicts=conflicts, flags=sorted(set(flags) | flags_product | set(panel.flags if panel is not None else [])))))
        if not reasons:
            break
    # the first usable attempt; else the first attempt that read something (its reasons); else extraction_unavailable
    pick = next(((a, d) for a, d in details if a["state"] == "label_usable"), details[0] if details else None)
    if pick is None:
        return finish("extraction_unavailable", out["attempts"][0]["reasons"] if out["attempts"] else ["paddle_unavailable"])
    out.update(pick[1])
    return finish(pick[0]["state"], pick[0]["reasons"])


def image_owners(prods: list[dict]) -> dict[str, list[str]]:
    """sha256 of every readable image -> the product ids listing it (bytes hashed once; unreadable files are skipped here)."""
    import hashlib
    owners: dict[str, list[str]] = {}
    for p in prods:
        for path in p["paths"]:
            try:
                if path.stat().st_size > DEFAULT_MAX_BYTES:
                    continue
                h = hashlib.sha256(path.read_bytes()).hexdigest()
            except OSError:
                continue
            if p["product_id"] not in owners.setdefault(h, []):
                owners[h].append(p["product_id"])
    return owners


def _same_size(a, b) -> bool:
    if a.grams is not None or b.grams is not None:
        return a.grams is not None and b.grams is not None and abs(a.grams - b.grams) < 1e-6
    if a.ml is not None or b.ml is not None:
        return a.ml is not None and b.ml is not None and abs(a.ml - b.ml) < 1e-6
    return bool(a.household_text) and (a.household_text or "").strip().lower() == (b.household_text or "").strip().lower()


def _corroborate_extended(panel: Panel, t_reads: list[Panel], flags: list[str]) -> None:
    """An extended crop's serving header (serving size, servings per container) is kept only when a Tesseract read of the region
    (incl. the whole image) reads the same; else it is nulled (``serving_size_uncorroborated`` / ``servings_uncorroborated``)."""
    ss = panel.serving_size
    if ss is not None and not any(t.serving_size is not None and _same_size(ss, t.serving_size) for t in t_reads):
        panel.serving_size = None
        panel.flags = sorted(set(panel.flags) | {"serving_size_uncorroborated"})
        flags.append("serving_size_uncorroborated")
    spc = panel.servings_per_container
    if spc is not None and spc.value is not None and spc.value not in _servings_values(t_reads):
        panel.servings_per_container = spc.model_copy(update={"value": None, "approximate": False,
                                                              "flags": sorted(set(spc.flags) | {"servings_uncorroborated"})})
        flags.append("servings_uncorroborated")


def run(manifest: Path, *, crops_dir: Path | None = None, reader=None, **kw) -> dict:
    prods = load_manifest(manifest)
    why = None if reader is not None else availability()
    why = None if why is None else re.sub(r"(?:[A-Za-z]:)?(?:/[^\s/()]+)+/?", "<path>", why)  # never an absolute path in the output
    t0 = time.monotonic()
    try:
        results = [run_product(p, paddle_available=why, reader=reader, crops_dir=crops_dir, **kw) for p in prods]
    finally:
        close_session()
    counts = {s: sum(r["state"] == s for r in results) for s in STATES}
    return {"schema": SCHEMA, "products": results, "summary": {"products": len(results), **counts},
            "resources": {"wall_s": round(time.monotonic() - t0, 3),
                          "peak_rss_kb_children": resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss or None},
            "paddle": {"available": why is None, "reason": why}}


def to_json(doc: dict) -> str:
    return json.dumps(doc, sort_keys=True, indent=2, ensure_ascii=False) + "\n"


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="python -m value_scope.labels.product", description="M27 label-first product pipeline (experimental)")
    p.add_argument("--input", required=True)
    p.add_argument("--output", required=True)
    p.add_argument("--crops-dir", help="optional: save the chosen crops here (use a git-ignored folder)")
    p.add_argument("--paddle-reads", type=int, choices=(1, 2), default=DEFAULT_PADDLE_READS)
    p.add_argument("--timeout-s", type=float, default=P.DEFAULT_TIMEOUT_S)
    a = p.parse_args(argv)
    try:
        doc = run(Path(a.input), crops_dir=Path(a.crops_dir) if a.crops_dir else None, paddle_reads_n=a.paddle_reads, timeout_s=a.timeout_s)
    except InputError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    Path(a.output).write_text(to_json(doc), encoding="utf-8")
    s = doc["summary"]
    print(" ".join(f"{k}={v}" for k, v in s.items()))
    return 0


if __name__ == "__main__":
    sys.exit(main())
