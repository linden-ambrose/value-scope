"""OCR adapters. ``tesseract``: CLI subprocess (TSV words with boxes + confidence, explicit --psm, timeout).
``fixture``: pre-recorded word boxes JSON keyed by sha256 or filename (tests / runs without Tesseract)."""
from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
from pathlib import Path

import cv2
import numpy as np
from PIL import Image
from pydantic import BaseModel, ConfigDict, ValidationError

from .models import Word

MAX_WORDS = 5000
DEFAULT_PSM = 6


class OcrError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def tesseract_path() -> str | None:
    return shutil.which("tesseract")


def run_tesseract(im: Image.Image, *, psm: int, timeout_s: float, scale: float) -> list[Word]:
    exe = tesseract_path()
    if exe is None:
        raise OcrError("tesseract_not_found", "tesseract binary not found on PATH")
    with tempfile.TemporaryDirectory(prefix="vs-labels-") as tmp:
        img_path = Path(tmp) / "in.png"
        im.save(img_path, format="PNG")
        cmd = [exe, str(img_path), "stdout", "--psm", str(psm), "-l", "eng", "tsv"]
        try:
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout_s, check=False, stdin=subprocess.DEVNULL)  # noqa: S603
        except subprocess.TimeoutExpired as exc:
            raise OcrError("ocr_timeout", f"tesseract exceeded {timeout_s}s") from exc
        except OSError as exc:
            raise OcrError("ocr_failed", f"tesseract could not run: {exc.__class__.__name__}") from exc
    if proc.returncode != 0:
        raise OcrError("ocr_failed", f"tesseract exit {proc.returncode}: {proc.stderr.strip()[:200]}")
    return parse_tsv(proc.stdout, scale)


def parse_tsv(tsv: str, scale: float) -> list[Word]:
    """Level-5 rows only; boxes are mapped back to the oriented original image (divide by the upscale factor)."""
    words: list[Word] = []
    lines = tsv.splitlines()
    for ln in lines[1:]:
        cols = ln.split("\t")
        if len(cols) < 12 or cols[0] != "5":
            continue
        text = cols[11].strip()
        try:
            conf = float(cols[10])
            left, top, w, h = (int(cols[i]) for i in (6, 7, 8, 9))
        except ValueError:
            continue
        if not text or conf < 0:
            continue
        s = scale or 1.0
        words.append(Word(text=text, left=round(left / s), top=round(top / s), width=max(1, round(w / s)), height=max(1, round(h / s)), conf=round(conf, 1)))
    return words


class _Fixture(BaseModel):
    model_config = ConfigDict(extra="ignore")
    words: list[Word]


def load_fixture(fixture_dir: Path, sha256: str, filename: str) -> tuple[list[Word], str]:
    """Look up ``<sha256>.json``, then ``<relative path>.json`` (inside fixture_dir only), then ``<basename>.json``, then
    ``<stem>.json``. Returns (words, key used)."""
    base = Path(filename).name
    root = fixture_dir.resolve()
    for key in dict.fromkeys((sha256, Path(filename).as_posix(), base, Path(base).stem)):
        p = fixture_dir / f"{key}.json"
        try:
            inside = p.resolve().is_relative_to(root)
        except (OSError, ValueError):
            inside = False
        if inside and p.is_file():
            try:
                fx = _Fixture.model_validate(json.loads(p.read_text(encoding="utf-8")))
            except (ValueError, ValidationError) as exc:
                raise OcrError("fixture_invalid", f"fixture {p.name} is not a valid word list: {exc.__class__.__name__}") from exc
            return fx.words, p.relative_to(fixture_dir).as_posix()
    raise OcrError("fixture_not_found", f"no fixture for sha256 {sha256[:12]}... or filename {base}")


# ---------------------------------------------------------------- M22: bounded OCR variants for candidate crops
# A crop is OCRed with at most ``max_variants`` deterministic variants, in this order (the first one is exactly the M21 crop pass):
#   0 base psm=<--psm>   1 base psm=4 (single column of variable-size text: large headings)   2 base psm=11 (sparse text)
#   3 small text (median word height < SMALL_TEXT_PX processed px): 2x upscale, psm=<--psm>; otherwise Otsu threshold, psm=<--psm>
# "base" is the M20 preprocess output (EXIF, grayscale, autocontrast, bounded upscale). Variants never change parser rules.
DEFAULT_MAX_VARIANTS = 4
SMALL_TEXT_PX = 20
MAX_VARIANT_PIXELS = 12_000_000


def variant_plan(psm: int, small_text: bool, columns: bool = False) -> list[tuple[str, int]]:
    """M23: a crop with a detected two-column layout first gets column reads (``columns``: top band + each column OCRed
    separately, see layout.py) with psm=<--psm> and psm=4, then a 4x-upscaled column read (``columns_x4``), then the M22
    variants (all within --max-variants and the per-image OCR-call cap)."""
    last = ("upscale_2x", psm) if small_text else ("otsu", psm)
    plan: list[tuple[str, int]] = [("base", psm)]
    extra = [("columns", psm), ("columns", 4), ("columns_x4", psm)] if columns else []
    for v in (*extra, ("base", 4), ("base", 11), last):
        if v not in plan:
            plan.append(v)
    return plan


def variant_feasible(im: Image.Image, transform: str) -> bool:
    """False when the variant cannot be rendered within the pixel cap (the pipeline then skips it without an OCR call)."""
    return not (transform == "upscale_2x" and im.size[0] * im.size[1] * 4 > MAX_VARIANT_PIXELS)


def render_variant(im: Image.Image, transform: str) -> tuple[Image.Image, float]:
    """(image, extra scale factor relative to the preprocessed crop)."""
    if transform == "upscale_2x":
        if im.size[0] * im.size[1] * 4 > MAX_VARIANT_PIXELS:
            return im, 1.0
        return im.resize((im.size[0] * 2, im.size[1] * 2), Image.Resampling.LANCZOS), 2.0
    if transform == "otsu":
        _, th = cv2.threshold(np.asarray(im.convert("L")), 0, 255, cv2.THRESH_BINARY | cv2.THRESH_OTSU)
        return Image.fromarray(th), 1.0
    return im, 1.0
