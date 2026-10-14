"""Orchestration: input -> preprocess -> OCR -> lines -> parse -> classify -> derive -> verification gate -> multi-image grouping."""
from __future__ import annotations

import io
import json
import time
from pathlib import Path

from . import SCHEMA_VERSION
from .classify import classify
from .derive import apply_derivation
from .inputs import DEFAULT_MAX_BYTES, DEFAULT_MAX_IMAGES, DEFAULT_MAX_PIXELS, Entry, InputError, list_entries, load_entry
from .localize import DEFAULT_MAX_CANDIDATES, Candidate, crop_candidate, get_localizer, iou, load_oriented
from .models import (
    BBox, CandidateInfo, Classification, CropInfo, ErrorEntry, ExtraPanel, GlobalError, ImageInfo, ImageResult, OcrResult, Panel,
    Preprocessing, Report, Verification, Word,
)
from .multi import group_products
from .ocr import DEFAULT_PSM, MAX_WORDS, OcrError, load_fixture, run_tesseract, tesseract_path
from .parse import cluster_lines, parse_panel
from .preprocess import preprocess

DEFAULT_TIMEOUT_S = 30.0
DEFAULT_MAX_IMAGE_S = 60.0  # M21: wall-clock budget for all crop OCR passes of one image (the whole-image pass always runs)
DEFAULT_MAX_TOTAL_S = 600.0  # wall-clock cap across all images; later images become `total_time_exceeded` errors

GATE_REASON = (
    "label_extraction data is never verified: nothing independently links this panel to the purchasable offer "
    "(variant, flavour, pack multiplier); consumers must refuse per-package and per-price use unless independently linked"
)
GATE_REASON_OFFER_ID = GATE_REASON + "; the offer_id in the manifest is an assertion by the caller, not evidence"


def _ocr_parse(im, pre: Preprocessing, *, engine: str, fixture_dir: Path | None, sha256: str, path: str, timeout_s: float, psm: int):
    if engine == "tesseract":
        words = run_tesseract(im, psm=psm, timeout_s=timeout_s, scale=pre.scale)
        source, used_psm = None, psm
    else:
        if fixture_dir is None:
            raise OcrError("fixture_dir_missing", "--fixture-dir is required for the fixture engine")
        words, source = load_fixture(fixture_dir, sha256, path)
        used_psm = None
    truncated = len(words) > MAX_WORDS
    words = words[:MAX_WORDS]
    lines = cluster_lines(words)
    mean_conf = round(sum(w.conf for w in words) / len(words), 1) if words else None
    ocr = OcrResult(engine=engine, psm=used_psm, word_count=len(words), truncated=truncated, mean_conf=mean_conf, source=source, words=words, lines=lines)  # type: ignore[arg-type]
    panel, sig = parse_panel(words, lines)
    cls = classify(sig, len(words), mean_conf)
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


