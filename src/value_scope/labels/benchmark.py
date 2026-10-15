"""M25 OCR engine benchmark harness (local). Runs each engine on the SAME manifest with the same pipeline, crops, parser and guards
and writes, only under --out-dir: ``<engine>.json`` (the normal label report) and ``timing.json`` (wall time per image, OCR calls,
peak RSS of the OCR subprocess where measurable). No truth/scoring here: score the outputs with a private scorer.

  uv run python -m value_scope.labels.benchmark --input <manifest> --engines tesseract,paddle --out-dir <dir>

Each engine runs in its own child process of this module so peak-RSS figures are not polluted by the other engine.

M26: ``--policies p0,p1,t1,t2`` compares policies on the same inputs: p0 = Tesseract only, p1 = full PaddleOCR (the M25 path),
t1/t2 = the Tesseract-first hybrid (hybrid.py) with a selective PaddleOCR fallback. Writes ``<policy>.json`` and
``timing.<policy>.json`` (per image: wall time incl. worker startup, Tesseract OCR calls, Paddle reads, trigger/fallback reasons;
peak RSS of the Paddle subprocess). The hybrid is exposed here only, not in the normal CLI."""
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
POLICIES = ("p0", "p1", "t1", "t2")


def bench_engine(manifest: Path, engine: str, out_dir: Path, *, fixture_dir: Path | None = None, name: str | None = None, hybrid: Any = None,
                 **run_kw: Any) -> dict[str, Any]:
    """Run one engine (or M26 hybrid policy) in-process; write ``<name or engine>.json``; return its timing summary."""
    name = name or engine
    per_image: dict[str, dict[str, Any]] = {}
    paddle_rss = [0]
    orig = P._analyse
    uses_paddle = engine == "paddle" or hybrid is not None

    def timed(e, **kw):  # noqa: ANN001, ANN202
        t0 = time.monotonic()
        res = None
        calls0 = kw["hybrid"].calls if kw.get("hybrid") is not None else 0
        try:
            res = orig(e, **kw)
            return res
        finally:
            per_image[e.path] = {"wall_s": round(time.monotonic() - t0, 3)}
            if uses_paddle:
                paddle_rss[0] = max(paddle_rss[0], get_session().peak_rss_kb)
            if kw.get("hybrid") is not None:
                per_image[e.path]["paddle_calls"] = kw["hybrid"].calls - calls0
                per_image[e.path]["trigger"] = [{k: t.get(k) for k in ("panel", "triggered", "reason", "fallback")}
                                                for t in ((res or {}).get("hybrid_trace") or [])]

    P._analyse = timed
    t_all = time.monotonic()
    try:
        report = P.run(manifest, engine=engine, fixture_dir=fixture_dir, **({"hybrid": hybrid} if hybrid is not None else {}), **run_kw)
    finally:
        P._analyse = orig
    total = round(time.monotonic() - t_all, 3)
    out_dir.mkdir(parents=True, exist_ok=True)
    (out_dir / f"{name}.json").write_text(P.to_json(report), encoding="utf-8")
    for im in report.images:
        if im.path in per_image:
            per_image[im.path]["ocr_calls"] = im.ocr_calls
    children = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss  # valid because each engine/policy runs in its own process
    rss = paddle_rss[0] if engine == "paddle" else children
    out = {
        "engine": name, "images": len(per_image), "total_wall_s": total,
        "total_ocr_calls": sum(v.get("ocr_calls") or 0 for v in per_image.values()),
        "peak_rss_kb_ocr_subprocess": rss or None,
        "per_image": {k: per_image[k] for k in sorted(per_image)},
    }
    if hybrid is not None:
        walls = sorted(v["wall_s"] for v in per_image.values())
        out.update(policy=name, peak_rss_kb_paddle_subprocess=paddle_rss[0] or None,
                   total_paddle_calls=sum(v.get("paddle_calls") or 0 for v in per_image.values()),
                   triggered_images=sum(any(t["triggered"] for t in v.get("trigger") or []) for v in per_image.values()),
                   mean_wall_s=round(sum(walls) / len(walls), 3) if walls else None,
                   p95_wall_s=walls[min(len(walls) - 1, max(0, -(-95 * len(walls) // 100) - 1))] if walls else None)
    return out


def _policy(name: str, a: argparse.Namespace) -> tuple[str, Any]:
    """policy name -> (engine, HybridConfig or None)."""
    if name == "p0":
        return "tesseract", None
    if name == "p1":
        return "paddle", None
    from .hybrid import HybridConfig
    return "tesseract", HybridConfig(policy=name, max_invocations=a.max_paddle_invocations, paddle_variants=a.paddle_variants,
                                     max_image_s=a.max_paddle_image_s, max_total_s=a.max_paddle_total_s, timeout_s=a.timeout_s)


def build_parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(prog="python -m value_scope.labels.benchmark", description=__doc__.split("\n")[0])
    p.add_argument("--input", required=True, help="JSON manifest [{path, product_id, offer_id}, ...]")
    p.add_argument("--engines", default="tesseract,paddle", help="comma list of: " + ",".join(ENGINES))
    p.add_argument("--policies", help="M26: comma list of: " + ",".join(POLICIES) + " (replaces --engines)")
    p.add_argument("--paddle-variants", type=int, default=1)
    p.add_argument("--max-paddle-invocations", type=int, default=1)
    p.add_argument("--max-paddle-image-s", type=float, default=60.0)
    p.add_argument("--max-paddle-total-s", type=float, default=600.0)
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
    if a.policies:
        engines = [e.strip() for e in a.policies.split(",") if e.strip()]
        if not engines or any(e not in POLICIES for e in engines) or len(set(engines)) != len(engines):
            parser.error("--policies must be unique names from: " + ",".join(POLICIES))
    else:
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
                if a.policies:
                    engine, hyb = _policy(eng, a)
                    s = bench_engine(manifest, engine, out_dir, fixture_dir=fx, name=eng, hybrid=hyb, **kw)
                else:
                    s = bench_engine(manifest, eng, out_dir, fixture_dir=fx, **kw)
            except InputError as exc:
                print(f"error: {exc}", file=sys.stderr)
                return 2
        else:
            cmd = [sys.executable, "-m", "value_scope.labels.benchmark", "--input", str(manifest), "--policies" if a.policies else "--engines", eng,
                   "--out-dir", str(out_dir), "--max-images", str(a.max_images), "--timeout-s", str(a.timeout_s), "--max-total-s", str(a.max_total_s),
                   "--paddle-variants", str(a.paddle_variants), "--max-paddle-invocations", str(a.max_paddle_invocations),
                   "--max-paddle-image-s", str(a.max_paddle_image_s), "--max-paddle-total-s", str(a.max_paddle_total_s), "--_child"]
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
        (out_dir / "timing.json").write_text(json.dumps({"policies" if a.policies else "engines": summaries}, sort_keys=True, indent=2) + "\n", encoding="utf-8")
        for s in summaries:
            print(f"{s['engine']}: {s['images']} image(s), {s['total_wall_s']}s, {s['total_ocr_calls']} OCR calls, peak RSS kB {s['peak_rss_kb_ocr_subprocess']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
