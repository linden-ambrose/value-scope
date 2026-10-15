"""M25 OCR engine benchmark harness (local). Runs each engine on the SAME manifest with the same pipeline, crops, parser and guards
and writes, only under --out-dir: ``<engine>.json`` (the normal label report) and ``timing.json`` (wall time per image, OCR calls,
peak RSS of the OCR subprocess where measurable). No truth/scoring here: score the outputs with a private scorer.

  uv run python -m value_scope.labels.benchmark --input <manifest> --engines tesseract,paddle --out-dir <dir>

Each engine runs in its own child process of this module so peak-RSS figures are not polluted by the other engine."""
from __future__ import annotations

import argparse
import json
import resource
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from . import pipeline as P
from .inputs import InputError
from .paddle_ocr import get_session

ENGINES = ("tesseract", "paddle", "fixture")


def bench_engine(manifest: Path, engine: str, out_dir: Path, *, fixture_dir: Path | None = None, **run_kw: Any) -> dict[str, Any]:
    """Run one engine in-process; write ``<engine>.json``; return its timing summary."""
    per_image: dict[str, dict[str, Any]] = {}
    paddle_rss = [0]
    orig = P._analyse

    def timed(e, **kw):  # noqa: ANN001, ANN202
        t0 = time.monotonic()
        try:
            return orig(e, **kw)
        finally:
            per_image[e.path] = {"wall_s": round(time.monotonic() - t0, 3)}
            if engine == "paddle":
                paddle_rss[0] = max(paddle_rss[0], get_session().peak_rss_kb)

    P._analyse = timed
    t_all = time.monotonic()
    try:
        report = P.run(manifest, engine=engine, fixture_dir=fixture_dir, **run_kw)
    finally:
        P._analyse = orig
    total = round(time.monotonic() - t_all, 3)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / f"{engine}.json").write_text(P.to_json(report), encoding="utf-8")
    for im in report.images:
        if im.path in per_image:
            per_image[im.path]["ocr_calls"] = im.ocr_calls
    if engine == "paddle":
        rss = paddle_rss[0]
    else:  # child-process peak (tesseract subprocesses); valid because each engine runs in its own process
        rss = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    return {
        "engine": engine, "images": len(per_image), "total_wall_s": total,
        "total_ocr_calls": sum(v.get("ocr_calls") or 0 for v in per_image.values()),
        "peak_rss_kb_ocr_subprocess": rss or None,
        "per_image": {k: per_image[k] for k in sorted(per_image)},
    }


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="python -m value_scope.labels.benchmark", description=__doc__.split("\n")[0])
    p.add_argument("--input", required=True, help="JSON manifest [{path, product_id, offer_id}, ...]")
    p.add_argument("--engines", default="tesseract,paddle", help="comma list of: " + ",".join(ENGINES))
    p.add_argument("--out-dir", required=True)
    p.add_argument("--fixture-dir")
    p.add_argument("--max-images", type=int, default=P.DEFAULT_MAX_IMAGES)
    p.add_argument("--timeout-s", type=float, default=P.DEFAULT_TIMEOUT_S)
    p.add_argument("--max-total-s", type=float, default=3600.0)
    p.add_argument("--in-process", action="store_true", help="run engines in this process (RSS figures then not isolated)")
    p.add_argument("--_child", action="store_true", help=argparse.SUPPRESS)
    return p


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    a = parser.parse_args(argv)
    engines = [e.strip() for e in a.engines.split(",") if e.strip()]
    if not engines or any(e not in ENGINES for e in engines) or len(set(engines)) != len(engines):
        parser.error("--engines must be unique names from: " + ",".join(ENGINES))
    manifest, out_dir = Path(a.input), Path(a.out_dir)
    if not manifest.exists():
        parser.error("--input does not exist")
    kw = dict(max_images=a.max_images, timeout_s=a.timeout_s, max_total_s=a.max_total_s)
    fx = Path(a.fixture_dir) if a.fixture_dir else None
    summaries: list[dict[str, Any]] = []
    for eng in engines:
        if a._child or a.in_process:
            try:
                s = bench_engine(manifest, eng, out_dir, fixture_dir=fx, **kw)
            except InputError as exc:
                print(f"error: {exc}", file=sys.stderr)
                return 2
        else:
            cmd = [sys.executable, "-m", "value_scope.labels.benchmark", "--input", str(manifest), "--engines", eng, "--out-dir", str(out_dir),
                   "--max-images", str(a.max_images), "--timeout-s", str(a.timeout_s), "--max-total-s", str(a.max_total_s), "--_child"]
            if fx:
                cmd += ["--fixture-dir", str(fx)]
            proc = subprocess.run(cmd, check=False)  # noqa: S603
            if proc.returncode != 0:
                print(f"error: engine {eng} failed (exit {proc.returncode})", file=sys.stderr)
                return 2
            s = json.loads((out_dir / f"timing.{eng}.json").read_text(encoding="utf-8"))
        summaries.append(s)
        if a._child or a.in_process:
            (out_dir / f"timing.{eng}.json").write_text(json.dumps(s, sort_keys=True, indent=2) + "\n", encoding="utf-8")
    if not a._child:
        (out_dir / "timing.json").write_text(json.dumps({"engines": summaries}, sort_keys=True, indent=2) + "\n", encoding="utf-8")
        for s in summaries:
            print(f"{s['engine']}: {s['images']} image(s), {s['total_wall_s']}s, {s['total_ocr_calls']} OCR calls, peak RSS kB {s['peak_rss_kb_ocr_subprocess']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