def _analyse(e: Entry, *, engine: str, fixture_dir: Path | None, timeout_s: float, psm: int, localizer_name: str = "none",
             max_candidates: int = DEFAULT_MAX_CANDIDATES, max_image_s: float = DEFAULT_MAX_IMAGE_S):
    assert e.data is not None and e.sha256 is not None
    try:
        im, pre = preprocess(e.data)
    except Exception as exc:  # noqa: BLE001
        raise OcrError("corrupt_image", f"image cannot be decoded: {exc.__class__.__name__}") from exc
    kw = dict(engine=engine, fixture_dir=fixture_dir, sha256=e.sha256, path=e.path, psm=psm)
    ocr, cls, panel = _ocr_parse(im, pre, timeout_s=timeout_s, **kw)
    if localizer_name == "none":
        return dict(pre=pre, ocr=ocr, cls=cls, panel=panel, candidates=None, crop=None, extra=None)

    started = time.monotonic()
    try:
        original = load_oriented(e.data)
        cands: list[Candidate] = get_localizer(localizer_name).candidates(original, max_candidates)
    except Exception:  # noqa: BLE001  localisation is best-effort: the whole-image result stands
        original, cands = None, []
    W, H = pre.original_size
    whole_box = (0, 0, W, H)
    # entries: (info dict, ocr, cls, panel, crop-or-None)
    entries: list[dict] = [dict(box=whole_box, score=1.0, method="whole_image", ocr=ocr, cls=cls, panel=panel, crop=None, reason=None)]
    for c in cands:
        ent = dict(box=c.box, score=c.score, method=c.method, ocr=None, cls=None, panel=None, crop=None, reason=None)
        entries.append(ent)
        if original is None:
            ent["reason"] = "skipped_no_image"
        elif c.w * c.h >= 0.9 * W * H:
            ent["reason"] = "skipped_equivalent_to_whole_image"
        elif time.monotonic() - started > max_image_s:
            ent["reason"] = "skipped_image_time_cap"
        else:
            crop_im, prov = crop_candidate(original, c)
            buf = io.BytesIO()
            crop_im.save(buf, format="PNG")
            try:
                cim, cpre = preprocess(buf.getvalue())
                # fixture words are keyed by the whole image; crops only exist for engines that OCR pixels
                c_ocr, c_cls, c_panel = _ocr_parse(cim, cpre, timeout_s=timeout_s, **kw)
            except OcrError:
                ent["reason"] = "crop_ocr_failed"
                continue
            ent.update(ocr=c_ocr, cls=c_cls, panel=c_panel, reason=None,
                       crop=CropInfo(box=BBox(left=c.x, top=c.y, width=c.w, height=c.h), method=c.method, score=c.score,
                                     rotation_deg=prov["rotation_deg"], warp=prov["warp"], scale=cpre.scale))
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
                                   chosen=x is best, reason=reason, classification=x["cls"].label if x["cls"] is not None else None))
    extras = [ExtraPanel(crop=x["crop"], ocr=x["ocr"], classification=x["cls"], panel=x["panel"], verification=Verification(reason=GATE_REASON))
              for x in extra]
    return dict(pre=pre, ocr=best["ocr"], cls=best["cls"], panel=best["panel"], candidates=infos, crop=best["crop"], extra=extras)


def run(
    source: Path, *, engine: str, fixture_dir: Path | None = None, max_images: int = DEFAULT_MAX_IMAGES,
    max_pixels: int = DEFAULT_MAX_PIXELS, max_bytes: int = DEFAULT_MAX_BYTES, timeout_s: float = DEFAULT_TIMEOUT_S,
    psm: int = DEFAULT_PSM, generated_at: str | None = None, max_total_s: float = DEFAULT_MAX_TOTAL_S,
    localize: str = "auto", max_candidates: int = DEFAULT_MAX_CANDIDATES, max_image_s: float = DEFAULT_MAX_IMAGE_S,
) -> Report:
    started = time.monotonic()
    if localize == "auto":
        localize = "opencv" if engine == "tesseract" else "none"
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
                    localizer_name=localize, max_candidates=max_candidates, max_image_s=min(max_image_s, max(remaining, 0.001)))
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
        params.update(localize=localize, max_candidates=max_candidates, max_image_s=max_image_s)
    return Report(
        schema_version=SCHEMA_VERSION, engine=engine, parameters=params, images=results, products=products, errors=errors,  # type: ignore[arg-type]
        summary=summary, generated_at=generated_at,
    )


def to_json(report: Report) -> str:
    doc = report.model_dump(mode="json")
    for im in doc["images"]:  # M21 fields exist only when a localizer ran, so localize=none output is byte-identical to M20
        for k in ("candidates", "crop", "extra_panels"):
            if im.get(k) is None:
                im.pop(k, None)
    if doc.get("generated_at") is None:
        doc.pop("generated_at", None)
    return json.dumps(doc, sort_keys=True, indent=2, ensure_ascii=False) + "\n"
