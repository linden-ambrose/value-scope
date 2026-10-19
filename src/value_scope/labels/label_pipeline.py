"""M30 extraction stage of the local label-to-ranking pipeline (driven by ``worker/scripts/label-pipeline.mjs``; usable alone).

  uv run --no-sync --offline python -m value_scope.labels.label_pipeline --manifest m.json --work-dir <tmp> [--cache-dir <dir>]

Steps (reuse only; no new extraction, nutrient, eligibility or ranking logic):
  1. strict validation of the ASIN manifest ``valuescope.label_pipeline_manifest.v1`` (docs/m30-plan.md);
  2. the product-CLI manifest (``product_id = asin:US:<ASIN>``, variant passthrough, images resolved relative to the manifest
     dir; one image may be listed under many ASINs) loaded through ``product.load_manifest``;
  3. preflight: Tesseract on PATH, PaddleOCR ``availability()`` and (real mode) a WARM START of the PaddleOCR worker with its
     full ``STARTUP_TIMEOUT_S`` (never the per-product budget). Any failure -> exit 3, nothing exported (the caller then writes
     nothing to D1);
  4. ``product.run_product`` per product, sequential, ONE PaddleOCR worker for the whole run, existing caps / timeouts;
  5. ``ingest_export.build_bundle`` -> ``bundle.json`` (canonical) + ``extract.json`` (path-free per-product summary).

Incomplete vs genuine. An incomplete extraction must never revoke eligibility, so ANY incomplete signal aborts the WHOLE run
(exit 3, message names the ASIN, nothing exported, imported or cached):
  infrastructure = attempt reason ``paddle_paddle_not_available`` / ``paddle_ocr_failed`` (worker crashed / exited, not ready, not
    accepting input, malformed or error reply) / ``paddle_ocr_timeout`` (startup OR per-read: the adapter kills the worker on both
    and they are not distinguishable, so both count) / ``paddle_ocr_output_too_large`` / ``paddle_invalid_output``; a whole-image
    Tesseract error (``ocr_failed``, ``ocr_timeout``, ``tesseract_not_found``, ``ocr_output_too_large``); and any crop /
    crop-variant Tesseract read that failed in the engine (``read_health.crop_read_failures > 0``; pipeline.py used to swallow these).
  wall-clock limits (the cap itself is unchanged; hitting it means required reads did not run, so the result is incomplete):
    the per-product PaddleOCR budget (attempt reason ``paddle_time_cap`` or ``reads_stopped == "time_cap"``, i.e. a read plan cut
    short) and the per-image crop time cap (``read_health.crop_time_cap``: crops or variants skipped by ``max_image_s``).
  genuine = a completed extraction: ``no_label``, ``label_unusable``, ``label_usable``; image input errors (``file_not_found``,
    ``file_too_large``, ``unsupported_format``, ``image_too_large``, ``corrupt_image``) and a crop's own decode / preprocess failure
    (deterministic properties of the bytes); and the deterministic output guarantees that do not depend on time: the OCR-call cap
    (``skipped_ocr_call_cap``) and the pixel caps (``paddle_pixel_cap``, ``reads_stopped == "pixel_cap"``). These update eligibility.

OCR result cache (git-ignored ``.cache/m30-label-ocr-cache`` by default): one entry per PRODUCT result, keyed by sha256 over
(cache schema, sha256 of every ``value_scope/labels/*.py`` source = pipeline version, OCR engine identity [Tesseract version,
PaddleOCR model names + model file sizes / mtimes, or the test stub], extraction options, the declared variant, and the ORDERED
list of the product's per-image sha256). The product result depends on all its images jointly (candidate ranking, cross-image
disputes), so only an exact match of every component is reused; a shared image under another ASIN hits when the image list and
variant are identical. Entries are written only for COMPLETE outcomes (no image error, state != extraction_unavailable, every
attempt completed every requested read, i.e. ``reads_completed == paddle_reads_n``, no budget-truncated read plan) and hold no
file names, paths or OCR line text (``source_text`` is dropped; the exporter never uses it). The engine identity also carries the
PaddleOCR venv package versions (paddle* / pillow / opencv dist-info names), the in-process Pillow / OpenCV versions and the
Tesseract traineddata identity (size + mtime of the language files) when these are readable.

Exit codes: 0 ok, 2 manifest invalid, 3 environment unavailable, 4 export failed. Messages never contain absolute paths."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

from . import ingest_export as X
from . import paddle_ocr
from . import product as M
from .inputs import DEFAULT_MAX_BYTES, InputError
from .ocr import OcrError, tesseract_path

MANIFEST_SCHEMA = "valuescope.label_pipeline_manifest.v1"
EXTRACT_SCHEMA = "valuescope.label_pipeline_extract.v1"
CACHE_SCHEMA = "m30.ocr_cache.v1"
MAX_PRODUCTS = 200
MAX_IMAGES = M.MAX_IMAGES_PER_PRODUCT
ASIN_RE = re.compile(r"^[A-Z0-9]{10}$")
OUTCOME = {"label_usable": "label_usable", "label_unusable": "label_unusable", "no_label": "no_label",
           "extraction_unavailable": "extraction_failed"}
STUB_MODELS = {"det_model": "test_stub", "rec_model": "tesseract_reader"}  # never claims PaddleOCR when the stub ran
EXIT_MANIFEST, EXIT_ENV, EXIT_EXPORT = 2, 3, 4
INFRA_REASONS = frozenset({"paddle_paddle_not_available", "paddle_ocr_failed", "paddle_ocr_timeout", "paddle_ocr_output_too_large",
                           "paddle_invalid_output"})
INFRA_IMAGE_ERRORS = frozenset({"ocr_failed", "ocr_timeout", "tesseract_not_found", "ocr_output_too_large"})
WALL_CLOCK_REASONS = frozenset({"paddle_time_cap"})
_LABELS_DIR = Path(__file__).resolve().parent
_REPO = _LABELS_DIR.parents[2]
DEFAULT_CACHE_DIR = _REPO / ".cache" / "m30-label-ocr-cache"


class PipelineError(Exception):
    def __init__(self, code: int, msg: str):
        super().__init__(msg)
        self.code = code


def _scrub(s: str) -> str:
    return re.sub(r"(?:[A-Za-z]:)?(?:/[^\s/()]+)+/?", "<path>", s)


# ---------------------------------------------------------------- manifest

def validate_manifest(path: Path, *, max_bytes: int = DEFAULT_MAX_BYTES) -> list[dict]:
    """Strict v1 validation. Returns [{asin, title, variant, paths}] (paths resolved). Raises PipelineError(2)."""
    def bad(msg: str):
        raise PipelineError(EXIT_MANIFEST, f"manifest invalid: {msg}")
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        bad(f"unreadable JSON ({exc.__class__.__name__})")
    if not isinstance(doc, dict) or set(doc) != {"schema", "marketplace", "products"}:
        bad("top level must have exactly schema, marketplace, products")
    if doc["schema"] != MANIFEST_SCHEMA:
        bad(f"schema must be {MANIFEST_SCHEMA}")
    if doc["marketplace"] != "US":
        bad("marketplace must be US")
    items = doc["products"]
    if not isinstance(items, list) or not 1 <= len(items) <= MAX_PRODUCTS:
        bad(f"products must be a list of 1..{MAX_PRODUCTS}")
    base = path.resolve().parent
    seen: set[str] = set()
    out: list[dict] = []
    for i, it in enumerate(items):
        if not isinstance(it, dict) or set(it) - {"asin", "title", "variant", "images"} or not {"asin", "images"} <= set(it):
            bad(f"products[{i}] must have asin, images and optional title, variant only")
        asin = it["asin"]
        if not isinstance(asin, str) or not ASIN_RE.fullmatch(asin):
            bad(f"products[{i}].asin must match ^[A-Z0-9]{{10}}$")
        if asin in seen:
            bad(f"products[{i}].asin duplicate {asin}")
        seen.add(asin)
        title = it.get("title")
        if title is not None and (not isinstance(title, str) or not 0 < len(title.strip()) <= 200):
            bad(f"{asin}: title must be a non-empty string of at most 200 characters")
        var = it.get("variant") or {}
        if not isinstance(var, dict) or set(var) - M.VARIANT_KEYS:
            bad(f"{asin}: variant keys must be among {sorted(M.VARIANT_KEYS)}")
        for k, v in var.items():
            if not ((isinstance(v, str) and 0 < len(v) <= 200) or (isinstance(v, (int, float)) and not isinstance(v, bool) and v > 0)):
                bad(f"{asin}: variant.{k} must be a short string or a positive number")
        imgs = it["images"]
        if not isinstance(imgs, list) or not 1 <= len(imgs) <= MAX_IMAGES:
            bad(f"{asin}: images must be a list of 1..{MAX_IMAGES} paths")
        paths: list[Path] = []
        for j, x in enumerate(imgs):
            if not isinstance(x, str) or not x or Path(x).is_absolute() or "\\" in x:
                bad(f"{asin}: images[{j}] must be a relative path")
            p = (base / x).resolve()
            if base not in p.parents:
                bad(f"{asin}: images[{j}] must stay inside the manifest folder")
            if p in paths:
                bad(f"{asin}: images[{j}] listed twice for the same product")
            try:
                size = p.stat().st_size if p.is_file() else -1
            except OSError:
                size = -1
            if size < 0:
                bad(f"{asin}: images[{j}] missing or not a file")
            if size == 0 or size > max_bytes:
                bad(f"{asin}: images[{j}] size outside 1..{max_bytes} bytes")
            paths.append(p)
        out.append({"asin": asin, "title": title.strip() if isinstance(title, str) else None, "variant": dict(var), "paths": paths})
    return out


def product_manifest(items: list[dict], work: Path) -> Path:
    """The existing product CLI's manifest (absolute image paths; lives in the temp work dir only)."""
    doc = {"products": [{"product_id": f"asin:US:{it['asin']}", "variant": it["variant"], "images": [str(p) for p in it["paths"]]}
                        for it in items]}
    p = work / "products.json"
    p.write_text(json.dumps(doc), encoding="utf-8")
    return p


