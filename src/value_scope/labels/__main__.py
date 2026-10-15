"""CLI: uv run python -m value_scope.labels --input <folder|manifest.json> --output out.json --engine {tesseract,fixture}"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

from .inputs import DEFAULT_MAX_BYTES, DEFAULT_MAX_IMAGES, DEFAULT_MAX_PIXELS, InputError
from .ocr import DEFAULT_PSM
from .localize import DEFAULT_MAX_CANDIDATES
from .ocr import DEFAULT_MAX_VARIANTS
from .pipeline import DEFAULT_MAX_IMAGE_S, DEFAULT_MAX_OCR_CALLS, DEFAULT_MAX_TOTAL_S, DEFAULT_TIMEOUT_S, run, to_json

DEFAULT_MAX_OUTPUT_BYTES = 100_000_000


def _hybrid_config(a: argparse.Namespace):
    """M26 opt-in hybrid policy with its default caps (see hybrid.HybridConfig)."""
    from .hybrid import HybridConfig
    return HybridConfig(policy=a.hybrid, timeout_s=a.timeout_s)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="python -m value_scope.labels",
        description="Local, offline Nutrition Facts image classification + extraction. No network, no LLM. "
        "Output rows are raw label data (source label_extraction) and are never verified.",
    )
    p.add_argument("--input", required=True, help="folder of images, or a JSON manifest [{path, product_id, offer_id}, ...]")
    p.add_argument("--output", required=True, help="output JSON file (deterministic: sorted keys, no timestamp unless --generated-at)")
    p.add_argument("--engine", required=True, choices=["tesseract", "fixture"], help="OCR engine; fixture reads recorded word boxes")
    p.add_argument("--fixture-dir", help="fixture engine: folder of <sha256>.json or <filename>.json word-box files")
    p.add_argument("--max-images", type=int, default=DEFAULT_MAX_IMAGES, help="cap on images processed (default %(default)s)")
    p.add_argument("--max-pixels", type=int, default=DEFAULT_MAX_PIXELS, help="per-image pixel cap (default %(default)s)")
    p.add_argument("--max-bytes", type=int, default=DEFAULT_MAX_BYTES, help="per-image file size cap in bytes (default %(default)s)")
    p.add_argument("--max-total-s", type=float, default=DEFAULT_MAX_TOTAL_S,
                   help="wall-clock cap for the whole run; later images become total_time_exceeded errors (default %(default)s)")
    p.add_argument("--max-output-bytes", type=int, default=DEFAULT_MAX_OUTPUT_BYTES,
                   help="refuse to write an output JSON larger than this (exit 2) (default %(default)s)")
    p.add_argument("--timeout-s", type=float, default=DEFAULT_TIMEOUT_S, help="per-image OCR timeout seconds (default %(default)s)")
    p.add_argument("--psm", type=int, default=DEFAULT_PSM, help="tesseract page segmentation mode (default %(default)s)")
    p.add_argument("--localize", choices=["auto", "none", "opencv"], default="auto",
                   help="panel localisation: opencv = detect+crop candidate panels (in addition to the whole image); auto = opencv for tesseract, none for fixture")
    p.add_argument("--max-candidates", type=int, default=DEFAULT_MAX_CANDIDATES, help="cap on crop candidates per image (default %(default)s)")
    p.add_argument("--max-image-s", type=float, default=DEFAULT_MAX_IMAGE_S, help="wall-clock budget for the crop passes of one image (default %(default)s)")
    p.add_argument("--max-ocr-calls-per-image", type=int, default=DEFAULT_MAX_OCR_CALLS,
                   help="cap on OCR calls per image, whole-image pass included (localize opencv) (default %(default)s)")
    p.add_argument("--max-variants", type=int, default=DEFAULT_MAX_VARIANTS,
                   help="cap on OCR variants per candidate crop (psm/contrast/scale/threshold) (default %(default)s)")
    p.add_argument("--generated-at", help="optional timestamp string copied into the output (omitted otherwise)")
    p.add_argument("--hybrid", choices=["off", "t2"], default="off",
                   help="EXPERIMENTAL opt-in (M26): Tesseract-first with a selective local PaddleOCR fallback (policy t2) on dense "
                        "tables with mostly untrusted rows or a missing servings header; needs the isolated PaddleOCR environment, "
                        "falls back to the unchanged Tesseract result if it is unavailable (default %(default)s)")
    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    a = parser.parse_args(argv)
    if a.max_images < 1 or a.max_pixels < 1 or a.max_bytes < 1 or a.max_output_bytes < 1 or a.timeout_s <= 0 or a.max_total_s <= 0 or not 0 <= a.psm <= 13 or a.max_candidates < 0 or a.max_image_s <= 0 or a.max_ocr_calls_per_image < 1 or a.max_variants < 1:
        parser.error("--max-images/--max-pixels/--max-bytes/--max-output-bytes must be >= 1, --timeout-s/--max-total-s > 0, --psm within 0..13, --max-ocr-calls-per-image/--max-variants >= 1")
    if a.engine == "fixture" and not a.fixture_dir:
        parser.error("--engine fixture requires --fixture-dir")
    if a.fixture_dir and not Path(a.fixture_dir).is_dir():
        parser.error("--fixture-dir is not a directory")
    if not Path(a.input).exists():
        parser.error("--input does not exist")
    if a.hybrid != "off":
        from .paddle_ocr import availability
        why = availability()
        if why is not None:
            # absolute paths are not echoed; the result stays the unchanged Tesseract output
            print("warning: --hybrid requested but PaddleOCR is unavailable; output is Tesseract-only", file=sys.stderr)
    try:
        report = run(
            Path(a.input), engine=a.engine, fixture_dir=Path(a.fixture_dir) if a.fixture_dir else None, max_images=a.max_images,
            max_pixels=a.max_pixels, max_bytes=a.max_bytes, timeout_s=a.timeout_s, psm=a.psm, generated_at=a.generated_at,
            max_total_s=a.max_total_s, localize=a.localize, max_candidates=a.max_candidates, max_image_s=a.max_image_s,
            max_ocr_calls_per_image=a.max_ocr_calls_per_image, max_variants=a.max_variants,
            **({"hybrid": _hybrid_config(a)} if a.hybrid != "off" else {}),
        )
    except InputError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    text = to_json(report)
    size = len(text.encode("utf-8"))
    if size > a.max_output_bytes:
        print(f"error: output is {size} bytes, above --max-output-bytes {a.max_output_bytes}; nothing written", file=sys.stderr)
        return 2
    try:
        Path(a.output).write_text(text, encoding="utf-8")
    except OSError as exc:
        print(f"error: cannot write output: {exc.__class__.__name__}", file=sys.stderr)
        return 2
    s = report.summary
    print(f"processed {s['images']} image(s): {s['likely_label']} likely label, {s['uncertain']} uncertain, {s['other']} other, {s['errors']} error(s)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
