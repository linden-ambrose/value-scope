"""M30 extraction stage of the local label-to-ranking pipeline (driven by ``worker/scripts/label-pipeline.mjs``; usable alone).

  uv run --no-sync --offline python -m value_scope.labels.label_pipeline --manifest m.json --work-dir <tmp> [--cache-dir <dir>]

M31 lifecycle (per product, sequential): copy the manifest images into the pipeline-owned staging dir
``<stage root>/vs-label-stage-<run id>/p<index>/`` (ownership marker ``.vs-label-stage.json`` with the orchestrator + Python pids;
sources are only read, never written, moved or deleted) -> sha256 of the STAGED copies -> ``source_key`` (= ``cache_key``) ->
same key as stored in D1 (``--stored-keys``) => ``reused_stored`` (no OCR, no cache write, not exported) -> else extraction from
the staged copies (local result cache may hit) -> per-product v2 export (``ingest_export.build_bundle(..., source_keys=)``, the
chosen image hashed from the staged copy) -> the product's staged files removed immediately (success, genuine failure, abort).
The whole staging dir is removed in ``finally`` (also on SIGTERM / SIGINT, which raise into the cleanup path; a second signal is
ignored until cleanup ends) and the PaddleOCR session (and its ``vs-paddle-*`` dir) is closed. At start, only MARKED staging dirs
whose recorded pids are all dead are swept. A product whose images cannot all be staged (missing / unreadable / empty / over
``max_bytes`` / over the staging disk cap ``--staging-cap-bytes``, default 512 MiB) is ``source_unavailable``: no OCR, not
exported (stored evidence untouched), no source_key reported. Cleanup failures are listed in ``cleanup.errors`` and exit 5.

M32 (docs/m32-plan.md): manifest ``valuescope.label_pipeline_manifest.v2`` adds ``{"url": https URL}`` image refs (``acquire.py``
policy). URL images are downloaded by the acquisition adapter ONLY with ``--fetch`` and >= 1 ``--allow-host``, straight into the
product's staging dir (same caps, cleanup and signal handling; hashes come from the staged bytes). They are fetched again on EVERY
run (an unchanged URL is not unchanged bytes); a key match still skips OCR (``reused_stored``). Any image of a product failing to
download => ``fetch_failed`` (reason code; no OCR, not exported, so D1 is untouched for it and stored evidence is
``retained_not_reconfirmed``); this is a per-product outcome, NOT an infrastructure abort of the batch (nothing about the other
products' extraction is incomplete). Without ``--fetch`` such products are ``fetch_disabled`` (no network); others proceed.
Bounded retry: a deterministic ``extraction_limited`` result is recorded in a compact ledger (``<cache dir>/limited-ledger/``, or
``--limited-ledger-dir``; keyed by product_id + source_key; no URLs or paths); after ``MAX_LIMITED_ATTEMPTS`` (3) attempts for the
same key the product is ``limited_suppressed`` (still fetched + hashed to notice a key change, no OCR, never exported) until the key
changes or ``--retry-limited``. ``--no-cache`` without ``--limited-ledger-dir`` disables the ledger (always retried).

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

Exit codes: 0 ok, 2 manifest invalid, 3 environment unavailable / incomplete extraction, 4 export failed, 5 cleanup failed (outputs
written), 128+N interrupted by signal N (staging removed). Messages never contain absolute paths."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from datetime import datetime
from pathlib import Path
from typing import Any

from . import acquire as A
from . import ingest_export as X
from . import paddle_ocr
from . import product as M
from .inputs import DEFAULT_MAX_BYTES, InputError
from .ocr import OcrError, tesseract_path

MANIFEST_SCHEMA = "valuescope.label_pipeline_manifest.v1"
MANIFEST_SCHEMA_V2 = "valuescope.label_pipeline_manifest.v2"  # M32: {"url"} | {"path"} image refs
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
    """Strict v1 / v2 validation. Returns [{asin, title, variant, sources, paths, urls}] (paths resolved; ``sources`` = ordered
    ("path", Path) | ("url", str)). v2 (M32): images are {"url": https URL} | {"path": relative path}; optional per-product
    ``marketplace`` ("US") and ``source`` {provider, acquired_at?}. Associations are taken as given, never inferred. Messages never
    contain a URL or an absolute path. Raises PipelineError(2)."""
    def bad(msg: str):
        raise PipelineError(EXIT_MANIFEST, f"manifest invalid: {msg}")
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        bad(f"unreadable JSON ({exc.__class__.__name__})")
    if not isinstance(doc, dict) or set(doc) != {"schema", "marketplace", "products"}:
        bad("top level must have exactly schema, marketplace, products")
    if doc["schema"] not in (MANIFEST_SCHEMA, MANIFEST_SCHEMA_V2):
        bad(f"schema must be {MANIFEST_SCHEMA} or {MANIFEST_SCHEMA_V2}")
    v2 = doc["schema"] == MANIFEST_SCHEMA_V2
    if doc["marketplace"] != "US":
        bad("marketplace must be US")
    items = doc["products"]
    if not isinstance(items, list) or not 1 <= len(items) <= MAX_PRODUCTS:
        bad(f"products must be a list of 1..{MAX_PRODUCTS}")
    base = path.resolve().parent
    seen: set[str] = set()
    out: list[dict] = []
    keys = {"asin", "title", "variant", "images"} | ({"marketplace", "source"} if v2 else set())
    for i, it in enumerate(items):
        if not isinstance(it, dict) or set(it) - keys or not {"asin", "images"} <= set(it):
            bad(f"products[{i}] must have asin, images and optional {', '.join(sorted(keys - {'asin', 'images'}))} only")
        asin = it["asin"]
        if not isinstance(asin, str) or not ASIN_RE.fullmatch(asin):
            bad(f"products[{i}].asin must match ^[A-Z0-9]{{10}}$")
        if asin in seen:
            bad(f"products[{i}].asin duplicate {asin}")
        seen.add(asin)
        if v2 and "marketplace" in it and it["marketplace"] != "US":
            bad(f"{asin}: marketplace must be US")
        if v2 and "source" in it:
            _check_source(it["source"], asin, bad)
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
            bad(f"{asin}: images must be a list of 1..{MAX_IMAGES} {'image refs' if v2 else 'paths'}")
        sources: list[tuple[str, Any]] = []
        for j, x in enumerate(imgs):
            if v2:
                if not isinstance(x, dict) or len(x) != 1 or not set(x) <= {"url", "path"}:
                    bad(f"{asin}: images[{j}] must be exactly one of {{\"url\": ...}} or {{\"path\": ...}}")
                if "url" in x:
                    try:
                        A.parse_url(x["url"])
                    except ValueError as exc:
                        bad(f"{asin}: images[{j}] {exc}")
                    if ("url", x["url"]) in sources:
                        bad(f"{asin}: images[{j}] listed twice for the same product")
                    sources.append(("url", x["url"]))
                    continue
                x = x["path"]
            if not isinstance(x, str) or not x or Path(x).is_absolute() or "\\" in x:
                bad(f"{asin}: images[{j}] must be a relative path")
            p = (base / x).resolve()
            if base not in p.parents:
                bad(f"{asin}: images[{j}] must stay inside the manifest folder")
            if ("path", p) in sources:
                bad(f"{asin}: images[{j}] listed twice for the same product")
            sources.append(("path", p))  # M31: existence / size are checked per product at staging time (source_unavailable)
        out.append({"asin": asin, "title": title.strip() if isinstance(title, str) else None, "variant": dict(var), "sources": sources,
                    "paths": [v for k, v in sources if k == "path"], "urls": [v for k, v in sources if k == "url"]})
    return out


def _check_source(src: Any, asin: str, bad) -> None:
    if not isinstance(src, dict) or not src or set(src) - {"provider", "acquired_at"} or "provider" not in src:
        bad(f"{asin}: source must be {{provider, acquired_at?}}")
    prov = src["provider"]
    if not isinstance(prov, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,39}", prov):
        bad(f"{asin}: source.provider must be a short identifier (<= 40 characters)")
    at = src.get("acquired_at")
    if at is not None:
        try:
            ok = isinstance(at, str) and len(at) <= 40 and bool(re.match(r"^\d{4}-\d{2}-\d{2}", at)) and datetime.fromisoformat(at) is not None
        except ValueError:
            ok = False
        if not ok:
            bad(f"{asin}: source.acquired_at must be an ISO-8601 date / time")


def product_manifest(items: list[dict], work: Path) -> Path:
    """The existing product CLI's manifest (absolute image paths; lives in the temp work dir only)."""
    doc = {"products": [{"product_id": f"asin:US:{it['asin']}", "variant": it["variant"], "images": [str(p) for p in it["paths"]]}
                        for it in items]}
    p = work / "products.json"
    p.write_text(json.dumps(doc), encoding="utf-8")
    return p