# ---------------------------------------------------------------- environment + cache key

def preflight(stub: bool, *, startup_timeout_s: float | None = None) -> dict:
    if tesseract_path() is None:
        raise PipelineError(EXIT_ENV, "environment unavailable: tesseract not found on PATH")
    if not stub:
        why = paddle_ocr.availability()
        if why is not None:
            raise PipelineError(EXIT_ENV, f"environment unavailable: {_scrub(why)}")
        try:  # warm start with the adapter's full startup timeout (not the per-product budget)
            paddle_ocr.get_session().start(startup_timeout_s)
        except OcrError as exc:
            paddle_ocr.close_session()
            raise PipelineError(EXIT_ENV, f"environment unavailable: PaddleOCR worker start failed ({exc.code}: {_scrub(exc.message)[:160]})") from exc
    return {"tesseract": _tesseract_version(), "engine": "test_stub_tesseract" if stub else "paddle"}


def infra_failure(res: dict) -> str | None:
    """The first incomplete-extraction signal in a product result (infrastructure or wall-clock limit; module doc), else None."""
    for att in res.get("attempts") or []:
        for r in att.get("reasons") or []:
            if r in INFRA_REASONS or r in WALL_CLOCK_REASONS:
                return r
        if att.get("reads_stopped") == "time_cap":
            return "paddle_reads_cut_by_time_cap"
    for r in res.get("reasons") or []:
        if r in INFRA_REASONS:
            return r
    for im in res.get("images") or []:
        code = (im.get("error") or {}).get("code") if im.get("status") != "ok" else None
        if code in INFRA_IMAGE_ERRORS:
            return f"image_{code}"
        health = im.get("read_health") or {}
        if (health.get("crop_read_failures") or 0) > 0:
            return "crop_read_failed:" + ",".join(sorted(health.get("crop_read_failure_codes") or []))[:60]
        if health.get("crop_time_cap"):
            return "crop_time_cap"
    return None


