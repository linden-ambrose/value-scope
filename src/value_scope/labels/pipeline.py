"""Orchestration: input -> preprocess -> OCR -> lines -> parse -> classify -> derive -> verification gate -> multi-image grouping."""
from __future__ import annotations

import io
import json
import re
import time
from pathlib import Path

from PIL import Image, ImageOps

from . import SCHEMA_VERSION
from .classify import CROP_THRESHOLDS, NEGATIVE_LINE_RE, classify, classify_crop, negative_line_indices, variant_quality
from .derive import apply_derivation
from .inputs import DEFAULT_MAX_BYTES, DEFAULT_MAX_IMAGES, DEFAULT_MAX_PIXELS, Entry, InputError, list_entries, load_entry
from .layout import find_column_split, split_refused, stack
from .localize import DEFAULT_MAX_CANDIDATES, Candidate, crop_candidate, get_localizer, iou, load_oriented
from .models import (
    BBox, CandidateInfo, Classification, CropInfo, ErrorEntry, ExtraPanel, GlobalError, ImageInfo, ImageResult, OcrResult, Panel,
    Preprocessing, Report, ServingsPerContainer, Verification, Word,
)
from .multi import group_products
from .names import nutrient_key
from .paddle_ocr import availability as paddle_availability, close_session, get_session, provenance as paddle_provenance, run_paddle
from .ocr import (
    DEFAULT_MAX_VARIANTS, DEFAULT_PSM, MAX_WORDS, SMALL_TEXT_PX, OcrError, load_fixture, render_variant, run_tesseract, tesseract_path,
    MAX_VARIANT_PIXELS, variant_feasible, variant_plan,
)
from .parse import cluster_lines, parse_number, parse_panel
from .preprocess import preprocess

DEFAULT_TIMEOUT_S = 30.0
DEFAULT_MAX_IMAGE_S = 60.0  # M21: wall-clock budget for all crop OCR passes of one image (the whole-image pass always runs)
DEFAULT_MAX_TOTAL_S = 600.0  # wall-clock cap across all images; later images become `total_time_exceeded` errors

GATE_REASON = (
    "label_extraction data is never verified: nothing independently links this panel to the purchasable offer "
    "(variant, flavour, pack multiplier); consumers must refuse per-package and per-price use unless independently linked"
)
GATE_REASON_OFFER_ID = GATE_REASON + "; the offer_id in the manifest is an assertion by the caller, not evidence"


def _ocr_words(im, scale: float, *, engine: str, fixture_dir: Path | None, sha256: str, path: str, timeout_s: float, psm: int):
    if engine == "tesseract":
        return run_tesseract(im, psm=psm, timeout_s=timeout_s, scale=scale), None, psm
    if engine == "paddle":  # M25: experimental; no psm (line-level boxes split into words by the adapter)
        return run_paddle(im, timeout_s=timeout_s, scale=scale), None, None
    if fixture_dir is None:
        raise OcrError("fixture_dir_missing", "--fixture-dir is required for the fixture engine")
    words, source = load_fixture(fixture_dir, sha256, path)
    return words, source, None


def _parse_words(words: list[Word], *, engine: str, used_psm: int | None, source: str | None, side_by_side: bool = True):
    truncated = len(words) > MAX_WORDS
    words = words[:MAX_WORDS]
    lines = cluster_lines(words)
    mean_conf = round(sum(w.conf for w in words) / len(words), 1) if words else None
    prov = paddle_provenance(get_session().versions) if engine == "paddle" else None
    ocr = OcrResult(engine=engine, psm=used_psm, word_count=len(words), truncated=truncated, mean_conf=mean_conf, source=source, words=words, lines=lines,  # type: ignore[arg-type]
                    provenance=prov)
    panel, sig = parse_panel(words, lines, side_by_side=side_by_side)
    return ocr, panel, sig


def _ocr_parse(im, pre: Preprocessing, *, engine: str, fixture_dir: Path | None, sha256: str, path: str, timeout_s: float, psm: int):
    words, source, used_psm = _ocr_words(im, pre.scale, engine=engine, fixture_dir=fixture_dir, sha256=sha256, path=path, timeout_s=timeout_s, psm=psm)
    ocr, panel, sig = _parse_words(words, engine=engine, used_psm=used_psm, source=source)
    cls = classify(sig, ocr.word_count, ocr.mean_conf)
    if cls.label == "likely_label":
        apply_derivation(panel)
        out_panel: Panel | None = panel
    else:
        out_panel = None
    return ocr, cls, out_panel


_RANK = {"likely_label": 2, "uncertain": 1, "other": 0}


_TRUSTED = ("present", "zero", "less_than")


def _evidence(cls: Classification, panel: Panel | None) -> tuple[int, int, int, int, int]:
    """Rank candidates by trusted evidence first (trusted rows, a parsed servings count), then classifier score, then any parsed row."""
    if panel is None:
        return (_RANK[cls.label], 0, 0, cls.score, 0)
    trusted = sum(r.status in _TRUSTED for r in panel.rows)
    spc = panel.servings_per_container
    header = int(spc is not None and spc.value is not None)
    parsed = sum(r.status != "unparsed" for r in panel.rows)
    return (_RANK[cls.label], trusted, header, cls.score, parsed)


