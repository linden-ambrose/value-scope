"""M29 bridge: product-CLI output -> ``valuescope.label_ingest.v1`` bundle (frozen schema, see docs/m29-plan.md).

The bundle is deterministic canonical JSON and path-free: no file names, paths, URLs, OCR line text (``source_text``) or crop
pixels. The image is identified only by ``image_index`` + the sha256 of the chosen image file's bytes (resolved through the
manifest). Every output row is exported (trusted and untrusted, mapped and unmapped); ``nutrient_id`` is the Python hint only
(TypeScript re-resolves it). A ``label_usable`` product without any trusted mapped row is still exported as ``label_usable``:
eligibility (``no_safe_nutrients``) is decided by the TypeScript importer. ``verified`` is always false, ``offer_link`` always
``not_linked``. Any malformed input fails closed: non-zero exit and no output file.

M31: ``--source-keys <json {product_id: hex64}>`` emits ``valuescope.label_ingest.v2`` (= v1 + a per-product ``source_key``).
Every exported product needs a valid key (64 lowercase hex) and the file may not name products that are not exported;
otherwise the export fails closed (exit 2). Without the flag the v1 bytes are unchanged."""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sys
from pathlib import Path
from typing import Any

SCHEMA = "valuescope.label_ingest.v1"
SCHEMA_V2 = "valuescope.label_ingest.v2"
_HEX64 = re.compile(r"[0-9a-f]{64}")
STATES = ("label_usable", "label_unusable", "no_label", "extraction_unavailable")
BASES = ("per_serving", "per_100g", "per_100ml")
# non-blocking diagnostics worth surfacing to the importer (anything else in the product flags is dropped)
WARNING_FLAGS = frozenset({
    "net_weight_unchecked", "extra_panels_present", "servings_conflict", "servings_uncertain", "servings_uncorroborated",
    "serving_size_uncorroborated", "hybrid_servings_disagreement",
})
WARNING_PREFIX = "variant_discrepancy:"
MAX_PRODUCTS, MAX_ROWS, MAX_REASONS, MAX_WARNINGS, MAX_ROW_FLAGS = 200, 200, 64, 32, 32


class ExportError(ValueError):
    pass


def _fail(msg: str):
    raise ExportError(msg)


def _num(v: Any, what: str, *, positive: bool = False) -> float | int | None:
    if v is None:
        return None
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not math.isfinite(v) or v < 0 or (positive and v <= 0):
        _fail(f"{what}: invalid number")
    return v


def _strs(v: Any, what: str, limit: int, item_max: int) -> list[str]:
    if v is None:
        return []
    if not isinstance(v, list) or any(not isinstance(x, str) for x in v):
        _fail(f"{what}: list of strings expected")
    out = sorted({x[:item_max] for x in v})
    if len(out) > limit:
        _fail(f"{what}: too many entries")
    return out


def _manifest(path: Path) -> dict[str, list[Path]]:
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        _fail("cannot read manifest")
    items = doc.get("products") if isinstance(doc, dict) else None
    if not isinstance(items, list):
        _fail("manifest: products list expected")
    out: dict[str, list[Path]] = {}
    for it in items:
        pid = it.get("product_id") if isinstance(it, dict) else None
        imgs = it.get("images") if isinstance(it, dict) else None
        if not isinstance(pid, str) or not pid or pid in out or not isinstance(imgs, list) or any(not isinstance(x, str) or not x for x in imgs):
            _fail("manifest: invalid or duplicate product")
        out[pid] = [Path(x) if Path(x).is_absolute() else path.parent / x for x in imgs]
    return out


def _sha256(path: Path) -> str:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        _fail("unreadable image")


def _serving(size: Any, servings: Any) -> dict | None:
    size = size if isinstance(size, dict) else {}
    servings = servings if isinstance(servings, dict) else {}
    grams, ml = _num(size.get("grams"), "serving grams", positive=True), _num(size.get("ml"), "serving ml", positive=True)
    amount, unit = (grams, "g") if grams is not None else (ml, "ml") if ml is not None else (None, None)
    hh = size.get("household_text")
    hh = hh[:80] if isinstance(hh, str) and hh else None
    spc = _num(servings.get("value"), "servings_per_container", positive=True)
    if amount is None and hh is None and spc is None:
        return None
    return {"amount": amount, "unit": unit, "household_text": hh, "servings_per_container": spc}


def _row(r: Any) -> dict:
    if not isinstance(r, dict) or not isinstance(r.get("name"), str) or not isinstance(r.get("status"), str):
        _fail("row: malformed")
    nid, unit, cmp_, basis = r.get("suggested_nutrient_id"), r.get("unit"), r.get("comparator"), r.get("basis")
    if (nid is not None and not isinstance(nid, str)) or (unit is not None and not isinstance(unit, str)) or not isinstance(r.get("trusted"), bool):
        _fail("row: malformed")
    return {
        "name": r["name"][:200], "nutrient_id": nid, "trusted": r["trusted"], "status": r["status"][:40],
        "amount": _num(r.get("amount"), "row amount"), "comparator": "less_than" if cmp_ else None,
        "unit": unit[:10] if unit else None, "basis": basis if basis in BASES else None,
        "dv_percent": _num(r.get("dv_percent"), "row dv_percent"),
        "flags": _strs(r.get("flags"), "row flags", MAX_ROW_FLAGS, 80),
    }