# ---------------------------------------------------------------- environment + cache key

def preflight(stub: bool, *, startup_timeout_s: float | None = None, warm: bool = True) -> dict:
    if tesseract_path() is None:
        raise PipelineError(EXIT_ENV, "environment unavailable: tesseract not found on PATH")
    if not stub:
        why = paddle_ocr.availability()
        if why is not None:
            raise PipelineError(EXIT_ENV, f"environment unavailable: {_scrub(why)}")
        if warm:
            _warm_start(startup_timeout_s)
    return {"tesseract": _tesseract_version(), "engine": "test_stub_tesseract" if stub else "paddle"}


def _warm_start(startup_timeout_s: float | None) -> None:
    """Start the PaddleOCR worker with the adapter's full startup timeout (not the per-product budget); failure -> exit 3."""
    try:
        paddle_ocr.get_session().start(startup_timeout_s)
    except OcrError as exc:
        paddle_ocr.close_session()
        raise PipelineError(EXIT_ENV, f"environment unavailable: PaddleOCR worker start failed ({exc.code}: {_scrub(exc.message)[:160]})") from exc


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


def source_key_of(key: str, importer: str | None) -> str:
    """M31 correction: the D1 ``source_key`` = sha256 over the extraction ``cache_key`` AND the TS importer fingerprint (sha256 of
    the sorted relative paths + bytes of every source file in ``label-ingest.ts``'s import closure, computed by the node script).
    A change to the importer / registry / normalisation therefore invalidates D1 reuse. The local result cache keeps the
    importer-independent ``cache_key``: it stores the Python extraction output BEFORE import, so an importer-only change re-imports
    from the cache without re-running OCR."""
    doc = {"schema": "m31.source_key.v2", "extraction": key, "importer": importer or "none"}
    return hashlib.sha256(json.dumps(doc, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def limited(res: dict, n_reads: int) -> str | None:
    """M31 correction: an extraction that did not complete (the evidence could be better on a retry) -> never exported, imported or
    cached; stored evidence is left untouched and the product is retried next run. Limited =
      state extraction_unavailable; or, for a NON-usable result, any attempt with reads_completed != requested or reads_stopped
      set (pixel_cap included) or any image whose status is not ok (the failed image could have held the label).
    A label_usable result stays authoritative when its chosen (usable) attempt completed every requested read, even if an
    unrelated image or a discarded attempt failed."""
    state = res.get("state")
    if state == "extraction_unavailable":
        return "extraction_unavailable:" + ",".join(res.get("reasons") or [])[:60]
    atts = res.get("attempts") or []

    def incomplete(a: dict) -> bool:
        return a.get("reads_completed") != n_reads or a.get("reads_stopped") is not None or a.get("state") == "extraction_unavailable"
    if state == "label_usable":
        chosen = next((a for a in atts if a.get("state") == "label_usable"), None)
        return "chosen_attempt_incomplete" if chosen is None or incomplete(chosen) else None
    for a in atts:
        if incomplete(a):
            return f"attempt_incomplete:{a.get('reads_stopped') or 'reads'}"
    bad = sorted({(im.get("error") or {}).get("code") or "error" for im in res.get("images") or [] if im.get("status") != "ok"})
    return "image_error:" + ",".join(bad)[:60] if bad else None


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


# ---------------------------------------------------------------- M31 ephemeral staging (pipeline-owned temp dir)

STAGE_PREFIX = "vs-label-stage-"
STAGE_MARKER = ".vs-label-stage.json"
DEFAULT_STAGING_CAP_BYTES = 512 * 1024 * 1024
EXIT_CLEANUP = 5


class SourceUnavailable(Exception):
    pass


class FetchFailed(Exception):
    """M32: a URL image of the product could not be acquired safely (reason code from ``acquire.REASONS``)."""

    def __init__(self, reason: str, ref: str):
        super().__init__(reason)
        self.reason, self.ref = reason, ref


def _pid_alive(pid: Any) -> bool:
    if not isinstance(pid, int) or isinstance(pid, bool) or pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def sweep_stale(root: Path, *, keep: Path | None = None) -> dict:
    """Remove ONLY marked staging dirs (``vs-label-stage-*`` holding our marker) whose recorded pids are all dead."""
    out = {"removed": 0, "errors": []}
    for d in sorted(root.glob(f"{STAGE_PREFIX}*")):
        if keep is not None and d == keep:
            continue
        marker = d / STAGE_MARKER
        try:
            if d.is_symlink() or not d.is_dir() or not marker.is_file():
                continue
            m = json.loads(marker.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if not isinstance(m, dict) or m.get("owner") != "value-scope-label-pipeline":
            continue
        if _pid_alive(m.get("pid")) or _pid_alive(m.get("python_pid")):
            continue
        try:
            shutil.rmtree(d)
            out["removed"] += 1
        except OSError as exc:
            out["errors"].append(f"stale_staging_dir_not_removed:{exc.__class__.__name__}")
    return out


class Staging:
    """``<root>/vs-label-stage-<run_id>/`` with an ownership marker; one ``p<index>/`` sub dir per product, removed right after the
    product. Sources are only READ (``shutil.copyfile`` from source into the staging dir); nothing is ever written elsewhere."""

    def __init__(self, root: Path, run_id: str, owner_pid: int, cap_bytes: int, max_bytes: int):
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", run_id):
            raise PipelineError(EXIT_MANIFEST, "invalid staging run id")
        self.dir = root / f"{STAGE_PREFIX}{run_id}"
        self.run_id, self.owner_pid, self.cap, self.max_bytes = run_id, owner_pid, cap_bytes, max_bytes
        self.current = self.peak = 0
        self.errors: list[str] = []

    def open(self) -> None:
        self.dir.mkdir(parents=False, exist_ok=False, mode=0o700)
        (self.dir / STAGE_MARKER).write_text(json.dumps({"owner": "value-scope-label-pipeline", "run_id": self.run_id, "pid": self.owner_pid,
                                                         "python_pid": os.getpid(), "created": int(time.time())}), encoding="utf-8")

    def stage(self, index: int, sources: list, fetcher: A.Fetcher | None = None, acq: dict | None = None) -> tuple[list[Path], int]:
        """Stage ``sources`` (``Path`` | ("path", Path) | ("url", str)) into ``p<index>/``. Local paths are copied; URLs (M32) are
        downloaded by ``fetcher`` straight into the staging dir (same byte / disk caps; ``acq`` collects redacted per-image stats).
        Raises SourceUnavailable (local) or FetchFailed (URL); the product's staged files are removed on ANY failure."""
        refs = [x if isinstance(x, tuple) else ("path", x) for x in sources]
        sizes = []
        for j, (kind, src) in enumerate(refs):
            if kind != "path":
                continue
            try:
                if not src.is_file():
                    raise SourceUnavailable(f"source_missing:image_{j}")
                size = src.stat().st_size
            except OSError:
                raise SourceUnavailable(f"source_unreadable:image_{j}") from None
            if size == 0 or size > self.max_bytes:
                raise SourceUnavailable(f"source_size:image_{j}")
            sizes.append(size)
        if self.current + sum(sizes) > self.cap:
            raise SourceUnavailable("staging_cap")
        d = self.dir / f"p{index}"
        d.mkdir(mode=0o700)
        staged: list[Path] = []
        total = 0
        try:
            for j, (kind, src) in enumerate(refs):
                if kind == "url":
                    dst = self._fetch(j, src, d, fetcher, acq)
                else:
                    dst = d / f"{j}{src.suffix.lower()[:8]}"
                    try:
                        shutil.copyfile(src, dst)
                    except OSError:
                        raise SourceUnavailable(f"source_unreadable:image_{j}") from None
                n = dst.stat().st_size
                total += n
                self.current += n
                self.peak = max(self.peak, self.current)
                if n > self.max_bytes or self.current > self.cap:  # the source grew while copying
                    if kind == "url":
                        raise FetchFailed("staging_cap", A.url_ref(src))
                    raise SourceUnavailable(f"source_size:image_{j}" if n > self.max_bytes else "staging_cap")
                staged.append(dst)
        except BaseException:  # also signals: the product's partial downloads never outlive it
            self.release(index, total)
            raise
        return staged, total

    def _fetch(self, j: int, url: str, d: Path, fetcher: A.Fetcher | None, acq: dict | None) -> Path:
        ref = A.url_ref(url)
        if fetcher is None:
            raise FetchFailed("fetch_disabled", ref)
        room = self.cap - self.current
        if room <= 0:
            raise FetchFailed("staging_cap", ref)
        part = d / f"{j}.part"
        try:
            got = fetcher.fetch(url, part, max_bytes=min(self.max_bytes, room))
        except A.FetchError as exc:
            reason = "staging_cap" if exc.reason == "too_large" and room < min(self.max_bytes, fetcher.limits.max_bytes) else exc.reason
            raise FetchFailed(reason, ref) from None
        dst = d / f"{j}{got['ext']}"
        part.replace(dst)
        if acq is not None:
            acq["images"] += 1
            acq["bytes_downloaded"] += got["bytes"]
            acq["fetch_ms"] += got["ms"]
        return dst

    def release(self, index: int, nbytes: int) -> str:
        d = self.dir / f"p{index}"
        try:
            if d.exists():
                shutil.rmtree(d)
        except OSError as exc:
            self.errors.append(f"product_staging_not_removed:p{index}:{exc.__class__.__name__}")
            return "error"
        finally:
            self.current = max(0, self.current - nbytes)
        return "removed"

    def close(self) -> None:
        try:
            if self.dir.exists():
                shutil.rmtree(self.dir)
        except OSError as exc:
            self.errors.append(f"staging_dir_not_removed:{exc.__class__.__name__}")


# ---------------------------------------------------------------- M32 bounded retry of deterministic extraction_limited

LEDGER_SCHEMA = "m32.limited_ledger.v1"
LEDGER_FILE = "limited-ledger.json"
MAX_LIMITED_ATTEMPTS = 3  # attempted on the first 3 runs for a (product, source_key), then limited_suppressed
MAX_LEDGER_ENTRIES = 5000


class LimitedLedger:
    """Compact local JSON (git-ignored; no URLs, paths or OCR text): {product_id: {source_key, attempts, last_reason, first_at,
    last_at}}. One entry per product; a different source_key restarts the count. Unreadable / corrupt => empty (retry: the safe
    direction). ``dir is None`` => disabled (every limited product is retried, M31 behaviour)."""

    def __init__(self, d: Path | None):
        self.path = d / LEDGER_FILE if d is not None else None
        self.entries: dict[str, dict] = {}
        self.write_errors = 0
        if self.path is not None:
            try:
                doc = json.loads(self.path.read_text(encoding="utf-8"))
                if isinstance(doc, dict) and doc.get("schema") == LEDGER_SCHEMA and isinstance(doc.get("entries"), dict):
                    self.entries = {k: v for k, v in doc["entries"].items() if isinstance(v, dict)}
            except (OSError, ValueError):
                pass

    def attempts(self, pid: str, skey: str) -> int:
        e = self.entries.get(pid)
        n = e.get("attempts") if isinstance(e, dict) and e.get("source_key") == skey else 0
        return n if isinstance(n, int) and not isinstance(n, bool) and n > 0 else 0

    def last_reason(self, pid: str) -> str | None:
        r = (self.entries.get(pid) or {}).get("last_reason")
        return r if isinstance(r, str) else None

    def record(self, pid: str, skey: str, reason: str) -> int:
        now = int(time.time())
        n = self.attempts(pid, skey) + 1
        first = self.entries[pid].get("first_at", now) if n > 1 else now
        self.entries[pid] = {"source_key": skey, "attempts": n, "last_reason": reason[:80], "first_at": first, "last_at": now}
        self._save()
        return n

    def clear(self, pid: str) -> None:
        if self.entries.pop(pid, None) is not None:
            self._save()

    def _save(self) -> None:
        if self.path is None:
            return
        if len(self.entries) > MAX_LEDGER_ENTRIES:  # bounded: oldest entries go first
            keep = sorted(self.entries.items(), key=lambda kv: kv[1].get("last_at", 0))[-MAX_LEDGER_ENTRIES:]
            self.entries = dict(keep)
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.parent / f".{LEDGER_FILE}.{os.getpid()}.tmp"
            tmp.write_text(json.dumps({"schema": LEDGER_SCHEMA, "entries": self.entries}, sort_keys=True, separators=(",", ":")), encoding="utf-8")
            tmp.replace(self.path)
        except OSError:
            self.write_errors += 1


def _acq() -> dict:
    return {"images": 0, "bytes_downloaded": 0, "fetch_ms": 0, "failures": []}


def _rows_summary(res: dict) -> dict:
    rows = res.get("rows") or []
    return {"total": len(rows), "trusted": sum(bool(r.get("trusted")) for r in rows),
            "trusted_mapped": sum(bool(r.get("trusted")) and r.get("suggested_nutrient_id") is not None for r in rows)}


def _row(asin: str, n_images: int, **kw) -> dict:
    base = {"asin": asin, "product_id": f"asin:US:{asin}", "state": None, "outcome": None, "reasons": [], "warnings": [], "ocr": None,
            "images": n_images, "image_errors": [], "rows": None, "cache": "skip", "ocr_ran": False, "source_key": None,
            "staging_bytes": 0, "cleanup": "not_staged", "duration_s": 0.0, "acquisition": _acq()}
    base.update(kw)
    return base


def run(manifest: Path, work: Path, *, cache_dir: Path | None, reader=None, stub: bool = False, options: dict | None = None,
        max_bytes: int = DEFAULT_MAX_BYTES, startup_timeout_s: float | None = None, stored_keys: dict | None = None,
        stage_root: Path | None = None, run_id: str | None = None, owner_pid: int | None = None,
        staging_cap_bytes: int = DEFAULT_STAGING_CAP_BYTES, importer_fingerprint: str | None = None,
        test_max_variant_pixels: int | None = None, fetcher: A.Fetcher | None = None, ledger_dir: Path | None = None,
        retry_limited: bool = False) -> dict:
    t0 = time.monotonic()
    dur: dict[str, float] = {}
    items = validate_manifest(manifest, max_bytes=max_bytes)
    stored_keys = dict(stored_keys or {})
    dur["validate_s"] = round(time.monotonic() - t0, 3)
    t1 = time.monotonic()
    env = preflight(stub or reader is not None, warm=False)  # PaddleOCR is warm-started only when a product needs OCR
    root = stage_root if stage_root is not None else Path(tempfile.gettempdir())
    swept = sweep_stale(root)
    stage = Staging(root, run_id or f"{os.getpid()}-{int(time.time() * 1000)}", owner_pid or os.getpid(), staging_cap_bytes, max_bytes)
    calls = {"reader": 0}
    if stub and reader is None:
        reader = tesseract_stub_reader()
    if reader is not None:
        inner = reader

        def reader(im, t, s, _inner=inner):  # counts OCR reads (proof that a reused product ran no OCR)
            calls["reader"] += 1
            return _inner(im, t, s)
    opts = {"timeout_s": M.P.DEFAULT_TIMEOUT_S, "paddle_reads_n": M.DEFAULT_PADDLE_READS, "paddle_timeout_s": M.DEFAULT_PADDLE_TIMEOUT_S,
            "max_paddle_s": M.DEFAULT_MAX_PRODUCT_PADDLE_S, "max_ocr_calls": M.P.DEFAULT_MAX_OCR_CALLS, "max_bytes": max_bytes}
    opts.update(options or {})
    code = code_fingerprint()
    engine = engine_fingerprint(stub, env["tesseract"])
    saved_px = M.MAX_VARIANT_PIXELS
    if test_max_variant_pixels is not None:  # tests only: force the PaddleOCR pixel cap (limited extractions); part of the key
        M.MAX_VARIANT_PIXELS = test_max_variant_pixels
        engine = {**engine, "test_max_variant_pixels": test_max_variant_pixels}
    pv = f"m30:{code[:12]}{':stub' if stub else ''}"
    dur["preflight_s"] = round(time.monotonic() - t1, 3)
    t2 = time.monotonic()
    exported: list[dict] = []
    rows: list[dict] = []
    hits = stored = extracted = 0
    warm = False
    ledger = LimitedLedger(ledger_dir)
    suppressed = 0
    try:
        stage.open()
    except OSError as exc:
        raise PipelineError(EXIT_ENV, f"environment unavailable: staging dir cannot be created ({exc.__class__.__name__})") from exc
    try:
        for idx, it in enumerate(items):
            ts = time.monotonic()
            pid = f"asin:US:{it['asin']}"
            n_img = len(it["sources"])
            acq = _acq()
            if it["urls"] and fetcher is None:  # M32: URL images without --fetch: no network, stored evidence untouched
                rows.append(_row(it["asin"], n_img, outcome="fetch_disabled", reasons=["fetch_disabled"], acquisition=acq))
                continue
            try:
                staged, nbytes = stage.stage(idx, it["sources"], fetcher, acq)
            except SourceUnavailable as exc:
                rows.append(_row(it["asin"], n_img, outcome="source_unavailable", reasons=[str(exc)], cleanup="removed", acquisition=acq))
                continue
            except FetchFailed as exc:  # no OCR, not exported (D1 untouched for this product); the batch goes on
                acq["failures"].append({"ref": exc.ref, "reason": exc.reason})
                rows.append(_row(it["asin"], n_img, outcome="fetch_failed", reasons=[exc.reason], cleanup="removed", acquisition=acq,
                                 duration_s=round(time.monotonic() - ts, 3)))
                continue
            try:
                key = cache_key(code=code, engine=engine, options=opts, variant=it["variant"], image_sha256=[_sha(p) for p in staged])
                skey = source_key_of(key, importer_fingerprint)
                if stored_keys.get(pid) == skey:  # D1 already holds this exact extraction + import: no OCR, no export, no import
                    rows.append(_row(it["asin"], len(staged), outcome="reused_stored", source_key=skey, staging_bytes=nbytes,
                                     acquisition=acq, duration_s=round(time.monotonic() - ts, 3)))
                    continue
                tries = ledger.attempts(pid, skey)
                if tries >= MAX_LIMITED_ATTEMPTS and not retry_limited:  # deterministic limit seen 3x for these exact bytes: skip OCR
                    suppressed += 1
                    rows.append(_row(it["asin"], len(staged), outcome="limited_suppressed", reasons=[ledger.last_reason(pid) or "limited"],
                                     staging_bytes=nbytes, acquisition=acq, limited_attempts=tries,
                                     duration_s=round(time.monotonic() - ts, 3)))
                    continue
                pm = product_manifest([dict(it, paths=staged)], work)
                try:
                    prod = M.load_manifest(pm, max_products=1)[0]
                except InputError as exc:
                    raise PipelineError(EXIT_MANIFEST, f"manifest invalid: {_scrub(str(exc))}") from exc
                res = _cache_get(cache_dir, key)
                if res is not None:
                    hits += 1
                    res["product_id"] = pid
                    state, ran = "hit", False
                else:
                    if reader is None and not warm:
                        _warm_start(startup_timeout_s)
                        warm = True
                    res = M.run_product(prod, paddle_available=None, reader=reader, **opts)
                    extracted += 1
                    state, ran = "miss", True
                    bad = infra_failure(res)
                    if bad is not None:  # never cached, never exported: the whole run aborts before any D1 work
                        raise PipelineError(EXIT_ENV, f"environment unavailable: incomplete extraction for ASIN {it['asin']} ({bad}); run aborted, nothing imported")
                    if _cacheable(res, opts["paddle_reads_n"]) and _cache_put(cache_dir, key, res):
                        stored += 1
                lim = limited(res, opts["paddle_reads_n"])
                if lim is not None:  # not exported / imported / cached; stored evidence untouched; retried (bounded, M32 ledger)
                    n_lim = ledger.record(pid, skey, lim)
                    rows.append(_row(it["asin"], len(staged), state=res["state"], outcome="extraction_limited", reasons=[lim], cache=state,
                                     ocr_ran=ran, staging_bytes=nbytes, acquisition=acq, limited_attempts=n_lim,
                                     duration_s=round(time.monotonic() - ts, 3)))
                    continue
                ledger.clear(pid)
                if stub and isinstance(res.get("ocr"), dict) and isinstance(res["ocr"].get("provenance"), dict):
                    res["ocr"]["provenance"].update(STUB_MODELS)
                try:  # exported while the staged copies exist: the chosen image sha256 is hashed from the staged copy
                    bp = X.build_bundle(pm, {"products": [res]}, pv, source_keys={pid: skey})["products"][0]
                except X.ExportError as exc:
                    raise PipelineError(EXIT_EXPORT, f"export failed for ASIN {it['asin']}: {_scrub(str(exc))}") from exc
                exported.append(bp)
                rows.append(_row(it["asin"], len(staged), state=res["state"], outcome=OUTCOME[res["state"]], reasons=bp["reasons"],
                                 warnings=bp["warnings"], ocr=bp["ocr"], rows=_rows_summary(res), cache=state, ocr_ran=ran, source_key=skey,
                                 staging_bytes=nbytes, image_errors=sorted({(im.get("error") or {}).get("code") or "error"
                                                                            for im in res.get("images") or [] if im.get("status") != "ok"}),
                                 acquisition=acq, duration_s=round(time.monotonic() - ts, 3)))
            finally:
                status = stage.release(idx, nbytes)
                if rows and rows[-1]["product_id"] == pid:
                    rows[-1]["cleanup"] = status
    finally:
        paddle_reads = paddle_ocr.get_session().calls if warm else 0
        paddle_ocr.close_session()  # also removes the session's vs-paddle-* temp dir
        stage.close()
        M.MAX_VARIANT_PIXELS = saved_px
        try:  # every path (also aborts): the caller lists these in its summary
            (work / "cleanup.json").write_text(json.dumps({"errors": stage.errors + swept["errors"]}), encoding="utf-8")
        except OSError:
            pass
    dur["extract_s"] = round(time.monotonic() - t2, 3)
    exported.sort(key=lambda p: p["product_id"])
    bundle = {"schema": X.SCHEMA_V2, "pipeline_version": pv, "products": exported}
    text = X.canonical(bundle)
    (work / "bundle.json").write_bytes(text.encode("utf-8"))
    summary = {
        "schema": EXTRACT_SCHEMA, "ocr_mode": engine["kind"], "pipeline_version": pv, "bundle_sha256": hashlib.sha256(text.encode()).hexdigest(),
        "products": rows, "exported": len(exported),
        "titles": {it["asin"]: it["title"] for it in items if it["title"] is not None},
        "cache": {"enabled": cache_dir is not None, "hits": hits, "misses": extracted, "stored": stored},
        "ocr": {"products_extracted": extracted, "engine_started": warm, "reader_calls": calls["reader"], "paddle_reads": paddle_reads},
        "acquisition": {"enabled": fetcher is not None, "replay": bool(fetcher is not None and fetcher.replay),
                        "allow_hosts": sorted(fetcher.allow) if fetcher is not None else [],
                        "products_with_urls": sum(bool(it["urls"]) for it in items), "requests": fetcher.requests if fetcher is not None else 0,
                        "images": sum(r["acquisition"]["images"] for r in rows),
                        "bytes_downloaded": sum(r["acquisition"]["bytes_downloaded"] for r in rows),
                        "fetch_ms": sum(r["acquisition"]["fetch_ms"] for r in rows),
                        "failures": sum(len(r["acquisition"]["failures"]) for r in rows),
                        "fetch_failed": sum(r["outcome"] == "fetch_failed" for r in rows),
                        "fetch_disabled": sum(r["outcome"] == "fetch_disabled" for r in rows)},
        "limited_retry": {"enabled": ledger.path is not None, "max_attempts": MAX_LIMITED_ATTEMPTS, "retry_limited": retry_limited,
                          "suppressed": suppressed, "write_errors": ledger.write_errors},
        "staging": {"peak_bytes": stage.peak, "cap_bytes": staging_cap_bytes, "stale_removed": swept["removed"]},
        "cleanup": {"errors": stage.errors + swept["errors"], "staging_dir_removed": not stage.dir.exists()},
        "durations": dur, "limits": {"max_images_per_product": MAX_IMAGES, "max_bytes": max_bytes, **{k: v for k, v in opts.items() if k != "max_bytes"}},
    }
    (work / "extract.json").write_text(json.dumps(summary, sort_keys=True, indent=2) + "\n", encoding="utf-8")
    return summary


def _under(p: Path, root: Path) -> bool:
    return p == root or root in p.parents


def fetch_config(fetch: bool, allow_hosts: list[str], replay: str | None) -> A.Fetcher | None:
    """M32: None (no network) unless ``--fetch`` AND >= 1 ``--allow-host``; the hidden replay dir must resolve under the OS temp dir
    or the repo ``.cache/``. Misuse is a usage error (exit 2) before anything runs."""
    if not fetch:
        if allow_hosts or replay:
            raise PipelineError(EXIT_MANIFEST, "--allow-host / --fetch-replay require --fetch")
        return None
    try:
        hosts = A.validate_allow_hosts(allow_hosts)
    except ValueError as exc:
        raise PipelineError(EXIT_MANIFEST, f"--fetch: {exc}") from None
    if replay is None:
        return A.Fetcher(hosts)
    d = Path(replay).resolve()
    roots = [Path(tempfile.gettempdir()).resolve(), (_REPO / ".cache").resolve()]
    if not d.is_dir() or not any(_under(d, r) and d != r for r in roots):
        raise PipelineError(EXIT_MANIFEST, "--fetch-replay must be an existing dir under the OS temp dir or the repo .cache/")
    return A.replay_fetcher(d, hosts)


class _Signalled(BaseException):
    def __init__(self, signum: int):
        super().__init__(signum)
        self.signum = signum


def _on_signal(signum, _frame):
    for sig in (signal.SIGTERM, signal.SIGINT):  # one interrupt only: a repeated signal must not cut the cleanup short
        signal.signal(sig, signal.SIG_IGN)
    raise _Signalled(signum)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m value_scope.labels.label_pipeline", description="M30/M31 label pipeline extraction stage")
    ap.add_argument("--manifest", required=True)
    ap.add_argument("--work-dir", required=True)
    ap.add_argument("--validate-only", action="store_true", help="strict manifest check + environment preflight only; writes validated.json (ASIN list)")
    ap.add_argument("--stored-keys", help="JSON {product_id: source_key} read from D1 (same key -> reused_stored, no OCR)")
    ap.add_argument("--stage-root", help="parent of the pipeline-owned staging dir (default: the OS temp dir)")
    ap.add_argument("--run-id", help="staging run id ([A-Za-z0-9_-], <= 64)")
    ap.add_argument("--owner-pid", type=int, help="pid of the owning orchestrator (stale-dir sweep)")
    ap.add_argument("--staging-cap-bytes", type=int, default=DEFAULT_STAGING_CAP_BYTES)
    ap.add_argument("--importer-fingerprint", help="sha256 of the TS importer closure (part of source_key)")
    ap.add_argument("--test-max-variant-pixels", type=int, help=argparse.SUPPRESS)  # tests: force limited (pixel-capped) extractions
    ap.add_argument("--cache-dir", help=f"OCR result cache (default {DEFAULT_CACHE_DIR.relative_to(_REPO)})")
    ap.add_argument("--no-cache", action="store_true")
    ap.add_argument("--test-ocr-stub", action="store_true", help=argparse.SUPPRESS)  # synthetic fixtures only: Tesseract stand-in
    ap.add_argument("--max-product-paddle-s", type=float, help=argparse.SUPPRESS)  # tests: per-product extraction budget
    ap.add_argument("--paddle-startup-timeout-s", type=float, help=argparse.SUPPRESS)  # tests: shorter warm-start wait (capped by the adapter)
    ap.add_argument("--fetch", action="store_true", help="M32: download URL images (needs >= 1 --allow-host); off by default")
    ap.add_argument("--allow-host", action="append", default=[], help="exact lowercase hostname URL images may be fetched from (repeatable)")
    ap.add_argument("--retry-limited", action="store_true", help="re-attempt limited_suppressed products once more this run")
    ap.add_argument("--limited-ledger-dir", help="bounded-retry ledger dir (default: <cache dir>/limited-ledger; none with --no-cache)")
    ap.add_argument("--fetch-replay", help=argparse.SUPPRESS)  # smoke / tests only: captured responses under the OS temp dir or .cache/
    a = ap.parse_args(argv)
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, _on_signal)
    try:
        fetcher = fetch_config(a.fetch, a.allow_host, a.fetch_replay)
        if a.validate_only:  # strict manifest structure + environment preflight (no warm start), before the caller touches D1
            items = validate_manifest(Path(a.manifest))
            preflight(a.test_ocr_stub, warm=False)
            (Path(a.work_dir) / "validated.json").write_text(json.dumps({"asins": [it["asin"] for it in items]}), encoding="utf-8")
            return 0
        stored = json.loads(Path(a.stored_keys).read_text(encoding="utf-8")) if a.stored_keys else {}
        if not isinstance(stored, dict) or any(not isinstance(k, str) or not isinstance(v, str) for k, v in stored.items()):
            raise PipelineError(EXIT_MANIFEST, "stored keys must be an object {product_id: hex64}")
        if a.staging_cap_bytes <= 0:
            raise PipelineError(EXIT_MANIFEST, "--staging-cap-bytes must be positive")
        cache = None if a.no_cache else Path(a.cache_dir) if a.cache_dir else DEFAULT_CACHE_DIR
        ledger = Path(a.limited_ledger_dir) if a.limited_ledger_dir else cache / "limited-ledger" if cache is not None else None
        opts = {"max_paddle_s": a.max_product_paddle_s} if a.max_product_paddle_s is not None else None
        s = run(Path(a.manifest), Path(a.work_dir), cache_dir=cache, stub=a.test_ocr_stub, options=opts, startup_timeout_s=a.paddle_startup_timeout_s,
                stored_keys=stored, stage_root=Path(a.stage_root) if a.stage_root else None, run_id=a.run_id, owner_pid=a.owner_pid,
                staging_cap_bytes=a.staging_cap_bytes, importer_fingerprint=a.importer_fingerprint,
                test_max_variant_pixels=a.test_max_variant_pixels, fetcher=fetcher, ledger_dir=ledger, retry_limited=a.retry_limited)
    except PipelineError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return exc.code
    except (_Signalled, KeyboardInterrupt) as exc:  # cleanup already ran in run()'s finally blocks
        signum = exc.signum if isinstance(exc, _Signalled) else signal.SIGINT
        print(f"error: interrupted by signal {int(signum)}; staging removed", file=sys.stderr)
        return 128 + int(signum)
    print(json.dumps({"products": len(s["products"]), "exported": s["exported"], "cache_hits": s["cache"]["hits"]}))
    if s["cleanup"]["errors"]:
        print("error: cleanup failed: " + ", ".join(s["cleanup"]["errors"])[:300], file=sys.stderr)
        return EXIT_CLEANUP
    return 0


if __name__ == "__main__":
    sys.exit(main())