def _overlaps(a: tuple[int, int, int, int], b: tuple[int, int, int, int]) -> bool:
    iw, ih = min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0]), min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1])
    if iw <= 0 or ih <= 0:
        return False
    return iw * ih / min(a[2] * a[3], b[2] * b[3]) > 0.3 or iou(a, b) > 0.1


# ---------------------------------------------------------------- M22: crop variants, selection and fail-closed gates

ENGINE_FAILURE_CODES = frozenset({"ocr_timeout", "ocr_failed", "tesseract_not_found", "ocr_output_too_large"})  # M30 read health
DEFAULT_MAX_OCR_CALLS = 12  # per image, including the whole-image pass
_DIRECTIONS_RE = re.compile(r"suggested|directions?|\btake\b|\bmix\b|\badd\b|\bdaily\b|\bper\s+day\b|\bstir\b|\bwater\b", re.I)


def _crop_variant(cim, cpre: Preprocessing, transform: str, vpsm: int, index: int, c: Candidate, *, engine: str, fixture_dir: Path | None,
                  sha256: str, path: str, psm: int, timeout_s: float) -> dict:
    """OCR one variant of a preprocessed crop and score it (classification + bounded quality). The panel is NOT derived yet."""
    vim, extra = render_variant(cim, transform)
    words, source, used_psm = _ocr_words(vim, cpre.scale * extra, engine=engine, fixture_dir=fixture_dir, sha256=sha256, path=path,
                                         timeout_s=timeout_s, psm=vpsm)
    ocr, panel, sig = _parse_words(words, engine=engine, used_psm=used_psm, source=source)
    texts = [ln.text for ln in ocr.lines]
    cls, ev = classify_crop(sig, panel, texts, ocr.words, ocr.mean_conf, c.features.get("rules", 0.0))
    return dict(index=index, transform=transform, psm=used_psm, extra=extra, ocr=ocr, panel=panel, sig=sig, cls=cls, ev=ev, texts=texts,
                quality=variant_quality(ev), rules=c.features.get("rules", 0.0))


COLUMN_FIXED_SCALE = 4.0  # "columns_x4": small print in a column region, upscaled 4x (above the M20 3x preprocess cap)


COLUMN_TRANSFORMS = ("columns", "columns_x4")


def _region_words(crop_im, box: tuple[int, int, int, int], vpsm: int, *, timeout_s: float, scale: float | None = None, **kw) -> list[Word]:
    """OCR one region of the (unpreprocessed) crop; word boxes are returned in crop pixels. ``scale``: a fixed upscale
    (grayscale + autocontrast + LANCZOS, bounded by the variant pixel cap) instead of the M20 preprocess."""
    l, t, r, b = box
    region = crop_im.crop(box)
    if scale is not None and region.width * region.height * scale * scale <= MAX_VARIANT_PIXELS:
        rim = ImageOps.autocontrast(region.convert("L")).resize((round(region.width * scale), round(region.height * scale)), Image.Resampling.LANCZOS)
        rscale = scale
    else:
        buf = io.BytesIO()
        region.save(buf, format="PNG")
        rim, rpre = preprocess(buf.getvalue())
        rscale = rpre.scale
    words, _, _ = _ocr_words(rim, rscale, timeout_s=timeout_s, psm=vpsm, **kw)
    return [w.model_copy(update={"left": w.left + l, "top": w.top + t}) for w in words]


def _columns_variant(ent: dict, vpsm: int, index: int, spend, *, transform: str = "columns", engine: str, fixture_dir: Path | None, sha256: str, path: str, psm: int,
                     timeout_s: float) -> dict | None:
    """M23: OCR each column of a two-column panel separately (``spend()`` must allow each of the 2 calls), take the full-width
    top band (heading, serving lines) from the crop's first read, stack the columns into one virtual single-column panel, parse
    it (no side-by-side segmentation) and map every box back to crop pixels. None when the call budget does not allow both."""
    split = ent["split"]
    crop_im = ent["crop_im"]
    W, H = crop_im.size
    kw = dict(engine=engine, fixture_dir=fixture_dir, sha256=sha256, path=path, timeout_s=timeout_s)
    regions = split.regions(W, H)
    parts: dict[str, list[Word]] = {}
    for n in ("left", "right"):
        if not spend():
            return None
        parts[n] = _region_words(crop_im, regions[n], vpsm, scale=COLUMN_FIXED_SCALE if transform == "columns_x4" else None, **kw)
    if split_refused(parts["left"], parts["right"]):  # two panels side by side after all: keep the M20 segmentation
        ent["split"] = None
        return None
    # the full-width top band (heading, serving lines) is taken from the crop's first read: no extra OCR call
    parts["top"] = [w for w in ent["runs"][0]["ocr"].words if w.top + w.height / 2 < split.y0]
    st = stack(parts, split, H)
    ocr, panel, sig = _parse_words(st.words, engine=engine, used_psm=vpsm, source=None, side_by_side=False)
    # back to crop pixels (same word order, so line word indices stay valid)
    ocr.words = [w.model_copy(update={"left": bb.left, "top": bb.top}) for w in ocr.words
                 for bb in [st.to_crop(BBox(left=w.left, top=w.top, width=w.width, height=w.height))]]
    for ln in ocr.lines:
        ln.bbox = st.to_crop(ln.bbox)
    for r in panel.rows:
        r.bbox = st.to_crop(r.bbox)
    texts = [ln.text for ln in ocr.lines]
    c = ent["cand"]
    cls, ev = classify_crop(sig, panel, texts, ocr.words, ocr.mean_conf, c.features.get("rules", 0.0))
    return dict(index=index, transform=transform, psm=vpsm, extra=1.0, ocr=ocr, panel=panel, sig=sig, cls=cls, ev=ev, texts=texts,
                quality=variant_quality(ev), rules=c.features.get("rules", 0.0), split=split)