def _tessdata_identity() -> list:
    try:
        r = subprocess.run([tesseract_path() or "tesseract", "--list-langs"], capture_output=True, text=True, timeout=20, check=False)  # noqa: S603
        m = re.search(r'"([^"]+)"', (r.stdout or "") + (r.stderr or ""))
        if not m:
            return []
        d = Path(m.group(1))
        return [[f.name, f.stat().st_size, f.stat().st_mtime_ns] for f in sorted(d.glob("*.traineddata"))]
    except (OSError, subprocess.SubprocessError):
        return []


def _package_versions() -> dict:
    out: dict = {}
    try:
        import PIL
        out["pillow"] = PIL.__version__
    except Exception:  # noqa: BLE001
        pass
    try:
        import cv2
        out["opencv"] = cv2.__version__
    except Exception:  # noqa: BLE001
        pass
    try:
        venv = paddle_ocr.venv_python().parent.parent
        out["paddle_venv"] = sorted(p.name for p in venv.glob("lib/python*/site-packages/*.dist-info")
                                    if re.match(r"(?i)(paddle|pillow|opencv|numpy)", p.name))
    except OSError:
        pass
    return out


def _tesseract_version() -> str:
    try:
        r = subprocess.run([tesseract_path() or "tesseract", "--version"], capture_output=True, text=True, timeout=20, check=False)  # noqa: S603
        return ((r.stdout or r.stderr).strip().splitlines() or ["unknown"])[0][:80]
    except (OSError, subprocess.SubprocessError):
        return "unknown"


