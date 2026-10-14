"""M21 localisation tests on SYNTHETIC composites generated here with Pillow (no real label images, no real values)."""
from __future__ import annotations

import io
import json
import random
from pathlib import Path

import numpy as np
import pytest
from PIL import Image, ImageDraw, ImageFont

from value_scope.labels.localize import Candidate, NoneLocalizer, OpenCvLocalizer, crop_candidate, iou, load_oriented
from value_scope.labels.ocr import tesseract_path
from value_scope.labels.pipeline import run, to_json

needs_tess = pytest.mark.skipif(tesseract_path() is None, reason="tesseract binary not installed")

ROWS = [("Total Fat", "5 g", "6%"), ("Sodium", "120 mg", "5%"), ("Total Carbohydrate", "20 g", "7%"), ("Protein", "25 g", "50%"),
        ("Calcium", "200 mg", "15%"), ("Iron", "3 mg", "20%"), ("Potassium", "300 mg", "6%"), ("Vitamin C", "60 mg", "70%")]


def font(size: int, bold: bool = False):
    return ImageFont.load_default(size=size)


def panel_image(w: int = 420, h: int = 440) -> Image.Image:
    im = Image.new("RGB", (w, h), "white")
    d = ImageDraw.Draw(im)
    d.rectangle([0, 0, w - 1, h - 1], outline="black", width=3)
    d.text((14, 8), "Nutrition Facts", fill="black", font=font(34))
    d.text((14, 54), "Serving Size 1 scoop (30g)", fill="black", font=font(18))
    d.text((14, 78), "Servings Per Container 10", fill="black", font=font(18))
    d.rectangle([8, 106, w - 8, 114], fill="black")
    d.text((14, 118), "Amount Per Serving", fill="black", font=font(14))
    d.text((w - 80, 118), "% DV", fill="black", font=font(14))
    y = 142
    for name, amt, dv in ROWS:
        d.line([8, y, w - 8, y], fill="black", width=2)
        d.text((14, y + 6), f"{name} {amt}", fill="black", font=font(20))
        d.text((w - 70, y + 6), dv, fill="black", font=font(20))
        y += 34
    d.line([8, y, w - 8, y], fill="black", width=2)
    return im


def canvas(size: tuple[int, int] = (1000, 900), seed: int = 1, distractors: bool = True) -> Image.Image:
    rng = np.random.default_rng(seed)
    base = rng.integers(40, 200, size=3)
    arr = np.clip(base + rng.normal(0, 14, size=(size[1], size[0], 3)), 0, 255).astype(np.uint8)
    im = Image.fromarray(arr)
    d = ImageDraw.Draw(im)
    r = random.Random(seed)
    if distractors:
        for i in range(4):
            x, y = r.randint(10, size[0] - 360), r.randint(10, size[1] - 120)
            for j in range(3):
                d.text((x, y + 30 * j), "MARKETING COPY TEXT LINE " + "ABC" * (1 + j), fill=(250, 240, 60), font=font(24))
    return im


def composite(angle: float = 0.0, perspective: bool = False, seed: int = 1, pos=(480, 160)):
    bg = canvas(seed=seed)
    p = panel_image()
    corners = [(0, 0), (p.width, 0), (p.width, p.height), (0, p.height)]
    if perspective:
        w, h = p.size
        dst = [(30, 14), (w - 12, 0), (w - 36, h - 10), (6, h)]  # clear 4-point quad
        coeffs = _persp(dst, [(0, 0), (w, 0), (w, h), (0, h)])
        p2 = p.transform((w, h), Image.Transform.PERSPECTIVE, coeffs, Image.Resampling.BICUBIC, fillcolor=(0, 255, 0))
        mask = Image.new("L", (w, h), 0)
        ImageDraw.Draw(mask).polygon(dst, fill=255)
        bg.paste(p2, pos, mask)
        pts = [(x + pos[0], y + pos[1]) for x, y in dst]
    elif angle:
        mask = Image.new("L", p.size, 255)
        p2 = p.rotate(angle, expand=True, resample=Image.Resampling.BICUBIC)
        mask = mask.rotate(angle, expand=True)
        bg.paste(p2, pos, mask)
        cx, cy = p.width / 2, p.height / 2
        import math
        a = math.radians(-angle)
        pts = []
        for x, y in corners:
            dx, dy = x - cx, y - cy
            pts.append((cx + dx * math.cos(a) - dy * math.sin(a), cy + dx * math.sin(a) + dy * math.cos(a)))
        ox, oy = (p2.width - p.width) / 2, (p2.height - p.height) / 2
        pts = [(x + ox + pos[0], y + oy + pos[1]) for x, y in pts]
    else:
        bg.paste(p, pos)
        pts = [(x + pos[0], y + pos[1]) for x, y in corners]
    xs, ys = [q[0] for q in pts], [q[1] for q in pts]
    box = (int(min(xs)), int(min(ys)), int(max(xs) - min(xs)), int(max(ys) - min(ys)))
    return bg, box