_TRUSTED_ST = ("present", "zero", "less_than")


def _row_key(r) -> tuple[str, str]:
    return (nutrient_key(r.name, r.suggested_nutrient_id), r.basis)


def _seg_servings(panel: Panel) -> dict[int, ServingsPerContainer | None]:
    """Servings header per segment index (a single panel: segment 0 = the panel header)."""
    if not panel.segment_headers:
        return {0: panel.servings_per_container}
    return {h.segment_index: h.servings_per_container for h in panel.segment_headers}


def _gate_spc(spc: ServingsPerContainer | None, other_vals: set[float], flags: set[str]) -> ServingsPerContainer | None:
    if spc is None or spc.value is None:
        return spc
    add = None
    if other_vals - {spc.value}:
        add = "servings_variant_disagreement"
    elif _DIRECTIONS_RE.search(spc.raw_text):
        add = "servings_line_gated"
    if add is None:
        return spc
    flags.add(add)
    return spc.model_copy(update={"value": None, "approximate": False, "flags": sorted(set(spc.flags) | {add})})


def _gate_crop_panel(chosen: dict, others: list[dict]) -> None:
    """Fail closed on the chosen variant's panel (never escalates trust):
    - a trusted row whose nutrient+basis is read with a DIFFERENT value by another variant of the same crop -> unparsed
      (``ocr_variant_disagreement``); when other variants ran but none read the same amount text + unit for that row (at any
      confidence) -> unparsed (``ocr_variant_uncorroborated``: one OCR read of a crop is not enough once a second read exists);
    - a trusted row on a directions/ingredients/allergen/warning line -> unparsed (``negative_context_line``);
    - M20 defect H1 guard: a ``per_container`` column without any ``per_serving`` column -> its rows unparsed
      (``per_container_column_gated``);
    - servings, for the panel header AND every segment header (segment-wise vs the other variants' same segment): read differently
      -> value null (``servings_variant_disagreement``); M1 guard: a directions/usage-like statement -> null (``servings_line_gated``).
      A gated count derives nothing (derive.py reads the null value)."""
    panel: Panel = chosen["panel"]
    texts: list[str] = chosen.get("texts", [])
    negative = negative_line_indices(texts)
    flags = set(panel.flags)
    trusted_reads: dict[tuple[str, str], set] = {}
    any_reads: dict[tuple[str, str], set] = {}  # same digits + unit read by another variant, whatever its confidence
    for o in others:
        for r in o["panel"].rows:
            if r.status in _TRUSTED_ST:
                trusted_reads.setdefault(_row_key(r), set()).add((r.status, r.amount, r.unit))
            if r.amount_text is not None and r.unit is not None:
                any_reads.setdefault(_row_key(r), set()).add((r.comparator, r.amount_text, r.unit))
    single_container = any(c.basis == "per_container" for c in panel.columns) and not any(c.basis == "per_serving" for c in panel.columns)
    for r in panel.rows:
        if r.status not in _TRUSTED_ST:
            continue
        add = None
        if r.line_index in negative or NEGATIVE_LINE_RE.search(r.original_text):
            add = "negative_context_line"
        elif trusted_reads.get(_row_key(r), set()) - {(r.status, r.amount, r.unit)}:
            add = "ocr_variant_disagreement"
        elif others and (r.comparator, r.amount_text, r.unit) not in any_reads.get(_row_key(r), set()):
            add = "ocr_variant_uncorroborated"
        elif single_container and r.basis == "per_container":
            add = "per_container_column_gated"
        if add:
            r.status, r.amount = "unparsed", None
            r.flags = sorted(set(r.flags) | {add})
            flags.add(add)
    other_segs = [_seg_servings(o["panel"]) for o in others]

    def vals(seg: int) -> set[float]:
        return {m[seg].value for m in other_segs if m.get(seg) is not None and m[seg].value is not None}

    top_vals = {o["panel"].servings_per_container.value for o in others
                if o["panel"].servings_per_container is not None and o["panel"].servings_per_container.value is not None}
    panel.servings_per_container = _gate_spc(panel.servings_per_container, top_vals | vals(0), flags)
    for h in panel.segment_headers:
        h.servings_per_container = _gate_spc(h.servings_per_container, vals(h.segment_index) | (top_vals if h.segment_index == 0 else set()), flags)
    panel.flags = sorted(flags)


_GATE_FLAGS = ("servings_variant_disagreement", "servings_line_gated")


