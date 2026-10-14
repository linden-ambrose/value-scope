"""OCR adapters. ``tesseract``: CLI subprocess (TSV words with boxes + confidence, explicit --psm, timeout).
``fixture``: pre-recorded word boxes JSON keyed by sha256 or filename (tests / runs without Tesseract)."""
from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
from pathlib import Path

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