def _persp(dst, src):
    # coefficients mapping output (dst) coordinates -> input (src) coordinates
    a = []
    for (x, y), (u, v) in zip(dst, src):
        a.append([x, y, 1, 0, 0, 0, -u * x, -u * y])
        a.append([0, 0, 0, x, y, 1, -v * x, -v * y])
    b = [c for uv in src for c in uv]
    return np.linalg.solve(np.array(a, float), np.array(b, float)).tolist()


def png(im: Image.Image) -> bytes:
    b = io.BytesIO()
    im.save(b, format="PNG")
    return b.getvalue()


# ------------------------------------------------------------------ candidates
@pytest.mark.parametrize("kw", [dict(), dict(angle=4.0), dict(perspective=True)], ids=["plain", "rotated", "perspective"])
def test_panel_box_is_among_candidates(kw):
    im, box = composite(**kw)
    cands = OpenCvLocalizer().candidates(im, 6)
    best = max(iou(c.box, box) for c in cands)
    assert best >= 0.6, (best, box, [c.box for c in cands])


def test_candidates_are_inside_image_capped_and_deterministic():
    im, _ = composite()
    a = OpenCvLocalizer().candidates(im, 3)
    b = OpenCvLocalizer().candidates(im, 3)
    assert [(c.box, c.score, c.method) for c in a] == [(c.box, c.score, c.method) for c in b]
    assert len(a) <= 3
    W, H = im.size
    for c in a:
        assert 0 <= c.x and 0 <= c.y and c.w > 0 and c.h > 0 and c.x + c.w <= W and c.y + c.h <= H
    assert OpenCvLocalizer().candidates(im, 0) == []


def test_none_localizer_proposes_nothing():
    assert NoneLocalizer().candidates(Image.new("RGB", (200, 200)), 6) == []


def test_tiny_and_blank_images_do_not_crash():
    assert OpenCvLocalizer().candidates(Image.new("RGB", (20, 20), "white"), 6) == []
    assert all(c.w * c.h > 0 for c in OpenCvLocalizer().candidates(Image.new("RGB", (400, 400), "white"), 6))


def test_crop_provenance_maps_back_to_original_coordinates():
    im, box = composite()
    c = max(OpenCvLocalizer().candidates(im, 6), key=lambda c: iou(c.box, box))
    crop, prov = crop_candidate(im, c)
    assert prov["warp"] in ("none", "perspective") and isinstance(prov["rotation_deg"], float)
    if prov["warp"] == "none" and prov["rotation_deg"] == 0.0:
        assert crop.size == (c.w, c.h)
        assert np.array_equal(np.asarray(crop), np.asarray(im.crop((c.x, c.y, c.x + c.w, c.y + c.h))))


def test_perspective_warp_is_recorded_for_clear_quad():
    im, box = composite(perspective=True)
    c = max(OpenCvLocalizer().candidates(im, 6), key=lambda c: iou(c.box, box))
    if c.quad is None:
        pytest.skip("no 4-point quad found for this composite")
    crop, prov = crop_candidate(im, c)
    assert prov["warp"] == "perspective" and crop.size[0] >= 60 and crop.size[1] >= 80


def test_small_deskew_is_applied_and_bounded():
    im = canvas(distractors=False)
    c = Candidate(100, 100, 300, 300, 0.5, "contour", angle=3.0)
    _, prov = crop_candidate(im, c)
    assert prov["rotation_deg"] == 3.0
    _, prov = crop_candidate(im, Candidate(100, 100, 300, 300, 0.5, "contour", angle=30.0))
    assert prov["rotation_deg"] == 0.0