def _derive_gated(panel: Panel) -> None:
    """apply_derivation, then (defence in depth) drop any derived amount whose segment servings count carries a gate flag."""
    apply_derivation(panel)
    segs = _seg_servings(panel)
    gated = {g for g, sv in segs.items() if sv is not None and set(sv.flags) & set(_GATE_FLAGS)}
    if gated:
        panel.container_amounts = [c for c in panel.container_amounts if not (c.derived and c.segment_index in gated)]


# ---- M2 cross-candidate guard: a nutrient whose crop variants disagree is not trusted in any overlapping chosen/extra panel
def _read_value(r) -> tuple[str | None, float | None, str | None] | None:
    if r.amount_text is None or r.unit is None:
        return None
    v, _ = parse_number(r.amount_text.lstrip("<"))
    return (r.comparator, v, r.unit) if v is not None else None


def _disputed(ent: dict) -> dict[str, set]:
    """nutrient key (segment- and basis-agnostic) -> all readings (comparator, value, unit; any confidence), for keys that two
    variants of the crop read differently, or that one read gives two different values for the same basis. Must be computed
    from the UN-gated reads, before any gating or row completion (M24 fix)."""
    per_run: list[dict[str, frozenset]] = []
    out: dict[str, set] = {}
    for run_ in ent.get("runs", []):
        m: dict[str, set] = {}
        by_basis: dict[tuple[str, str, int], set] = {}
        for r in run_["panel"].rows:
            rv = _read_value(r)
            if rv is not None:
                k = nutrient_key(r.name, r.suggested_nutrient_id)
                m.setdefault(k, set()).add(rv)
                by_basis.setdefault((k, r.basis, r.segment_index), set()).add(rv)
        for (k, _b, _g), vals in by_basis.items():
            if len(vals) > 1:
                out.setdefault(k, set()).update(vals)
        per_run.append({k: frozenset(v) for k, v in m.items()})
    for k in {k for m in per_run for k in m}:
        sets = {m[k] for m in per_run if k in m}
        if len(sets) > 1:
            out.setdefault(k, set()).update(set().union(*sets))
    return out


def _apply_crop_disputes(panel: Panel | None, box: tuple[int, int, int, int], crops: list[dict], flag: str = "ocr_variant_disagreement_crop") -> None:
    """Rows of ``panel`` (whole image or a crop) whose nutrient is disputed by the variants of any crop OVERLAPPING ``box``
    (``_overlaps``: intersection/min-area > 0.3 or IoU > 0.1) and whose value differs from any of those readings -> unparsed
    (``flag``, default ``ocr_variant_disagreement_crop``; M26 hybrid: ``hybrid_engine_disagreement``); container amounts are re-derived."""
    if panel is None:
        return
    disputes: dict[str, set] = {}
    for x in crops:
        if _overlaps(x["box"], box):
            for k, v in x["disputed"].items():
                disputes.setdefault(k, set()).update(v)
    changed = False
    for r in panel.rows:
        key = nutrient_key(r.name, r.suggested_nutrient_id)
        if r.status not in _TRUSTED_ST or key not in disputes:
            continue
        mine = _read_value(r) or (r.comparator, r.amount, r.unit)
        if any(d != mine for d in disputes[key]):
            r.status, r.amount = "unparsed", None
            r.flags = sorted(set(r.flags) | {flag})
            panel.flags = sorted(set(panel.flags) | {flag})
            changed = True
    if changed:
        _derive_gated(panel)


def _merge_variant_rows(chosen: dict, runs: list[dict], raw: dict[int, dict], disputed: dict[str, set]) -> None:
    """M24 row completion: a nutrient that the chosen read does not trust may be taken from ANOTHER likely-label read of the same
    crop only when (a) no read of the crop, at any confidence, reads that nutrient with a different value or unit (``disputed``,
    computed from the UN-gated reads before any gating or merge) and (b) the source read trusted the row on its own and it passes
    the M22 crop gates against the UN-gated reads of all other variants. Agreement never lifts an untrusted row. Never from or
    into side-by-side segmented reads. Provenance: flags ``merged_from_variant`` and ``merged_from_variant:<transform>:psm<n>``;
    the row's ``line_index``/box are those of the source read (boxes are crop pixels in every read)."""
    panel: Panel = chosen["panel"]
    if panel.segment_boundaries:
        return
    have = {_row_key(r)[0] for r in panel.rows if r.status in _TRUSTED_ST}
    replaced: set[int] = set()
    for run_ in sorted(runs, key=lambda r: r["index"]):
        if run_ is chosen or run_["panel"].segment_boundaries or run_["cls"].label != "likely_label":
            continue
        copy = dict(raw[id(run_)], panel=raw[id(run_)]["panel"].model_copy(deep=True))
        _gate_crop_panel(copy, [raw[id(r)] for r in runs if r is not run_])
        for r in copy["panel"].rows:
            k = _row_key(r)[0]
            if r.status not in _TRUSTED_ST or k in have or k in disputed:
                continue
            src = f"merged_from_variant:{run_['transform']}:psm{run_['psm']}"
            row = r.model_copy(update={"index": 0, "flags": sorted(set(r.flags) | {"merged_from_variant", src})})
            # an untrusted row of the chosen read for the same nutrient is superseded (kept nowhere twice)
            old = next((i for i, x in enumerate(panel.rows) if _row_key(x)[0] == k and i not in replaced), None)
            if old is not None:
                panel.rows[old] = row
                replaced.add(old)
            else:
                panel.rows.append(row)
            have.add(k)
            panel.flags = sorted(set(panel.flags) | {"rows_merged_from_variants"})
    for i, r in enumerate(panel.rows):
        r.index = i