def _product(p: Any, images: dict[str, list[Path]]) -> dict:
    if not isinstance(p, dict) or not isinstance(p.get("product_id"), str) or not p["product_id"]:
        _fail("product: malformed")
    pid, state = p["product_id"], p.get("state")
    if state not in STATES:
        _fail("product: unknown state")
    if pid not in images:
        _fail("product: not in manifest")
    rows_in = p.get("rows") or []
    if not isinstance(rows_in, list) or len(rows_in) > MAX_ROWS:
        _fail("product: rows malformed")
    chosen, ocr = p.get("chosen"), p.get("ocr")
    image = ocr_out = serving = None
    if state == "label_usable" and (not isinstance(chosen, dict) or not isinstance(ocr, dict)):
        _fail("label_usable product without chosen image/ocr")
    if isinstance(chosen, dict):
        idx, box = chosen.get("image_index"), chosen.get("crop_box")
        if isinstance(idx, bool) or not isinstance(idx, int) or not 0 <= idx < len(images[pid]):
            _fail("image_index out of range")
        if not isinstance(box, list) or len(box) != 4 or any(isinstance(b, bool) or not isinstance(b, (int, float)) or b < 0 or not math.isfinite(b) for b in box):
            _fail("crop_box malformed")
        image = {"image_index": idx, "image_sha256": _sha256(images[pid][idx]), "crop_kind": str(chosen.get("crop_kind") or "")[:40],
                 "crop_box": [int(b) for b in box]}
        serving = _serving(p.get("serving_size"), p.get("servings"))
    ocr_out = _ocr(ocr)
    if state == "label_usable" and ocr_out is None:
        _fail("label_usable product without ocr model provenance")
    flags = p.get("flags") or []
    if not isinstance(flags, list) or any(not isinstance(f, str) for f in flags):
        _fail("product flags malformed")
    warnings = sorted({f[:80] for f in flags if f.startswith(WARNING_PREFIX) or f in WARNING_FLAGS})
    if len(warnings) > MAX_WARNINGS:
        _fail("too many warnings")
    return {"product_id": pid, "state": state, "reasons": _strs(p.get("reasons"), "reasons", MAX_REASONS, 80), "warnings": warnings,
            "image": image, "ocr": ocr_out, "serving": serving, "rows": [_row(r) for r in rows_in], "verified": False, "offer_link": "not_linked"}


def _ocr(ocr: Any) -> dict | None:
    """Real engine provenance only: null unless the product's ocr carries both det and rec model names."""
    if not isinstance(ocr, dict):
        return None
    prov = ocr.get("provenance")
    det, rec = (prov.get("det_model"), prov.get("rec_model")) if isinstance(prov, dict) else (None, None)
    if not (isinstance(det, str) and det.strip() and isinstance(rec, str) and rec.strip()):
        return None
    reads = ocr.get("reads")
    n = len(reads) if isinstance(reads, list) else 1
    return {"engine": "paddle", "models": f"{det}+{rec}"[:80], "reads": min(4, max(1, n))}


def _source_keys(v: Any, pids: list[str]) -> dict[str, str]:
    if not isinstance(v, dict) or any(not isinstance(k, str) for k in v):
        _fail("source keys: object {product_id: hex64} expected")
    unknown = set(v) - set(pids)
    if unknown:
        _fail(f"source keys: {len(unknown)} product id(s) not in the export")
    for pid in pids:
        key = v.get(pid)
        if not isinstance(key, str) or not _HEX64.fullmatch(key):
            _fail("source keys: every exported product needs a 64 lowercase hex source_key")
    return {pid: v[pid] for pid in pids}


def build_bundle(manifest: Path, doc: Any, pipeline_version: str, source_keys: Any = None) -> dict:
    """v1 bundle; with ``source_keys`` (a mapping product_id -> hex64) a v2 bundle carrying ``source_key`` per product."""
    if not isinstance(pipeline_version, str) or not 0 < len(pipeline_version) <= 40:
        _fail("pipeline_version must be 1..40 characters")
    items = doc.get("products") if isinstance(doc, dict) else None
    if not isinstance(items, list) or len(items) > MAX_PRODUCTS:
        _fail("input: products list expected")
    images = _manifest(manifest)
    prods = [_product(p, images) for p in items]
    if len({p["product_id"] for p in prods}) != len(prods):
        _fail("duplicate product_id")
    prods.sort(key=lambda p: p["product_id"])
    if source_keys is None:
        return {"schema": SCHEMA, "pipeline_version": pipeline_version, "products": prods}
    keys = _source_keys(source_keys, [p["product_id"] for p in prods])
    for p in prods:
        p["source_key"] = keys[p["product_id"]]
    return {"schema": SCHEMA_V2, "pipeline_version": pipeline_version, "products": prods}


def canonical(bundle: dict) -> str:
    return json.dumps(bundle, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="python -m value_scope.labels.ingest_export", description="M29 label ingest bundle exporter")
    ap.add_argument("--manifest", required=True)
    ap.add_argument("--input", required=True)
    ap.add_argument("--output", required=True)
    ap.add_argument("--pipeline-version", required=True)
    ap.add_argument("--source-keys", default=None, help="JSON file {product_id: hex64}; emits schema v2 with source_key")
    a = ap.parse_args(argv)
    try:
        try:
            doc = json.loads(Path(a.input).read_text(encoding="utf-8"))
        except (OSError, ValueError):
            _fail("cannot read input")
        keys = None
        if a.source_keys is not None:
            try:
                keys = json.loads(Path(a.source_keys).read_text(encoding="utf-8"))
            except (OSError, ValueError):
                _fail("cannot read source keys")
            if keys is None:
                _fail("source keys: object {product_id: hex64} expected")
        bundle = build_bundle(Path(a.manifest), doc, a.pipeline_version, keys)
        text = canonical(bundle)
    except ExportError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    Path(a.output).write_bytes(text.encode("utf-8"))
    print(f"products={len(bundle['products'])}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