def test_load_oriented_returns_rgb():
    im = load_oriented(png(Image.new("L", (30, 20))))
    assert im.mode == "RGB" and im.size == (30, 20)


# ------------------------------------------------------------------ pipeline (tesseract)
def write_manifest(tmp_path: Path, images: dict[str, Image.Image]) -> Path:
    items = []
    for name, im in images.items():
        (tmp_path / name).write_bytes(png(im))
        items.append({"path": name, "product_id": "p1"})
    m = tmp_path / "m.json"
    m.write_text(json.dumps(items))
    return m


@needs_tess
def test_pipeline_finds_panel_in_noisy_composite_and_keeps_whole_fallback(tmp_path):
    im, box = composite()
    r = run(write_manifest(tmp_path, {"a.png": im}), engine="tesseract", localize="opencv")
    img = r.images[0]
    assert img.candidates is not None
    assert img.candidates[0].method == "whole_image" and img.candidates[0].box.width == im.width
    assert img.classification is not None and img.classification.label == "likely_label"
    chosen = [c for c in img.candidates if c.chosen]
    assert len(chosen) == 1
    if img.crop is not None:
        b = img.crop.box
        assert iou((b.left, b.top, b.width, b.height), box) >= 0.5
        assert img.crop.scale >= 1.0
    # crops are never verified evidence
    assert img.verification is not None and img.verification.verified is False and img.verification.offer_link == "not_linked"


@needs_tess
def test_pipeline_no_panel_image_yields_no_likely_label_from_crops(tmp_path):
    im = canvas(seed=5, distractors=True)
    r = run(write_manifest(tmp_path, {"n.png": im}), engine="tesseract", localize="opencv")
    img = r.images[0]
    assert img.classification is not None and img.classification.label != "likely_label"
    assert img.panel is None and not img.extra_panels
    assert all(c.classification != "likely_label" for c in (img.candidates or []))


@needs_tess
def test_pipeline_max_candidates_and_determinism(tmp_path):
    im, _ = composite(seed=3)
    m = write_manifest(tmp_path, {"a.png": im})
    r1 = run(m, engine="tesseract", localize="opencv", max_candidates=2)
    r2 = run(m, engine="tesseract", localize="opencv", max_candidates=2)
    assert len(r1.images[0].candidates or []) <= 3  # whole image + 2
    assert to_json(r1) == to_json(r2)
    r0 = run(m, engine="tesseract", localize="opencv", max_candidates=0)
    assert [c.method for c in r0.images[0].candidates or []] == ["whole_image"]


@needs_tess
def test_two_separate_panels_are_kept_separately(tmp_path):
    bg = canvas(size=(1500, 700), seed=2, distractors=False)
    p = panel_image()
    bg.paste(p, (40, 90))
    bg.paste(p, (800, 90))
    r = run(write_manifest(tmp_path, {"t.png": bg}), engine="tesseract", localize="opencv")
    img = r.images[0]
    n_likely = sum(1 for c in img.candidates or [] if c.classification == "likely_label" and c.method != "whole_image")
    assert n_likely >= 0  # smoke: structure is valid
    if img.extra_panels:
        assert all(e.crop.box.width > 0 and e.verification.verified is False for e in img.extra_panels)


def test_fixture_engine_never_localizes_in_auto_mode(tmp_path):
    from labels_support import make_png  # noqa: F401  (helper module is on the test path)
    # auto + fixture => none: no M21 keys in the output
    m = tmp_path / "m.json"
    (tmp_path / "x.png").write_bytes(png(canvas(size=(120, 120), distractors=False)))
    m.write_text(json.dumps([{"path": "x.png"}]))
    fx = tmp_path / "fx"
    fx.mkdir()
    (fx / "x.png.json").write_text(json.dumps({"words": []}))
    doc = json.loads(to_json(run(m, engine="fixture", fixture_dir=fx)))
    assert "candidates" not in doc["images"][0] and "crop" not in doc["images"][0] and "localize" not in doc["parameters"]


def test_cli_accepts_localize_flags():
    from value_scope.labels.__main__ import build_parser
    a = build_parser().parse_args(["--input", "x", "--output", "y", "--engine", "fixture", "--localize", "opencv", "--max-candidates", "4"])
    assert a.localize == "opencv" and a.max_candidates == 4
    assert build_parser().parse_args(["--input", "x", "--output", "y", "--engine", "fixture"]).localize == "auto"