def _finish_crop(ent: dict) -> None:
    """Pick the variant with the highest bounded quality (ties: the earlier variant), gate it, re-classify, complete, derive."""
    runs = ent["runs"]
    # M24 fix: disputes and the comparison basis come from the UN-gated reads, captured before any gating or merge
    disputed = _disputed(ent)
    raw = {id(r): dict(r, panel=r["panel"].model_copy(deep=True)) for r in runs}
    # M23: a column read (two-column layout, pixel AND text evidence) is chosen only when its bounded quality is strictly above
    # the best whole-crop read (ties keep the whole-crop read); otherwise the M22 choice stands.
    key = lambda r: (r["quality"], -r["index"])  # noqa: E731
    col_runs = [r for r in runs if r["transform"] in COLUMN_TRANSFORMS and r["cls"].label == "likely_label"]
    crop_runs = [r for r in runs if r["transform"] not in COLUMN_TRANSFORMS]
    best_col = max(col_runs, key=key) if col_runs else None
    best_crop = max(crop_runs, key=key) if crop_runs else None
    if best_col is not None and (best_crop is None or best_col["quality"] > best_crop["quality"]):
        chosen = best_col
    else:
        chosen = best_crop if best_crop is not None else max(runs, key=key)
    _gate_crop_panel(chosen, [raw[id(r)] for r in runs if r is not chosen])
    cls, ev = classify_crop(chosen["sig"], chosen["panel"], chosen["texts"], chosen["ocr"].words, chosen["ocr"].mean_conf, chosen["rules"])
    panel = chosen["panel"] if cls.label == "likely_label" else None
    c, cpre, prov = ent["cand"], ent["cpre"], ent["prov"]
    if panel is not None:
        _merge_variant_rows(chosen, runs, raw, disputed)
        _derive_gated(panel)
        # the crop's own disputes gate its own panel here already (and every overlapping panel later in _analyse)
        _apply_crop_disputes(panel, c.box, [dict(box=c.box, disputed=disputed)])
    transforms = ["crop"] + (["perspective_warp"] if prov["warp"] == "perspective" else []) + (["deskew"] if prov["rotation_deg"] else [])
    transforms += cpre.steps + ([chosen["transform"]] if chosen["transform"] != "base" else [])
    if chosen.get("split") is not None:
        sp = chosen["split"]
        transforms += [f"column_split:{sp.kind}:x={sp.x}:y0={sp.y0}"]
    ent.update(raw_runs=list(raw.values()), disputed=disputed, ocr=chosen["ocr"], cls=cls, panel=panel, reason=None, variant=chosen["transform"], quality=chosen["quality"], ev=ev,
               crop=CropInfo(box=BBox(left=c.x, top=c.y, width=c.w, height=c.h), method=c.method, score=c.score, rotation_deg=prov["rotation_deg"],
                             warp=prov["warp"], scale=round(cpre.scale * chosen["extra"], 4), variant=chosen["transform"], psm=chosen["psm"],
                             transforms=transforms, variants_tried=len(runs)))