def code_fingerprint() -> str:
    h = hashlib.sha256()
    for p in sorted(_LABELS_DIR.glob("*.py")):
        h.update(p.name.encode() + b"\0" + p.read_bytes() + b"\0")
    return h.hexdigest()


def engine_fingerprint(stub: bool, tesseract: str) -> dict:
    if stub:
        return {"kind": "test_stub_tesseract", "tesseract": tesseract, "tessdata": _tessdata_identity(), "packages": _package_versions()}
    files = []
    root = paddle_ocr.models_dir() / "official_models"
    for m in (paddle_ocr.DET_MODEL, paddle_ocr.REC_MODEL):
        for f in sorted((root / m).rglob("*")):
            if f.is_file():
                st = f.stat()
                files.append([f"{m}/{f.relative_to(root / m).as_posix()}", st.st_size, st.st_mtime_ns])
    return {"kind": "paddle", "det": paddle_ocr.DET_MODEL, "rec": paddle_ocr.REC_MODEL, "model_files": files, "tesseract": tesseract,
            "tessdata": _tessdata_identity(), "packages": _package_versions()}


def cache_key(*, code: str, engine: dict, options: dict, variant: dict, image_sha256: list[str]) -> str:
    doc = {"schema": CACHE_SCHEMA, "code": code, "engine": engine, "options": options, "variant": variant, "images": image_sha256}
    return hashlib.sha256(json.dumps(doc, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _cacheable(res: dict, n_reads: int) -> bool:
    """Only complete extractions: every image read, every attempt completed every requested read, no failure state."""
    if res.get("state") == "extraction_unavailable" or infra_failure(res) is not None:
        return False
    if any(im.get("status") != "ok" for im in res.get("images", [])):
        return False
    for att in res.get("attempts") or []:
        if att.get("state") == "extraction_unavailable" or att.get("reads_completed") != n_reads:
            return False
    ocr = res.get("ocr")
    return not (isinstance(ocr, dict) and len(ocr.get("reads") or []) != n_reads)


def _strip(res: dict) -> dict:
    r = json.loads(json.dumps(res))
    r["product_id"] = None
    for im in r.get("images", []):
        im["name"] = None
    if isinstance(r.get("chosen"), dict):
        r["chosen"]["image_name"] = None
    for row in r.get("rows", []):
        if isinstance(row.get("provenance"), dict):
            row["provenance"]["source_text"] = None
    return r


def _cache_get(d: Path | None, key: str) -> dict | None:
    if d is None:
        return None
    try:
        doc = json.loads((d / f"{key}.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return doc.get("result") if isinstance(doc, dict) and doc.get("key") == key and isinstance(doc.get("result"), dict) else None


def _cache_put(d: Path | None, key: str, res: dict) -> bool:
    if d is None:
        return False
    try:
        d.mkdir(parents=True, exist_ok=True)
        tmp = d / f".{key}.{os.getpid()}.tmp"
        tmp.write_text(json.dumps({"key": key, "result": _strip(res)}, sort_keys=True), encoding="utf-8")
        tmp.replace(d / f"{key}.json")
        return True
    except OSError:
        return False


# ---------------------------------------------------------------- stub OCR reader (tests / synthetic fixture runs only)

def tesseract_stub_reader():
    """Stand-in for PaddleOCR (same line contract as the M25 adapter) backed by Tesseract. Deterministic; for synthetic fixtures."""
    from .ocr import run_tesseract
    from .parse import cluster_lines

    def read(im, timeout_s, startup_s):
        words = run_tesseract(im, psm=6, timeout_s=min(30.0, timeout_s), scale=1.0)
        out = []
        for ln in cluster_lines(words):
            ws = sorted((words[i] for i in ln.word_indices), key=lambda w: w.left)
            groups = [[ws[0]]] if ws else []
            for w in ws[1:]:
                prev = groups[-1][-1]
                if w.left - (prev.left + prev.width) > 3 * max(prev.height, w.height):
                    groups.append([w])
                else:
                    groups[-1].append(w)
            for g in groups:
                x0, y0 = min(w.left for w in g), min(w.top for w in g)
                x1, y1 = max(w.left + w.width for w in g), max(w.top + w.height for w in g)
                out.append({"text": " ".join(w.text for w in g), "score": max(0.0, min(1.0, sum(w.conf for w in g) / len(g) / 100)),
                            "box": [x0, y0, x1, y1]})
        return out
    return read


# ---------------------------------------------------------------- run

def _sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()


def _summary_row(asin: str, res: dict, bundle_p: dict, cache: str, dur: float) -> dict:
    rows = res.get("rows") or []
    return {
        "asin": asin, "product_id": f"asin:US:{asin}", "state": res["state"], "outcome": OUTCOME[res["state"]],
        "reasons": bundle_p["reasons"], "warnings": bundle_p["warnings"], "ocr": bundle_p["ocr"],
        "images": len(res.get("images") or []),
        "image_errors": sorted({(im.get("error") or {}).get("code") or "error" for im in res.get("images") or [] if im.get("status") != "ok"}),
        "rows": {"total": len(rows), "trusted": sum(bool(r.get("trusted")) for r in rows),
                 "trusted_mapped": sum(bool(r.get("trusted")) and r.get("suggested_nutrient_id") is not None for r in rows)},
        "cache": cache, "duration_s": round(dur, 3),
    }


def run(manifest: Path, work: Path, *, cache_dir: Path | None, reader=None, stub: bool = False, options: dict | None = None,
        max_bytes: int = DEFAULT_MAX_BYTES, startup_timeout_s: float | None = None) -> dict:
    t0 = time.monotonic()
    dur: dict[str, float] = {}
    items = validate_manifest(manifest, max_bytes=max_bytes)
    pm = product_manifest(items, work)
    try:
        prods = M.load_manifest(pm, max_products=MAX_PRODUCTS)
    except InputError as exc:
        raise PipelineError(EXIT_MANIFEST, f"manifest invalid: {_scrub(str(exc))}") from exc
    dur["validate_s"] = round(time.monotonic() - t0, 3)
    t1 = time.monotonic()
    env = preflight(stub or reader is not None, startup_timeout_s=startup_timeout_s)  # an injected reader (tests) needs no worker
    try:
        if stub and reader is None:
            reader = tesseract_stub_reader()
        opts = {"timeout_s": M.P.DEFAULT_TIMEOUT_S, "paddle_reads_n": M.DEFAULT_PADDLE_READS, "paddle_timeout_s": M.DEFAULT_PADDLE_TIMEOUT_S,
                "max_paddle_s": M.DEFAULT_MAX_PRODUCT_PADDLE_S, "max_ocr_calls": M.P.DEFAULT_MAX_OCR_CALLS, "max_bytes": max_bytes}
        opts.update(options or {})
        code = code_fingerprint()
        engine = engine_fingerprint(stub, env["tesseract"])
        dur["preflight_s"] = round(time.monotonic() - t1, 3)
        t2 = time.monotonic()
        results: list[dict] = []
        per: list[tuple[str, dict, str, float]] = []
        hits = stored = 0
        for it, prod in zip(items, prods):
            ts = time.monotonic()
            key = cache_key(code=code, engine=engine, options=opts, variant=prod["variant"], image_sha256=[_sha(p) for p in prod["paths"]])
            res = _cache_get(cache_dir, key)
            if res is not None:
                hits += 1
                res["product_id"] = prod["product_id"]
                state = "hit"
            else:
                res = M.run_product(prod, paddle_available=None, reader=reader, **opts)
                state = "miss"
                bad = infra_failure(res)
                if bad is not None:  # never cached, never exported: the whole run aborts before any D1 work
                    raise PipelineError(EXIT_ENV, f"environment unavailable: incomplete extraction for ASIN {it['asin']} ({bad}); run aborted, nothing imported")
                if _cacheable(res, opts["paddle_reads_n"]) and _cache_put(cache_dir, key, res):
                    stored += 1
            if stub and isinstance(res.get("ocr"), dict) and isinstance(res["ocr"].get("provenance"), dict):
                res["ocr"]["provenance"].update(STUB_MODELS)
            results.append(res)
            per.append((it["asin"], res, state, time.monotonic() - ts))
    finally:
        paddle_ocr.close_session()
    dur["extract_s"] = round(time.monotonic() - t2, 3)
    t3 = time.monotonic()
    pv = f"m30:{code[:12]}{':stub' if stub else ''}"
    try:
        bundle = X.build_bundle(pm, {"products": results}, pv)
        text = X.canonical(bundle)
    except X.ExportError as exc:
        raise PipelineError(EXIT_EXPORT, f"export failed: {_scrub(str(exc))}") from exc
    by_pid = {p["product_id"]: p for p in bundle["products"]}
    (work / "bundle.json").write_bytes(text.encode("utf-8"))
    dur["export_s"] = round(time.monotonic() - t3, 3)
    summary = {
        "schema": EXTRACT_SCHEMA, "ocr_mode": engine["kind"], "pipeline_version": pv, "bundle_sha256": hashlib.sha256(text.encode()).hexdigest(),
        "products": [_summary_row(a, r, by_pid[f"asin:US:{a}"], c, d) for a, r, c, d in per],
        "titles": {it["asin"]: it["title"] for it in items if it["title"] is not None},
        "cache": {"enabled": cache_dir is not None, "hits": hits, "misses": len(per) - hits, "stored": stored},
        "durations": dur, "limits": {"max_images_per_product": MAX_IMAGES, "max_bytes": max_bytes, **{k: v for k, v in opts.items() if k != "max_bytes"}},
    }
    (work / "extract.json").write_text(json.dumps(summary, sort_keys=True, indent=2) + "\n", encoding="utf-8")
    return summary


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m value_scope.labels.label_pipeline", description="M30 label pipeline extraction stage")
    ap.add_argument("--manifest", required=True)
    ap.add_argument("--work-dir", required=True)
    ap.add_argument("--cache-dir", help=f"OCR result cache (default {DEFAULT_CACHE_DIR.relative_to(_REPO)})")
    ap.add_argument("--no-cache", action="store_true")
    ap.add_argument("--test-ocr-stub", action="store_true", help=argparse.SUPPRESS)  # synthetic fixtures only: Tesseract stand-in
    ap.add_argument("--max-product-paddle-s", type=float, help=argparse.SUPPRESS)  # tests: per-product extraction budget
    ap.add_argument("--paddle-startup-timeout-s", type=float, help=argparse.SUPPRESS)  # tests: shorter warm-start wait (capped by the adapter)
    a = ap.parse_args(argv)
    cache = None if a.no_cache else Path(a.cache_dir) if a.cache_dir else DEFAULT_CACHE_DIR
    opts = {"max_paddle_s": a.max_product_paddle_s} if a.max_product_paddle_s is not None else None
    try:
        s = run(Path(a.manifest), Path(a.work_dir), cache_dir=cache, stub=a.test_ocr_stub, options=opts, startup_timeout_s=a.paddle_startup_timeout_s)
    except PipelineError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return exc.code
    print(json.dumps({"products": len(s["products"]), "cache_hits": s["cache"]["hits"]}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