def _analyse(e: Entry, *, engine: str, fixture_dir: Path | None, timeout_s: float, psm: int, localizer_name: str = "none",
             max_candidates: int = DEFAULT_MAX_CANDIDATES, max_image_s: float = DEFAULT_MAX_IMAGE_S,
             max_ocr_calls: int = DEFAULT_MAX_OCR_CALLS, max_variants: int = DEFAULT_MAX_VARIANTS, hybrid=None, capture: dict | None = None):
    assert e.data is not None and e.sha256 is not None
    try:
        im, pre = preprocess(e.data)
    except Exception as exc:  # noqa: BLE001
        raise OcrError("corrupt_image", f"image cannot be decoded: {exc.__class__.__name__}") from exc
    kw = dict(engine=engine, fixture_dir=fixture_dir, sha256=e.sha256, path=e.path, psm=psm)
    ocr, cls, panel = _ocr_parse(im, pre, timeout_s=timeout_s, **kw)
    if localizer_name == "none":
        return dict(pre=pre, ocr=ocr, cls=cls, panel=panel, candidates=None, crop=None, extra=None, ocr_calls=None)

    started = time.monotonic()
    try:
        original = load_oriented(e.data)
        cands: list[Candidate] = get_localizer(localizer_name).candidates(original, max_candidates)
    except Exception:  # noqa: BLE001  localisation is best-effort: the whole-image result stands
        original, cands = None, []
    W, H = pre.original_size
    whole_box = (0, 0, W, H)
    # entries: info dicts (box, ocr, cls, panel, crop-or-None, reason; crops also keep their OCR variant runs)
    entries: list[dict] = [dict(box=whole_box, score=1.0, method="whole_image", ocr=ocr, cls=cls, panel=panel, crop=None, reason=None)]
    calls = 1  # the whole-image pass
    # M30: read-health counters (capture only; never serialized into the default / hybrid outputs). Counted: crop / crop-variant
    # Tesseract reads that failed in the OCR ENGINE (timeout, failed run, missing binary, oversized output). Not counted: the crop's
    # own decode / preprocess failure (a deterministic property of the image bytes) and the deterministic OCR-call cap.
    health = {"crop_read_failures": 0, "crop_read_failure_codes": [], "crop_time_cap": False}

    def _failed(exc: OcrError) -> None:
        if exc.code in ENGINE_FAILURE_CODES:
            health["crop_read_failures"] += 1
            if exc.code not in health["crop_read_failure_codes"]:
                health["crop_read_failure_codes"].append(exc.code)
    pending: list[tuple[dict, Candidate]] = []
    for c in cands:
        ent = dict(box=c.box, score=c.score, method=c.method, ocr=None, cls=None, panel=None, crop=None, reason=None, runs=[], cand=c)
        entries.append(ent)
        if original is None:
            ent["reason"] = "skipped_no_image"
        elif c.w * c.h >= 0.9 * W * H:
            ent["reason"] = "skipped_equivalent_to_whole_image"
        else:
            pending.append((ent, c))
    # phase 1: the first variant (= the M21 crop pass) of every candidate, in localizer order
    for ent, c in pending:
        if calls >= max_ocr_calls:
            ent["reason"] = "skipped_ocr_call_cap"
            continue
        if time.monotonic() - started > max_image_s:
            ent["reason"] = "skipped_image_time_cap"
            health["crop_time_cap"] = True
            continue
        crop_im, prov = crop_candidate(original, c)
        buf = io.BytesIO()
        crop_im.save(buf, format="PNG")
        try:
            cim, cpre = preprocess(buf.getvalue())
        except Exception:  # noqa: BLE001
            ent["reason"] = "crop_ocr_failed"
            continue
        ent.update(cim=cim, cpre=cpre, prov=prov, crop_im=crop_im)
        try:
            calls += 1
            ent["calls"] = 1
            run0 = _crop_variant(cim, cpre, "base", psm, 0, c, timeout_s=timeout_s, **kw)
            ent["runs"].append(run0)
        except OcrError as exc:
            _failed(exc)
            ent["reason"] = "crop_ocr_failed"
            continue
        hts = sorted(w.height * cpre.scale for w in run0["ocr"].words)
        ent["small_text"] = bool(hts) and hts[len(hts) // 2] < SMALL_TEXT_PX
    # phase 2: further variants, best candidates first, within the per-image OCR-call cap and time budget
    if engine in ("tesseract", "paddle") and max_variants > 1:
        # a crop gets more variants when its first read shows label evidence, or ruled-table geometry with at least one number read
        eligible = [x for x in entries[1:] if x["runs"] and (x["runs"][0]["cls"].label != "other" or (
            x["runs"][0]["ev"]["rules"] >= CROP_THRESHOLDS["crop_min_rules"] and x["runs"][0]["ev"]["numeric_conf"] > 0))]
        order = {id(x): i for i, x in enumerate(entries)}
        eligible.sort(key=lambda x: (-_RANK[x["runs"][0]["cls"].label], -x["runs"][0]["quality"], -x["score"], order[id(x)]))
        for ent in eligible:
            r0 = ent["runs"][0]
            if engine == "paddle":  # M25: only the non-psm variants (base, 2x upscale, threshold); no column re-reads
                split = None
                plan = [("base", psm), ("upscale_2x", psm), ("otsu", psm)]
            else:
                split = find_column_split(ent["crop_im"], r0["ocr"].words, r0["ocr"].lines) if r0["cls"].label != "other" else None
                plan = variant_plan(psm, ent["small_text"], columns=split is not None)
            ent["split"] = split
            for k, (transform, vpsm) in enumerate(plan[1:max_variants], start=1):
                if calls >= max_ocr_calls or time.monotonic() - started > max_image_s:
                    if calls < max_ocr_calls:
                        health["crop_time_cap"] = True
                    break
                if not variant_feasible(ent["cim"], transform):
                    continue  # e.g. a 2x upscale above the pixel cap: skipped, no OCR call spent
                try:
                    if transform in COLUMN_TRANSFORMS:
                        def spend(ent=ent) -> bool:
                            nonlocal calls
                            if calls >= max_ocr_calls or time.monotonic() - started > max_image_s:
                                if calls < max_ocr_calls:
                                    health["crop_time_cap"] = True
                                return False
                            calls += 1
                            ent["calls"] += 1
                            return True
                        if ent["split"] is None:
                            continue
                        run_ = _columns_variant(ent, vpsm, k, spend, transform=transform, timeout_s=timeout_s, **kw)
                        if run_ is None:
                            if ent["split"] is None:
                                continue  # refused: the remaining M22 variants still run
                            break
                        ent["runs"].append(run_)
                        continue
                    calls += 1
                    ent["calls"] += 1
                    ent["runs"].append(_crop_variant(ent["cim"], ent["cpre"], transform, vpsm, k, ent["cand"], timeout_s=timeout_s, **kw))
                except OcrError as exc:
                    _failed(exc)
                    continue
    for ent in entries[1:]:
        if not ent["runs"]:
            continue
        _finish_crop(ent)
    scored = [x for x in entries if x["cls"] is not None]
    best = max(scored, key=lambda x: _evidence(x["cls"], x["panel"]))  # ties keep the earlier entry: the whole image
    if best["cls"].label == "other":  # no label evidence anywhere: a crop is never preferred on noise
        best = entries[0]
    extra: list[dict] = []
    for x in sorted(scored, key=lambda x: _evidence(x["cls"], x["panel"]), reverse=True):
        if x is best or x["crop"] is None or x["cls"].label != "likely_label":
            continue
        if _overlaps(x["box"], best["box"]) or any(_overlaps(x["box"], o["box"]) for o in extra):
            continue
        extra.append(x)
    infos: list[CandidateInfo] = []
    for x in entries:
        if x is best:
            reason = "best_label_evidence"
        elif x["reason"]:
            reason = x["reason"]
        elif x in extra:
            reason = "extra_non_overlapping_panel"
        elif x["cls"].label == "other":
            reason = "not_label"
        elif _overlaps(x["box"], best["box"]):
            reason = "overlaps_chosen_with_less_evidence"
        else:
            reason = "lower_evidence_than_chosen"
        b = x["box"]
        infos.append(CandidateInfo(box=BBox(left=b[0], top=b[1], width=b[2], height=b[3]), score=float(x["score"]), method=x["method"],
                                   chosen=x is best, reason=reason, classification=x["cls"].label if x["cls"] is not None else None,
                                   variant=x.get("variant"), psm=x["ocr"].psm if x["ocr"] is not None else None,
                                   ocr_calls=1 if x is entries[0] else x.get("calls", 0), quality=x.get("quality"), evidence=x.get("ev")))
    # M22 fix: crop-variant disagreements also gate the chosen panel and extra panels whose region overlaps that crop
    crops = [x for x in entries[1:] if x.get("disputed")]
    if crops:
        _apply_crop_disputes(best["panel"], best["box"], crops)
        for x in extra:
            _apply_crop_disputes(x["panel"], x["box"], crops)
    if capture is not None:  # M27 label-first product mode: internal state for crop reuse (never serialized; output unchanged)
        capture.update(entries=entries, best=best, extra=extra, im=im, pre=pre, original=original, health=health)
    hyb, trace = None, None
    if hybrid is not None:  # M26 (experimental, benchmark only): Tesseract-first hybrid on the finished Tesseract result
        from .hybrid import apply as hybrid_apply
        hyb, trace = hybrid_apply(hybrid, entries=entries, best=best, extra=extra, whole_im=im, whole_scale=pre.scale, tesseract_calls=calls)
    extras = [ExtraPanel(crop=x["crop"], ocr=x["ocr"], classification=x["cls"], panel=x["panel"], verification=Verification(reason=GATE_REASON))
              for x in extra]
    return dict(pre=pre, ocr=best["ocr"], cls=best["cls"], panel=best["panel"], candidates=infos, crop=best["crop"], extra=extras, ocr_calls=calls,
                hybrid=hyb, hybrid_trace=trace)


def run(source: Path, *, engine: str, **kw) -> Report:
    try:
        return _run(source, engine=engine, **kw)
    finally:
        close_session()  # M25: the paddle worker subprocess lives for one run only (no-op for other engines)


def _run(
    source: Path, *, engine: str, fixture_dir: Path | None = None, max_images: int = DEFAULT_MAX_IMAGES,
    max_pixels: int = DEFAULT_MAX_PIXELS, max_bytes: int = DEFAULT_MAX_BYTES, timeout_s: float = DEFAULT_TIMEOUT_S,
    psm: int = DEFAULT_PSM, generated_at: str | None = None, max_total_s: float = DEFAULT_MAX_TOTAL_S,
    localize: str = "auto", max_candidates: int = DEFAULT_MAX_CANDIDATES, max_image_s: float = DEFAULT_MAX_IMAGE_S,
    max_ocr_calls_per_image: int = DEFAULT_MAX_OCR_CALLS, max_variants: int = DEFAULT_MAX_VARIANTS, hybrid=None,
) -> Report:
    started = time.monotonic()
    if localize == "auto":
        localize = "opencv" if engine in ("tesseract", "paddle") else "none"
    hrun = None
    if hybrid is not None:  # M26: a HybridConfig; Tesseract engine with a localizer only
        from .hybrid import HybridRun
        if engine != "tesseract" or localize == "none":
            raise InputError("the hybrid policy needs --engine tesseract with a localizer")
        hrun = HybridRun.start(hybrid)
    if engine == "paddle":
        why = paddle_availability()
        if why is not None:
            raise InputError(f"paddle engine unavailable: {why}")
    if engine == "tesseract" and tesseract_path() is None:
        raise InputError("tesseract binary not found on PATH (install tesseract-ocr or use --engine fixture)")
    entries = list_entries(source)
    errors: list[GlobalError] = []
    if len(entries) > max_images:
        errors.append(GlobalError(path=None, code="max_images_exceeded", message=f"{len(entries) - max_images} image(s) skipped: cap is {max_images}"))
        entries = entries[:max_images]

    cache: dict[str, tuple] = {}
    seen: dict[tuple[str | None, str], str] = {}
    results: list[ImageResult] = []
    for e in entries:
        base = dict(path=e.path, sha256=e.sha256, size_bytes=None, product_id=e.product_id, offer_id=e.offer_id)
        remaining = max_total_s - (time.monotonic() - started)
        if remaining <= 0 and e.error is None:
            e.error = ("total_time_exceeded", f"skipped: the run exceeded --max-total-s {max_total_s}")
        if e.error is None:
            load_entry(e, max_pixels=max_pixels, max_bytes=max_bytes)
        base["sha256"], base["size_bytes"] = e.sha256, len(e.data) if e.data is not None else None
        blank = dict(duplicate_of=None, error=None, image=None, preprocessing=None, ocr=None, classification=None, panel=None, verification=None)
        if e.error is not None:
            results.append(ImageResult(**base, status="error", **{**blank, "error": ErrorEntry(code=e.error[0], message=e.error[1])}))  # type: ignore[arg-type]
            continue
        assert e.sha256 is not None
        key = (e.product_id, e.sha256)
        if key in seen:
            results.append(ImageResult(**base, status="duplicate", **{**blank, "duplicate_of": seen[key]}))  # type: ignore[arg-type]
            continue
        seen[key] = e.path
        info = ImageInfo(width=e.width, height=e.height, format=e.fmt)
        if e.sha256 not in cache:
            try:
                cache[e.sha256] = _analyse(e, engine=engine, fixture_dir=fixture_dir, timeout_s=min(timeout_s, max(remaining, 0.001)), psm=psm,
                    localizer_name=localize, max_candidates=max_candidates, max_image_s=min(max_image_s, max(remaining, 0.001)),
                    max_ocr_calls=max_ocr_calls_per_image, max_variants=max_variants, **({"hybrid": hrun} if hrun is not None else {}))
            except OcrError as exc:
                cache[e.sha256] = exc  # type: ignore[assignment]
        res = cache[e.sha256]
        if isinstance(res, OcrError):
            results.append(ImageResult(**base, status="error", **{**blank, "image": info, "error": ErrorEntry(code=res.code, message=res.message)}))  # type: ignore[arg-type]
            continue
        pre, ocr, cls, panel = res["pre"], res["ocr"], res["cls"], res["panel"]
        ver = None
        if panel is not None:
            ver = Verification(reason=GATE_REASON_OFFER_ID if e.offer_id else GATE_REASON)
        results.append(ImageResult(
            **base, status="ok", duplicate_of=None, error=None, image=info, preprocessing=pre, ocr=ocr,  # type: ignore[arg-type]
            classification=cls, panel=panel, verification=ver, candidates=res["candidates"], crop=res["crop"], extra_panels=res["extra"],
            ocr_calls=res["ocr_calls"], hybrid=res.get("hybrid"),
        ))

    products = group_products(results)
    labels = [r.classification.label for r in results if r.classification is not None]
    summary = {
        "images": len(results), "ok": sum(r.status == "ok" for r in results), "errors": sum(r.status == "error" for r in results),
        "duplicates": sum(r.status == "duplicate" for r in results), "likely_label": labels.count("likely_label"),
        "uncertain": labels.count("uncertain"), "other": labels.count("other"), "products": len(products),
        "product_conflicts": sum(p.conflict for p in products),
    }
    params: dict[str, int | float | str | None] = {
        "max_images": max_images, "max_pixels": max_pixels, "max_bytes": max_bytes, "timeout_s": timeout_s, "max_total_s": max_total_s,
        "psm": psm if engine == "tesseract" else None,
    }
    if localize != "none":
        params.update(localize=localize, max_candidates=max_candidates, max_image_s=max_image_s,
                      max_ocr_calls_per_image=max_ocr_calls_per_image, max_variants=max_variants)
    if hrun is not None and hrun.engaged:  # PaddleOCR unavailable at run start: hybrid not engaged, report byte-identical
        params.update(hrun.config.parameters())
    return Report(
        schema_version=SCHEMA_VERSION, engine=engine, parameters=params, images=results, products=products, errors=errors,  # type: ignore[arg-type]
        summary=summary, generated_at=generated_at,
    )


def to_json(report: Report) -> str:
    doc = report.model_dump(mode="json")
    def _drop_prov(o) -> None:  # M25: provenance exists only for engines that report it (Tesseract output stays byte-identical)
        if isinstance(o, dict) and "provenance" in o and o["provenance"] is None:
            o.pop("provenance")

    for im in doc["images"]:
        _drop_prov(im.get("ocr"))
        for ex in im.get("extra_panels") or []:
            _drop_prov(ex.get("ocr"))
    for im in doc["images"]:  # M21 fields exist only when a localizer ran, so localize=none output is byte-identical to M20
        if im.get("hybrid") is None:  # M26: present only when the hybrid read an image's panel
            im.pop("hybrid", None)
        for k in ("candidates", "crop", "extra_panels", "ocr_calls"):
            if im.get(k) is None:
                im.pop(k, None)
    if doc.get("generated_at") is None:
        doc.pop("generated_at", None)
    return json.dumps(doc, sort_keys=True, indent=2, ensure_ascii=False) + "\n"
